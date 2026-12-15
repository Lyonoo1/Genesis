#!/usr/bin/env bash
set -euo pipefail

# Genesis 手机端 & 电脑端统一发版/回滚总入口
# 自动识别环境：
#   - 可免密 SSH 直连腾讯云（电脑端） -> 本地双端构建校验 + 增量 git bundle + ops/deploy-server.sh
#   - 配置了 GENESIS_WEBHOOK_SECRET    -> 走签名 Webhook 远程执行并实时拉取服务器日志
#   - 无 SSH 且无密钥但 Webhook 可达   -> 推代码触发 GitHub Webhook 自动上线 + 公网验收
#   - 兜底通道                         -> gh CLI 触发 GitHub Actions (deploy.yml)
#
# 用法：
#   bash ops/release.sh deploy [--push] [--mode auto|ssh|webhook|webhook-push|actions|standalone] [--force-rebuild] [--with-tests] [--skip-local-check]
#   bash ops/release.sh rollback [commit_sha] [--mode auto|ssh|webhook|actions] [--force-rebuild]
#   bash ops/release.sh status [--mode auto|ssh|webhook|actions]
#   bash ops/release.sh health [--mode auto|ssh|webhook|actions]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

REPO_SLUG="${GENESIS_REPO:-Lyonoo1/Genesis}"
SERVER_HOST="${GENESIS_SERVER_HOST:-124.221.147.57}"
SERVER_USER="${GENESIS_SERVER_USER:-ubuntu}"
SERVER_PORT="${GENESIS_SERVER_PORT:-22}"
SERVER_APP_DIR="${GENESIS_APP_DIR:-/opt/genesis}"
PUBLIC_BASE_URL="${GENESIS_PUBLIC_URL:-https://petpalapp.cn/genesis}"

ACTION="${1:-deploy}"
shift || true

MODE="auto"
DO_PUSH=0
FORCE_REBUILD=0
WITH_TESTS=0
SKIP_LOCAL_CHECK=0
TARGET_COMMIT=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --push)
      DO_PUSH=1
      shift
      ;;
    --force-rebuild)
      FORCE_REBUILD=1
      shift
      ;;
    --with-tests)
      WITH_TESTS=1
      shift
      ;;
    --skip-local-check)
      SKIP_LOCAL_CHECK=1
      shift
      ;;
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    -h|--help)
      sed -n '3,16p' "$0"
      exit 0
      ;;
    *)
      if [ -z "$TARGET_COMMIT" ]; then
        TARGET_COMMIT="$1"
        shift
      else
        echo "❌ 未知参数: $1"
        exit 1
      fi
      ;;
  esac
done

case "$ACTION" in
  deploy|rollback|status|health) ;;
  *)
    echo "❌ 不支持的子命令: $ACTION（支持：deploy | rollback | status | health）"
    exit 1
    ;;
esac

case "$MODE" in
  auto|ssh|webhook|webhook-push|actions|standalone) ;;
  *)
    echo "❌ 不支持的 --mode: $MODE（支持：auto | ssh | webhook | webhook-push | actions | standalone）"
    exit 1
    ;;
esac

WEBHOOK_BASE_URL="${GENESIS_WEBHOOK_URL:-http://${SERVER_HOST}/genesis-deploy-hook}"
WEBHOOK_SECRET="${GENESIS_WEBHOOK_SECRET:-}"

if [ -n "$TARGET_COMMIT" ] && ! [[ "$TARGET_COMMIT" =~ ^[a-fA-F0-9]{4,40}$ ]]; then
  echo "❌ 非法的 commit SHA 格式: $TARGET_COMMIT"
  exit 1
fi

SSH_OPTS=(
  -p "$SERVER_PORT"
  -o BatchMode=yes
  -o ConnectTimeout=6
  -o StrictHostKeyChecking=accept-new
  -o ServerAliveInterval=15
)

can_ssh() {
  ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" "true" >/dev/null 2>&1
}

can_webhook_health() {
  curl --noproxy "${SERVER_HOST}" -fsS --max-time 4 "${WEBHOOK_BASE_URL}/health" 2>/dev/null | grep -q '"ok":true'
}

