import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import { ChildProcess } from "child_process";
import http from "http";
import path from "path";
import {
  generateIpcSecret,
  getAvailablePort,
  startBackendProcess,
  waitForBackendReady,
  stopBackendProcess,
} from "./backend";

let mainWindow: BrowserWindow | null = null;
let backendProcess: ChildProcess | null = null;
let backendPort: number | null = null;
let backendIpcSecret: string | null = null;
let isQuitting = false;
let isDirectoryDialogOpen = false;
let cspRegistered = false;

function isPreviewRoutePath(pathname: string): boolean {
  return (
    pathname === "/api/preview" ||
    pathname.startsWith("/api/preview/") ||
    pathname === "/preview" ||
    pathname.startsWith("/preview/")
  );
}

/**
 * 严格校验目标 URL 是否为本地 Sidecar 的可信主应用页面（同源且非不可信 /api/preview 预览路由）
 */
function isTrustedAppFrameUrl(
  rawUrl: string | undefined | null,
  port: number | null
): boolean {
  if (!rawUrl || !port) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" || parsed.origin !== `http://127.0.0.1:${port}`) {
      return false;
    }
    return !isPreviewRoutePath(parsed.pathname);
  } catch {
    return false;
  }
}

function isTrustedMainFrameSender(
  senderFrame: Electron.WebFrameMain | null | undefined,
  port: number | null
): boolean {
  if (!mainWindow || !senderFrame || !port) return false;
  if (senderFrame !== mainWindow.webContents.mainFrame) {
    return false;
  }
  return isTrustedAppFrameUrl(senderFrame.url, port);
}

/**
 * 仅允许安全外部链接 (http/https) 通过系统浏览器打开，并妥善捕获异常
 */
function openExternalSafely(rawUrl: string): void {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      shell.openExternal(parsed.toString()).catch((err) => {
        console.warn("[Genesis Desktop] 打开外部链接失败:", err);
      });
    }
  } catch {
    // 忽略非法 URL
  }
}

/**
 * 主进程携带启动期随机 GENESIS_IPC_SECRET 代发 /api/auth/silent-login，
 * 彻底避免 IPC Secret 暴露给渲染进程 JS。
 */
function requestSilentLoginFromSidecar(
  port: number,
  ipcSecret: string
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/silent-login",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Genesis-IPC-Secret": ipcSecret,
        },
        timeout: 5000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            console.warn(
              `[Genesis Desktop] Sidecar silent-login 返回异常状态码: ${res.statusCode}`
            );
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      }
    );

    req.on("error", (err) => {
      console.warn("[Genesis Desktop] Sidecar silent-login 请求异常:", err);
      resolve(null);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

// 注册 IPC：原生操作系统文件夹选择器 (强制校验主帧同源且非预览路由 + 防重入锁)
ipcMain.handle("dialog:openDirectory", async (event) => {
  if (!mainWindow || !isTrustedMainFrameSender(event.senderFrame, backendPort)) {
    console.warn("[Genesis Desktop] 拒绝不可信来源调用 dialog:openDirectory:", event.senderFrame?.url);
    return null;
  }
  if (isDirectoryDialogOpen) {
    return null;
  }
  isDirectoryDialogOpen = true;
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择项目工作区文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths.length) {
      return null;
    }
    const fullPath = result.filePaths[0];
    const name = path.basename(fullPath);
    return { path: fullPath, name };
  } finally {
    isDirectoryDialogOpen = false;
  }
});

// 注册 IPC：受主帧同源保护的桌面端静默登录代理通道（严禁子 iframe 或预览页调用）
ipcMain.handle("auth:silentLogin", async (event) => {
  if (
    !backendPort ||
    !backendIpcSecret ||
    !isTrustedMainFrameSender(event.senderFrame, backendPort)
  ) {
    console.warn("[Genesis Desktop] 拒绝不可信来源调用 auth:silentLogin:", event.senderFrame?.url);
    return null;
  }
  return requestSilentLoginFromSidecar(backendPort, backendIpcSecret);
});

