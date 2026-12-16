import { useCanvasStore } from "./useCanvasStore";
import { useChatStore } from "./useChatStore";
import { useModelConfigStore } from "./useModelConfigStore";
import { useSessionStore } from "./useSessionStore";
import { useWorkbenchStore } from "./useWorkbenchStore";
import { setCachedLocalFileTree } from "@/hooks/useLocalWorkspace";

const STATIC_LOCAL_STORAGE_KEYS = [
  "genesis_auth_token",
  "genesis_logout_timestamp",
  "genesis_custom_models_v2",
  "genesis-workbench-tabs-state",
  "genesis-workbench-owner-uid",
];

const LOCAL_STORAGE_KEY_PREFIXES = [
  "genesis_custom_models_",
  "genesis_sessions_cache_",
  "genesis_projects_cache_",
];

/**
 * 登出/切换账号时统一清空所有用户态内存 Store 与关联 localStorage / IndexedDB 缓存，
 * 防止多租户或同浏览器切换账号后残留前一位用户的会话、工作台、文件句柄与模型配置。
 */
export function resetAllUserStores(): void {
  try {
    useChatStore.getState().resetChatStore();
  } catch {}
  try {
    useSessionStore.getState().resetSessionStore();
  } catch {}
  try {
    useWorkbenchStore.getState().resetWorkbenchStore();
  } catch {}
  try {
    useCanvasStore.getState().resetCanvasStore();
  } catch {}
  try {
    useModelConfigStore.getState().resetModelConfigStore();
  } catch {}
  try {
    setCachedLocalFileTree([]);
  } catch {}

  if (typeof window !== "undefined") {
    try {
      for (const key of STATIC_LOCAL_STORAGE_KEYS) {
        localStorage.removeItem(key);
      }
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (
          key &&
          LOCAL_STORAGE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
        ) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        localStorage.removeItem(key);
      }
    } catch {}

    // 清理本地目录句柄 IndexedDB，避免切换账号/重新登录后残留前一个用户的默认目录树
    try {
      if (typeof indexedDB !== "undefined") {
        indexedDB.deleteDatabase("GenesisWorkspaceDB");
      }
    } catch {}
  }
}