resolve_channel() {
  if [ "$MODE" != "auto" ]; then
    echo "$MODE"
    return 0
  fi
  if can_ssh; then
    echo "ssh"
  elif [ -n "$WEBHOOK_SECRET" ]; then
    echo "webhook"
  elif [ "$ACTION" = "deploy" ] && can_webhook_health; then
    echo "webhook-push"
  else
    echo "actions"
  fi
}

NEEDS_DEFERRED_PUSH=0

check_git_clean_and_synced() {
  local defer_push="${1:-0}"
  NEEDS_DEFERRED_PUSH=0

  if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "❌ 本地有未提交的已追踪文件改动，请先 commit 后再发版："
    git status -sb
    exit 1
  fi

  local branch
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "$branch" != "main" ]; then
    echo "❌ 当前分支为 $branch，仅允许从 main 分支发版。"
    exit 1
  fi

  git fetch origin main --quiet
  local local_sha remote_sha
  local_sha="$(git rev-parse HEAD)"
  remote_sha="$(git rev-parse origin/main)"

  if [ "$local_sha" != "$remote_sha" ]; then
    if git merge-base --is-ancestor "$remote_sha" "$local_sha"; then
      if [ "$DO_PUSH" -eq 1 ]; then
        if [ "$defer_push" -eq 1 ]; then
          NEEDS_DEFERRED_PUSH=1
          echo "ℹ️ SSH 通道：将在服务器部署验收通过后再推送 origin/main (${remote_sha:0:7}..${local_sha:0:7})，避免与 Webhook 并发抢锁"
        else
          echo "⬆️ 推送最新提交到 origin/main (${remote_sha:0:7}..${local_sha:0:7})..."
          git push origin main
        fi
      else
        echo "❌ 本地 main 领先于 origin/main，请先执行 git push origin main，或使用 make deploy-push"
        exit 1
      fi
    else
      echo "❌ 本地 main 落后于或分叉于 origin/main，请先 git pull --ff-only origin main 同步。"
      exit 1
    fi
  fi
}

run_local_dual_platform_checks() {
  if [ "$SKIP_LOCAL_CHECK" -eq 1 ]; then
    echo "⚠️ 已指定 --skip-local-check，跳过本地双端构建校验"
    return 0
  fi

  echo "🔎 [1/3] 后端 Python 语法快速校验..."
  if command -v python3 >/dev/null 2>&1; then
    python3 -m compileall -q api/main.py api/core api/routers api/services api/repositories
  fi

  if [ "$WITH_TESTS" -eq 1 ]; then
    echo "🧪 运行后端 pytest 全量单测..."
    (cd api && uv run pytest)
  fi

  echo "🔎 [2/3] 验证 Web 端 Next.js 生产构建 (pnpm build)..."
  (cd web && pnpm build)

  echo "🔎 [3/3] 验证桌面端静态导出构建 (DESKTOP_BUILD=true pnpm build)..."
  (cd web && npx cross-env DESKTOP_BUILD=true pnpm build)
  if [ ! -f web/out/index.html ]; then
    echo "❌ 桌面端静态导出校验失败：缺少 web/out/index.html"
    exit 1
  fi

  echo "✅ 双端兼容构建校验（Web + Desktop Export）全部通过！"
}

check_public_health() {
  echo "🌐 抽检公网入口: ${PUBLIC_BASE_URL}"
  local api_body html_file html_code
  api_body="$(curl -sS --max-time 10 "${PUBLIC_BASE_URL}/api/health" 2>/dev/null || true)"
  if ! printf '%s' "$api_body" | grep -q "genesis-core-api"; then
    echo "❌ 公网后端健康接口检查失败: ${PUBLIC_BASE_URL}/api/health -> ${api_body:-<empty>}"
    return 1
  fi

  html_file="/tmp/genesis-public-html.$$"
  html_code="$(curl -sSL --max-time 10 -o "$html_file" -w '%{http_code}' "${PUBLIC_BASE_URL}" 2>/dev/null || true)"
  html_code="${html_code:-000}"
  if [ "$html_code" != "200" ] || ! grep -q "/genesis/_next/static/" "$html_file"; then
    rm -f "$html_file"
    echo "❌ 公网前端页面检查失败: HTTP ${html_code}"
    return 1
  fi
  rm -f "$html_file"
  echo "✅ 公网验收通过: ${PUBLIC_BASE_URL} (Web HTTP 200 | API=${api_body})"
}

