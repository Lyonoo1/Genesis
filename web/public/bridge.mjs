#!/usr/bin/env node

/**
 * Genesis Local Bridge CLI (全功能反向长连接隧道客户端)
 *
 * 作用：建立访客本地 Mac/PC 与云端 Genesis AI Agent 的双向加密安全隧道。
 * 允许云端智能体：
 * 1. 实时读取、写入和精确修改本地物理文件
 * 2. 检索工作区文件内容 (grepSearch) 与定位文件 (findByName)
 * 3. 提取完整目录树供右栏工作台实时浏览
 * 4. 在本地执行 Shell 终端指令 (npm test, git diff, npm run dev 等)
 *
 * 零额外依赖：基于 Node.js 18+ 原生内置 WebSocket 与文件系统 API 运行。
 */

import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { exec } from "node:child_process";
import { fileURLToPath } from "node:url";

const CONFIG_DIR = path.join(os.homedir(), ".genesis");
const SAVED_TOKEN_FILE = path.join(CONFIG_DIR, "bridge_token");
const SAVED_SERVER_FILE = path.join(CONFIG_DIR, "bridge_server");

function readSavedConfigFile(filePath) {
  try {
    if (fsSync.existsSync(filePath)) {
      return fsSync.readFileSync(filePath, "utf-8").trim();
    }
  } catch {}
  return "";
}

function writeSavedConfigFile(filePath, value) {
  try {
    if (!fsSync.existsSync(CONFIG_DIR)) {
      fsSync.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    }
    fsSync.writeFileSync(filePath, value, { encoding: "utf-8", mode: 0o600 });
  } catch {}
}

function getSavedToken() {
  return readSavedConfigFile(SAVED_TOKEN_FILE);
}

function saveToken(token) {
  writeSavedConfigFile(SAVED_TOKEN_FILE, token);
}

function getSavedServer() {
  return readSavedConfigFile(SAVED_SERVER_FILE);
}

function saveServer(server) {
  writeSavedConfigFile(SAVED_SERVER_FILE, server);
}

/**
 * 显式展开路径开头的 ~ / ~/ / ~\ 为当前用户家目录（避免双引号参数下 Shell 不展开 ~）
 * @param {string} inputPath
 * @returns {string}
 */
export function expandHomeDir(inputPath) {
  const raw = String(inputPath || "").trim();
  if (!raw) return raw;
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

// ── 命令行参数解析 ──
function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    server: process.env.GENESIS_SERVER || getSavedServer() || "https://localhost:8000",
    token: process.env.GENESIS_TOKEN || getSavedToken() || "",
    dir: process.env.GENESIS_DIR || process.cwd(),
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--server" || arg === "-s") {
      const nextServer = String(args[++i] || "").trim();
      if (nextServer) {
        options.server = nextServer;
        saveServer(nextServer);
      }
    } else if (arg === "--token" || arg === "-t") {
      const nextToken = String(args[++i] || "").trim();
      if (nextToken) {
        options.token = nextToken;
        saveToken(nextToken);
      }
    } else if (arg === "--dir" || arg === "-d") {
      const nextDir = args[++i];
      if (nextDir !== undefined) {
        options.dir = nextDir;
      }
    } else if (arg === "--help" || arg === "-h") {
      console.log(`
\x1b[1mGenesis Local Bridge\x1b[0m - 本地反向长连接隧道

\x1b[36m使用方法:\x1b[0m
  node ~/.genesis/bridge.mjs [选项]

\x1b[36m选项:\x1b[0m
  -s, --server <url>   Genesis 服务端地址 (提供一次后自动保存在 ~/.genesis/bridge_server)
  -t, --token <jwt>    Genesis 登录用户的 Bridge Token 凭证 (提供一次后自动保存在 ~/.genesis/bridge_token)
  -d, --dir <path>     允许云端 Agent 操作的本地工作区目录 (支持 ~ 家目录展开，默认: 当前执行目录)
  -h, --help           查看帮助文档

\x1b[36m示例:\x1b[0m
  node ~/.genesis/bridge.mjs --server https://your-genesis-host --token eyJhb... --dir "~/Desktop/my-project"
      `);
      process.exit(0);
    }
  }

  return options;
}

let config = { server: "https://localhost:8000", token: "", dir: process.cwd() };
let WORKSPACE_ROOT = path.resolve(expandHomeDir(config.dir));
let REAL_WORKSPACE_ROOT = fsSync.existsSync(WORKSPACE_ROOT)
  ? fsSync.realpathSync(WORKSPACE_ROOT)
  : WORKSPACE_ROOT;

