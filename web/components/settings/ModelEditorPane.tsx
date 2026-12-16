"use client";

import React, { useState } from "react";
import {
  Check,
  Eye,
  EyeOff,
  Zap,
  CheckCircle2,
  AlertCircle,
  Sparkles,
  Server,
  KeyRound,
  Layers,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Info,
} from "lucide-react";
import { Button } from "@/components/ui";
import {
  CONTEXT_WINDOW_PRESETS,
  MODEL_PROVIDER_PRESETS,
  QUICK_BASE_URLS,
  type ModelProvider,
  type ModelProviderPreset,
} from "./modelPresets";

export interface ModelFormValues {
  name: string;
  modelId: string;
  provider: ModelProvider;
  baseUrl: string;
  apiKey: string;
  contextWindow: number;
  isDefault: boolean;
}

export interface ConnectionTestResult {
  success: boolean;
  latency_ms?: number;
  error?: string;
}

interface ModelEditorPaneProps {
  isCreatingNew: boolean;
  isCurrentActive: boolean;
  isDirty: boolean;
  form: ModelFormValues;
  savedMaskedKey: string;
  hasSavedKey: boolean;
  isTesting: boolean;
  testResult: ConnectionTestResult | null;
  saveSuccessMsg: boolean;
  onChange: (patch: Partial<ModelFormValues>) => void;
  onApplyPreset: (preset: ModelProviderPreset) => void;
  onApplyActive: () => void;
  onTestConnection: () => void;
  onReset: () => void;
  onSave: () => void;
}

