#!/usr/bin/env bash
set -euo pipefail

# Genesis 服务器端统一部署与回滚引擎（Docker Compose 零中断预构建 + 镜像快照秒切回滚 + SQLite 在线热备）
# 同时支持：
#   1. 电脑端 / GitHub Actions 增量 Git Bundle 推送模式（零镜像源单点依赖）
#   2. 服务器本机 / Webhook / SSH 独立拉取模式（多源 Git fallback）
#
# 用法：
#   bash ops/deploy-server.sh deploy [target_sha]
#   bash ops/deploy-server.sh rollback [target_commit]
#   bash ops/deploy-server.sh status
#   bash ops/deploy-server.sh health

export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

ACTION="${1:-deploy}"
TARGET_ARG="${2:-}"

APP_DIR="${APP_DIR:-/opt/genesis}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/genesis-backups}"
LOCK_FILE="${LOCK_FILE:-/tmp/genesis-deploy.lock}"
MIN_FREE_MB="${MIN_FREE_MB:-1500}"
HEALTH_STABLE_SECONDS="${HEALTH_STABLE_SECONDS:-8}"
KEEP_IMAGE_SNAPSHOTS="${KEEP_IMAGE_SNAPSHOTS:-5}"
TRIGGER_SOURCE="${TRIGGER_SOURCE:-manual}"
GIT_BUNDLE="${GIT_BUNDLE:-}"
TARGET_SHA="${TARGET_SHA:-$TARGET_ARG}"
FORCE_REBUILD="${FORCE_REBUILD:-0}"
SKIP_IF_SAME_HEAD="${SKIP_IF_SAME_HEAD:-0}"

API_CONTAINER="${API_CONTAINER:-genesis-api}"
WEB_CONTAINER="${WEB_CONTAINER:-genesis-web}"
NGINX_CONTAINER="${NGINX_CONTAINER:-genesis-nginx}"
API_IMAGE="${API_IMAGE:-genesis-api}"
WEB_IMAGE="${WEB_IMAGE:-genesis-web}"
GENESIS_DATA_VOLUME="${GENESIS_DATA_VOLUME:-genesis-data}"

APP_PORT="8888"
APP_BASE_PATH="/genesis"

