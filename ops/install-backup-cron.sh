#!/usr/bin/env bash
set -euo pipefail

# 幂等安装/更新 Genesis 每日凌晨 03:45 的 SQLite 在线热备 Cron 任务（保留 14 天，错开 YQHP 的 03:30）
# 用法：
#   bash ops/install-backup-cron.sh [--app-dir <dir>] [--backup-dir <dir>] [--dry-run]

APP_DIR="${APP_DIR:-/opt/genesis}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/genesis-backups}"
DRY_RUN=0
CRON_MARKER="# genesis-sqlite-daily-backup"

while [ "$#" -gt 0 ]; do
  case "$1" in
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
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      sed -n '3,6p' "$0"
      exit 0
      ;;
    *)
      echo "❌ 未知参数: $1"
      exit 2
      ;;
  esac
done

BACKUP_SCRIPT="$APP_DIR/ops/backup-sqlite.sh"
if [ ! -f "$BACKUP_SCRIPT" ]; then
  echo "❌ 未找到热备脚本: $BACKUP_SCRIPT"
  exit 1
fi

mkdir -p "$BACKUP_DIR/daily"
CRON_LINE="45 3 * * * APP_DIR=\"${APP_DIR}\" /bin/bash \"${BACKUP_SCRIPT}\" --mode daily --app-dir \"${APP_DIR}\" --backup-dir \"${BACKUP_DIR}\" >> \"${BACKUP_DIR}/daily-backup.log\" 2>&1 ${CRON_MARKER}"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "🧪 Dry-run Cron 条目："
  echo "$CRON_LINE"
  exit 0
fi

if ! command -v crontab >/dev/null 2>&1; then
  echo "❌ 当前环境缺少 crontab 命令"
  exit 1
fi

EXISTING="$(crontab -l 2>/dev/null || true)"
FILTERED="$(printf '%s\n' "$EXISTING" | grep -vF "$CRON_MARKER" || true)"

{
  if [ -n "$FILTERED" ]; then
    printf '%s\n' "$FILTERED"
  fi
  printf '%s\n' "$CRON_LINE"
} | crontab -

echo "✅ 已安装/更新每日 03:45 Genesis SQLite 在线热备 Cron："
crontab -l | grep -F "$CRON_MARKER"