deploy_via_ssh_bundle() {
  check_git_clean_and_synced 1
  run_local_dual_platform_checks

  local target_sha short_sha ts server_head remote_bundle=""
  target_sha="$(git rev-parse HEAD)"
  short_sha="$(git rev-parse --short HEAD)"
  ts="$(date +%Y%m%d-%H%M%S)"

  server_head="$(ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
    "sudo git -c safe.directory=${SERVER_APP_DIR} -C ${SERVER_APP_DIR} rev-parse HEAD 2>/dev/null || git -C ${SERVER_APP_DIR} rev-parse HEAD 2>/dev/null || true")"

  if [ "$server_head" != "$target_sha" ]; then
    local bundle_local="/tmp/genesis-release-${ts}.bundle"
    if [ -n "$server_head" ] \
      && git cat-file -e "${server_head}^{commit}" 2>/dev/null \
      && git merge-base --is-ancestor "$server_head" "$target_sha" 2>/dev/null; then
      git bundle create "$bundle_local" "${server_head}..HEAD" >/dev/null
      echo "📦 生成增量 Git bundle (${server_head:0:7}..${short_sha}): $(du -h "$bundle_local" | awk '{print $1}')"
    else
      git bundle create "$bundle_local" HEAD >/dev/null
      echo "📦 生成完整 Git bundle (${short_sha}): $(du -h "$bundle_local" | awk '{print $1}')"
    fi
    remote_bundle="/tmp/genesis-release-${ts}.bundle"
    scp -q -P "$SERVER_PORT" -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
      "$bundle_local" "${SERVER_USER}@${SERVER_HOST}:${remote_bundle}"
    rm -f "$bundle_local"
  else
    echo "ℹ️ 服务器已是目标提交 ${short_sha}，跳过 Git bundle 传输"
  fi

  ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
    "APP_DIR=$(printf '%q' "$SERVER_APP_DIR") TARGET_SHA=$(printf '%q' "$target_sha") GIT_BUNDLE=$(printf '%q' "$remote_bundle") FORCE_REBUILD=$(printf '%q' "$FORCE_REBUILD") TRIGGER_SOURCE='unified-cli-ssh' bash -s -- deploy" \
    < ops/deploy-server.sh

  check_public_health

  if [ "$NEEDS_DEFERRED_PUSH" -eq 1 ]; then
    echo "⬆️ 服务器部署验收已通过，同步推送最新提交到 origin/main..."
    git push origin main
  fi
}

deploy_via_ssh_standalone() {
  check_git_clean_and_synced
  ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
    "APP_DIR=$(printf '%q' "$SERVER_APP_DIR") FORCE_REBUILD=$(printf '%q' "$FORCE_REBUILD") TRIGGER_SOURCE='unified-cli-standalone' bash -s -- deploy" \
    < ops/deploy-server.sh
  check_public_health
}

watch_latest_actions_run() {
  local prev_run_id="${1:-}"
  local run_id="" i
  for i in $(seq 1 12); do
    run_id="$(gh api "/repos/${REPO_SLUG}/actions/workflows/deploy.yml/runs?event=workflow_dispatch&per_page=1" --jq '.workflow_runs[0].id // empty' 2>/dev/null || true)"
    if [ -n "$run_id" ] && [ "$run_id" != "$prev_run_id" ]; then
      break
    fi
    run_id=""
    sleep 2
  done

  if [ -z "$run_id" ]; then
    echo "⚠️ 未查到刚触发的新 workflow run，请手动执行：gh run list --repo ${REPO_SLUG} --workflow=deploy.yml -L 5"
    exit 1
  fi

  echo "👀 实时跟踪 GitHub Actions Run #${run_id}..."
  if ! gh run watch "$run_id" --repo "$REPO_SLUG" --exit-status; then
    echo "❌ GitHub Actions Run #${run_id} 执行失败！"
    echo "💡 若 Actions 不可用，可直接在腾讯云 OrcaTerm 执行：bash ${SERVER_APP_DIR}/ops/deploy-server.sh ${ACTION} ${TARGET_COMMIT}"
    exit 1
  fi
  check_public_health
}