export function ModelEditorPane({
  isCreatingNew,
  isCurrentActive,
  isDirty,
  form,
  savedMaskedKey,
  hasSavedKey,
  isTesting,
  testResult,
  saveSuccessMsg,
  onChange,
  onApplyPreset,
  onApplyActive,
  onTestConnection,
  onReset,
  onSave,
}: ModelEditorPaneProps) {
  const [showKey, setShowKey] = useState(false);
  const [showContextHint, setShowContextHint] = useState(false);

  return (
    <section className="flex-1 min-w-0 flex flex-col min-h-0 bg-canvas">
      {/* 1. 固定子顶栏：当前模型上下文 + 快捷激活 */}
      <div className="shrink-0 px-5 lg:px-7 py-3 border-b border-hairline flex items-center justify-between gap-3 bg-canvas">
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-3.5 h-3.5 text-accent shrink-0" />
          <h3 className="text-xs font-semibold text-fg-primary truncate">
            {isCreatingNew
              ? "新建模型配置"
              : form.name.trim() || "未命名模型"}
          </h3>
          <span className="px-1.5 py-0.5 rounded bg-surface border border-hairline text-2xs font-mono text-fg-muted shrink-0">
            {form.provider === "anthropic" ? "Anthropic" : "OpenAI"}
          </span>
          {isDirty && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-status-warning/15 text-status-warning text-2xs font-medium shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-status-warning" />
              未保存
            </span>
          )}
        </div>

        {!isCreatingNew && (
          <Button
            variant={isCurrentActive ? "ghost" : "secondary"}
            size="sm"
            onClick={onApplyActive}
            className={
              isCurrentActive
                ? "bg-status-success/10 text-status-success border border-status-success/30 hover:bg-status-success/15 hover:text-status-success"
                : ""
            }
          >
            {isCurrentActive ? (
              <>
                <Check className="w-3.5 h-3.5" />
                <span>当前激活</span>
              </>
            ) : (
              <>
                <ArrowRight className="w-3.5 h-3.5" />
                <span>设为当前激活</span>
              </>
            )}
          </Button>
        )}
      </div>

      {/* 2. 独立滚动表单区：紧凑双列分组，常规窗口一屏可见 */}
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin px-5 lg:px-7 py-5">
        <div className="max-w-3xl space-y-4">
          {/* 新建模式快速模板 */}
          {isCreatingNew && (
            <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5 rounded-card bg-surface border border-hairline">
              <span className="text-2xs font-medium text-fg-muted shrink-0">
                快速填充模板:
              </span>
              {MODEL_PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onApplyPreset(preset)}
                  className="px-2.5 py-1 rounded-ctrl text-2xs font-medium bg-panel border border-hairline text-fg-secondary hover:text-fg-primary hover:border-strong hover:bg-hover transition-colors cursor-pointer"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}

          {/* 分组 1：基础信息 */}
          <div className="bg-surface border border-hairline rounded-card p-4 space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              {/* 显示名称 */}
              <div className="space-y-1.5">
                <label
                  htmlFor="model-display-name"
                  className="text-xs font-medium text-fg-secondary block"
                >
                  显示名称
                </label>
                <input
                  id="model-display-name"
                  type="text"
                  value={form.name}
                  onChange={(e) => onChange({ name: e.target.value })}
                  placeholder="例如: DeepSeek V3 / 公司中转 GPT-4o"
                  className="w-full h-8 px-2.5 rounded-ctrl bg-panel border border-hairline text-xs text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
                />
              </div>

              {/* 模型标识 Model ID */}
              <div className="space-y-1.5">
                <label
                  htmlFor="model-identifier"
                  className="text-xs font-medium text-fg-secondary block"
                >
                  模型标识 (Model ID)
                </label>
                <input
                  id="model-identifier"
                  type="text"
                  value={form.modelId}
                  onChange={(e) => onChange({ modelId: e.target.value })}
                  placeholder="deepseek-chat / gpt-4o / claude-sonnet-4"
                  className="w-full h-8 px-2.5 rounded-ctrl bg-panel border border-hairline text-xs font-mono text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
                />
              </div>
            </div>

            {/* 接口协议：分段卡片选择 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-fg-secondary">
                  接口协议
                </span>
                <span className="text-2xs text-fg-muted">
                  OpenAI Chat Completions 或 Anthropic Messages
                </span>
              </div>
              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                role="radiogroup"
                aria-label="接口协议"
              >
                {(
                  [
                    {
                      id: "openai",
                      title: "OpenAI 兼容协议",
                      desc: "OpenAI、DeepSeek、Qwen、Ollama、OneAPI 中转",
                      defaultUrl: "https://api.deepseek.com/v1",
                    },
                    {
                      id: "anthropic",
                      title: "Anthropic 原生协议",
                      desc: "Claude 官方 API 与 Anthropic 格式反向代理",
                      defaultUrl: "https://api.anthropic.com/v1",
                    },
                  ] as const
                ).map((opt) => {
                  const selected = form.provider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => {
                        const patch: Partial<ModelFormValues> = {
                          provider: opt.id,
                        };
                        if (!form.baseUrl.trim()) {
                          patch.baseUrl = opt.defaultUrl;
                        }
                        onChange(patch);
                      }}
                      className={`px-3 py-2 rounded-ctrl border text-left transition-colors cursor-pointer ${
                        selected
                          ? "bg-elevated border-accent text-fg-primary"
                          : "bg-panel border-hairline text-fg-secondary hover:border-strong hover:bg-hover"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-fg-primary">
                          {opt.title}
                        </span>
                        {selected && (
                          <Check className="w-3.5 h-3.5 text-accent shrink-0" />
                        )}
                      </div>
                      <p className="text-2xs text-fg-muted mt-0.5 truncate">
                        {opt.desc}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 分组 2：连接与凭证 */}
          <div className="bg-surface border border-hairline rounded-card p-4 space-y-3.5">
            {/* API Base URL */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="model-base-url"
                  className="text-xs font-medium text-fg-secondary flex items-center gap-1.5"
                >
                  <Server className="w-3 h-3 text-fg-muted" />
                  <span>API Base URL</span>
                </label>
                <div className="flex items-center gap-1.5">
                  {QUICK_BASE_URLS.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() =>
                        onChange({
                          baseUrl: item.url,
                          ...(item.provider ? { provider: item.provider } : {}),
                        })
                      }
                      className="px-1.5 py-0.5 rounded text-2xs text-fg-muted hover:text-accent hover:bg-hover transition-colors cursor-pointer"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <input
                id="model-base-url"
                type="text"
                value={form.baseUrl}
                onChange={(e) => onChange({ baseUrl: e.target.value })}
                placeholder="https://api.deepseek.com/v1"
                className="w-full h-8 px-2.5 rounded-ctrl bg-panel border border-hairline text-xs font-mono text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
              />
            </div>

            {/* API Key */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="model-api-key"
                  className="text-xs font-medium text-fg-secondary flex items-center gap-1.5"
                >
                  <KeyRound className="w-3 h-3 text-fg-muted" />
                  <span>API Key</span>
                </label>
                {hasSavedKey && !isCreatingNew && (
                  <span className="text-2xs font-mono text-status-success">
                    已加密保存 ({savedMaskedKey || "****"})
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  id="model-api-key"
                  type={showKey ? "text" : "password"}
                  value={form.apiKey}
                  onChange={(e) => onChange({ apiKey: e.target.value })}
                  placeholder={
                    hasSavedKey && !isCreatingNew
                      ? `已安全存储 (${savedMaskedKey || "****"})，留空保持不变，输入新密钥即可覆盖`
                      : "sk-xxxxxxxxxxxxxxxxxxxxxxxx"
                  }
                  className="w-full h-8 pl-2.5 pr-9 rounded-ctrl bg-panel border border-hairline text-xs font-mono text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-fg-muted hover:text-fg-primary transition-colors cursor-pointer"
                  title={showKey ? "隐藏密钥" : "显示密钥"}
                  aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                >
                  {showKey ? (
                    <EyeOff className="w-3.5 h-3.5" />
                  ) : (
                    <Eye className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* 分组 3：上下文容量与默认策略 */}
          <div className="bg-surface border border-hairline rounded-card p-4 space-y-3.5">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="model-context-window"
                  className="text-xs font-medium text-fg-secondary flex items-center gap-1.5"
                >
                  <Sparkles className="w-3 h-3 text-status-warning" />
                  <span>最大上下文容量 (Context Window)</span>
                </label>
                <button
                  type="button"
                  onClick={() => setShowContextHint((v) => !v)}
                  className="inline-flex items-center gap-1 text-2xs text-fg-muted hover:text-fg-primary transition-colors cursor-pointer"
                >
                  <Info className="w-3 h-3" />
                  <span>参数说明</span>
                  {showContextHint ? (
                    <ChevronUp className="w-3 h-3" />
                  ) : (
                    <ChevronDown className="w-3 h-3" />
                  )}
                </button>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <input
                  id="model-context-window"
                  type="number"
                  min={4096}
                  max={2097152}
                  step={1024}
                  value={form.contextWindow}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    onChange({
                      contextWindow: Number.isNaN(val) ? 1048576 : val,
                    });
                  }}
                  placeholder="默认 1048576 (1M)"
                  className="w-full sm:w-44 h-8 px-2.5 rounded-ctrl bg-panel border border-hairline text-xs font-mono tabular-nums text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors shrink-0"
                />

                <div className="flex flex-wrap items-center gap-1">
                  {CONTEXT_WINDOW_PRESETS.map((preset) => {
                    const active = form.contextWindow === preset.val;
                    return (
                      <button
                        key={preset.val}
                        type="button"
                        onClick={() => onChange({ contextWindow: preset.val })}
                        className={`px-2 py-1 rounded-ctrl text-2xs font-mono border transition-colors cursor-pointer ${
                          active
                            ? "bg-accent text-accent-fg border-transparent font-medium"
                            : "bg-panel text-fg-secondary border-hairline hover:text-fg-primary hover:border-strong"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {showContextHint && (
                <p className="text-2xs text-fg-muted leading-relaxed bg-panel/70 border border-hairline rounded-ctrl px-3 py-2">
                  包含输入文档、历史对话及 AI 回复的全局记忆上限。系统将按此值分配滑动上下文预算并自动修剪历史分支；DeepSeek 官方标准为 64K，长文本模型（如 Kimi / Gemini）可设为 1M 或 2M。
                </p>
              )}
            </div>

            <div className="pt-3 border-t border-hairline flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-fg-primary">
                  设为默认模型
                </div>
                <div className="text-2xs text-fg-muted mt-0.5">
                  开启新对话或重启客户端时优先使用此模型
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={form.isDefault}
                aria-label="设为默认模型"
                onClick={() => onChange({ isDefault: !form.isDefault })}
                className={`w-9 h-5 rounded-full border p-0.5 transition-colors relative flex items-center shrink-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${
                  form.isDefault
                    ? "bg-accent border-transparent"
                    : "bg-active border-strong"
                }`}
              >
                <span
                  className={`block w-3.5 h-3.5 rounded-full transition-transform duration-150 ${
                    form.isDefault
                      ? "bg-accent-fg translate-x-4"
                      : "bg-fg-secondary translate-x-0"
                  }`}
                />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 3. 固定底部操作栏：测试连接 + 状态反馈 + 保存按钮永不滚走 */}
      <div className="shrink-0 px-5 lg:px-7 py-3 border-t border-hairline bg-panel/60 backdrop-blur-sm flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <Button
            variant="secondary"
            size="md"
            loading={isTesting}
            onClick={onTestConnection}
          >
            {!isTesting && <Zap className="w-3.5 h-3.5 text-status-warning" />}
            <span>{isTesting ? "测试中..." : "测试连接"}</span>
          </Button>

          {testResult && (
            <div
              className={`flex items-center gap-1.5 text-xs min-w-0 ${
                testResult.success
                  ? "text-status-success"
                  : "text-status-danger"
              }`}
              title={testResult.error || undefined}
            >
              {testResult.success ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate font-mono tabular-nums">
                    连接成功 ({testResult.latency_ms ?? 0}ms)
                  </span>
                </>
              ) : (
                <>
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate text-2xs max-w-[260px] lg:max-w-sm">
                    {testResult.error || "连接失败"}
                  </span>
                </>
              )}
            </div>
          )}

          {!testResult && saveSuccessMsg && (
            <span className="text-xs text-status-success flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>已保存配置</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isDirty && !isCreatingNew && (
            <Button variant="ghost" size="md" onClick={onReset}>
              <RotateCcw className="w-3.5 h-3.5" />
              <span>还原</span>
            </Button>
          )}
          <Button variant="primary" size="md" onClick={onSave}>
            <span>保存模型配置</span>
          </Button>
        </div>
      </div>
    </section>
  );
}