// ── 安全路径解析防穿越（阻断兄弟目录前缀穿越与 symlink 逃逸）──
export function resolveSafePathForRoot(realRoot, relPath) {
  const clean = String(relPath || "").trim();
  if (clean.includes("\0")) {
    throw new Error(`安全策略拦截：非法路径包含空字节 '${relPath}'`);
  }
  const target = path.resolve(realRoot, clean);

  // 对已存在目标直接 realpathSync；对尚不存在的目标向上寻找最近存在的祖先目录做 realpathSync
  let realTarget;
  if (fsSync.existsSync(target)) {
    realTarget = fsSync.realpathSync(target);
  } else {
    let cursor = path.dirname(target);
    const tailSegments = [path.basename(target)];
    while (!fsSync.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tailSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
    const realAncestor = fsSync.existsSync(cursor) ? fsSync.realpathSync(cursor) : cursor;
    realTarget = path.resolve(realAncestor, ...tailSegments);
  }

  const relative = path.relative(realRoot, realTarget);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`安全策略拦截：禁止越权访问工作区外部路径 '${relPath}'`);
  }
  return realTarget;
}

function resolveSafePath(relPath) {
  return resolveSafePathForRoot(REAL_WORKSPACE_ROOT, relPath);
}

const IGNORE_NAMES = new Set([
  ".git",
  "node_modules",
  ".next",
  ".venv",
  "__pycache__",
  "dist",
  "build",
  ".DS_Store",
  ".turbo",
  ".cache",
  ".output",
  ".genesis",
  ".genesis_outputs",
]);

// 递归构建目录树
async function buildTree(baseDir, currentDir, depth = 0, maxDepth = 6) {
  if (depth > maxDepth) return [];
  try {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });

    const nodes = [];
    for (const entry of entries) {
      if (IGNORE_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
      const full = path.join(currentDir, entry.name);
      const relPath = path.relative(baseDir, full).split(path.sep).join("/");

      if (entry.isDirectory()) {
        const children = await buildTree(baseDir, full, depth + 1, maxDepth);
        nodes.push({
          name: entry.name,
          path: relPath,
          kind: "directory",
          children,
        });
      } else if (entry.isFile()) {
        let size = 0;
        try {
          const stat = await fs.stat(full);
          size = stat.size;
        } catch {}
        nodes.push({
          name: entry.name,
          path: relPath,
          kind: "file",
          size,
        });
      }
    }
    return nodes;
  } catch {
    return [];
  }
}