# 权限自适应：/opt/genesis 当前归属 root，docker 可能需免密 sudo
SUDO=""
if [ "$EUID" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    SUDO="sudo"
  fi
fi

run_git() {
  if [ -w "$APP_DIR" ] && [ -w "$APP_DIR/.git" ]; then
    git -C "$APP_DIR" "$@"
  elif [ -n "$SUDO" ]; then
    $SUDO git -c "safe.directory=$APP_DIR" -C "$APP_DIR" "$@"
  else
    git -c "safe.directory=$APP_DIR" -C "$APP_DIR" "$@"
  fi
}

run_docker() {
  if docker ps >/dev/null 2>&1; then
    docker "$@"
  elif [ -n "$SUDO" ]; then
    $SUDO docker "$@"
  else
    echo "❌ 当前用户无权操作 Docker 且无免密 sudo" >&2
    return 1
  fi
}

run_compose() {
  if docker ps >/dev/null 2>&1; then
    (cd "$APP_DIR" && docker compose -f "$COMPOSE_FILE" "$@")
  elif [ -n "$SUDO" ]; then
    (cd "$APP_DIR" && $SUDO docker compose -f "$COMPOSE_FILE" "$@")
  else
    echo "❌ 当前用户无权执行 docker compose 且无免密 sudo" >&2
    return 1
  fi
}

cleanup() {
  if [ -n "$GIT_BUNDLE" ] && [ -f "$GIT_BUNDLE" ]; then
    rm -f "$GIT_BUNDLE" || true
  fi
}
trap cleanup EXIT

require_cmd() {
  local c
  for c in "$@"; do
    if ! command -v "$c" >/dev/null 2>&1; then
      echo "❌ 缺少必要命令: $c (PATH=$PATH)"
      exit 1
    fi
  done
}

acquire_lock() {
  exec 9>"$LOCK_FILE"
  if ! flock -w 180 9; then
    echo "❌ 获取部署锁超时 (180s)：另一个 Genesis 部署或回滚任务正在执行 ($LOCK_FILE)"
    exit 1
  fi
}

check_disk_space() {
  local avail_mb
  avail_mb="$(df -Pm / | awk 'NR==2 {print $4}')"
  if [ -z "$avail_mb" ] || [ "$avail_mb" -lt "$MIN_FREE_MB" ]; then
    echo "❌ 磁盘剩余空间不足：${avail_mb:-0}MB < ${MIN_FREE_MB}MB"
    df -h / "$HOME"
    echo "💡 排查与清理建议：sudo docker system df && sudo docker builder prune -f --keep-storage=2GB"
    exit 1
  fi
  echo "💽 磁盘空间检查通过：剩余 ${avail_mb}MB"
}

check_swap_guard() {
  if command -v free >/dev/null 2>&1; then
    local swap_mb
    swap_mb="$(free -m | awk '/Swap:/ {print $2}')"
    if [ "${swap_mb:-0}" -lt 1024 ]; then
      echo "⚠️ 警告：当前 Swap 仅 ${swap_mb:-0}MB，小内存机型构建 Next.js 镜像存在 OOM 风险"
    fi
  fi
}

read_env_value() {
  local env_file="$1"
  local key="$2"
  local raw=""
  if [ -r "$env_file" ]; then
    raw="$(grep -E "^[[:space:]]*${key}=" "$env_file" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  elif [ -n "$SUDO" ] && $SUDO test -f "$env_file"; then
    raw="$($SUDO grep -E "^[[:space:]]*${key}=" "$env_file" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  fi
  raw="${raw//$'\r'/}"
  # 去除首尾空白与成对引号（兼容 GNU/BSD sed）
  raw="$(printf '%s' "$raw" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  case "$raw" in
    \"*\") raw="${raw#\"}"; raw="${raw%\"}" ;;
    \'*\') raw="${raw#\'}"; raw="${raw%\'}" ;;
  esac
  printf '%s' "$raw"
}

sync_web_runtime_env() {
  local api_env="$APP_DIR/api/.env"
  local web_runtime_env="$APP_DIR/web/.env.runtime"
  local default_weak="genesis-standalone-secret-key-at-least-32chars"

  local jwt_secret
  jwt_secret="$(read_env_value "$api_env" "JWT_SECRET")"
  if [ -z "$jwt_secret" ] || [ "$jwt_secret" = "$default_weak" ] || [ "${#jwt_secret}" -lt 32 ]; then
    echo "❌ 生产环境强校验失败：$api_env 中的 JWT_SECRET 缺失、过短（<32 字节）或为默认弱密钥"
    echo "💡 请先生成并写入强随机密钥后再发版："
    echo "   JWT_SECRET=\$(openssl rand -hex 32)"
    exit 1
  fi

  local supabase_jwt_secret
  supabase_jwt_secret="$(read_env_value "$api_env" "SUPABASE_JWT_SECRET")"

  local content="JWT_SECRET=${jwt_secret}"$'\n'
  if [ -n "$supabase_jwt_secret" ] && [[ "$supabase_jwt_secret" != *placeholder* ]] && [ "${#supabase_jwt_secret}" -ge 16 ]; then
    content="${content}SUPABASE_JWT_SECRET=${supabase_jwt_secret}"$'\n'
  fi

  # 仅在文件缺失或内容变化时原子更新，确保最小权限（不透传 LLM/DB 等后端密钥）
  local existing=""
  if [ -r "$web_runtime_env" ]; then
    existing="$(cat "$web_runtime_env" 2>/dev/null || true)"
  elif [ -n "$SUDO" ] && $SUDO test -f "$web_runtime_env"; then
    existing="$($SUDO cat "$web_runtime_env" 2>/dev/null || true)"
  fi

  if [ "${existing}"$'\n' != "$content" ] && [ "$existing" != "$content" ]; then
    local tmp_file="${web_runtime_env}.tmp.$$"
    umask 077
    $SUDO install -m 600 /dev/null "$tmp_file"
    printf '%s' "$content" | $SUDO tee "$tmp_file" >/dev/null
    $SUDO chmod 600 "$tmp_file"
    $SUDO mv -f "$tmp_file" "$web_runtime_env"
    echo "🔑 已从 api/.env 最小权限同步 JWT_SECRET 到 web/.env.runtime"
  fi
}

resolve_env_config() {
  if [ ! -d "$APP_DIR" ]; then
    echo "❌ 代码目录不存在: $APP_DIR"
    exit 1
  fi
  local api_env="$APP_DIR/api/.env"
  local root_env="$APP_DIR/.env"
  local has_api_env=0
  if [ -s "$api_env" ] || { [ -n "$SUDO" ] && $SUDO test -s "$api_env"; }; then
    has_api_env=1
  fi
  if [ "$has_api_env" -ne 1 ]; then
    echo "❌ 缺失或空的后端环境变量文件：$api_env"
    if [ -s "$BACKUP_DIR/api.env.bak" ]; then
      echo "💡 检测到备份，请核验后恢复："
      echo "   sudo cp '$BACKUP_DIR/api.env.bak' '$api_env' && sudo chmod 600 '$api_env'"
    fi
    exit 1
  fi

  sync_web_runtime_env

  local raw_port=""
  if [ -f "$root_env" ]; then
    raw_port="$(grep -E '^[[:space:]]*GENESIS_PORT=' "$root_env" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r"' | xargs || true)"
  elif [ -n "$SUDO" ] && $SUDO test -f "$root_env"; then
    raw_port="$($SUDO grep -E '^[[:space:]]*GENESIS_PORT=' "$root_env" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r"' | xargs || true)"
  fi

  APP_PORT="${raw_port:-8888}"
  echo "🔐 环境校验通过：APP_DIR=$APP_DIR, PORT=$APP_PORT, BASE_PATH=$APP_BASE_PATH"
}

prune_files_keep() {
  local glob_pattern="$1"
  local keep="$2"
  local count=0 file
  # shellcheck disable=SC2086
  while IFS= read -r file; do
    [ -z "$file" ] && continue
    count=$((count + 1))
    if [ "$count" -gt "$keep" ]; then
      rm -f "$file"
    fi
  done < <(ls -1t $glob_pattern 2>/dev/null || true)
}

backup_runtime_data() {
  mkdir -p "$BACKUP_DIR"
  if [ -f "$APP_DIR/ops/backup-sqlite.sh" ]; then
    bash "$APP_DIR/ops/backup-sqlite.sh" --mode deploy --app-dir "$APP_DIR" --backup-dir "$BACKUP_DIR"
    return 0
  fi

  # 内联热备兜底（首次引入 ops/ 目录前兼容）
  local ts dest_db tmp_host container_tmp summary
  ts="$(date +%Y%m%d-%H%M%S)"
  dest_db="$BACKUP_DIR/genesis-db-${ts}.sqlite"
  tmp_host="${dest_db}.tmp.$$"

  if [ "$(run_docker inspect -f '{{.State.Running}}' "$API_CONTAINER" 2>/dev/null || echo false)" = "true" ]; then
    container_tmp="/tmp/genesis-backup-${ts}-$$.sqlite"
    summary="$(run_docker exec -i "$API_CONTAINER" python3 - "/data/genesis.db" "$container_tmp" <<'PY'
import os, sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
if not os.path.exists(src) or os.path.getsize(src) <= 0:
    print("NO_DB")
    sys.exit(0)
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
        raise RuntimeError(f"quick_check={status}")
    print(f"OK size={os.path.getsize(dst)}B")
finally:
    chk.close()
PY
)"
    if [ -z "$summary" ]; then
      echo "❌ 内联 SQLite 热备脚本无输出，已中止"
      return 1
    fi
    if [ "$summary" != "NO_DB" ]; then
      run_docker cp "${API_CONTAINER}:${container_tmp}" "$tmp_host"
      run_docker exec "$API_CONTAINER" rm -f "$container_tmp" >/dev/null 2>&1 || true
      if [ -n "$SUDO" ]; then
        $SUDO chown "$(id -u):$(id -g)" "$tmp_host" 2>/dev/null || true
      fi
      chmod 600 "$tmp_host"
      mv -f "$tmp_host" "$dest_db"
      prune_files_keep "$BACKUP_DIR/genesis-db-*.sqlite" 20
      echo "💾 已完成 SQLite 在线热备 (inline): ${dest_db} (${summary}, quick_check=ok)"
    fi
  else
    echo "⚠️ $API_CONTAINER 未运行，跳过内联 SQLite 热备"
  fi

  if [ -n "$SUDO" ] && $SUDO test -s "$APP_DIR/api/.env"; then
    $SUDO cp "$APP_DIR/api/.env" "$BACKUP_DIR/api.env.bak.tmp"
    $SUDO chown "$(id -u):$(id -g)" "$BACKUP_DIR/api.env.bak.tmp" 2>/dev/null || true
    chmod 600 "$BACKUP_DIR/api.env.bak.tmp"
    mv -f "$BACKUP_DIR/api.env.bak.tmp" "$BACKUP_DIR/api.env.bak"
  elif [ -s "$APP_DIR/api/.env" ]; then
    cp "$APP_DIR/api/.env" "$BACKUP_DIR/api.env.bak.tmp"
    chmod 600 "$BACKUP_DIR/api.env.bak.tmp"
    mv -f "$BACKUP_DIR/api.env.bak.tmp" "$BACKUP_DIR/api.env.bak"
  fi
}

fetch_git_with_fallback() {
  local current_origin
  current_origin="$(run_git remote get-url origin 2>/dev/null || true)"
  local urls=(
    "https://github.com/Lyonoo1/Genesis.git"
    "https://ghfast.top/https://github.com/Lyonoo1/Genesis.git"
    "https://gh-proxy.com/https://github.com/Lyonoo1/Genesis.git"
  )
  if [ -n "$current_origin" ]; then
    local seen=0 u
    for u in "${urls[@]}"; do
      if [ "$u" = "$current_origin" ]; then
        seen=1
        break
      fi
    done
    if [ "$seen" -eq 0 ]; then
      urls=("$current_origin" "${urls[@]}")
    fi
  fi

  local u attempt
  for u in "${urls[@]}"; do
    for attempt in 1 2; do
      echo "⬇️ 尝试拉取代码 ($u, 第 ${attempt} 次)..."
      if timeout 45 bash -c '
        if [ -w "$1" ] && [ -w "$1/.git" ]; then
          git -C "$1" fetch --prune "$2" "+refs/heads/main:refs/remotes/origin/main"
        elif [ -n "$3" ]; then
          "$3" git -c "safe.directory=$1" -C "$1" fetch --prune "$2" "+refs/heads/main:refs/remotes/origin/main"
        else
          git -c "safe.directory=$1" -C "$1" fetch --prune "$2" "+refs/heads/main:refs/remotes/origin/main"
        fi
      ' _ "$APP_DIR" "$u" "$SUDO"; then
        echo "✅ 代码拉取成功 ($u)"
        return 0
      fi
      echo "⚠️ 拉取失败 ($u, 第 ${attempt} 次)"
      sleep 2
    done
  done

  echo "❌ 所有 Git 源均拉取失败！"
  return 1
}

snapshot_running_images() {
  local short_sha="$1"
  local api_img_id web_img_id
  api_img_id="$(run_docker inspect -f '{{.Image}}' "$API_CONTAINER" 2>/dev/null || run_docker image inspect -f '{{.Id}}' "${API_IMAGE}:latest" 2>/dev/null || true)"
  web_img_id="$(run_docker inspect -f '{{.Image}}' "$WEB_CONTAINER" 2>/dev/null || run_docker image inspect -f '{{.Id}}' "${WEB_IMAGE}:latest" 2>/dev/null || true)"

  if [ -n "$api_img_id" ]; then
    run_docker tag "$api_img_id" "${API_IMAGE}:rev-${short_sha}"
    echo "🏷️ 已标记回滚快照镜像: ${API_IMAGE}:rev-${short_sha}"
  fi
  if [ -n "$web_img_id" ]; then
    run_docker tag "$web_img_id" "${WEB_IMAGE}:rev-${short_sha}"
    echo "🏷️ 已标记回滚快照镜像: ${WEB_IMAGE}:rev-${short_sha}"
  fi
}

has_snapshot_images() {
  local short_sha="$1"
  run_docker image inspect "${API_IMAGE}:rev-${short_sha}" >/dev/null 2>&1 \
    && run_docker image inspect "${WEB_IMAGE}:rev-${short_sha}" >/dev/null 2>&1
}

restore_snapshot_images() {
  local short_sha="$1"
  run_docker tag "${API_IMAGE}:rev-${short_sha}" "${API_IMAGE}:latest"
  run_docker tag "${WEB_IMAGE}:rev-${short_sha}" "${WEB_IMAGE}:latest"
  echo "⚡ 已将快照镜像 rev-${short_sha} 还原为 :latest"
}

prune_old_image_snapshots() {
  local keep="${1:-$KEEP_IMAGE_SNAPSHOTS}"
  local current_short prev_short=""
  current_short="$(run_git rev-parse --short HEAD 2>/dev/null || true)"
  if [ -s "$BACKUP_DIR/prev-release-commit" ]; then
    local prev_full
    prev_full="$(tr -d ' \r\n' < "$BACKUP_DIR/prev-release-commit")"
    prev_short="$(run_git rev-parse --short "$prev_full" 2>/dev/null || printf '%s' "${prev_full:0:7}")"
  fi

  local repo tag kept
  for repo in "$API_IMAGE" "$WEB_IMAGE"; do
    kept=0
    while IFS= read -r tag; do
      [ -z "$tag" ] && continue
      if [ "$tag" = "rev-${current_short}" ] || { [ -n "$prev_short" ] && [ "$tag" = "rev-${prev_short}" ]; }; then
        kept=$((kept + 1))
        continue
      fi
      if [ "$kept" -lt "$keep" ]; then
        kept=$((kept + 1))
      else
        echo "🧹 清理旧快照镜像: ${repo}:${tag}"
        run_docker rmi "${repo}:${tag}" >/dev/null 2>&1 || true
      fi
    done < <(run_docker images "$repo" --format '{{.CreatedAt}}|{{.Tag}}' | grep '|rev-' | sort -r | cut -d'|' -f2)
  done

  run_docker image prune -f >/dev/null 2>&1 || true
}

get_container_meta() {
  local name="$1"
  run_docker inspect -f '{{.State.Status}} {{.State.Pid}} {{.RestartCount}} {{.State.OOMKilled}}' "$name" 2>/dev/null || echo "missing 0 0 false"
}

probe_http_and_api() {
  local base_local="http://127.0.0.1:${APP_PORT}"
  local html_file="/tmp/genesis-health-html.$$"
  local api_file="/tmp/genesis-health-api.$$"
  local api_code sub_api_code html_code js_path js_code

  # 1. 后端直连探针（/api/health 与 /genesis/api/health）
  api_code="$(curl -sS --max-time 6 -o "$api_file" -w '%{http_code}' "${base_local}/api/health" 2>/dev/null || true)"
  api_code="${api_code:-000}"
  if [ "$api_code" != "200" ] || ! grep -q "genesis-core-api" "$api_file"; then
    rm -f "$html_file" "$api_file"
    echo "API_HEALTH_HTTP=${api_code}"
    return 1
  fi

  sub_api_code="$(curl -sS --max-time 6 -o /dev/null -w '%{http_code}' "${base_local}${APP_BASE_PATH}/api/health" 2>/dev/null || true)"
  sub_api_code="${sub_api_code:-000}"
  if [ "$sub_api_code" != "200" ]; then
    rm -f "$html_file" "$api_file"
    echo "SUBPATH_API_HEALTH_HTTP=${sub_api_code}"
    return 1
  fi

  # 2. 前端首页探针（跟随 307/308 重定向，例如 /genesis -> /genesis/login）
  html_code="$(curl -sSL --max-time 8 -o "$html_file" -w '%{http_code}' "${base_local}${APP_BASE_PATH}" 2>/dev/null || true)"
  html_code="${html_code:-000}"
  if [ "$html_code" != "200" ]; then
    rm -f "$html_file" "$api_file"
    echo "WEB_HTML_HTTP=${html_code}"
    return 1
  fi

  if ! grep -qi '<!doctype html\|<html' "$html_file" || ! grep -q "${APP_BASE_PATH}/_next/static/" "$html_file"; then
    rm -f "$html_file" "$api_file"
    echo "WEB_HTML_MISSING_NEXT_STATIC"
    return 1
  fi

  # 3. 二次校验 Next.js 静态 JS 块是否真返回 200（杜绝 basePath/assetPrefix 404）
  js_path="$(grep -oE "${APP_BASE_PATH}/_next/static/[^\"' )\\]+\.js" "$html_file" | head -n 1 || true)"
  if [ -z "$js_path" ]; then
    rm -f "$html_file" "$api_file"
    echo "NEXT_JS_ASSET_NOT_FOUND"
    return 1
  fi

  js_code="$(curl -sS --max-time 6 -o /dev/null -w '%{http_code}' "${base_local}${js_path}" 2>/dev/null || true)"
  js_code="${js_code:-000}"
  if [ "$js_code" != "200" ]; then
    rm -f "$html_file" "$api_file"
    echo "NEXT_JS_ASSET_HTTP=${js_code} (${js_path})"
    return 1
  fi

  rm -f "$html_file" "$api_file"
  echo "api=200, subpath_api=200, web=200, asset=${js_path}=200"
  return 0
}

health_check() {
  local ready=0 i probe_out
  local api_st api_pid api_rc api_oom
  local web_st web_pid web_rc web_oom
  local ngx_st ngx_pid ngx_rc ngx_oom

  echo "🩺 开始四维健康检查（3 容器状态 + API 探针 + Next.js 静态资源 + 防 crash-loop）..."
  for i in $(seq 1 25); do
    read -r api_st api_pid api_rc api_oom <<< "$(get_container_meta "$API_CONTAINER")"
    read -r web_st web_pid web_rc web_oom <<< "$(get_container_meta "$WEB_CONTAINER")"
    read -r ngx_st ngx_pid ngx_rc ngx_oom <<< "$(get_container_meta "$NGINX_CONTAINER")"

    if [ "$api_st" = "running" ] && [ "$web_st" = "running" ] && [ "$ngx_st" = "running" ]; then
      if probe_out="$(probe_http_and_api)"; then
        echo "✅ 服务就绪 (第 ${i} 次): ${probe_out}"
        ready=1
        break
      else
        echo "⏳ 等待接口就绪... (第 ${i}/25 次, ${probe_out})"
      fi
    else
      echo "⏳ 等待容器启动... (第 ${i}/25 次, api=${api_st}, web=${web_st}, nginx=${ngx_st})"
    fi
    sleep 2
  done

  if [ "$ready" -ne 1 ]; then
    echo "❌ 健康检查失败：50s 内服务未就绪！"
    return 1
  fi

  local s_api_pid="$api_pid" s_api_rc="$api_rc"
  local s_web_pid="$web_pid" s_web_rc="$web_rc"
  local s_ngx_pid="$ngx_pid" s_ngx_rc="$ngx_rc"
  local half=$(( HEALTH_STABLE_SECONDS / 2 ))
  [ "$half" -lt 2 ] && half=2

  echo "🔍 进入 ${HEALTH_STABLE_SECONDS}s 防 crash-loop 稳态观察窗 (api_pid=${s_api_pid}, web_pid=${s_web_pid}, ngx_pid=${s_ngx_pid})..."
  local step
  for step in 1 2; do
    sleep "$half"
    read -r api_st api_pid api_rc api_oom <<< "$(get_container_meta "$API_CONTAINER")"
    read -r web_st web_pid web_rc web_oom <<< "$(get_container_meta "$WEB_CONTAINER")"
    read -r ngx_st ngx_pid ngx_rc ngx_oom <<< "$(get_container_meta "$NGINX_CONTAINER")"

    if [ "$api_st" != "running" ] || [ "$api_pid" != "$s_api_pid" ] || [ "$api_rc" != "$s_api_rc" ] || [ "$api_oom" = "true" ]; then
      echo "❌ 检测到 $API_CONTAINER 异常重启或 OOM！(status=${api_st}, pid=${api_pid}/${s_api_pid}, rc=${api_rc}/${s_api_rc}, oom=${api_oom})"
      return 1
    fi
    if [ "$web_st" != "running" ] || [ "$web_pid" != "$s_web_pid" ] || [ "$web_rc" != "$s_web_rc" ] || [ "$web_oom" = "true" ]; then
      echo "❌ 检测到 $WEB_CONTAINER 异常重启或 OOM！(status=${web_st}, pid=${web_pid}/${s_web_pid}, rc=${web_rc}/${s_web_rc}, oom=${web_oom})"
      return 1
    fi
    if [ "$ngx_st" != "running" ] || [ "$ngx_pid" != "$s_ngx_pid" ] || [ "$ngx_rc" != "$s_ngx_rc" ] || [ "$ngx_oom" = "true" ]; then
      echo "❌ 检测到 $NGINX_CONTAINER 异常重启或 OOM！(status=${ngx_st}, pid=${ngx_pid}/${s_ngx_pid}, rc=${ngx_rc}/${s_ngx_rc}, oom=${ngx_oom})"
      return 1
    fi
  done

  if ! probe_out="$(probe_http_and_api)"; then
    echo "❌ 稳态复检接口失败：${probe_out}"
    return 1
  fi

  local host_nginx_code
  host_nginx_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' -H 'Host: 124.221.147.57' "http://127.0.0.1${APP_BASE_PATH}/api/health" 2>/dev/null || true)"
  host_nginx_code="${host_nginx_code:-000}"
  if [ "$host_nginx_code" = "200" ]; then
    echo "🌐 宿主机 Nginx /genesis 反代抽检通过 (HTTP 200)"
  else
    echo "⚠️ 警告：宿主机 Nginx 本机抽检返回 HTTP ${host_nginx_code}（Docker 127.0.0.1:${APP_PORT} 已通过）"
  fi

  echo "✅ 深度健康检查与稳态观察全部通过！(${probe_out})"
  return 0
}

write_release_log() {
  local line="$1"
  mkdir -p "$BACKUP_DIR"
  echo "$(date '+%F %T') | ${line}" >> "$BACKUP_DIR/release-history.log"
}

detect_changed_services() {
  local from_commit="$1"
  local to_commit="$2"
  if [ "$FORCE_REBUILD" = "1" ] || [ "$from_commit" = "$to_commit" ]; then
    echo "api web"
    return 0
  fi

  local changed_files
  changed_files="$(run_git diff --name-only "$from_commit" "$to_commit" 2>/dev/null || true)"
  if [ -z "$changed_files" ]; then
    # 空 commit（无文件变更）无需重编镜像
    echo ""
    return 0
  fi

  local need_api=0 need_web=0
  if printf '%s\n' "$changed_files" | grep -qE '^(api/|docker-compose\.prod\.yml)'; then
    need_api=1
  fi
  if printf '%s\n' "$changed_files" | grep -qE '^(web/|docker-compose\.prod\.yml)'; then
    need_web=1
  fi

  local services=()
  [ "$need_api" -eq 1 ] && services+=(api)
  [ "$need_web" -eq 1 ] && services+=(web)
  printf '%s' "${services[*]:-}"
}

cmd_status() {
  require_cmd git curl
  resolve_env_config
  echo "=== CURRENT HEAD ==="
  run_git log -n 1 --oneline
  echo "=== PREV RELEASE RECORD ==="
  cat "$BACKUP_DIR/prev-release-commit" 2>/dev/null || echo "(none)"
  echo "=== DOCKER CONTAINERS ==="
  run_docker ps -a --filter "name=genesis-" --format "table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}"
  echo "=== IMAGE SNAPSHOTS ==="
  run_docker images --format "table {{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}" | grep -E '^(REPOSITORY|genesis-(api|web))' || echo "(none)"
  echo "=== SQLITE STATUS (genesis-data) ==="
  if [ "$(run_docker inspect -f '{{.State.Running}}' "$API_CONTAINER" 2>/dev/null || echo false)" = "true" ]; then
    run_docker exec -i "$API_CONTAINER" python3 - <<'PY' || true
import os, sqlite3
db_path = "/data/genesis.db"
if not os.path.exists(db_path):
    print("- genesis.db: (not present)")
else:
    size = os.path.getsize(db_path)
    wal = os.path.getsize(db_path + "-wal") if os.path.exists(db_path + "-wal") else 0
    shm = os.path.getsize(db_path + "-shm") if os.path.exists(db_path + "-shm") else 0
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
    try:
        tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()]
        counts = []
        for t in ("projects", "sessions", "messages", "skills", "mcp_servers", "permission_rules"):
            if t in tables:
                try:
                    c = conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
                    counts.append(f"{t}={c}")
                except Exception:
                    counts.append(f"{t}=?")
        print(f"- genesis.db: size={size}B, wal={wal}B, shm={shm}B | tables={len(tables)} | " + ", ".join(counts))
    finally:
        conn.close()
PY
  else
    echo "- genesis-api container not running"
  fi
  echo "=== RECENT SQLITE DEPLOY BACKUPS ==="
  local recent_list
  recent_list="$(ls -1t "$BACKUP_DIR"/genesis-db-*.sqlite 2>/dev/null || true)"
  if [ -n "$recent_list" ]; then printf '%s\n' "$recent_list" | head -n 6; else echo "(none)"; fi
  echo "=== RECENT SQLITE DAILY BACKUPS ==="
  recent_list="$(ls -1t "$BACKUP_DIR"/daily/genesis-db-*.sqlite 2>/dev/null || true)"
  if [ -n "$recent_list" ]; then printf '%s\n' "$recent_list" | head -n 6; else echo "(none)"; fi
  echo "=== RELEASE HISTORY (LAST 8) ==="
  tail -n 8 "$BACKUP_DIR/release-history.log" 2>/dev/null || echo "(none)"
}

