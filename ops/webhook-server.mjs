#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * Genesis 独立 GitHub Webhook 自动部署与远程运维服务
 * - 零第三方依赖，纯 Node.js 原生模块，独立 PM2 进程运行（与 yqhp-webhook 物理隔离）
 * - 强制 HMAC-SHA256 验签（timingSafeEqual）；自定义 action/status 接口额外强制 ±120s 时间戳防重放
 * - 内置任务合并队列：连续多次 push 自动串行收敛到最新提交，不丢版本、不并发冲突
 */

const HOME_DIR = os.homedir();
const WORK_DIR = process.env.WEBHOOK_DIR || path.join(HOME_DIR, 'genesis-webhook');
const APP_DIR = process.env.APP_DIR || '/opt/genesis';
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(HOME_DIR, 'genesis-backups');
const ENV_FILE = process.env.WEBHOOK_ENV_FILE || path.join(WORK_DIR, '.env');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(ENV_FILE);

const HOST = process.env.WEBHOOK_HOST || '127.0.0.1';
const PORT = Number(process.env.WEBHOOK_PORT || 3111);
const ROUTE_PREFIX = (process.env.WEBHOOK_PREFIX || '/genesis-deploy-hook').replace(/\/+$/, '');
const EXPECTED_REPO = process.env.WEBHOOK_REPO || 'Lyonoo1/Genesis';
const EXPECTED_REF = process.env.WEBHOOK_REF || 'refs/heads/main';
const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET || '').trim();
const MAX_BODY_BYTES = 1024 * 1024; // 1MB
const REPLAY_WINDOW_SEC = 120;
const JOB_TIMEOUT_MS = 20 * 60 * 1000; // 20 min（适配 Docker Next.js/Python 构建）

if (!WEBHOOK_SECRET || WEBHOOK_SECRET.length < 24) {
  console.error('❌ 启动中止：WEBHOOK_SECRET 缺失或过短（至少 24 字符）。请检查', ENV_FILE);
  process.exit(1);
}

fs.mkdirSync(WORK_DIR, { recursive: true, mode: 0o700 });
const LAST_LOG_FILE = path.join(WORK_DIR, 'last-run.log');
const LAST_STATE_FILE = path.join(WORK_DIR, 'last-run.json');
const FALLBACK_DEPLOY_SCRIPT = path.join(WORK_DIR, 'deploy-server.sh');

const state = {
  running: false,
  currentJob: null,
  pendingDeploy: null,
  lastJob: loadLastState(),
  currentLogChunks: [],
};

function loadLastState() {
  try {
    if (fs.existsSync(LAST_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(LAST_STATE_FILE, 'utf8'));
    }
  } catch {
    // ignore corrupt state file
  }
  return null;
}

function saveLastState(record) {
  state.lastJob = record;
  try {
    const tmp = `${LAST_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, LAST_STATE_FILE);
  } catch (err) {
    console.error('⚠️ 保存状态文件失败:', err.message);
  }
}

function timingSafeHexEqual(expectedHex, actualHex) {
  if (!expectedHex || !actualHex || expectedHex.length !== actualHex.length) {
    return false;
  }
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(actualHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyGithubSignature(rawBody, signatureHeader) {
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const actualHex = signatureHeader.slice(7).trim().toLowerCase();
  const expectedHex = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');
  return timingSafeHexEqual(expectedHex, actualHex);
}

function verifySignedClientRequest(rawBody, tsHeader, sigHeader) {
  if (typeof tsHeader !== 'string' || typeof sigHeader !== 'string') {
    return { ok: false, reason: 'missing timestamp or signature header' };
  }
  const ts = Number(tsHeader.trim());
  if (!Number.isFinite(ts)) {
    return { ok: false, reason: 'invalid timestamp' };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > REPLAY_WINDOW_SEC) {
    return { ok: false, reason: 'timestamp expired' };
  }
  if (!sigHeader.startsWith('sha256=')) {
    return { ok: false, reason: 'invalid signature prefix' };
  }
  const actualHex = sigHeader.slice(7).trim().toLowerCase();
  const expectedHex = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${tsHeader.trim()}.`)
    .update(rawBody)
    .digest('hex');
  if (!timingSafeHexEqual(expectedHex, actualHex)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true };
}

