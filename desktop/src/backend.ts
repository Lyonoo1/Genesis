import { app } from "electron";
import { spawn, ChildProcess } from "child_process";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import net from "net";
import http from "http";
import treeKill from "tree-kill";

/**
 * Sidecar 启动环境白名单：仅透传基础操作系统/代理/SSL 运行时变量，
 * 彻底阻断外部 SQLITE_DB_PATH、JWT_SECRET、STANDALONE_MODE 等敏感环境变量劫持。
 */
const ALLOWED_SIDECAR_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "USERNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SHELL",
  "TERM",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PROGRAMDATA",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

export function buildSafeSidecarEnv(
  sourceEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string>
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_SIDECAR_ENV_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      safeEnv[key] = val;
    }
  }
  return {
    ...safeEnv,
    ...overrides,
  };
}

/**
 * 生成 32 字节（64 位十六进制）高熵随机 IPC 共享密钥，用于保护 /api/auth/silent-login
 */
export function generateIpcSecret(): string {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * 在用户应用数据目录持久化高熵 JWT_SECRET（>=32 字节），
 * 满足生产模式安全校验并保证桌面端重启后已加密存储的模型 API Key 可持续解密。
 */
export function ensurePersistentJwtSecret(userDataPath: string): string {
  fs.mkdirSync(userDataPath, { recursive: true });
  const secretPath = path.join(userDataPath, ".jwt_secret");
  try {
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, "utf-8").trim();
      if (existing.length >= 32) {
        return existing;
      }
    }
  } catch (err) {
    console.warn("[Genesis Desktop] 读取持久化 JWT 密钥异常，将重新生成:", err);
  }

  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(secretPath, generated, {
      encoding: "utf-8",
      mode: 0o600,
    });
  } catch (err) {
    console.warn("[Genesis Desktop] 写入持久化 JWT 密钥文件失败:", err);
  }
  return generated;
}

/**
 * 跨平台寻找可用空闲端口 (原生零外部依赖实现，避免 ESM 模块在 CommonJS 中的导入陷阱)
 */
export function getAvailablePort(preferredPort = 8000): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();

    server.on("error", (err: any) => {
      if (err.code === "EADDRINUSE") {
        // 首选端口被占用，使用操作系统分配随机空闲端口 (端口 0)
        const fallbackServer = net.createServer();
        fallbackServer.unref();
        fallbackServer.on("error", reject);
        fallbackServer.listen(0, "127.0.0.1", () => {
          const port = (fallbackServer.address() as net.AddressInfo).port;
          fallbackServer.close(() => resolve(port));
        });
      } else {
        reject(err);
      }
    });

    server.listen(preferredPort, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

export interface EngineCommandInfo {
  command: string;
  args: string[];
  isPythonFallback: boolean;
  cwd: string;
}

/**
 * 获取 Python 引擎启动命令与参数
 * 支持三种模式自动降级探测：
 * 1. 打包形态 (Packaged App)：加载 Resources/bin/genesis-engine[.exe]
 * 2. 开发调试形态且已编译二进制：加载 desktop/bin/genesis-engine[.exe]
 * 3. 本地快速开发模式：无编译二进制时回退使用 api/.venv/bin/python main.py
 */
export function getEngineCommand(): EngineCommandInfo {
  const isDev = !app.isPackaged;
  const binaryName =
    process.platform === "win32" ? "genesis-engine.exe" : "genesis-engine";

  if (!isDev) {
    const packagedBin = path.join(process.resourcesPath, "bin", binaryName);
    if (process.platform !== "win32" && fs.existsSync(packagedBin)) {
      try {
        fs.chmodSync(packagedBin, 0o755);
      } catch {}
    }
    return {
      command: packagedBin,
      args: [],
      isPythonFallback: false,
      cwd: path.dirname(packagedBin),
    };
  }

  const genesisApiDir = path.resolve(__dirname, "../../api");
  const genesisMainPy = path.join(genesisApiDir, "main.py");
  const localBin = path.resolve(__dirname, "..", "bin", binaryName);
  const preferCompiled = process.env.GENESIS_USE_COMPILED_ENGINE === "1";

  // 开发环境：默认优先运行最新 Python 源码，防止陈旧的 bin/genesis-engine 掩盖后端改动
  if (!preferCompiled && fs.existsSync(genesisMainPy)) {
    const venvPythonPosix = path.join(genesisApiDir, ".venv", "bin", "python");
    const venvPythonWin = path.join(genesisApiDir, ".venv", "Scripts", "python.exe");

    let pythonExec = process.platform === "win32" ? "python" : "python3";
    if (process.platform === "win32" && fs.existsSync(venvPythonWin)) {
      pythonExec = venvPythonWin;
    } else if (process.platform !== "win32" && fs.existsSync(venvPythonPosix)) {
      pythonExec = venvPythonPosix;
    }

    return {
      command: pythonExec,
      args: ["main.py"],
      isPythonFallback: true,
      cwd: genesisApiDir,
    };
  }

  // 显式要求使用编译二进制或不存在源码目录时，加载本地已编译二进制
  if (fs.existsSync(localBin)) {
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(localBin, 0o755);
      } catch {}
    }
    return {
      command: localBin,
      args: [],
      isPythonFallback: false,
      cwd: path.dirname(localBin),
    };
  }

  // 最终兜底
  return {
    command: process.platform === "win32" ? "python" : "python3",
    args: ["main.py"],
    isPythonFallback: true,
    cwd: genesisApiDir,
  };
}