// ── RPC 方法分拣执行 ──
const RPC_HANDLERS = {
  // 1. 读取文件
  "fs.readFile": async ({ path: filePath }) => {
    const target = resolveSafePath(filePath);
    const content = await fs.readFile(target, "utf-8");
    return { success: true, content, path: filePath };
  },

  // 2. 写入文件
  "fs.writeFile": async ({ path: filePath, content }) => {
    const target = resolveSafePath(filePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf-8");
    console.log(`\x1b[32m[文件写入]\x1b[0m ${filePath}`);
    return { success: true, path: filePath, bytes: Buffer.byteLength(content, "utf-8") };
  },

  // 3. 行级/字符串差异替换
  "fs.editFile": async ({ path: filePath, old_string, new_string }) => {
    const target = resolveSafePath(filePath);
    const content = await fs.readFile(target, "utf-8");
    if (!content.includes(old_string)) {
      return { success: false, error: "未在目标文件中匹配到待替换的内容 old_string" };
    }
    const updated = content.replace(old_string, new_string);
    await fs.writeFile(target, updated, "utf-8");
    console.log(`\x1b[33m[文件修改]\x1b[0m ${filePath}`);
    return { success: true, path: filePath };
  },

  // 4. 删除文件
  "fs.deleteFile": async ({ path: filePath }) => {
    const target = resolveSafePath(filePath);
    await fs.unlink(target);
    console.log(`\x1b[31m[文件删除]\x1b[0m ${filePath}`);
    return { success: true, path: filePath };
  },

  // 5. 遍历目录平铺列表
  "fs.listDir": async ({ path: dirPath = ".", recursive = false }) => {
    const target = resolveSafePath(dirPath);

    async function scan(currentDir, isRec) {
      const entries = await fs.readdir(currentDir, { withFileTypes: true });
      const items = [];
      for (const entry of entries) {
        if (IGNORE_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
        const full = path.join(currentDir, entry.name);
        const isDir = entry.isDirectory();
        items.push({
          name: entry.name,
          path: path.relative(WORKSPACE_ROOT, full).split(path.sep).join("/"),
          is_dir: isDir,
        });
        if (isRec && isDir && items.length < 200) {
          const sub = await scan(full, true);
          items.push(...sub);
        }
      }
      return items;
    }

    const items = await scan(target, Boolean(recursive));
    return { success: true, items: items.slice(0, 300) };
  },

  // 6. 获取完整多级文件树 (供工作台 FileExplorer 渲染)
  "fs.getTree": async ({ max_depth = 6 } = {}) => {
    const tree = await buildTree(WORKSPACE_ROOT, WORKSPACE_ROOT, 0, max_depth);
    return { success: true, tree };
  },

  // 7. 内容关键词或正则表达式检索
  "fs.grepSearch": async ({
    query,
    path: searchRel = ".",
    case_sensitive = false,
    is_regex = false,
    max_results = 50,
  }) => {
    if (!query) return { success: false, error: "检索关键词 query 不能为空" };
    const target = resolveSafePath(searchRel);

    let regex = null;
    if (is_regex) {
      try {
        regex = new RegExp(query, case_sensitive ? "g" : "gi");
      } catch (e) {
        return { success: false, error: `无效正则表达式: ${e.message}` };
      }
    }

    const matches = [];
    let filesScanned = 0;
    const maxFilesScanned = 1500;

    async function walk(dir, depth = 0) {
      if (depth > 8 || matches.length >= max_results || filesScanned >= maxFilesScanned) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (matches.length >= max_results || filesScanned >= maxFilesScanned) break;
        if (IGNORE_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile()) {
          filesScanned++;
          try {
            const stat = await fs.stat(full);
            if (stat.size > 2 * 1024 * 1024) continue;
            const content = await fs.readFile(full, "utf-8");
            const lines = content.split(/\r?\n/);
            const relFile = path.relative(WORKSPACE_ROOT, full).split(path.sep).join("/");
            for (let i = 0; i < lines.length; i++) {
              if (matches.length >= max_results) break;
              const line = lines[i];
              let isMatch = false;
              if (is_regex && regex) {
                isMatch = regex.test(line);
                regex.lastIndex = 0;
              } else if (!case_sensitive) {
                isMatch = line.toLowerCase().includes(query.toLowerCase());
              } else {
                isMatch = line.includes(query);
              }
              if (isMatch) {
                matches.push({
                  file: relFile,
                  line_number: i + 1,
                  line_content: line.slice(0, 300).trim(),
                });
              }
            }
          } catch {}
        }
      }
    }

    const stat = await fs.stat(target).catch(() => null);
    if (!stat) return { success: false, error: `检索路径不存在: ${searchRel}` };
    if (stat.isFile()) {
      const content = await fs.readFile(target, "utf-8");
      const lines = content.split(/\r?\n/);
      const relFile = path.relative(WORKSPACE_ROOT, target).split(path.sep).join("/");
      for (let i = 0; i < lines.length && matches.length < max_results; i++) {
        const line = lines[i];
        let isMatch = false;
        if (is_regex && regex) {
          isMatch = regex.test(line);
          regex.lastIndex = 0;
        } else if (!case_sensitive) {
          isMatch = line.toLowerCase().includes(query.toLowerCase());
        } else {
          isMatch = line.includes(query);
        }
        if (isMatch) {
          matches.push({ file: relFile, line_number: i + 1, line_content: line.slice(0, 300).trim() });
        }
      }
    } else {
      await walk(target);
    }

    console.log(`\x1b[34m[关键词检索]\x1b[0m "${query}" (匹配 ${matches.length} 处)`);
    return {
      success: true,
      query,
      total_matches: matches.length,
      matches,
      truncated: matches.length >= max_results || filesScanned >= maxFilesScanned,
    };
  },

  // 8. 按文件名或通配符查找文件
  "fs.findByName": async ({
    pattern = "*",
    path: searchRel = ".",
    type = "any",
    max_results = 50,
  }) => {
    if (!pattern) return { success: false, error: "搜索模式 pattern 不能为空" };
    const target = resolveSafePath(searchRel);

    function globToRegex(pat) {
      if (pat === "*") return /.*/;
      const escaped = pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      return new RegExp(`^${escaped}$`, "i");
    }
    const reg = globToRegex(pattern);
    const matches = [];

    async function walk(dir, depth = 0) {
      if (depth > 8 || matches.length >= max_results) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (matches.length >= max_results) break;
        if (IGNORE_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        const isDir = entry.isDirectory();
        const isFile = entry.isFile();
        const relPath = path.relative(WORKSPACE_ROOT, full).split(path.sep).join("/");

        let matchesType = false;
        if (type === "any") matchesType = true;
        else if (type === "dir" || type === "directory") matchesType = isDir;
        else if (type === "file") matchesType = isFile;

        if (matchesType && reg.test(entry.name)) {
          let size = 0;
          if (isFile) {
            try {
              const stat = await fs.stat(full);
              size = stat.size;
            } catch {}
          }
          matches.push({
            name: entry.name,
            path: relPath,
            is_dir: isDir,
            size,
          });
        }

        if (isDir) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(target);
    console.log(`\x1b[34m[文件查找]\x1b[0m "${pattern}" (找到 ${matches.length} 个结果)`);
    return {
      success: true,
      pattern,
      total_matches: matches.length,
      matches,
      truncated: matches.length >= max_results,
    };
  },

  // 9. 本地执行 Shell 命令（仅透传脱敏白名单环境变量，剥离 GENESIS_TOKEN 等敏感凭证）
  "shell.execute": async ({ command, timeout = 60 }) => {
    console.log(`\x1b[36m[命令执行]\x1b[0m ${command}`);
    return new Promise((resolve) => {
      exec(
        command,
        {
          cwd: REAL_WORKSPACE_ROOT,
          timeout: timeout * 1000,
          maxBuffer: 4 * 1024 * 1024,
          env: buildSanitizedShellEnv(),
        },
        (error, stdout, stderr) => {
          if (error && error.killed) {
            resolve({
              success: false,
              error: `执行超时 (超过 ${timeout} 秒)`,
              stdout,
              stderr,
              exit_code: 124,
            });
            return;
          }
          resolve({
            success: !error,
            stdout: stdout || "",
            stderr: stderr || "",
            exit_code: error ? error.code || 1 : 0,
          });
        }
      );
    });
  },

  // 10. 心跳保活
  "bridge.ping": async () => {
    return { pong: Date.now() };
  },
};

// ── 白名单子进程环境变量构建（剥离 GENESIS_TOKEN 等敏感机密）──
const ALLOWED_SHELL_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "COLORTERM",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PWD",
  "NODE_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
]);

export function isAllowedRpcMethod(method) {
  return typeof method === "string" && Object.hasOwn(RPC_HANDLERS, method);
}

/**
 * @param {Record<string, string | undefined>} [sourceEnv]
 * @returns {Record<string, string>}
 */
export function buildSanitizedShellEnv(sourceEnv = process.env) {
  /** @type {Record<string, string>} */
  const safe = { FORCE_COLOR: "0" };
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (/(?:SECRET|TOKEN|PASSWORD|API_KEY|APIKEY|CREDENTIAL|AUTH)/i.test(upper)) {
      continue;
    }
    if (ALLOWED_SHELL_ENV_KEYS.has(upper) || upper.startsWith("LC_") || upper.startsWith("XDG_")) {
      safe[key] = val;
    }
  }
  return safe;
}