cmd_health() {
  require_cmd curl
  resolve_env_config
  health_check
}

cmd_rollback() {
  require_cmd git curl flock
  acquire_lock
  check_disk_space
  resolve_env_config
  mkdir -p "$BACKUP_DIR"

  local target="$TARGET_ARG"
  if [ -z "$target" ]; then
    if [ -s "$BACKUP_DIR/prev-release-commit" ]; then
      target="$(tr -d ' \r\n' < "$BACKUP_DIR/prev-release-commit")"
    else
      echo "❌ 未指定目标 commit，且未找到 $BACKUP_DIR/prev-release-commit！"
      echo "最近提交供参考："
      run_git log -n 8 --oneline
      exit 1
    fi
  fi

  if ! [[ "$target" =~ ^[a-fA-F0-9]{4,40}$ ]]; then
    echo "❌ 非法的回滚 commit 格式：$target"
    exit 1
  fi

  if ! run_git cat-file -e "${target}^{commit}" 2>/dev/null; then
    echo "ℹ️ 服务器本地仓库缺少 commit $target，尝试多源拉取..."
    fetch_git_with_fallback
  fi

  local target_full target_short curr_commit curr_short
  target_full="$(run_git rev-parse "${target}^{commit}")"
  target_short="$(run_git rev-parse --short "$target_full")"
  curr_commit="$(run_git rev-parse HEAD)"
  curr_short="$(run_git rev-parse --short HEAD)"

  echo "⏪ 准备手动回滚：$curr_short -> $target_short ($target_full)"

  # 1. 回滚前先热备 SQLite + 快照当前镜像（防止回滚本身失败无法恢复）
  backup_runtime_data
  snapshot_running_images "$curr_short"

  local rb_git_reset=0
  local rb_containers_touched=0

  rollback_abort_restore() {
    echo "🚨 回滚过程发生异常，正在自动恢复回滚前服务状态 ($curr_short)..."
    if [ "$rb_git_reset" -eq 1 ]; then
      run_git reset --hard "$curr_commit" || true
    fi
    if [ "$rb_containers_touched" -eq 1 ]; then
      if has_snapshot_images "$curr_short"; then
        restore_snapshot_images "$curr_short" || true
        run_compose up -d --no-build --remove-orphans || true
      else
        run_compose up --build -d --remove-orphans || true
      fi
      if health_check; then
        echo "🛡️ 已安全恢复原线上服务 ($curr_short)，业务未中断。"
      else
        echo "🆘 严重告警：回滚中止后恢复原服务健康检查未通过，请立即检查容器日志！"
        run_compose logs --tail=60 || true
      fi
    fi
  }

  if ! run_git reset --hard "$target_full"; then
    rollback_abort_restore
    exit 1
  fi
  rb_git_reset=1

  local hit_cache=0
  if [ "$FORCE_REBUILD" != "1" ] && has_snapshot_images "$target_short"; then
    hit_cache=1
    echo "⚡ 命中历史 Docker 镜像快照 rev-${target_short}，免重编秒级切换！"
    restore_snapshot_images "$target_short"
  else
    echo "🔨 未命中 rev-${target_short} 镜像缓存，先预构建旧版镜像（当前容器不中断）..."
    if ! run_compose build; then
      rollback_abort_restore
      exit 1
    fi
    snapshot_running_images "$target_short" || true
  fi

  rb_containers_touched=1
  echo "🚀 切换 Docker 容器至 $target_short..."
  if ! run_compose up -d --no-build --remove-orphans; then
    rollback_abort_restore
    exit 1
  fi

  # 重载容器内 Nginx（兼容 nginx.conf 回退）
  run_docker exec "$NGINX_CONTAINER" nginx -s reload >/dev/null 2>&1 || run_compose restart nginx || true

  if ! health_check; then
    echo "📋 回滚后健康检查失败，输出最近 60 行容器日志："
    run_compose logs --tail=60 || true
    rollback_abort_restore
    exit 1
  fi

  write_release_log "ROLLBACK | $curr_short -> $target_short | source=$TRIGGER_SOURCE | cache=$hit_cache"
  run_docker ps --filter "name=genesis-" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  echo "✅ 手动回滚成功！当前线上版本: $(run_git log -n 1 --oneline)"
  echo "💡 提醒：如需同步撤销 GitHub 远端坏提交，请在本地/手机端执行 git revert（严禁 git push --force）。"
}