/**
 * 启动 Python 后端侧车并绑定生命周期（强制绑定 127.0.0.1 并注入本次启动专属 IPC Secret）
 */
export function startBackendProcess(
  port: number,
  userDataPath: string,
  ipcSecret: string = generateIpcSecret()
): ChildProcess {
  const engineInfo = getEngineCommand();
  console.log(
    `[Genesis Desktop] 启动后端服务: ${engineInfo.command} ${engineInfo.args.join(
      " "
    )} on 127.0.0.1:${port} (fallback=${engineInfo.isPythonFallback})`
  );

  fs.mkdirSync(userDataPath, { recursive: true });
  const userHome = app.getPath("home");
  const persistentJwtSecret = ensurePersistentJwtSecret(userDataPath);

  const webOutDir = app.isPackaged
    ? path.join(process.resourcesPath, "web_dist")
    : path.resolve(__dirname, "../../web/out");

  const env = buildSafeSidecarEnv(process.env, {
    HOST: "127.0.0.1",
    PORT: port.toString(),
    ENVIRONMENT: "production",
    STANDALONE_MODE: "true",
    GENESIS_IPC_SECRET: ipcSecret,
    JWT_SECRET: persistentJwtSecret,
    GENESIS_DATA_DIR: userDataPath,
    PYTHONUNBUFFERED: "1",
    PARENT_PID: process.pid.toString(),
    ...(fs.existsSync(webOutDir) ? { WEB_DIST_PATH: webOutDir } : {}),
  });

  const proc = spawn(engineInfo.command, engineInfo.args, {
    cwd: engineInfo.isPythonFallback ? engineInfo.cwd : userHome,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  proc.stdout?.on("data", (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.log(`[Engine stdout] ${msg}`);
  });

  proc.stderr?.on("data", (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error(`[Engine stderr] ${msg}`);
  });

  proc.on("error", (err) => {
    console.error("[Genesis Desktop] 后端子进程启动异常:", err);
  });

  proc.on("exit", (code, signal) => {
    console.log(
      `[Genesis Desktop] 后端子进程已退出 code=${code}, signal=${signal}`
    );
  });

  return proc;
}

/**
 * 轮询健康探针 /api/health 直至服务完全就绪
 */
export function waitForBackendReady(
  url: string,
  proc?: ChildProcess | null,
  maxAttempts = 60,
  intervalMs = 500
): Promise<void> {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    let isDone = false;
    let lastStderr = "";
    let timer: NodeJS.Timeout | null = null;
    let activeReq: http.ClientRequest | null = null;

    const onStderrData = (chunk: Buffer | string) => {
      lastStderr += chunk.toString();
      if (lastStderr.length > 2000) {
        lastStderr = lastStderr.slice(-2000);
      }
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeReq) {
        try {
          activeReq.destroy();
        } catch {}
        activeReq = null;
      }
      if (proc) {
        proc.stderr?.off("data", onStderrData);
        proc.off("exit", onProcExit);
      }
    };

    const finishResolve = () => {
      if (isDone) return;
      isDone = true;
      cleanup();
      resolve();
    };

    const finishReject = (err: Error) => {
      if (isDone) return;
      isDone = true;
      cleanup();
      reject(err);
    };

    const onProcExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finishReject(
        new Error(
          `后端服务子进程异常提前退出 (code=${code}, signal=${signal}):\n${lastStderr || "无详细错误日志"}`
        )
      );
    };

    if (proc) {
      proc.stderr?.on("data", onStderrData);
      proc.once("exit", onProcExit);
    }

    const scheduleNext = () => {
      if (isDone) return;
      timer = setTimeout(check, intervalMs);
    };

    const check = () => {
      if (isDone) return;
      attempts++;
      const req = http.get(url, (res) => {
        activeReq = null;
        res.resume();
        if (res.statusCode === 200) {
          finishResolve();
        } else if (attempts >= maxAttempts) {
          finishReject(new Error(`后端服务状态码异常 (${res.statusCode}): ${url}`));
        } else {
          scheduleNext();
        }
      });
      activeReq = req;

      req.on("error", (err) => {
        activeReq = null;
        if (isDone) return;
        if (attempts >= maxAttempts) {
          finishReject(
            new Error(
              `后端服务未能按时就绪 (超时 ${maxAttempts * intervalMs}ms): ${err.message}`
            )
          );
        } else {
          scheduleNext();
        }
      });

      req.setTimeout(Math.max(100, intervalMs - 50), () => {
        req.destroy();
      });
    };

    check();
  });
}

