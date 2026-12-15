---
name: genesis-rollback
description: >-
  Use when the user asks to rollback, revert, undo a release, restore a previous version, recover from a failed
  Genesis deployment or production outage, or restore SQLite backup data (including Chinese triggers: 「回退」「回滚」
  「撤销上线」「恢复上一个版本」「上线失败」「线上崩了」「发版出问题」「回滚数据」).
---

# Genesis 统一紧急回退 SOP（电脑 & 手机共用同一引擎）

本 Skill 用于 Genesis 线上发版异常时的**秒级止血与安全回滚**，电脑端与手机端统一调用仓库内的 **`ops/release.sh rollback`（`make rollback`）** 与 **`ops/deploy-server.sh rollback`**。

核心原则：**先止血恢复线上，再处理代码仓库；能只回退代码与容器镜像就不回退数据，避免丢失期间用户的新对话与项目数据。**

---

## 一、环境基准（与 `genesis-deploy` 完全一致）

- **线上代码与容器**：`/opt/genesis`；`docker-compose.prod.yml`（`genesis-api`、`genesis-web`、`genesis-nginx` 映射 `8888:80`，同机另有 PM2 的 `yqhp` / `yqhp-webhook`，严禁误操作）
- **线上真实数据卷**：Docker 命名卷 `genesis-data`（`/var/lib/docker/volumes/genesis-data/_data/genesis.db`）与 `genesis-sandboxes`
- **统一备份与留痕目录**：`/home/ubuntu/genesis-backups`（发版热备 `genesis-db-*.sqlite`、每日热备 `daily/`、事故现场 `pre-rollback-sqlite-*/`、`api.env.bak`、`prev-release-commit`、`release-history.log`）
- **历史镜像快照缓存**：`genesis-api:rev-<short_sha>` 与 `genesis-web:rev-<short_sha>`（命中快照时免重编 `docker build`，~10 秒内直接拉起容器验收）

---

## 二、回退决策矩阵（5 秒判定）

| 场景 | 适用症状 | 执行动作 |
| :--- | :--- | :--- |
| **R1：代码与容器镜像回滚（默认首选）** | 接口 500、前端白屏、静态资源 404、容器 crash-loop、业务逻辑 Bug；**`genesis.db` 正常可读** | 在 `Genesis/` 直接执行 `make rollback`（或 `make rollback SHA=<TARGET_SHA>`）。引擎自动先热备 SQLite → 快照当前镜像 → 若命中 `rev-<sha>` 镜像缓存直接免重编秒切 → 启动容器并做四维健康检查；若回滚自身异常自动还原回滚前状态。 |
| **R2：SQLite 数据快照回滚** | 仅当 `genesis.db` 被坏迁移/误操作污染或损坏，必须回退到发版前/每日热备时使用 | **先 `PRAGMA quick_check(1)` 验真目标 `.sqlite` 备份** → 停 `genesis-api` 容器 → 留存含 `-wal`/`-shm` 的事故现场 → 清理旧 `-wal`/`-shm` → 原子覆盖卷内 `genesis.db` → 调用 `ops/deploy-server.sh rollback` 启服验收。 |

---

## 三、查看可回滚版本、镜像快照与备份（只读）

```bash
cd /Users/lyon/Desktop/agentProject/Genesis && make prod-status
```

或查看服务器更多历史提交：
```bash
ssh -o BatchMode=yes -o ConnectTimeout=6 ubuntu@124.221.147.57 "sudo git -c safe.directory=/opt/genesis -C /opt/genesis log -n 10 --oneline"
```

---

## 四、执行统一回退

### 场景 R1：一键回滚代码与镜像（默认首选，电脑 & 手机命令相同）

在 `/Users/lyon/Desktop/agentProject/Genesis` 执行：

```bash
# 回滚到上一稳定版本（自动读取 ~/genesis-backups/prev-release-commit，命中 rev-<sha> 镜像快照免重编秒切）
make rollback

# 或回滚到指定历史 commit
make rollback SHA=<TARGET_SHA>
```

> - 电脑端自动走 SSH 直连执行 `ops/deploy-server.sh rollback`；
> - 手机端配了 `GENESIS_WEBHOOK_SECRET` 时自动走签名 Webhook (`/genesis-deploy-hook/action`) 一键回滚并拉回日志；
> - 手机端无密钥时，直接 `git revert --no-edit HEAD && git push origin main`，GitHub Webhook 自动把线上回滚到稳定代码；
> - SSH 与 Webhook 均不可达时，在腾讯云 **OrcaTerm** 执行：`bash /opt/genesis/ops/deploy-server.sh rollback [TARGET_SHA]`。