trigger_via_actions() {
  if ! command -v gh >/dev/null 2>&1; then
    echo "❌ 当前环境既无法免密 SSH 直连腾讯云，也未安装 gh CLI。"
    echo "💡 兜底：打开 GitHub Actions 网页手动触发，或在腾讯云 OrcaTerm 执行 bash ${SERVER_APP_DIR}/ops/deploy-server.sh ${ACTION}"
    exit 1
  fi

  local prev_run_id=""
  case "$ACTION" in
    deploy)
      check_git_clean_and_synced
      run_local_dual_platform_checks
      prev_run_id="$(gh api "/repos/${REPO_SLUG}/actions/workflows/deploy.yml/runs?event=workflow_dispatch&per_page=1" --jq '.workflow_runs[0].id // empty' 2>/dev/null || true)"
      echo "🚀 通过 GitHub Actions 触发自动部署..."
      gh workflow run deploy.yml --repo "$REPO_SLUG" -f action=deploy
      sleep 2
      watch_latest_actions_run "$prev_run_id"
      ;;
    rollback)
      prev_run_id="$(gh api "/repos/${REPO_SLUG}/actions/workflows/deploy.yml/runs?event=workflow_dispatch&per_page=1" --jq '.workflow_runs[0].id // empty' 2>/dev/null || true)"
      echo "⏪ 通过 GitHub Actions 触发远程回滚 ${TARGET_COMMIT:-(上一稳定版)}..."
      if [ -n "$TARGET_COMMIT" ]; then
        gh workflow run deploy.yml --repo "$REPO_SLUG" -f action=rollback -f rollback_commit="$TARGET_COMMIT"
      else
        gh workflow run deploy.yml --repo "$REPO_SLUG" -f action=rollback
      fi
      sleep 2
      watch_latest_actions_run "$prev_run_id"
      ;;
    status)
      gh run list --repo "$REPO_SLUG" --workflow=deploy.yml -L 5
      check_public_health
      ;;
    health)
      check_public_health
      ;;
  esac
}

webhook_signed_post() {
  local endpoint="$1"
  local body_json="$2"
  local ts sig
  ts="$(date +%s)"
  sig="$(WEBHOOK_SECRET="$WEBHOOK_SECRET" node -e '
    const crypto = require("node:crypto");
    const ts = process.argv[1];
    const body = process.argv[2];
    const secret = process.env.WEBHOOK_SECRET || "";
    const hex = crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    process.stdout.write(`sha256=${hex}`);
  ' "$ts" "$body_json")"

  curl --noproxy "${SERVER_HOST}" -sS --max-time 15 -X POST \
    -H "Content-Type: application/json" \
    -H "X-Genesis-Timestamp: ${ts}" \
    -H "X-Genesis-Signature-256: ${sig}" \
    -d "$body_json" \
    "${WEBHOOK_BASE_URL}${endpoint}"
}

poll_webhook_job() {
  local target_job_id="$1"
  local i resp parsed status head_after exit_code
  echo "👀 等待腾讯云 Webhook 任务 #${target_job_id} 完成（Docker 构建通常需 1~4 分钟）..."
  for i in $(seq 1 180); do
    sleep 4
    resp="$(webhook_signed_post "/status" "{}" 2>/dev/null || true)"
    parsed="$(node -e '
      try {
        const d = JSON.parse(process.argv[1]);
        const target = process.argv[2];
        if (d.running && d.currentJob && d.currentJob.id === target) {
          console.log("RUNNING");
          process.exit(0);
        }
        if (d.lastJob && d.lastJob.id === target) {
          console.log(`DONE ${d.lastJob.status} ${d.lastJob.exitCode ?? -1} ${d.lastJob.headAfter || d.serverHead || ""}`);
          process.exit(0);
        }
        console.log(d.running ? "RUNNING" : "WAIT");
      } catch {
        console.log("RETRY");
      }
    ' "$resp" "$target_job_id")"
    case "$parsed" in
      DONE*)
        read -r _ status exit_code head_after <<< "$parsed"
        echo "📋 服务器执行日志（尾部）："
        node -e 'const d=JSON.parse(process.argv[1]); console.log(d.logTail || "(empty)");' "$resp"
        if [ "$status" = "success" ]; then
          echo "✅ Webhook 任务 #${target_job_id} 成功 (HEAD=${head_after})"
          return 0
        else
          echo "❌ Webhook 任务 #${target_job_id} 失败 (exitCode=${exit_code})"
          return 1
        fi
        ;;
      *)
        echo "  ⏳ 执行中... (${i}/180)"
        ;;
    esac
  done
  echo "❌ 等待 Webhook 任务超时！"
  return 1
}

