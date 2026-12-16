import { create } from "zustand";
import {
  fetchModelsApi,
  saveModelApi,
  deleteModelApi,
} from "@/lib/api/models";
import { extractUserIdFromJwt } from "@/lib/security";

export interface CustomModelConfig {
  id: string;
  name: string; // 显示名称，如 "DeepSeek V3"
  modelId: string; // 实际模型名，如 "deepseek-chat"
  provider: "openai" | "anthropic"; // 协议标准
  baseUrl: string; // API Base URL
  apiKey: string; // 仅用于表单提交时的内存态字段，绝不持久化到 localStorage
  maskedApiKey?: string; // 后端返回的脱敏掩码（如 sk-****abcd）
  hasApiKey?: boolean; // 后端是否已加密保存该模型密钥
  isDefault?: boolean; // 是否设为默认
  temperature?: number;
  maxTokens?: number;
  contextWindow?: number; // 最大上下文容量，如 1048576 (1M)
}

const LEGACY_STORAGE_KEY = "genesis_custom_models_v2";
const STORAGE_KEY_PREFIX = "genesis_custom_models_v3_";

function getUserStorageKey(): string {
  if (typeof window === "undefined") {
    return `${STORAGE_KEY_PREFIX}anonymous`;
  }
  const token = localStorage.getItem("genesis_auth_token");
  const uid = extractUserIdFromJwt(token);
  return `${STORAGE_KEY_PREFIX}${uid}`;
}

function maskLocalHint(rawKey: string): string {
  const cleaned = (rawKey || "").trim();
  if (!cleaned) return "";
  if (cleaned.includes("****")) return cleaned;
  if (cleaned.length <= 8) return "****";
  return `${cleaned.slice(0, 3)}****${cleaned.slice(-4)}`;
}

/**
 * 脱敏清洗：绝不把明文 apiKey 留在前端 Store 持久化缓存或 localStorage 中
 */
function stripPlaintextKey(model: CustomModelConfig): CustomModelConfig {
  const raw = (model.apiKey || "").trim();
  const hasRealKey = Boolean(raw && !raw.includes("****"));
  const masked =
    model.maskedApiKey || (hasRealKey ? maskLocalHint(raw) : "");
  return {
    ...model,
    apiKey: "",
    maskedApiKey: masked,
    hasApiKey: Boolean(model.hasApiKey || hasRealKey || masked),
  };
}

interface ModelConfigState {
  models: CustomModelConfig[];
  activeModelId: string;
  isConfigModalOpen: boolean;
  isLoading: boolean;

  // Actions
  fetchModels: () => Promise<void>;
  setActiveModelId: (id: string) => void;
  getActiveModel: () => CustomModelConfig | null;
  openConfigModal: () => void;
  closeConfigModal: () => void;
  addModel: (model: Omit<CustomModelConfig, "id">) => string;
  updateModel: (id: string, updates: Partial<CustomModelConfig>) => void;
  deleteModel: (id: string) => void;
  setDefaultModel: (id: string) => void;
  resetModelConfigStore: () => void;
}

function loadStoredModels(): { models: CustomModelConfig[]; activeId: string } {
  if (typeof window === "undefined") {
    return { models: [], activeId: "" };
  }
  try {
    // 清理历史上可能留存明文 apiKey 的旧版存储键
    if (localStorage.getItem(LEGACY_STORAGE_KEY)) {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
    const raw = localStorage.getItem(getUserStorageKey());
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const sanitized = parsed.map((m: CustomModelConfig) => stripPlaintextKey(m));
        const defaultItem =
          sanitized.find((m: CustomModelConfig) => m.isDefault) || sanitized[0];
        return { models: sanitized, activeId: defaultItem.id };
      }
    }
  } catch (e) {
    console.error("加载自定义模型配置异常:", e);
  }
  return { models: [], activeId: "" };
}

function saveModels(models: CustomModelConfig[]) {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    const sanitized = models.map(stripPlaintextKey);
    localStorage.setItem(getUserStorageKey(), JSON.stringify(sanitized));
  } catch (e) {
    console.error("持久化自定义模型异常:", e);
  }
}