// ── 格式化 WebSocket URL（不再将 Token 暴露在 URL Query 中，默认升级 wss://）──
export function getWsUrl(serverUrl) {
  let raw = String(serverUrl || "").trim();
  if (!/^https?:\/\//i.test(raw) && !/^wss?:\/\//i.test(raw)) {
    raw = `https://${raw}`;
  }
  let url = raw.replace(/^http(s)?:\/\//i, (m) =>
    m.toLowerCase().startsWith("https") ? "wss://" : "ws://"
  );
  url = url.replace(/\/+$/, "");
  return `${url}/api/bridge/ws`;
}

let reconnectAttempt = 0;
const BASE_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 60000;
const HEARTBEAT_INTERVAL_MS = 25000;
const HEARTBEAT_TIMEOUT_MS = 10000;

// ── 建立反向长连接隧道 ──
function connect() {
  const wsUrl = getWsUrl(config.server);
  console.log(`\n\x1b[1m⚡ 正在连接 Genesis 云端网关...\x1b[0m`);
  console.log(`  - 目标地址: ${config.server}`);
  console.log(`  - 本地工作区: ${REAL_WORKSPACE_ROOT}\n`);

  const ws = new WebSocket(wsUrl);
  let heartbeatTimer = null;
  let pongTimeoutTimer = null;

  const clearTimers = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pongTimeoutTimer) {
      clearTimeout(pongTimeoutTimer);
      pongTimeoutTimer = null;
    }
  };

  const safeSend = (payloadObj) => {
    if (ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(JSON.stringify(payloadObj));
      return true;
    } catch (err) {
      console.warn(`\x1b[33m[发送失败]\x1b[0m ${err.message || err}`);
      return false;
    }
  };

  ws.addEventListener("open", () => {
    console.log("\x1b[32m✔ 物理连接握手成功，正在通过首帧认证注册本地节点元数据...\x1b[0m");
    safeSend({
      type: "bridge_hello",
      token: config.token,
      metadata: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        cwd: REAL_WORKSPACE_ROOT,
        node_version: process.version,
      },
    });
  });

  ws.addEventListener("message", async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "bridge_pong") {
      if (pongTimeoutTimer) {
        clearTimeout(pongTimeoutTimer);
        pongTimeoutTimer = null;
      }
      return;
    }

    if (msg.type === "bridge_ready") {
      reconnectAttempt = 0;
      console.log(`\x1b[32m✔ 隧道已就绪！云端 Agent 现在可以实时编辑与操作你的本地代码。\x1b[0m`);
      console.log(`  工作区挂载目录: ${REAL_WORKSPACE_ROOT}`);
      console.log(`  保持当前终端运行，按 Ctrl+C 可断开。\n`);
      clearTimers();
      heartbeatTimer = setInterval(() => {
        if (!safeSend({ type: "bridge_ping", ts: Date.now() })) {
          return;
        }
        if (pongTimeoutTimer) clearTimeout(pongTimeoutTimer);
        pongTimeoutTimer = setTimeout(() => {
          console.warn("\x1b[33m! 心跳响应超时，主动断开并重连...\x1b[0m");
          try {
            ws.close(4000, "heartbeat timeout");
          } catch {}
        }, HEARTBEAT_TIMEOUT_MS);
      }, HEARTBEAT_INTERVAL_MS);
      return;
    }

    const { id, method, params } = msg;
    if (!id || typeof method !== "string" || !method) return;

    const handler = isAllowedRpcMethod(method) ? RPC_HANDLERS[method] : null;
    let result = null;
    let error = null;

    if (!handler) {
      error = `未知的方法指令: ${method}`;
    } else {
      try {
        result = await handler(params || {});
      } catch (err) {
        error = err.message || String(err);
      }
    }

    // 回传 RPC 结果给云端（发送前校验 OPEN 状态避免断连抛未捕获异常）
    safeSend({
      id,
      result,
      error,
    });
  });

  ws.addEventListener("close", (event) => {
    clearTimers();
    if (event.code === 1008) {
      console.error("\x1b[31m[鉴权失败] Token 无效或已过期 (code: 1008)，已停止重连。\x1b[0m");
      return;
    }
    const backoffMs = Math.min(BASE_RECONNECT_MS * 2 ** reconnectAttempt, MAX_RECONNECT_MS);
    reconnectAttempt += 1;
    console.log(
      `\x1b[33m! 隧道连接已断开 (code: ${event.code})，${Math.round(backoffMs / 1000)} 秒后自动重连 (第 ${reconnectAttempt} 次)...\x1b[0m`
    );
    setTimeout(connect, backoffMs);
  });

  ws.addEventListener("error", (err) => {
    console.error(`\x1b[31m[连接异常]\x1b[0m ${err.message || "无法连接到云端网关"}`);
  });
}

export function startCli() {
  config = parseArgs();
  WORKSPACE_ROOT = path.resolve(expandHomeDir(config.dir));

  if (!config.token) {
    console.error("\x1b[31m[错误] 必须提供身份凭证 --token <jwt>\x1b[0m");
    console.error("请前往 Genesis 网页端「设置 -> Bridge」页面复制你的登录 Token。");
    console.error("\x1b[33m运行示例:\x1b[0m");
    console.error(
      `  node ~/.genesis/bridge.mjs --server "${config.server}" --token "<你的Token>" --dir "${WORKSPACE_ROOT}"\n`
    );
    process.exit(1);
  }

  if (!fsSync.existsSync(WORKSPACE_ROOT)) {
    console.error(`\x1b[31m[错误] 指定的工作区目录不存在: ${WORKSPACE_ROOT}\x1b[0m`);
    process.exit(1);
  }

  REAL_WORKSPACE_ROOT = fsSync.realpathSync(WORKSPACE_ROOT);
  connect();
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
  }
}

if (isMainModule(import.meta.url)) {
  startCli();
}
