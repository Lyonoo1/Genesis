# Genesis 自动化上线与回滚体系指南（电脑 & 手机统一）

本文档记录 Genesis 生产环境（腾讯云 Lighthouse）统一自动化发布与回滚体系的架构、一次性初始化步骤与日常运维手册。

## 1. 架构总览

| 组件 | 位置 | 职责 |
| :--- | :--- | :--- |
| **统一发版入口** | `ops/release.sh`（`make deploy` / `make deploy-push` / `make rollback`） | 自动选路 `ssh` / `webhook` / `webhook-push` / `actions` / `standalone`，电脑端强制跑 Web + Desktop 双端构建门禁、增量 `git bundle` 传输、公网验收、验收通过后再推 `origin/main` |
| **服务器端执行引擎** | `ops/deploy-server.sh` | `flock` 并发锁、磁盘/Swap 预检、SQLite 在线热备、Docker 镜像快照打标、按 diff 智能零停机预构建（先 `build` 后 `up -d --no-build`）、四维健康检查 + 8s 防 crash-loop、失败自动回滚 |
| **SQLite 在线热备** | `ops/backup-sqlite.sh` + `ops/install-backup-cron.sh` | 在容器运行中执行 `VACUUM INTO` + `PRAGMA quick_check(1)` 验真，发版留 20 份，每日 03:45 定时热备留 14 天 |
| **独立 Webhook 服务** | `ops/webhook-server.mjs` + `ops/setup-webhook.sh` | 独立 PM2 进程 `genesis-webhook`（`127.0.0.1:3110`，路径 `/genesis-deploy-hook`），HMAC-SHA256 验签 + ±120s 防重放 + 串行合并队列 |
| **GitHub Actions** | `.github/workflows/deploy.yml` | 同构 CI/CD 兜底通道，支持 `push main` 自动部署与 `workflow_dispatch` 手动部署/回滚 |
| **Agent Skills** | `.agents/skills/genesis-deploy` & `genesis-rollback`（同步于外层 workspace `.agents/skills/`） | Antigravity 技能规范，触发「上线 / 发版 / 回滚」时自动执行标准 SOP |

## 2. 生产环境档案

- **公网地址**：`https://petpalapp.cn/genesis`
- **服务器**：`ubuntu@124.221.147.57`（同机运行 `yqhp` 与 `yqhp-webhook`，互不干扰）
- **代码目录**：`/opt/genesis`
- **容器编排**：`docker-compose.prod.yml`（`genesis-api` `:8000`、`genesis-web` `:3000`、`genesis-nginx` `8888:80`）
- **数据卷**：`genesis-data`（`/data/genesis.db`）、`genesis-sandboxes`
- **备份与留痕**：`/home/ubuntu/genesis-backups`

## 3. 一次性服务器端初始化（开启手机端 Webhook + 每日热备 Cron）

首次将 `ops/` 代码上线到 `/opt/genesis` 后，在电脑端执行一次初始化脚本：

```bash
cd /Users/lyon/Desktop/agentProject/Genesis
ssh ubuntu@124.221.147.57 "bash -s" < ops/setup-webhook.sh
```

脚本会自动幂等完成：
1. 生成 `~/genesis-webhook/.env`（权限 `0600`，自动生成 64 位随机 `WEBHOOK_SECRET`）。
2. 启动独立 PM2 进程 `genesis-webhook`（`127.0.0.1:3110`）并 `pm2 save`。
3. 自动备份并安全注入宿主机 `/etc/nginx/sites-available/petpal` 的 `location ^~ /genesis-deploy-hook` 反代，经 `nginx -t` 通过后热重载。
4. 安装每日 03:45 的 SQLite 在线热备 Cron（错开 YQHP 的 03:30）。

随后在 GitHub 仓库 `Lyonoo1/Genesis` → **Settings → Webhooks → Add webhook** 填写：
- **Payload URL**：`http://124.221.147.57/genesis-deploy-hook`
- **Content type**：`application/json`
- **Secret**：与服务器 `~/genesis-webhook/.env` 中 `WEBHOOK_SECRET` 一致
- **Events**：`Just the push event`

如需开启 GitHub Actions 备用通道，在仓库 **Settings → Secrets and variables → Actions** 配置：
- `SERVER_HOST`：`124.221.147.57`
- `SERVER_USER`：`ubuntu`
- `SERVER_SSH_KEY`：部署私钥内容
- `SERVER_PORT`：`22`（可选）

## 4. 日常命令速查

```bash
cd /Users/lyon/Desktop/agentProject/Genesis

# 标准上线（本地双端构建校验 + 增量推送 + 零停机上线 + 公网验收 + 推 origin/main）
make deploy-push

# HEAD 已与 origin/main 同步时直接上线
make deploy

# 附带后端全量单测再上线
bash ops/release.sh deploy --push --with-tests

# 强制全量重编 api + web 镜像
bash ops/release.sh deploy --push --force-rebuild

# 一键回滚到上一稳定版本（命中 rev-<sha> 镜像缓存免重编秒切）
make rollback

# 回滚到指定提交
make rollback SHA=<commit_sha>

# 查看线上版本、容器、镜像快照、SQLite 行数与发版记录
make prod-status

# 四维深度健康检查
make prod-health
```