export const useModelConfigStore = create<ModelConfigState>((set, get) => {
  const initial = loadStoredModels();

  return {
    models: initial.models,
    activeModelId: initial.activeId,
    isConfigModalOpen: false,
    isLoading: false,

    fetchModels: async () => {
      set({ isLoading: true });
      try {
        const remote = await fetchModelsApi();
        if (Array.isArray(remote)) {
          const sanitizedRemote = remote.map(stripPlaintextKey);
          const currentActive = get().activeModelId;
          const defaultItem =
            sanitizedRemote.find((m) => m.isDefault) || sanitizedRemote[0];
          const nextActiveId = sanitizedRemote.some((m) => m.id === currentActive)
            ? currentActive
            : defaultItem
            ? defaultItem.id
            : "";

          set({
            models: sanitizedRemote,
            activeModelId: nextActiveId,
            isLoading: false,
          });
          saveModels(sanitizedRemote);
          return;
        }
      } catch (err) {
        console.warn("fetchModelsApi failed, fallback to local storage:", err);
      } finally {
        set({ isLoading: false });
      }
    },

    setActiveModelId: (id: string) => {
      set({ activeModelId: id });
    },

    getActiveModel: () => {
      const { models, activeModelId } = get();
      if (models.length === 0) return null;
      return (
        models.find((m) => m.id === activeModelId) ||
        models[0] ||
        null
      );
    },

    openConfigModal: () => set({ isConfigModalOpen: true }),
    closeConfigModal: () => set({ isConfigModalOpen: false }),

    addModel: (modelIn) => {
      const newId = `model-${Date.now()}`;
      const shouldBeDefault = modelIn.isDefault ?? get().models.length === 0;
      const submitPayload: CustomModelConfig = {
        ...modelIn,
        id: newId,
        isDefault: shouldBeDefault,
      };
      const sanitizedModel = stripPlaintextKey(submitPayload);

      let updatedModels = [...get().models];
      if (sanitizedModel.isDefault) {
        updatedModels = updatedModels.map((m) => ({ ...m, isDefault: false }));
      }
      updatedModels.push(sanitizedModel);
      saveModels(updatedModels);
      set({
        models: updatedModels,
        activeModelId: newId,
      });

      // 仅将明文密钥一次性提交至后端加密存储，后端返回脱敏对象后同步回前端状态
      saveModelApi(submitPayload)
        .then((saved) => {
          if (!saved?.id) return;
          const nextList = get().models.map((m) =>
            m.id === saved.id ? stripPlaintextKey(saved) : m
          );
          saveModels(nextList);
          set({ models: nextList });
        })
        .catch((err) => {
          console.warn("saveModelApi failed:", err);
        });

      return newId;
    },

    updateModel: (id, updates) => {
      const currentTarget = get().models.find((m) => m.id === id);
      const rawKeySubmitted = (updates.apiKey || "").trim();

      let updatedModels = get().models.map((m) =>
        m.id === id ? stripPlaintextKey({ ...m, ...updates }) : m
      );

      if (updates.isDefault) {
        updatedModels = updatedModels.map((m) =>
          m.id === id ? { ...m, isDefault: true } : { ...m, isDefault: false }
        );
      }

      saveModels(updatedModels);
      set({ models: updatedModels });

      const sanitizedTarget = updatedModels.find((m) => m.id === id);
      if (sanitizedTarget) {
        const submitPayload: CustomModelConfig = {
          ...(currentTarget || sanitizedTarget),
          ...sanitizedTarget,
          apiKey: rawKeySubmitted,
        };
        saveModelApi(submitPayload)
          .then((saved) => {
            if (!saved?.id) return;
            const nextList = get().models.map((m) =>
              m.id === saved.id ? stripPlaintextKey(saved) : m
            );
            saveModels(nextList);
            set({ models: nextList });
          })
          .catch((err) => {
            console.warn("saveModelApi update failed:", err);
          });
      }
    },

    deleteModel: (id) => {
      const updatedModels = get().models.filter((m) => m.id !== id);
      let nextActiveId = get().activeModelId;
      if (get().activeModelId === id) {
        nextActiveId = updatedModels.length > 0 ? updatedModels[0].id : "";
      }
      saveModels(updatedModels);
      set({
        models: updatedModels,
        activeModelId: nextActiveId,
      });

      deleteModelApi(id).catch((err) => {
        console.warn("deleteModelApi failed:", err);
      });
    },

    setDefaultModel: (id) => {
      const updatedModels = get().models.map((m) => ({
        ...m,
        isDefault: m.id === id,
      }));
      saveModels(updatedModels);
      set({ models: updatedModels, activeModelId: id });

      const target = updatedModels.find((m) => m.id === id);
      if (target) {
        saveModelApi({ ...target, apiKey: "" }).catch((err) => {
          console.warn("saveModelApi setDefault failed:", err);
        });
      }
    },

    resetModelConfigStore: () => {
      if (typeof window !== "undefined") {
        try {
          localStorage.removeItem(LEGACY_STORAGE_KEY);
          localStorage.removeItem(getUserStorageKey());
        } catch {}
      }
      set({
        models: [],
        activeModelId: "",
        isConfigModalOpen: false,
        isLoading: false,
      });
    },
  };
});