function installDesktopCsp(port: number): void {
  if (cspRegistered) return;
  cspRegistered = true;

  const localOrigin = `http://127.0.0.1:${port}`;
  const localWsOrigin = `ws://127.0.0.1:${port}`;
  const cspValue = [
    `default-src 'self' ${localOrigin}`,
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: ${localOrigin}`,
    `style-src 'self' 'unsafe-inline' ${localOrigin}`,
    `img-src 'self' data: blob: https: http: ${localOrigin}`,
    `font-src 'self' data: ${localOrigin}`,
    `connect-src 'self' ${localOrigin} ${localWsOrigin} https: http: ws: wss:`,
    `worker-src 'self' blob: ${localOrigin}`,
    `frame-src 'self' ${localOrigin} http: https:`,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    try {
      const parsed = new URL(details.url);
      const isAppOrigin =
        parsed.protocol === "http:" && parsed.origin === localOrigin;
      const isPreviewRoute = isPreviewRoutePath(parsed.pathname);
      if (isAppOrigin && !isPreviewRoute) {
        const headers = { ...(details.responseHeaders || {}) };
        headers["Content-Security-Policy"] = [cspValue];
        headers["X-Content-Type-Options"] = ["nosniff"];
        callback({ responseHeaders: headers });
        return;
      }
    } catch {
      // ignore malformed URL
    }
    callback({ responseHeaders: details.responseHeaders });
  });
}

// 单实例锁：防止用户重复打开多个桌面应用实例
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function createWindow(port: number) {
  installDesktopCsp(port);

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: "Genesis",
    titleBarStyle: process.platform === "darwin" ? "hidden" : "default",
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 16, y: 14 } } : {}),
    backgroundColor: "#0d0f12",
    show: false, // 先隐藏，加载完成后优雅淡入显示
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  // 严格拦截新窗口打开：严禁为 /api/preview 等不可信预览页开启带 preload 的 Electron 窗口；外链交由系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { action: "deny" };
      }
      if (parsed.protocol === "http:" && parsed.origin === `http://127.0.0.1:${port}`) {
        if (isPreviewRoutePath(parsed.pathname)) {
          // 预览页在新窗口打开时绝不进入带 preload 的 Electron 窗口，交由系统外部浏览器隔离展示
          openExternalSafely(url);
          return { action: "deny" };
        }
        return { action: "allow" };
      }
      openExternalSafely(url);
      return { action: "deny" };
    } catch {
      return { action: "deny" };
    }
  });

  // 严格拦截一切非同源或预览路径主帧导航，杜绝点击恶意链接劫持应用上下文
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isTrustedAppFrameUrl(url, port)) {
      return;
    }
    event.preventDefault();
    openExternalSafely(url);
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  const appUrl = `http://127.0.0.1:${port}/`;
  console.log(`[Genesis Desktop] 正在载入主界面: ${appUrl}`);
  await mainWindow.loadURL(appUrl);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

async function bootstrap() {
  try {
    // 1. 获取本地可用端口并生成本次启动专属随机 IPC Secret
    backendPort = await getAvailablePort(8000);
    backendIpcSecret = generateIpcSecret();
    const userDataPath = app.getPath("userData");

    console.log(`[Genesis Desktop] 选定端口: ${backendPort}, 数据目录: ${userDataPath}`);

    // 2. 启动 Python 后端 Sidecar
    backendProcess = startBackendProcess(backendPort, userDataPath, backendIpcSecret);

    // 3. 探针轮询 /api/health
    const healthUrl = `http://127.0.0.1:${backendPort}/api/health`;
    console.log(`[Genesis Desktop] 等待健康探针响应: ${healthUrl}`);
    await waitForBackendReady(healthUrl, backendProcess, 60, 500);
    console.log("[Genesis Desktop] 后端引擎健康探针就绪");

    // 4. 打开主窗口
    await createWindow(backendPort);
  } catch (err: any) {
    console.error("[Genesis Desktop] 启动阶段遇到严重错误:", err);
    dialog.showErrorBox(
      "Genesis 启动失败",
      `后端引擎未能启动或就绪超时。\n\n错误详情: ${err.message || err}`
    );
    await cleanupAndExit();
  }
}

async function cleanupAndExit() {
  if (isQuitting) return;
  isQuitting = true;
  if (backendProcess) {
    await stopBackendProcess(backendProcess);
    backendProcess = null;
  }
  app.quit();
}

if (gotTheLock) {
  app.whenReady().then(bootstrap);
}

app.on("activate", async () => {
  if (BrowserWindow.getAllWindows().length === 0 && backendPort) {
    await createWindow(backendPort);
  }
});

app.on("before-quit", async (event) => {
  if (!isQuitting && backendProcess) {
    event.preventDefault();
    await cleanupAndExit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    cleanupAndExit();
  }
});