function isIgnoredOnlyPath(filePath) {
  return (
    filePath.endsWith('.md') ||
    filePath === '.gitignore' ||
    filePath.startsWith('docs/') ||
    filePath.startsWith('desktop/') ||
    filePath.startsWith('examples/') ||
    filePath === '.github/workflows/desktop-release.yml'
  );
}

function shouldSkipPushPayload(payload) {
  const headMsg = String(payload?.head_commit?.message || '');
  if (/\[(force-deploy|deploy)\]/i.test(headMsg)) {
    return false;
  }
  const commits = Array.isArray(payload?.commits) ? payload.commits : [];
  if (commits.length === 0) return false;

  const changedFiles = new Set();
  for (const c of commits) {
    for (const f of c.added || []) changedFiles.add(f);
    for (const f of c.modified || []) changedFiles.add(f);
    for (const f of c.removed || []) changedFiles.add(f);
  }
  if (changedFiles.size === 0) return false;
  for (const f of changedFiles) {
    if (!isIgnoredOnlyPath(f)) return false;
  }
  return true;
}

function resolveDeployScript() {
  const repoScript = path.join(APP_DIR, 'ops', 'deploy-server.sh');
  if (fs.existsSync(repoScript)) {
    return repoScript;
  }
  if (fs.existsSync(FALLBACK_DEPLOY_SCRIPT)) {
    return FALLBACK_DEPLOY_SCRIPT;
  }
  return null;
}

function syncFallbackScript() {
  const repoScript = path.join(APP_DIR, 'ops', 'deploy-server.sh');
  try {
    if (fs.existsSync(repoScript)) {
      fs.copyFileSync(repoScript, FALLBACK_DEPLOY_SCRIPT);
      fs.chmodSync(FALLBACK_DEPLOY_SCRIPT, 0o700);
    }
  } catch {
    // non-fatal
  }
}

function readShortFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function getRepoHead() {
  try {
    const headRef = readShortFile(path.join(APP_DIR, '.git', 'HEAD'));
    if (headRef.startsWith('ref: ')) {
      const refPath = path.join(APP_DIR, '.git', headRef.slice(5).trim());
      const sha = readShortFile(refPath);
      if (sha) return sha.slice(0, 7);
    } else if (/^[a-f0-9]{7,40}$/i.test(headRef)) {
      return headRef.slice(0, 7);
    }
  } catch {
    // ignore
  }
  return '';
}