cmd_deploy() {
  require_cmd git curl flock
  acquire_lock
  check_disk_space
  check_swap_guard
  resolve_env_config
  mkdir -p "$BACKUP_DIR"

  local prev_commit prev_short
  prev_commit="$(run_git rev-parse HEAD)"
  prev_short="$(run_git rev-parse --short HEAD)"
  echo "📌 当前线上版本: $prev_short ($prev_commit)"

  # 1. 同步代码（优先增量 Git Bundle，否则本地已存在/多源 fallback）
  if [ -n "$GIT_BUNDLE" ] && [ -f "$GIT_BUNDLE" ]; then
    echo "📦 从推送的 Git Bundle 导入提交..."
    if ! run_git fetch "$GIT_BUNDLE" "+HEAD:refs/remotes/origin/main"; then
      echo "⚠️ Git Bundle 导入失败，降级尝试多源拉取..."
      fetch_git_with_fallback
    fi
  elif [ -n "$TARGET_SHA" ] && run_git cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
    echo "⚡ 目标提交 $TARGET_SHA 已存在于服务器仓库，跳过远端 fetch"
  else
    fetch_git_with_fallback
  fi

  local target_ref="${TARGET_SHA:-refs/remotes/origin/main}"
  local new_commit new_short
  new_commit="$(run_git rev-parse "${target_ref}^{commit}")"
  new_short="$(run_git rev-parse --short "$new_commit")"

  if [ "$SKIP_IF_SAME_HEAD" = "1" ] && [ "$prev_commit" = "$new_commit" ]; then
    echo "ℹ️ 线上已是目标版本 $new_short，跳过重复自动部署（避免与电脑端直推重复构建重启）"
    exit 0
  fi

  # 2. 部署前先热备 SQLite + 标记当前运行中镜像快照（用于失败秒级回滚）
  backup_runtime_data
  snapshot_running_images "$prev_short"

  local build_services
  build_services="$(detect_changed_services "$prev_commit" "$new_commit")"
  local containers_switched=0

  auto_rollback() {
    echo "🚨 触发自动回滚：$prev_short ($prev_commit) ..."
    run_git reset --hard "$prev_commit" || true

    if has_snapshot_images "$prev_short"; then
      restore_snapshot_images "$prev_short" || true
    fi

    if [ "$containers_switched" -eq 1 ]; then
      run_compose up -d --no-build --remove-orphans || true
      run_docker exec "$NGINX_CONTAINER" nginx -s reload >/dev/null 2>&1 || run_compose restart nginx || true
      if health_check; then
        echo "⏪ 自动回滚完成且健康检查通过：$(run_git log -n 1 --oneline)"
      else
        echo "🆘 严重告警：自动回滚后健康检查仍未通过！请立即 SSH/OrcaTerm 排查！"
        run_compose logs --tail=60 || true
      fi
    else
      echo "⏪ 构建阶段失败已安全还原代码（线上旧容器全程零中断）：$(run_git log -n 1 --oneline)"
    fi

    write_release_log "AUTO-ROLLBACK | -> $prev_short | source=$TRIGGER_SOURCE"
  }

  # 3. 切换代码
  if ! run_git reset --hard "$new_commit"; then
    auto_rollback
    exit 1
  fi
  echo "📦 准备部署版本: $(run_git log -n 1 --oneline)"

  # 4. 零停机预构建（旧容器继续对外提供服务！绝不在 build 前执行 down）
  if [ -n "$build_services" ]; then
    echo "🔨 零停机预构建变更镜像: ${build_services}（旧容器持续服务中）..."
    # shellcheck disable=SC2086
    if ! run_compose build $build_services; then
      echo "❌ Docker 镜像构建失败！"
      auto_rollback
      exit 1
    fi
  else
    echo "⚡ 未检测到 api/ 或 web/ 源码变更，跳过镜像重编（仅同步配置并校验容器）"
  fi

  # 为新镜像打上 rev-<new_short> 标签，供未来秒级回滚复用
  run_docker tag "${API_IMAGE}:latest" "${API_IMAGE}:rev-${new_short}" 2>/dev/null || true
  run_docker tag "${WEB_IMAGE}:latest" "${WEB_IMAGE}:rev-${new_short}" 2>/dev/null || true

  # 5. 短切换拉起新容器（~2-3s 切换窗口，无 build 停机）
  echo "🚀 原子切换容器至新版本 ($new_short)..."
  containers_switched=1
  if ! run_compose up -d --no-build --remove-orphans; then
    auto_rollback
    exit 1
  fi

  # 无论 nginx.conf 是否变动，容器重建后强制重载 nginx 刷新 Docker 内网 upstream DNS 缓存（防 502）
  echo "🔄 热重载 $NGINX_CONTAINER 刷新 upstream DNS 缓存..."
  if run_docker exec "$NGINX_CONTAINER" nginx -t >/dev/null 2>&1; then
    run_docker exec "$NGINX_CONTAINER" nginx -s reload >/dev/null 2>&1 || run_compose restart nginx
  else
    run_compose restart nginx
  fi

  # 6. 四维深度健康检查 + 防 crash-loop 稳态观察
  if ! health_check; then
    echo "📋 最近 60 行容器日志："
    run_compose logs --tail=60 || true
    auto_rollback
    exit 1
  fi

  # 7. 部署成功留痕（仅当 commit 确实推进时更新 prev-release-commit）
  if [ "$prev_commit" != "$new_commit" ]; then
    printf '%s\n' "$prev_commit" > "$BACKUP_DIR/prev-release-commit.tmp"
    mv -f "$BACKUP_DIR/prev-release-commit.tmp" "$BACKUP_DIR/prev-release-commit"
    echo "📝 已记录上一稳定版本: $prev_short ($prev_commit) -> $BACKUP_DIR/prev-release-commit"
  else
    echo "ℹ️ 重复部署同一 commit ($new_short)，保留原有 prev-release-commit 不覆盖"
  fi

  write_release_log "DEPLOY | $prev_short -> $new_short | source=$TRIGGER_SOURCE | built=${build_services:-none}"
  prune_old_image_snapshots "$KEEP_IMAGE_SNAPSHOTS"
  run_docker ps --filter "name=genesis-" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  echo "🎉 部署成功！当前线上版本: $(run_git log -n 1 --oneline)"
}

case "$ACTION" in
  deploy)
    cmd_deploy
    ;;
  rollback)
    cmd_rollback
    ;;
  status)
    cmd_status
    ;;
  health)
    cmd_health
    ;;
  *)
    echo "❌ 不支持的动作: $ACTION（允许：deploy | rollback | status | health）"
    exit 1
    ;;
esac
