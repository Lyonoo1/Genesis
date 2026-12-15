#!/usr/bin/env bash
set -euo pipefail

# Genesis SQLite WAL 在线热备脚本（部署前与每日凌晨 Cron 共用）
# 通过运行中的 genesis-api 容器（或宿主机 Docker 卷直接只读回退）执行 Python sqlite3 VACUUM INTO
# 实现完全在线、不停服、WAL 一致、产出紧致单文件并自动执行 PRAGMA quick_check(1) 验真。
#
# 用法：
#   bash ops/backup-sqlite.sh [--mode deploy|daily] [--app-dir <dir>] [--backup-dir <dir>]

export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="deploy"
APP_DIR="${APP_DIR:-$DEFAULT_APP_DIR}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/genesis-backups}"
API_CONTAINER="${API_CONTAINER:-genesis-api}"
CONTAINER_DB_PATH="${CONTAINER_DB_PATH:-/data/genesis.db}"
VOLUME_NAME="${GENESIS_DATA_VOLUME:-genesis-data}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-deploy}"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    --app-dir)
      APP_DIR="${2:-$APP_DIR}"
      shift 2
      ;;
    --app-dir=*)
      APP_DIR="${1#*=}"
      shift
      ;;
    --backup-dir)
      BACKUP_DIR="${2:-$BACKUP_DIR}"
      shift 2
      ;;
    --backup-dir=*)
      BACKUP_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      sed -n '3,9p' "$0"
      exit 0
      ;;
    *)
      echo "❌ 未知参数: $1"
      exit 2
      ;;
  esac
done

case "$MODE" in
  deploy|daily) ;;
  *)
    echo "❌ 不支持的 --mode: $MODE（仅支持 deploy | daily）"
    exit 2
    ;;
esac

DOCKER_BIN="docker"
if ! docker ps >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1; then
    DOCKER_BIN="sudo docker"
  else
    echo "❌ 当前用户无权执行 docker（且无免密 sudo）"
    exit 1
  fi
fi

prune_keep() {
  local dir="$1"
  local pattern="$2"
  local keep="$3"
  local count=0
  local file
  while IFS= read -r file; do
    [ -z "$file" ] && continue
    count=$((count + 1))
    if [ "$count" -gt "$keep" ]; then
      rm -f "$file"
    fi
  done < <(ls -1t "$dir"/$pattern 2>/dev/null || true)
}

if [ "$MODE" = "daily" ]; then
  TARGET_DIR="$BACKUP_DIR/daily"
  STAMP="$(date +%Y%m%d)"
  KEEP_DB=14
else
  TARGET_DIR="$BACKUP_DIR"
  STAMP="$(date +%Y%m%d-%H%M%S)"
  KEEP_DB=20
fi

mkdir -p "$TARGET_DIR"
DEST_DB="$TARGET_DIR/genesis-db-${STAMP}.sqlite"
TMP_HOST_DB="${DEST_DB}.tmp.$$"

cleanup_tmp() {
  rm -f "$TMP_HOST_DB" >/dev/null 2>&1 || true
}
trap cleanup_tmp EXIT

container_running=0
if [ "$($DOCKER_BIN inspect -f '{{.State.Running}}' "$API_CONTAINER" 2>/dev/null || echo false)" = "true" ]; then
  container_running=1
fi

if [ "$container_running" -eq 1 ]; then
  CONTAINER_TMP="/tmp/genesis-backup-${STAMP}-$$.sqlite"
  summary="$($DOCKER_BIN exec -i "$API_CONTAINER" python3 - "$CONTAINER_DB_PATH" "$CONTAINER_TMP" <<'PY'
import os, sqlite3, sys

src, dst = sys.argv[1], sys.argv[2]
if not os.path.exists(src) or os.path.getsize(src) <= 0:
    print("NO_DB")
    sys.exit(0)

if os.path.exists(dst):
    os.remove(dst)

conn = sqlite3.connect(src, timeout=15.0)
try:
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute("VACUUM INTO ?", (dst,))
finally:
    conn.close()

chk = sqlite3.connect(f"file:{dst}?mode=ro", uri=True, timeout=10.0)
try:
    status = chk.execute("PRAGMA quick_check(1)").fetchone()[0]
    if status != "ok":
        raise RuntimeError(f"quick_check failed: {status}")
    tables = [r[0] for r in chk.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()]
    counts = []
    for t in ("projects", "sessions", "messages", "skills", "mcp_servers", "permission_rules"):
        if t in tables:
            try:
                c = chk.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
                counts.append(f"{t}={c}")
            except Exception:
                counts.append(f"{t}=?")
    size = os.path.getsize(dst)
    print(f"OK size={size}B tables={len(tables)}" + (f" ({', '.join(counts)})" if counts else ""))
