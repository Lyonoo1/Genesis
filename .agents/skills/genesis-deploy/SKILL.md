---
name: genesis-deploy
description: >-
  Use when the user asks to deploy, release, publish, sync to production, or push Genesis to Tencent Cloud
  (including Chinese triggers: 「上线」「发版」「部署」「同步到线上」「更新服务器」「push 上线」「线上状态」「健康检查」),
  or asks how Genesis production deployment works.
---

# Genesis 统一上线发版 SOP（电脑 & 手机共用同一引擎）

Genesis 电脑端与手机端统一使用同一套发布体系：**统一入口 `Genesis/ops/release.sh`（`make deploy` / `make deploy-push`）+ 唯一服务器端执行引擎 `Genesis/ops/deploy-server.sh` + 同构 GitHub Actions 工作流 `Genesis/.github/workflows/deploy.yml`**。

当用户要求上线/部署/发版时，**严禁手写老旧的 `docker compose down && docker compose up --build -d` 拼接命令**（先 `down` 再 `build` 会在 3.6G 机型上造成数分钟全站 502 停机窗口，且丢失镜像快照回滚能力），一律按本 SOP 调用统一脚本完成。

---

## 一、线上环境档案（事实基准，勿随意修改）

- **线上访问地址**：`https://petpalapp.cn/genesis`（子路径 `/genesis`，宿主机 `/etc/nginx/sites-available/petpal` 反代 `^~ /genesis` → `http://127.0.0.1:8888`）
- **免密 SSH 连接**：`ssh -o BatchMode=yes -o ConnectTimeout=6 ubuntu@124.221.147.57`（`ubuntu` 拥有免密 `sudo`）
- **服务器代码目录与容器编排**：`/opt/genesis`；`docker-compose.prod.yml`（3 容器：`genesis-api` `:8000`、`genesis-web` `:3000`、`genesis-nginx` `8888:80`）
- **自动部署 Webhook**：`http://124.221.147.57/genesis-deploy-hook`（独立 PM2 进程 `genesis-webhook` 监听 `127.0.0.1:3111`，HMAC-SHA256 验签，配置在 `~/genesis-webhook/.env`，与同机 `yqhp-webhook` `:3109`、`PetPal` `:3110` 物理隔离）
- **真实数据与环境变量**：
  - Docker 命名卷 `genesis-data`（宿主机 `/var/lib/docker/volumes/genesis-data/_data/genesis.db`）与 `genesis-sandboxes`
  - 环境变量：`/opt/genesis/.env`（`GENESIS_PORT=8888`）、`/opt/genesis/api/.env`（生产密钥/Supabase/LLM Keys）
- **统一备份与留痕目录**：`/home/ubuntu/genesis-backups`（发版 `VACUUM INTO` 热备 `genesis-db-*.sqlite` 留 20 份；每日 03:45 定时热备 `daily/` 留 14 天；`api.env.bak`、`root.env.bak`、`prev-release-commit`、`release-history.log`）
- **回滚镜像快照**：每次上线自动打标 `genesis-api:rev-<sha>` 与 `genesis-web:rev-<sha>`（保留最近 5 个稳定版本，回滚命中时免重编秒切）
- **统一文档与脚本**：`Genesis/docs/deploy-guide.md`、`Genesis/ops/release.sh`、`Genesis/ops/deploy-server.sh`、`Genesis/ops/backup-sqlite.sh`、`Genesis/ops/install-backup-cron.sh`、`Genesis/ops/webhook-server.mjs`、`Genesis/ops/setup-webhook.sh`、`Genesis/.github/workflows/deploy.yml`

---

## 二、上线前本地检查（Agent 自动执行）

在触发发版前，必须在 `/Users/lyon/Desktop/agentProject/Genesis` 完成以下检查：

1. **检查改动范围与远端同步**：运行 `git fetch origin && git status -sb && git diff --stat`
   - **严禁提交** `api/.env`、本地 `.db`、`.pytest_cache` 或临时调试文件。
   - 若远端领先，先 `git pull --ff-only origin main` 并审查新提交。
2. **排查双端兼容性与子路径红线**（对齐根目录 `AGENTS.md`）：
   - 前端禁止在 `web/app/api/` 新增依赖 Node runtime 的 Next.js 动态 API Route（会破坏桌面端 `DESKTOP_BUILD=true` 静态导出）。
   - 前端路由/静态资源/请求禁止写死根路径，须兼容 `NEXT_PUBLIC_BASE_PATH=/genesis`（Web）与 `""`（Desktop）。
   - 后端 SQL/迁移变更须同时兼容 SQLite 与 PostgreSQL，避免破坏线上 `genesis.db`。
   - 若 `api/pyproject.toml` 新增含 C 扩展或动态加载的 Python 依赖，同步检查 `genesis-desktop/pyinstaller.spec` 的 `hiddenimports`。
3. **提交业务改动**（如有未提交改动，先确认范围再提交）：
   ```bash
   git add <业务文件> && git commit -m "简明提交说明"
   ```

---

## 三、统一一键发版（Agent 直接执行）

在 `/Users/lyon/Desktop/agentProject/Genesis` 执行：