trigger_via_webhook() {
  if [ -z "$WEBHOOK_SECRET" ]; then
    echo "❌ 使用 --mode webhook 需要设置环境变量 GENESIS_WEBHOOK_SECRET。"
    exit 1
  fi

  case "$ACTION" in
    deploy)
      check_git_clean_and_synced
      run_local_dual_platform_checks
      local resp job_id
      resp="$(webhook_signed_post "/action" '{"action":"deploy"}')"
      job_id="$(node -e 'const d=JSON.parse(process.argv[1]); if(!d.ok){console.error(d.error||"failed"); process.exit(1);} console.log(d.jobId||"");' "$resp")"
      poll_webhook_job "$job_id"
      check_public_health
      ;;
    rollback)
      local payload resp job_id
      payload="$(node -e 'console.log(JSON.stringify({action:"rollback", commit: process.argv[1] || ""}))' "$TARGET_COMMIT")"
      resp="$(webhook_signed_post "/action" "$payload")"
      job_id="$(node -e 'const d=JSON.parse(process.argv[1]); if(!d.ok){console.error(d.error||"failed"); process.exit(1);} console.log(d.jobId||"");' "$resp")"
      poll_webhook_job "$job_id"
      check_public_health
      ;;
    status)
      local resp
      resp="$(webhook_signed_post "/status" '{}')"
      node -e '
        const d = JSON.parse(process.argv[1]);
        if (!d.ok) { console.error(d.error || "failed"); process.exit(1); }
        console.log(JSON.stringify({
          running: d.running,
          serverHead: d.serverHead,
          prevReleaseCommit: d.prevReleaseCommit,
          currentJob: d.currentJob,
          lastJob: d.lastJob
        }, null, 2));
        if (d.logTail) {
          console.log("=== LAST LOG TAIL ===");
          console.log(d.logTail);
        }
      ' "$resp"
      check_public_health
      ;;
    health)
      check_public_health
      ;;
  esac
}

trigger_via_webhook_push() {
  check_git_clean_and_synced
  run_local_dual_platform_checks
  echo "🪝 已推送至 origin/main，GitHub Webhook 已通知腾讯云开始零停机预构建部署（Docker 构建通常需 1~3 分钟）..."
  echo "⏳ 等待 25 秒后执行公网探活（若需实时查看完整日志，请配置 GENESIS_WEBHOOK_SECRET 或 SSH 查看 ~/genesis-webhook/last-run.log）..."
  sleep 25
  check_public_health
}

CHANNEL="$(resolve_channel)"
echo "🧭 Genesis 统一发版入口：action=${ACTION} | channel=${CHANNEL}"

case "$CHANNEL" in
  ssh)
    case "$ACTION" in
      deploy)
        deploy_via_ssh_bundle
        ;;
      rollback)
        ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
          "APP_DIR=$(printf '%q' "$SERVER_APP_DIR") FORCE_REBUILD=$(printf '%q' "$FORCE_REBUILD") TRIGGER_SOURCE='unified-cli-ssh-rollback' bash -s -- rollback $(printf '%q' "$TARGET_COMMIT")" \
          < ops/deploy-server.sh
        check_public_health
        ;;
      status)
        ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
          "APP_DIR=$(printf '%q' "$SERVER_APP_DIR") bash -s -- status" \
          < ops/deploy-server.sh
        check_public_health
        ;;
      health)
        ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
          "APP_DIR=$(printf '%q' "$SERVER_APP_DIR") bash -s -- health" \
          < ops/deploy-server.sh
        check_public_health
        ;;
    esac
    ;;
  webhook)
    trigger_via_webhook
    ;;
  webhook-push)
    trigger_via_webhook_push
    ;;
  standalone)
    if [ "$ACTION" = "deploy" ]; then
      deploy_via_ssh_standalone
    else
      ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}" \
        "APP_DIR=$(printf '%q' "$SERVER_APP_DIR") FORCE_REBUILD=$(printf '%q' "$FORCE_REBUILD") TRIGGER_SOURCE='unified-cli-standalone' bash -s -- $(printf '%q' "$ACTION") $(printf '%q' "$TARGET_COMMIT")" \
        < ops/deploy-server.sh
      check_public_health
    fi
    ;;
  actions)
    trigger_via_actions
    ;;
esac