finally:
    chk.close()
PY
)"
  if [ "$summary" = "NO_DB" ]; then
    echo "ℹ️ 容器内未发现 SQLite 文件 ($CONTAINER_DB_PATH)，跳过热备"
    exit 0
  fi
  if [ -z "$summary" ]; then
    echo "❌ 容器内 SQLite 热备脚本无输出，已中止（检查 docker exec -i 与 python3）"
    exit 1
  fi

  $DOCKER_BIN cp "${API_CONTAINER}:${CONTAINER_TMP}" "$TMP_HOST_DB"
  $DOCKER_BIN exec "$API_CONTAINER" rm -f "$CONTAINER_TMP" >/dev/null 2>&1 || true
  if [ "$EUID" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    sudo chown "$(id -u):$(id -g)" "$TMP_HOST_DB" 2>/dev/null || true
  fi
  chmod 600 "$TMP_HOST_DB"
  mv -f "$TMP_HOST_DB" "$DEST_DB"
  prune_keep "$TARGET_DIR" "genesis-db-*.sqlite" "$KEEP_DB"
  echo "💾 已完成 SQLite 在线热备 (container=${API_CONTAINER}): ${DEST_DB} (${summary}, quick_check=ok)"
else
  # 容器未运行时，通过只读/挂载卷直连宿主机 python3 做 VACUUM INTO 兜底
  VOL_DIR="$($DOCKER_BIN volume inspect -f '{{.Mountpoint}}' "$VOLUME_NAME" 2>/dev/null || true)"
  if [ -z "$VOL_DIR" ]; then
    echo "⚠️ 容器 $API_CONTAINER 未运行且未找到卷 $VOLUME_NAME，跳过 SQLite 备份"
    exit 0
  fi
  SUDO_CMD=""
  [ "$EUID" -ne 0 ] && command -v sudo >/dev/null 2>&1 && SUDO_CMD="sudo"

  if ! $SUDO_CMD test -s "${VOL_DIR}/genesis.db"; then
    echo "ℹ️ 卷内尚无 genesis.db (${VOL_DIR}/genesis.db)，跳过热备"
    exit 0
  fi

  summary="$($SUDO_CMD python3 - "${VOL_DIR}/genesis.db" "$TMP_HOST_DB" <<'PY'
import os, sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
if os.path.exists(dst):
    os.remove(dst)
conn = sqlite3.connect(src, timeout=15.0)
try:
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute("VACUUM INTO ?", (dst,))
finally:
    conn.close()
chk = sqlite3.connect(f"file:{dst}?mode=ro", uri=True, timeout=10.0)
try:
    status = chk.execute("PRAGMA quick_check(1)").fetchone()[0]
    if status != "ok":
        raise RuntimeError(f"quick_check failed: {status}")
    print(f"OK size={os.path.getsize(dst)}B")
finally:
    chk.close()
PY
)"
  $SUDO_CMD chown "$(id -u):$(id -g)" "$TMP_HOST_DB" 2>/dev/null || true
  chmod 600 "$TMP_HOST_DB"
  mv -f "$TMP_HOST_DB" "$DEST_DB"
  prune_keep "$TARGET_DIR" "genesis-db-*.sqlite" "$KEEP_DB"
  echo "💾 已完成 SQLite 离线热备 (volume=${VOLUME_NAME}): ${DEST_DB} (${summary}, quick_check=ok)"
fi

# 同步备份环境变量文件（仅在 deploy 或有文件时更新 .bak）
SUDO_ENV=""
[ "$EUID" -ne 0 ] && command -v sudo >/dev/null 2>&1 && SUDO_ENV="sudo"
if $SUDO_ENV test -s "$APP_DIR/api/.env"; then
  $SUDO_ENV cp "$APP_DIR/api/.env" "$BACKUP_DIR/api.env.bak.tmp"
  $SUDO_ENV chown "$(id -u):$(id -g)" "$BACKUP_DIR/api.env.bak.tmp" 2>/dev/null || true
  chmod 600 "$BACKUP_DIR/api.env.bak.tmp"
  mv -f "$BACKUP_DIR/api.env.bak.tmp" "$BACKUP_DIR/api.env.bak"
fi
if $SUDO_ENV test -s "$APP_DIR/.env"; then
  $SUDO_ENV cp "$APP_DIR/.env" "$BACKUP_DIR/root.env.bak.tmp"
  $SUDO_ENV chown "$(id -u):$(id -g)" "$BACKUP_DIR/root.env.bak.tmp" 2>/dev/null || true
  chmod 600 "$BACKUP_DIR/root.env.bak.tmp"
  mv -f "$BACKUP_DIR/root.env.bak.tmp" "$BACKUP_DIR/root.env.bak"
fi