```bash
# 本地双端构建校验 + 零停机上线 + 四维健康检查 + 公网验收 + 验收后推 origin/main（最常用）
make deploy-push
```

若 `HEAD` 已与 `origin/main` 对齐，直接执行：
```bash
make deploy
```

如需同时运行后端全量 pytest 或强制重编全部容器镜像：
```bash
bash ops/release.sh deploy --push --with-tests
bash ops/release.sh deploy --push --force-rebuild
```

### `ops/release.sh` 自动完成的全部动作
1. **自动选路**：
   - **电脑端（SSH 可达）**：本地强制跑后端语法检查 + Web 构建（`cd web && pnpm build`）+ 桌面端静态导出（`cd web && npx cross-env DESKTOP_BUILD=true pnpm build`）→ 生成最小增量 `git bundle` 传到腾讯云 → SSH 管道执行最新 `ops/deploy-server.sh deploy` → 公网 `https://petpalapp.cn/genesis` 验收 → 再延迟推送 `origin/main`（杜绝与 Webhook 并发抢锁，`flock` 与 `SKIP_IF_SAME_HEAD=1` 双重防重复构建）。
   - **手机端（无 SSH）**：推代码到 `origin/main` 后由 `genesis-webhook` 自动触发腾讯云执行 `ops/deploy-server.sh deploy`；如配置了 `GENESIS_WEBHOOK_SECRET` 还可走签名 Webhook 同步拉取执行日志；兜底走 GitHub Actions。
2. **服务器端 `ops/deploy-server.sh` 保障**：
   - `flock` 并发互斥锁 + 磁盘 ≥1500MB / Swap 预检 + `api/.env` 强校验
   - 发版前自动执行 **WAL 安全 `VACUUM INTO` 在线热备**（通过 `docker exec genesis-api` 执行并 `PRAGMA quick_check(1)` 验真，备份至 `~/genesis-backups/`）+ 备份 `api/.env`
   - 发版前给当前运行镜像打标 `rev-<prev_sha>` 用于秒级回滚
   - **零停机预构建**：按 `git diff` 智能只构建改动的 `api` / `web` 服务，**先 `docker compose build`（旧容器持续服务零中断）→ 构建成功才 `up -d --no-build --remove-orphans`**
   - **四维健康检查 + 8s 防 crash-loop 稳态观察**：3 容器运行态 + `/api/health` & `/genesis/api/health` + `/genesis` 页面与 `/genesis/_next/static/*.js` 二次探测 + 无重启/无 OOM 复检 + 宿主机 Nginx 反代抽检；任一阶段失败自动回滚到 `rev-<prev_sha>` 并复检健康

### 备选通道参数（按需使用）
- 强制指定通道：`bash ops/release.sh deploy --mode ssh|webhook|webhook-push|actions|standalone`
- 查看 Webhook 日志：`ssh ubuntu@124.221.147.57 "cat ~/genesis-webhook/last-run.log"`
- SSH 彻底不可达时，降级在腾讯云 OrcaTerm 执行：`bash /opt/genesis/ops/deploy-server.sh deploy`

---

## 四、常用统一运维命令

在 `/Users/lyon/Desktop/agentProject/Genesis` 执行：

- **查看线上版本、容器、镜像快照、SQLite 行数、备份与发版历史**：`make prod-status`
- **随时执行四维深度健康检查**：`make prod-health`
- **实时查看线上容器日志**：`ssh ubuntu@124.221.147.57 "cd /opt/genesis && sudo docker compose -f docker-compose.prod.yml logs -f --tail=80"`
- **一次性初始化/更新服务器 Webhook + 每日 03:45 热备 Cron**：`ssh ubuntu@124.221.147.57 "bash -s" < ops/setup-webhook.sh`
- **线上紧急回滚**（详见 `genesis-rollback` Skill）：`make rollback` 或 `make rollback SHA=<TARGET_SHA>`

---

## 五、严禁踩坑红线

1. **禁止在 `docker compose build` 之前执行 `docker compose down`**：老脚本 `scripts/deploy.sh` 会导致数分钟 502 停机，上线一律走 `ops/release.sh` / `ops/deploy-server.sh`。
2. **禁止动同机其他项目**：该服务器同机运行 `yqhp` 与 `yqhp-webhook`（PM2），严禁 `pm2 restart all` / `pm2 stop all` / `docker system prune -a`（`-a` 会清掉回滚快照镜像！）。
3. **禁止跳过双端校验硬上 Web**：Web 上线前必须确保 `pnpm build` 与 `DESKTOP_BUILD=true pnpm build` 双通（除非明确紧急止血并经用户确认使用 `--skip-local-check`）。
4. **禁止在容器运行中直接覆盖或裸 `cp` `/var/lib/docker/volumes/genesis-data/_data/genesis.db`**：热备一律走 `ops/backup-sqlite.sh`（`VACUUM INTO`）；恢复数据前必须先停 `genesis-api` 并清理 `-wal`/`-shm`。
5. **禁止对 `origin/main` 执行 `git push --force`**：远端撤销一律用 `git revert`。
6. **禁止删除 `genesis-data` / `genesis-sandboxes` 卷**（严禁 `docker compose down -v`）。
