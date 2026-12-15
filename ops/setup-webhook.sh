#!/usr/bin/env bash
set -euo pipefail

# 在腾讯云服务器一次性幂等安装/更新 Genesis Webhook 自动部署服务 + Nginx 路由 + 每日热备 Cron
# 在服务器端执行（或通过 SSH 管道执行）：
#   bash /opt/genesis/ops/setup-webhook.sh

export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.nvm/nvm.sh"
fi

APP_DIR="${APP_DIR:-/opt/genesis}"
WORK_DIR="${WEBHOOK_DIR:-$HOME/genesis-webhook}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/genesis-backups}"
PM2_NAME="${PM2_NAME:-genesis-webhook}"
WEBHOOK_PORT="${WEBHOOK_PORT:-3111}"
WEBHOOK_PREFIX="${WEBHOOK_PREFIX:-/genesis-deploy-hook}"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/petpal}"

mkdir -p "$WORK_DIR" "$BACKUP_DIR"
chmod 700 "$WORK_DIR"

# 1. 准备 .env 与强随机密钥（已存在则保留原密钥）
ENV_FILE="$WORK_DIR/.env"
if [ ! -s "$ENV_FILE" ]; then
  SECRET="$(openssl rand -hex 32 2>/dev/null || node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  cat > "$ENV_FILE" <<EOF
WEBHOOK_HOST=127.0.0.1
WEBHOOK_PORT=${WEBHOOK_PORT}
WEBHOOK_PREFIX=${WEBHOOK_PREFIX}
WEBHOOK_REPO=Lyonoo1/Genesis
WEBHOOK_REF=refs/heads/main
APP_DIR=${APP_DIR}
BACKUP_DIR=${BACKUP_DIR}
WEBHOOK_SECRET=${SECRET}
EOF
  chmod 600 "$ENV_FILE"
  echo "🔐 已生成新的 Webhook 配置文件: $ENV_FILE (0600)"
else
  echo "ℹ️ 保留已有配置文件: $ENV_FILE"
fi

# 2. 同步脚本副本（即使仓库被临时回退到无 ops/ 版本也能继续服务）
cp "$APP_DIR/ops/webhook-server.mjs" "$WORK_DIR/webhook-server.mjs"
cp "$APP_DIR/ops/deploy-server.sh" "$WORK_DIR/deploy-server.sh"
chmod 700 "$WORK_DIR/webhook-server.mjs" "$WORK_DIR/deploy-server.sh"

# 3. 启动或重启独立 PM2 进程（仅操作 genesis-webhook，绝不碰 yqhp / yqhp-webhook）
if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
  pm2 delete "$PM2_NAME" >/dev/null 2>&1 || true
fi
pm2 start "$WORK_DIR/webhook-server.mjs" --name "$PM2_NAME" --cwd "$WORK_DIR" --time
pm2 save

# 4. 幂等注入宿主机 Nginx 路由（带自动备份与 nginx -t 校验回滚）
if [ -f "$NGINX_SITE" ]; then
  if sudo grep -q "location ^~ ${WEBHOOK_PREFIX}" "$NGINX_SITE"; then
    echo "ℹ️ 宿主机 Nginx 已包含 ${WEBHOOK_PREFIX} 路由，跳过修改"
  else
    NGINX_BAK="/root/nginx_backup/petpal-before-genesis-webhook-$(date +%Y%m%d-%H%M%S).bak"
    sudo mkdir -p /root/nginx_backup
    sudo cp "$NGINX_SITE" "$NGINX_BAK"
    sudo python3 - "$NGINX_SITE" "$WEBHOOK_PREFIX" "$WEBHOOK_PORT" <<'PY'
import sys

site_path, prefix, port = sys.argv[1], sys.argv[2], sys.argv[3]
with open(site_path, "r", encoding="utf-8") as f:
    content = f.read()

snippet = f"""
    location ^~ {prefix} {{
        client_max_body_size 2m;
        proxy_pass http://127.0.0.1:{port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }}
"""

anchor = "    location ^~ /genesis {"
if anchor not in content:
    raise SystemExit("❌ 未在 Nginx 配置中找到 /genesis 锚点，请手工配置")

patched = content.replace(anchor, snippet.lstrip("\n") + "\n" + anchor, 1)
with open(site_path, "w", encoding="utf-8") as f:
    f.write(patched)
print(f"✅ 已将 {prefix} -> 127.0.0.1:{port} 注入 {site_path}")
PY
    if sudo nginx -t; then
      sudo nginx -s reload
      echo "✅ 宿主机 Nginx 校验通过并已热重载"
    else
      echo "❌ Nginx 语法校验失败，正在自动还原备份 $NGINX_BAK"
      sudo cp "$NGINX_BAK" "$NGINX_SITE"
      sudo nginx -t
      exit 1
    fi
  fi
fi

# 5. 安装每日 03:45 SQLite 在线热备 Cron
if [ -f "$APP_DIR/ops/install-backup-cron.sh" ]; then
  bash "$APP_DIR/ops/install-backup-cron.sh" --app-dir "$APP_DIR" --backup-dir "$BACKUP_DIR"
fi

# 6. 存活验证
sleep 1
curl -fsS "http://127.0.0.1:${WEBHOOK_PORT}${WEBHOOK_PREFIX}/health"
echo ""
echo "🎉 Genesis Webhook 与每日热备初始化完成！"
echo "👉 下一步：在 GitHub 仓库 Settings → Webhooks 添加："
echo "   Payload URL:  http://124.221.147.57${WEBHOOK_PREFIX}"
echo "   Content type: application/json"
echo "   Secret:       查看服务器 ${ENV_FILE} 中的 WEBHOOK_SECRET"
echo "   Events:       Just the push event"