/**
 * 跨平台优雅销毁后端进程树：先 SIGTERM 给 FastAPI lifespan 3 秒清理 PTY/后台任务与 WAL 刷盘，
 * 超时再降级 treeKill SIGKILL 并带硬超时兜底，防止阻塞 Electron 退出。
 */
export function stopBackendProcess(
  proc: ChildProcess | null,
  gracefulTimeoutMs = 3000,
  forceKillTimeoutMs = 3000
): Promise<void> {
  return new Promise((resolve) => {
    if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }

    const pid = proc.pid;
    let settled = false;
    let gracefulTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;

    const done = () => {
      if (settled) return;
      settled = true;
      if (gracefulTimer) clearTimeout(gracefulTimer);
      if (hardTimer) clearTimeout(hardTimer);
      proc.off("exit", onExit);
      resolve();
    };

    const onExit = () => {
      console.log(`[Genesis Desktop] 后端进程 PID=${pid} 已优雅退出`);
      done();
    };

    proc.once("exit", onExit);
    console.log(`[Genesis Desktop] 正在向后端进程 PID=${pid} 发送优雅停机信号 (SIGTERM)...`);

    try {
      proc.kill("SIGTERM");
    } catch (err) {
      console.warn(`[Genesis Desktop] 发送 SIGTERM 异常 pid=${pid}:`, err);
    }

    gracefulTimer = setTimeout(() => {
      if (settled) return;
      console.warn(
        `[Genesis Desktop] 后端进程 PID=${pid} 优雅退出超时 (${gracefulTimeoutMs}ms)，降级强杀进程树 (SIGKILL)...`
      );
      hardTimer = setTimeout(() => {
        console.warn(`[Genesis Desktop] treeKill 强杀超时 (${forceKillTimeoutMs}ms)，强制放行退出`);
        done();
      }, forceKillTimeoutMs);

      treeKill(pid, "SIGKILL", (err) => {
        if (err) {
          console.warn(`[Genesis Desktop] treeKill 异常 pid=${pid}:`, err);
        } else {
          console.log(`[Genesis Desktop] 后端进程树 PID=${pid} 已强杀清理`);
        }
        done();
      });
    }, gracefulTimeoutMs);
  });
}