### 场景 R2：SQLite 数据快照回滚（验真备份 → 停 api 容器 → 留现场 → 清 WAL/SHM → 原子覆盖 → 启服验活）

> SQLite 运行在 WAL 模式，**必须先停止 `genesis-api` 容器并清理旧 `-wal`/`-shm` 再原子覆盖 `/var/lib/docker/volumes/genesis-data/_data/genesis.db`**，严禁容器运行中直接覆写！

```bash
ssh -o BatchMode=yes -o ConnectTimeout=6 ubuntu@124.221.147.57 '
set -euo pipefail
# 默认保持当前代码版本（仅回滚数据快照）；如需同时回退代码，将 TARGET 改为目标 SHA
TARGET="$(sudo git -c safe.directory=/opt/genesis -C /opt/genesis rev-parse HEAD)"
BACKUP="/home/ubuntu/genesis-backups/<genesis-db-YYYYMMDD-HHMMSS.sqlite>"
VOL_DIR="$(sudo docker volume inspect -f "{{.Mountpoint}}" genesis-data)"
DB="${VOL_DIR}/genesis.db"

# 1. 校验目标 SQLite 热备完整性（PRAGMA quick_check(1) 非 ok 则中止，绝不覆盖）
test -s "$BACKUP"
python3 - "$BACKUP" <<PY
import sqlite3, sys
conn = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
try:
    st = conn.execute("PRAGMA quick_check(1)").fetchone()[0]
    if st != "ok":
        raise SystemExit(f"quick_check={st}")
    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='\''table'\'' AND name NOT LIKE '\''sqlite_%'\''").fetchall()]
    print(f"BACKUP_VALID quick_check=ok tables={len(tables)}")
finally:
    conn.close()
PY

# 2. 停止 genesis-api，释放 SQLite WAL 句柄与锁（不动同机其他服务）
sudo docker stop genesis-api

# 3. 留存事故现场（连同 -wal/-shm 完整保留）
TS="$(date +%F-%H%M%S)"
SCENE_DIR="$HOME/genesis-backups/pre-rollback-sqlite-${TS}"
mkdir -p "$SCENE_DIR"
for f in genesis.db genesis.db-wal genesis.db-shm; do
  if sudo test -f "${VOL_DIR}/$f"; then
    sudo cp "${VOL_DIR}/$f" "$SCENE_DIR/$f"
    sudo chown "$(id -u):$(id -g)" "$SCENE_DIR/$f"
    chmod 600 "$SCENE_DIR/$f"
  fi
done
echo "SCENE_SAVED=$SCENE_DIR"

# 4. 清理旧 WAL/SHM 边车并原子覆盖主库
sudo rm -f "${DB}-wal" "${DB}-shm"
sudo cp "$BACKUP" "${DB}.restore.tmp"
sudo chmod 644 "${DB}.restore.tmp"
sudo mv -f "${DB}.restore.tmp" "$DB"

# 5. 用统一引擎以目标版本重启容器并执行四维健康验收
TRIGGER_SOURCE="skill-r2-sqlite-rollback" APP_DIR="/opt/genesis" bash /opt/genesis/ops/deploy-server.sh rollback "$TARGET"
'
```

---

## 五、回退后事后仓库对齐

线上 `git reset --hard` 只是止血，远端 `origin/main` 仍指向坏提交。止血后二选一：
1. **直接修 Bug 再发版（推荐）**：本地修好、通过双端校验后执行 `make deploy-push`。
2. **正式撤销远端坏提交**（严禁 `git push --force`）：
   ```bash
   git revert --no-edit <BAD_SHA>
   make deploy-push
   ```

---

## 六、回退红线（严禁触碰）

1. **禁止 `docker compose down -v` 或删除 `genesis-data` 卷**：会导致全部生产 SQLite 数据永久丢失。
2. **禁止在 `genesis-api` 运行中覆写 `genesis.db`**：必须先 `docker stop genesis-api`、留存含 `-wal`/`-shm` 的事故现场并清理旧 `-wal`/`-shm` 后再原子替换。
3. **禁止 `pm2 restart all` / `pm2 stop all` / `docker system prune -a`**：同机运行 `yqhp` 等项目，且 `-a` 会抹掉可用于秒级回滚的 `rev-*` 镜像快照。
4. **禁止对 `origin/main` 执行 `git push --force`**：远端撤销一律用 `git revert`。