function runDeployJob({ action, commit = '', triggerSource, deliveryId = '', skipIfSameHead = false }) {
  const scriptPath = resolveDeployScript();
  if (!scriptPath) {
    console.error('❌ 未找到 deploy-server.sh，无法执行任务');
    return null;
  }

  const jobId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const args = [scriptPath, action];
  if (commit) args.push(commit);

  const jobMeta = {
    id: jobId,
    action,
    commit: commit || null,
    triggerSource,
    deliveryId: deliveryId || null,
    scriptPath,
    status: 'running',
    exitCode: null,
    startedAt,
    finishedAt: null,
  };

  state.running = true;
  state.currentJob = jobMeta;
  state.currentLogChunks = [];

  const logChunks = state.currentLogChunks;
  const header = `[${startedAt}] START job=${jobId} action=${action} commit=${commit || '(default)'} source=${triggerSource}\n`;
  logChunks.push(header);
  console.log(header.trim());

  const childEnv = {
    ...process.env,
    APP_DIR,
    BACKUP_DIR,
    TRIGGER_SOURCE: triggerSource,
    SKIP_IF_SAME_HEAD: skipIfSameHead ? '1' : '0',
  };
  delete childEnv.WEBHOOK_SECRET;

  const child = spawn('bash', args, {
    cwd: APP_DIR,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const killTimer = setTimeout(() => {
    logChunks.push(`\n❌ 任务超时 (${JOB_TIMEOUT_MS / 1000}s)，强制终止进程\n`);
    child.kill('SIGTERM');
  }, JOB_TIMEOUT_MS);

  const appendLog = (buf) => {
    const text = buf.toString('utf8');
    logChunks.push(text);
    while (logChunks.length > 500) {
      logChunks.shift();
    }
  };

  child.stdout.on('data', appendLog);
  child.stderr.on('data', appendLog);

  child.on('close', (code, signal) => {
    clearTimeout(killTimer);
    const finishedAt = new Date().toISOString();
    const ok = code === 0;
    const footer = `\n[${finishedAt}] END job=${jobId} exitCode=${code ?? -1} signal=${signal || 'none'}\n`;
    logChunks.push(footer);
    console.log(footer.trim());

    try {
      fs.writeFileSync(LAST_LOG_FILE, logChunks.join(''), { mode: 0o600 });
    } catch (err) {
      console.error('⚠️ 写入日志文件失败:', err.message);
    }

    if (ok) {
      syncFallbackScript();
    }

    const finishedRecord = {
      ...jobMeta,
      status: ok ? 'success' : 'failed',
      exitCode: code ?? -1,
      signal: signal || null,
      finishedAt,
      headAfter: getRepoHead(),
    };
    state.running = false;
    state.currentJob = null;
    saveLastState(finishedRecord);

    if (state.pendingDeploy) {
      const next = state.pendingDeploy;
      state.pendingDeploy = null;
      console.log(`🔁 执行合并队列中的后续部署: source=${next.triggerSource}`);
      runDeployJob(next);
    }
  });

  child.on('error', (err) => {
    clearTimeout(killTimer);
    const finishedAt = new Date().toISOString();
    const msg = `❌ 拉起 deploy-server.sh 失败: ${err.message}\n`;
    logChunks.push(msg);
    try {
      fs.writeFileSync(LAST_LOG_FILE, logChunks.join(''), { mode: 0o600 });
    } catch {
      // ignore
    }
    state.running = false;
    state.currentJob = null;
    saveLastState({
      ...jobMeta,
      status: 'failed',
      exitCode: -1,
      error: err.message,
      finishedAt,
    });
  });

  return jobMeta;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

  // 公开存活探测
  if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/health`) {
    return sendJson(res, 200, { ok: true, service: 'genesis-webhook' });
  }

  // 1. 标准 GitHub Webhook 入口：POST /genesis-deploy-hook
  if (req.method === 'POST' && pathname === ROUTE_PREFIX) {
    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }

    if (!verifyGithubSignature(rawBody, req.headers['x-hub-signature-256'])) {
      console.warn('🚫 拒绝未通过 HMAC-SHA256 验签的 GitHub Webhook 请求');
      return sendJson(res, 401, { ok: false, error: 'Invalid signature' });
    }

    const event = String(req.headers['x-github-event'] || '');
    const deliveryId = String(req.headers['x-github-delivery'] || '');

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Invalid JSON payload' });
    }

    if (event === 'ping') {
      console.log(`🏓 收到 GitHub Webhook ping (delivery=${deliveryId}, zen=${payload.zen || ''})`);
      return sendJson(res, 200, { ok: true, message: 'pong', repo: EXPECTED_REPO });
    }

    if (event !== 'push') {
      return sendJson(res, 200, { ok: true, ignored: true, reason: `event=${event}` });
    }

    const repoFull = payload?.repository?.full_name || '';
    if (repoFull !== EXPECTED_REPO) {
      return sendJson(res, 403, { ok: false, error: `Unexpected repository: ${repoFull}` });
    }

    if (payload.ref !== EXPECTED_REF) {
      return sendJson(res, 200, { ok: true, ignored: true, reason: `ref=${payload.ref}` });
    }

    if (payload.deleted) {
      return sendJson(res, 200, { ok: true, ignored: true, reason: 'branch deleted' });
    }

    if (shouldSkipPushPayload(payload)) {
      console.log(`⏭️ 跳过纯文档改动 push (sha=${String(payload.after || '').slice(0, 7)})`);
      return sendJson(res, 200, { ok: true, ignored: true, reason: 'docs-only push' });
    }

    const shortAfter = String(payload.after || '').slice(0, 7);
    const triggerSource = `github-webhook:${deliveryId.slice(0, 8) || shortAfter}`;

    if (state.running) {
      state.pendingDeploy = {
        action: 'deploy',
        commit: '',
        triggerSource: `${triggerSource}:coalesced`,
        deliveryId,
        skipIfSameHead: true,
      };
      console.log(`⏳ 已有部署进行中，已合并排队最新提交 ${shortAfter}`);
      return sendJson(res, 202, {
        ok: true,
        queued: true,
        message: 'Deploy already running; queued latest commit',
        runningJob: state.currentJob?.id || null,
      });
    }

    const job = runDeployJob({
      action: 'deploy',
      commit: '',
      triggerSource,
      deliveryId,
      skipIfSameHead: true,
    });
    if (!job) {
      return sendJson(res, 500, { ok: false, error: 'deploy-server.sh not found' });
    }

    return sendJson(res, 202, {
      ok: true,
      accepted: true,
      jobId: job.id,
      action: 'deploy',
      targetHead: shortAfter,
    });
  }

  // 2. 签名远程运维动作：POST /genesis-deploy-hook/action (deploy | rollback)
  if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/action`) {
    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }

    const auth = verifySignedClientRequest(
      rawBody,
      req.headers['x-genesis-timestamp'],
      req.headers['x-genesis-signature-256'],
    );
    if (!auth.ok) {
      return sendJson(res, 401, { ok: false, error: auth.reason });
    }

    let body;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    }

    const action = String(body?.action || '').trim();
    const commit = String(body?.commit || '').trim();
    if (action !== 'deploy' && action !== 'rollback') {
      return sendJson(res, 400, { ok: false, error: 'action must be deploy or rollback' });
    }
    if (commit && !/^[a-fA-F0-9]{4,40}$/.test(commit)) {
      return sendJson(res, 400, { ok: false, error: 'invalid commit format' });
    }

    if (state.running) {
      return sendJson(res, 409, {
        ok: false,
        error: 'Another deploy/rollback job is currently running',
        currentJob: state.currentJob,
      });
    }

    const job = runDeployJob({
      action,
      commit,
      triggerSource: `webhook-cli:${action}`,
    });
    if (!job) {
      return sendJson(res, 500, { ok: false, error: 'deploy-server.sh not found' });
    }

    return sendJson(res, 202, {
      ok: true,
      accepted: true,
      jobId: job.id,
      action,
      commit: commit || null,
    });
  }

  // 3. 签名查询部署状态与最近日志：POST /genesis-deploy-hook/status
  if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/status`) {
    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }

    const auth = verifySignedClientRequest(
      rawBody,
      req.headers['x-genesis-timestamp'],
      req.headers['x-genesis-signature-256'],
    );
    if (!auth.ok) {
      return sendJson(res, 401, { ok: false, error: auth.reason });
    }

    let logTail = '';
    if (state.running && Array.isArray(state.currentLogChunks)) {
      logTail = state.currentLogChunks.join('').slice(-8000);
    } else {
      try {
        if (fs.existsSync(LAST_LOG_FILE)) {
          const all = fs.readFileSync(LAST_LOG_FILE, 'utf8');
          logTail = all.slice(-8000);
        }
      } catch {
        // ignore
      }
    }

    return sendJson(res, 200, {
      ok: true,
      running: state.running,
      currentJob: state.currentJob,
      pendingDeploy: Boolean(state.pendingDeploy),
      lastJob: state.lastJob,
      serverHead: getRepoHead(),
      prevReleaseCommit: readShortFile(path.join(BACKUP_DIR, 'prev-release-commit')).slice(0, 7),
      logTail,
    });
  }

  return sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.requestTimeout = 10_000;
server.headersTimeout = 10_000;

server.listen(PORT, HOST, () => {
  console.log(`🪝 genesis-webhook listening on http://${HOST}:${PORT}${ROUTE_PREFIX} (repo=${EXPECTED_REPO})`);
});
