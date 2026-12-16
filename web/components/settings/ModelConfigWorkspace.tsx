"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Cpu, Plus } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useModelConfigStore } from "@/stores/useModelConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { apiFetch } from "@/lib/api/client";
import { Button } from "@/components/ui";
import { ModelListSidebar } from "./ModelListSidebar";
import {
  ModelEditorPane,
  type ConnectionTestResult,
  type ModelFormValues,
} from "./ModelEditorPane";
import type { ModelProviderPreset } from "./modelPresets";

const EMPTY_FORM: ModelFormValues = {
  name: "",
  modelId: "",
  provider: "openai",
  baseUrl: "",
  apiKey: "",
  contextWindow: 1048576,
  isDefault: false,
};

export function ModelConfigWorkspace() {
  const {
    models,
    activeModelId,
    fetchModels,
    addModel,
    updateModel,
    deleteModel,
    setActiveModelId,
  } = useModelConfigStore(
    useShallow((s) => ({
      models: s.models,
      activeModelId: s.activeModelId,
      fetchModels: s.fetchModels,
      addModel: s.addModel,
      updateModel: s.updateModel,
      deleteModel: s.deleteModel,
      setActiveModelId: s.setActiveModelId,
    }))
  );

  const setSelectedModel = useSessionStore((s) => s.setSelectedModel);

  const [selectedId, setSelectedId] = useState<string>(activeModelId);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const autoEnteredCreateRef = useRef(false);
  const [form, setForm] = useState<ModelFormValues>(EMPTY_FORM);
  const [savedMaskedKey, setSavedMaskedKey] = useState("");
  const [hasSavedKey, setHasSavedKey] = useState(false);

  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(
    null
  );
  const [saveSuccessMsg, setSaveSuccessMsg] = useState(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 首次进入同步远端/本地模型列表
  useEffect(() => {
    fetchModels();
  }, [fetchModels]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const flashSaveSuccess = useCallback(() => {
    setSaveSuccessMsg(true);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => setSaveSuccessMsg(false), 2500);
  }, []);

  // 切换为新建空白模型
  const handleStartCreate = useCallback(
    (isAuto = false) => {
      autoEnteredCreateRef.current = isAuto;
      setIsCreatingNew(true);
      setForm({
        ...EMPTY_FORM,
        isDefault: models.length === 0,
      });
      setSavedMaskedKey("");
      setHasSavedKey(false);
      setTestResult(null);
    },
    [models.length]
  );

  const currentTarget = useMemo(
    () => models.find((m) => m.id === selectedId) || models[0] || null,
    [models, selectedId]
  );

  const syncFormFromTarget = useCallback(
    (target: (typeof models)[number]) => {
      setSelectedId(target.id);
      setForm({
        name: target.name,
        modelId: target.modelId,
        provider: target.provider,
        baseUrl: target.baseUrl,
        apiKey: "",
        contextWindow:
          target.contextWindow ??
          (target.maxTokens && target.maxTokens > 65536
            ? target.maxTokens
            : 1048576),
        isDefault: Boolean(target.isDefault),
      });
      setSavedMaskedKey(target.maskedApiKey || "");
      setHasSavedKey(Boolean(target.hasApiKey || target.maskedApiKey));
      setTestResult(null);
    },
    []
  );

  // 选中模型变化或初始化时同步表单（不回填明文 apiKey）
  useEffect(() => {
    if (models.length === 0) {
      handleStartCreate(true);
      return;
    }
    if (isCreatingNew && autoEnteredCreateRef.current && currentTarget) {
      autoEnteredCreateRef.current = false;
      setIsCreatingNew(false);
      syncFormFromTarget(currentTarget);
      return;
    }
    if (!isCreatingNew && currentTarget) {
      syncFormFromTarget(currentTarget);
    }
  }, [currentTarget, models.length, isCreatingNew, handleStartCreate, syncFormFromTarget]);

  const isDirty = useMemo(() => {
    if (isCreatingNew || !currentTarget) {
      return Boolean(
        form.name.trim() ||
          form.modelId.trim() ||
          form.baseUrl.trim() ||
          form.apiKey.trim()
      );
    }
    const targetCtx =
      currentTarget.contextWindow ??
      (currentTarget.maxTokens && currentTarget.maxTokens > 65536
        ? currentTarget.maxTokens
        : 1048576);
    return (
      form.name !== currentTarget.name ||
      form.modelId !== currentTarget.modelId ||
      form.provider !== currentTarget.provider ||
      form.baseUrl !== currentTarget.baseUrl ||
      form.apiKey.trim().length > 0 ||
      form.contextWindow !== targetCtx ||
      form.isDefault !== Boolean(currentTarget.isDefault)
    );
  }, [isCreatingNew, currentTarget, form]);

  const handleFormChange = useCallback((patch: Partial<ModelFormValues>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleApplyPreset = useCallback((preset: ModelProviderPreset) => {
    setForm((prev) => ({
      ...prev,
      name: prev.name.trim() ? prev.name : preset.sampleName,
      modelId: prev.modelId.trim() ? prev.modelId : preset.sampleModelId,
      provider: preset.provider,
      baseUrl: preset.baseUrl,
      contextWindow: preset.contextWindow,
    }));
    setTestResult(null);
  }, []);

  const handleSelectModel = useCallback((id: string) => {
    setIsCreatingNew(false);
    setSelectedId(id);
    setTestResult(null);
  }, []);

  const handleReset = useCallback(() => {
    if (!isCreatingNew && currentTarget) {
      syncFormFromTarget(currentTarget);
    }
  }, [isCreatingNew, currentTarget, syncFormFromTarget]);

  const handleSave = useCallback(() => {
    const trimmedName = form.name.trim();
    const trimmedModelId = form.modelId.trim();
    const trimmedBaseUrl = form.baseUrl.trim();
    const trimmedApiKey = form.apiKey.trim();

    if (!trimmedName) {
      setTestResult({ success: false, error: "请输入模型显示名称" });
      return;
    }
    if (!trimmedModelId) {
      setTestResult({ success: false, error: "请输入模型标识 (Model ID)" });
      return;
    }
    if (!trimmedBaseUrl) {
      setTestResult({ success: false, error: "请输入 API Base URL" });
      return;
    }

    if (isCreatingNew || models.length === 0) {
      const newId = addModel({
        name: trimmedName,
        modelId: trimmedModelId,
        provider: form.provider,
        baseUrl: trimmedBaseUrl,
        apiKey: trimmedApiKey,
        contextWindow: form.contextWindow || 1048576,
        maxTokens: 8192,
        isDefault: form.isDefault || models.length === 0,
      });
      setIsCreatingNew(false);
      setSelectedId(newId);
      setForm((prev) => ({ ...prev, apiKey: "" }));
    } else {
      updateModel(selectedId, {
        name: trimmedName,
        modelId: trimmedModelId,
        provider: form.provider,
        baseUrl: trimmedBaseUrl,
        apiKey: trimmedApiKey,
        contextWindow: form.contextWindow || 1048576,
        maxTokens: 8192,
        isDefault: form.isDefault,
      });
      setForm((prev) => ({ ...prev, apiKey: "" }));
    }

    setTestResult(null);
    flashSaveSuccess();
  }, [
    form,
    isCreatingNew,
    models.length,
    addModel,
    updateModel,
    selectedId,
    flashSaveSuccess,
  ]);

  // ⌘S / Ctrl+S 快捷保存
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

  const handleDelete = useCallback(
    (id: string) => {
      deleteModel(id);
      const remaining = models.filter((m) => m.id !== id);
      if (remaining.length > 0) {
        if (selectedId === id) {
          setSelectedId(remaining[0].id);
          setIsCreatingNew(false);
        }
      } else {
        handleStartCreate(true);
      }
    },
    [deleteModel, models, selectedId, handleStartCreate]
  );

  const handleApplyActive = useCallback(() => {
    if (isCreatingNew || !selectedId) return;
    setActiveModelId(selectedId);
    setSelectedModel(form.name.trim() || selectedId);
    flashSaveSuccess();
  }, [
    isCreatingNew,
    selectedId,
    form.name,
    setActiveModelId,
    setSelectedModel,
    flashSaveSuccess,
  ]);

  const handleTestConnection = useCallback(async () => {
    if (!form.apiKey.trim() && !(hasSavedKey && !isCreatingNew)) {
      setTestResult({ success: false, error: "请先填入 API Key 再进行测试" });
      return;
    }

    setIsTesting(true);
    setTestResult(null);

    try {
      const data = await apiFetch<ConnectionTestResult>(
        "/api/chat/test-connection",
        {
          method: "POST",
          body: JSON.stringify({
            provider: form.provider,
            base_url: form.baseUrl.trim(),
            api_key: form.apiKey.trim(),
            model: form.modelId.trim(),
            model_config_id:
              !isCreatingNew && selectedId ? selectedId : undefined,
          }),
        }
      );
      setTestResult({
        success: data.success,
        latency_ms: data.latency_ms,
        error: data.error,
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const displayMsg = errMsg.includes("Failed to fetch")
        ? "后端服务 (8000 端口) 未连接，请确保后端服务已启动"
        : `请求发送失败: ${errMsg}`;
      setTestResult({
        success: false,
        error: displayMsg,
      });
    } finally {
      setIsTesting(false);
    }
  }, [form, hasSavedKey, isCreatingNew, selectedId]);

  const activeModel = useMemo(
    () => models.find((m) => m.id === activeModelId) || null,
    [models, activeModelId]
  );

  return (
    <div className="h-full w-full flex flex-col overflow-hidden bg-canvas text-fg-primary">
      {/* 固定顶栏：标题、当前激活状态与添加按钮永不随内容滚走 */}
      <header className="shrink-0 px-6 lg:px-8 pt-6 pb-4 border-b border-hairline bg-canvas flex flex-wrap items-center justify-between gap-3 app-drag">
        <div className="min-w-0 app-no-drag">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-accent shrink-0" />
            <h2 className="text-title font-semibold text-fg-primary tracking-tight">
              模型配置
            </h2>
            <span className="px-1.5 py-0.5 rounded-ctrl bg-surface border border-hairline text-2xs font-mono tabular-nums text-fg-muted">
              {models.length} 个模型
            </span>
          </div>
          <p className="text-xs text-fg-secondary mt-1 truncate">
            管理 OpenAI / Anthropic 协议模型与本地加密凭证，支持 DeepSeek、Claude、Ollama 与 OneAPI。
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0 app-no-drag">
          {activeModel && (
            <div
              className="hidden sm:flex items-center gap-1.5 h-7 px-2.5 rounded-ctrl bg-surface border border-hairline text-2xs text-fg-secondary max-w-[200px]"
              title={`当前激活模型: ${activeModel.name} (${activeModel.modelId})`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-status-success shrink-0" />
              <span className="text-fg-muted shrink-0">当前:</span>
              <span className="font-medium text-fg-primary truncate">
                {activeModel.name}
              </span>
            </div>
          )}

          <Button
            variant={isCreatingNew ? "secondary" : "primary"}
            size="sm"
            onClick={() => handleStartCreate(false)}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>添加模型</span>
          </Button>
        </div>
      </header>

      {/* 自适应左右分栏：各自独立内部滚动 */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        <ModelListSidebar
          models={models}
          selectedId={selectedId}
          activeModelId={activeModelId}
          isCreatingNew={isCreatingNew}
          onSelectModel={handleSelectModel}
          onStartCreate={() => handleStartCreate(false)}
          onDeleteModel={handleDelete}
        />

        <ModelEditorPane
          isCreatingNew={isCreatingNew}
          isCurrentActive={!isCreatingNew && selectedId === activeModelId}
          isDirty={isDirty}
          form={form}
          savedMaskedKey={savedMaskedKey}
          hasSavedKey={hasSavedKey}
          isTesting={isTesting}
          testResult={testResult}
          saveSuccessMsg={saveSuccessMsg}
          onChange={handleFormChange}
          onApplyPreset={handleApplyPreset}
          onApplyActive={handleApplyActive}
          onTestConnection={handleTestConnection}
          onReset={handleReset}
          onSave={handleSave}
        />
      </div>
    </div>
  );
}
