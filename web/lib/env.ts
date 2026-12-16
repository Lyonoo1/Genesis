import type { ElectronAPI } from "@/types/electron";

/**
 * 获取当前窗口注入的 Electron Preload API（SSR/Web 环境下返回 undefined）
 */
export function getElectronAPI(): ElectronAPI | undefined {
  if (typeof window === "undefined") return undefined;
  return window.electronAPI;
}

/**
 * 统一的双端运行时判定：
 * 仅认可 preload 显式注入的 `window.electronAPI?.isDesktop`，
 * 禁止通过 `NEXT_PUBLIC_BASE_PATH === ""` 误判根路径 Web 部署。
 */
export function isElectronDesktop(): boolean {
  return typeof window !== "undefined" && Boolean(window.electronAPI?.isDesktop);
}

/**
 * 判断当前是否运行在 macOS 桌面端（用于顶部红绿灯按钮安全区留白）
 */
export function isElectronMac(): boolean {
  if (typeof window === "undefined") return false;
  const api = window.electronAPI;
  if (!api?.isDesktop) return false;
  return api.platform === "darwin" || /Mac/i.test(navigator.userAgent);
}

/**
 * 获取当前应用配置的 basePath（规范化去除末尾斜杠）
 * - Web 默认 `/genesis`（或读取 `NEXT_PUBLIC_BASE_PATH`）
 * - 桌面端构建注入 `NEXT_PUBLIC_BASE_PATH=""`
 */
export function getBasePath(): string {
  const raw =
    process.env.NEXT_PUBLIC_BASE_PATH !== undefined
      ? process.env.NEXT_PUBLIC_BASE_PATH
      : "/genesis";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * 为内部路由或相对静态路径拼接 basePath，防止双斜杠或重复拼接
 */
export function withBasePath(path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const basePath = getBasePath();
  if (!basePath) return normalizedPath;
  if (
    normalizedPath === basePath ||
    normalizedPath.startsWith(`${basePath}/`)
  ) {
    return normalizedPath;
  }
  return `${basePath}${normalizedPath}`;
}

/**
 * 获取 Web 端可选配置的 Supabase Studio URL（桌面端或未配置时返回空串）
 */
export function getSupabaseStudioUrl(): string {
  if (isElectronDesktop()) return "";
  const raw = (process.env.NEXT_PUBLIC_SUPABASE_STUDIO_URL || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin + parsed.pathname.replace(/\/+$/, "");
    }
  } catch {
    return "";
  }
  return "";
}
