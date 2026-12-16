import {
  getBasePath as getEnvBasePath,
  getElectronAPI as getEnvElectronAPI,
  isElectronDesktop,
  withBasePath,
} from "@/lib/env";
import type { ElectronAPI } from "@/types/electron";

export function getBasePath(): string {
  return getEnvBasePath();
}

export function getApiBaseUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (envUrl !== undefined && envUrl !== "") {
    return envUrl.replace(/\/+$/, "");
  }
  const bp = getBasePath();
  if (typeof window !== "undefined") {
    // 浏览器运行环境：默认带上二级目录前缀 (如 /genesis)；桌面端为空串时使用同源相对路径 ""
    return bp;
  }
  return "http://localhost:8000";
}

export type ElectronDesktopAPI = Partial<ElectronAPI>;

export function getElectronAPI(): ElectronAPI | undefined {
  return getEnvElectronAPI();
}

export function getAuthToken(): string {
  if (typeof window === "undefined") return "";
  return localStorage.getItem("genesis_auth_token") || "";
}

let inFlightSilentLogin: Promise<string | null> | null = null;

async function refreshDesktopTokenSingleFlight(
  electronAPI: ElectronDesktopAPI
): Promise<string | null> {
  if (inFlightSilentLogin) {
    return inFlightSilentLogin;
  }
  inFlightSilentLogin = (async () => {
    try {
      const data = await electronAPI.silentLogin?.();
      if (data?.access_token) {
        localStorage.setItem("genesis_auth_token", data.access_token);
        const maxAge = data.expires_in || 43200;
        document.cookie = `genesis_auth_token=${encodeURIComponent(
          data.access_token
        )}; path=/; max-age=${maxAge}; SameSite=Lax;`;
        return data.access_token;
      }
      return null;
    } catch {
      return null;
    } finally {
      inFlightSilentLogin = null;
    }
  })();
  return inFlightSilentLogin;
}

function createCombinedSignal(
  externalSignal: AbortSignal | null | undefined,
  timeoutSignal: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  if (!externalSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") {
    return {
      signal: anyFn([externalSignal, timeoutSignal]),
      cleanup: () => {},
    };
  }
  const merged = new AbortController();
  const onExternalAbort = () => merged.abort(externalSignal.reason);
  const onTimeoutAbort = () => merged.abort(timeoutSignal.reason);
  if (externalSignal.aborted) {
    merged.abort(externalSignal.reason);
  } else if (timeoutSignal.aborted) {
    merged.abort(timeoutSignal.reason);
  } else {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });
  }
  return {
    signal: merged.signal,
    cleanup: () => {
      externalSignal.removeEventListener("abort", onExternalAbort);
      timeoutSignal.removeEventListener("abort", onTimeoutAbort);
    },
  };
}

export async function apiFetch<T>(
  endpoint: string,
  options: RequestInit & { timeout?: number; _authRetried?: boolean } = {}
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const url = `${baseUrl}${endpoint.startsWith("/") ? "" : "/"}${endpoint}`;
  const token = getAuthToken();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers as Record<string, string> | undefined),
  };

  const controller = new AbortController();
  const timeoutMs = options.timeout ?? 15000;
  const timeoutId = setTimeout(() => {
    controller.abort(new Error("请求超时，服务未在规定时间内响应"));
  }, timeoutMs);
  const combined = createCombinedSignal(options.signal, controller.signal);

  try {
    const res = await fetch(url, {
      ...options,
      headers,
      signal: combined.signal,
    });

    if (!res.ok) {
      // Token 过期或无效时，仅真实 Electron 桌面端通过单飞锁触发一次 silentLogin 续期
      if (res.status === 401 && typeof window !== "undefined") {
        const electronAPI = getElectronAPI();
        const isDesktopEnv =
          isElectronDesktop() &&
          typeof electronAPI?.silentLogin === "function";
        if (
          isDesktopEnv &&
          electronAPI &&
          !options._authRetried &&
          !endpoint.includes("/auth/silent-login")
        ) {
          const refreshedToken = await refreshDesktopTokenSingleFlight(electronAPI);
          if (refreshedToken) {
            return apiFetch<T>(endpoint, { ...options, _authRetried: true });
          }
        }

        try {
          const { resetAllUserStores } = await import("@/stores/resetAllUserStores");
          resetAllUserStores();
        } catch {
          localStorage.removeItem("genesis_auth_token");
        }
        document.cookie =
          "genesis_auth_token=; path=/; max-age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax";
        window.location.href = withBasePath("/login");
        throw new Error("Session expired");
      }
      const errorData = await res.json().catch(() => ({}));
      const errMsg =
        errorData?.error?.message ||
        (typeof errorData?.detail === "string" ? errorData.detail : undefined) ||
        `HTTP ${res.status}`;
      throw new Error(errMsg);
    }

    return res.json();
  } finally {
    clearTimeout(timeoutId);
    combined.cleanup();
  }
}
