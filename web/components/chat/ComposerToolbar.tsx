"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Gauge,
  Hand,
  Square,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { ModelSelectorPopover } from "./ModelSelectorPopover";
import { useConfirmationStore } from "@/components/agent-confirmation/store/useConfirmationStore";
import { useChatStore } from "@/stores/useChatStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useModelConfigStore } from "@/stores/useModelConfigStore";

interface ComposerToolbarProps {
  sessionScopeKey: string;
  mounted: boolean;
  mentionOpen: boolean;
  currentRunMode: "plan" | "act";
  hasActiveContext: boolean;
  onToggleMention: () => void;
  isModelConfigured: boolean;
  isStreaming: boolean;
  hasText: boolean;
  hasPendingConfirmation: boolean;
  onStopGeneration: () => void;
  onSend: () => void;
}

function inferFrontendContextWindow(
  modelName?: string,
  explicitWindow?: number | null
): number {
  const lower = (modelName || "").toLowerCase();
  const supports1M =
    lower.includes("gemini") ||
    lower.includes("qwen-long") ||
    lower.includes("1m") ||
    lower.includes("gpt-4.1");
  if (explicitWindow && explicitWindow > 0 && (explicitWindow !== 1048576 || supports1M)) {
    return explicitWindow;
  }
  if (supports1M) return 1048576;
  if (lower.includes("deepseek")) return 131072;
  if (lower.includes("claude") || lower.includes("anthropic")) return 200000;
  return 128000;
}

function formatModelDisplayName(rawName?: string): string {
  if (!rawName) return "自定义模型";
  if (rawName.trim().toLowerCase() === "deepseek") return "DeepSeek";
  return rawName.replace(/\bdeepseek\b/gi, "DeepSeek");
}

function formatCompactTokens(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

export function ComposerToolbar({
  sessionScopeKey,
  mounted,
  mentionOpen,
  currentRunMode,
  hasActiveContext,
  onToggleMention,
  isModelConfigured,
  isStreaming,
  hasText,
  hasPendingConfirmation,
  onStopGeneration,
  onSend,
}: ComposerToolbarProps) {
  const router = useRouter();
  const [isModelOpen, setIsModelOpen] = useState(false);
  const [isApprovalOpen, setIsApprovalOpen] = useState(false);
  const approvalRef = useRef<HTMLDivElement>(null);

  const permissionMode = useConfirmationStore((s) => s.permissionMode);
  const setPermissionMode = useConfirmationStore((s) => s.setPermissionMode);
  const reasoningEffort = useSessionStore((s) => s.reasoningEffort);
  const contextTelemetry = useChatStore(
    (s) => s.contextTelemetryBySession[sessionScopeKey] ?? null
  );
  const activeModel = useModelConfigStore((s) =>
    s.models.length === 0
      ? null
      : s.models.find((m) => m.id === s.activeModelId) || s.models[0] || null
  );

  useEffect(() => {
    if (!isApprovalOpen) return;
    const onDown = (e: MouseEvent) => {
      if (approvalRef.current && !approvalRef.current.contains(e.target as Node)) {
        setIsApprovalOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsApprovalOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [isApprovalOpen]);

  const effortLabel =
    reasoningEffort === "high" ? "高" : reasoningEffort === "medium" ? "中" : "轻";
  const modelDisplayName = formatModelDisplayName(
    mounted && activeModel ? activeModel.name : "自定义模型"
  );
  const contextWindowMax = inferFrontendContextWindow(
    activeModel?.modelId || activeModel?.name,
    contextTelemetry?.context_window || activeModel?.contextWindow
  );
  const contextUsagePct =
    contextTelemetry && contextWindowMax > 0
      ? Math.min(100, Math.round((contextTelemetry.total_tokens / contextWindowMax) * 100))
      : 0;

  return (
    <div className="flex items-center justify-between mt-1.5 pt-0 gap-2">
      {/* 左下操作项 */}
      <div className="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          onClick={onToggleMention}
          data-testid="composer-mention-trigger"
          className={`h-7 px-2 rounded-ctrl text-xs flex items-center gap-1 transition-colors cursor-pointer shrink-0 ${
            mentionOpen || currentRunMode === "plan" || hasActiveContext
              ? "bg-active text-fg-primary"
              : "text-fg-secondary hover:text-fg-primary hover:bg-hover"
          }`}
          title="输入 @ 召唤上下文或技能，输入 / 切换协作模式"
        >
          <AtSign className="w-3.5 h-3.5 stroke-[2]" />
          <span className="hidden sm:inline text-2xs">上下文</span>
        </button>

        <div className="relative" ref={approvalRef}>
          <button
            type="button"
            onClick={() => setIsApprovalOpen((prev) => !prev)}
            className={`h-7 px-2 rounded-ctrl text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${
              permissionMode === "review_all"
                ? "text-status-warning bg-elevated hover:bg-active border border-status-warning/35"
                : "text-fg-secondary hover:text-fg-primary hover:bg-hover"
            }`}
            title="设置权限审批粒度（编辑放行 / 标准命令审批 / 全量 Diff 审阅）"
          >
            <Hand
              className={`w-3.5 h-3.5 ${
                permissionMode === "review_all"
                  ? "text-status-warning"
                  : "text-fg-secondary"
              }`}
            />
            <span className="hidden sm:inline">
              {permissionMode === "accept_edits"
                ? "编辑放行"
                : permissionMode === "default"
                ? "标准审批"
                : "全量审阅"}
            </span>
            <ChevronDown className="w-3 h-3 opacity-70" />
          </button>

          {isApprovalOpen && (
            <div className="absolute bottom-9 left-0 z-50 w-56 py-1 bg-elevated border border-strong rounded-modal text-xs space-y-0.5 animate-in fade-in zoom-in-95">
              <button
                type="button"
                onClick={() => {
                  setPermissionMode("accept_edits");
                  setIsApprovalOpen(false);
                }}
                className="w-full px-3 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <div>
                  <div>编辑放行（默认）</div>
                  <div className="text-2xs text-fg-muted">
                    仅高危命令/敏感/删除弹窗
                  </div>
                </div>
                {permissionMode === "accept_edits" && (
                  <Check className="w-3.5 h-3.5 text-accent shrink-0" />
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPermissionMode("default");
                  setIsApprovalOpen(false);
                }}
                className="w-full px-3 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <div>
                  <div>标准命令审批</div>
                  <div className="text-2xs text-fg-muted">
                    非只读终端命令均需确认
                  </div>
                </div>
                {permissionMode === "default" && (
                  <Check className="w-3.5 h-3.5 text-accent shrink-0" />
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPermissionMode("review_all");
                  setIsApprovalOpen(false);
                }}
                className="w-full px-3 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <div>
                  <div className="text-status-warning">全量 Diff 审阅</div>
                  <div className="text-2xs text-fg-muted">
                    常规文件写/编辑也弹审批
                  </div>
                </div>
                {permissionMode === "review_all" && (
                  <Check className="w-3.5 h-3.5 text-status-warning shrink-0" />
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 右下操作项 */}
      <div className="flex items-center gap-2 relative shrink-0">
        {mounted && contextTelemetry && (
          <div
            className="hidden md:inline-flex items-center gap-1.5 h-7 px-2 rounded-ctrl bg-panel border border-hairline text-2xs font-mono tabular-nums text-fg-secondary select-none"
            title={[
              `当前会话上下文占用：${contextTelemetry.total_tokens.toLocaleString()} / ${contextWindowMax.toLocaleString()} tokens (${contextUsagePct}%)`,
              `上下文缓存加速：${
                contextTelemetry.prefix_cache_stable ? "已生效" : "预热中"
              }`,
              "注：此处为当前对话窗口占用，区别于单轮多步累计 token 消耗",
            ].join("\n")}
          >
            <Gauge
              className={`w-3 h-3 shrink-0 ${
                contextUsagePct >= 85
                  ? "text-status-danger"
                  : contextUsagePct >= 60
                  ? "text-status-warning"
                  : "text-status-success"
              }`}
            />
            <span>{formatCompactTokens(contextTelemetry.total_tokens)}</span>
            <span className="text-fg-muted">({contextUsagePct}%)</span>
          </div>
        )}

        {mounted && !isModelConfigured ? (
          <button
            type="button"
            onClick={() => router.push("/settings?tab=models")}
            className="h-7 px-2.5 rounded-ctrl text-xs font-sans text-status-warning bg-elevated hover:bg-active border border-status-warning/35 flex items-center gap-1.5 transition-colors cursor-pointer group"
            title="未配置可用模型或 API Key，点击立即前往设置页面配置"
          >
            <AlertCircle className="w-3.5 h-3.5 text-status-warning shrink-0" />
            <span className="font-medium whitespace-nowrap">未配置模型</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setIsModelOpen((prev) => !prev)}
            className="h-7 px-2 rounded-ctrl text-xs font-sans text-fg-primary hover:bg-hover flex items-center gap-1.5 transition-colors cursor-pointer"
            title="切换模型与思考深度"
          >
            <span suppressHydrationWarning className="font-medium">
              {modelDisplayName}
            </span>
            <span className="px-1.5 py-0.5 rounded-ctrl bg-panel border border-hairline text-2xs font-sans text-fg-secondary">
              思考·{effortLabel}
            </span>
            <ChevronDown className="w-3 h-3 text-fg-muted" />
          </button>
        )}

        <ModelSelectorPopover
          isOpen={isModelOpen}
          onClose={() => setIsModelOpen(false)}
        />

        <div className="flex items-center gap-1.5">
          {isStreaming && (
            <button
              type="button"
              onClick={onStopGeneration}
              className="w-8 h-8 rounded-full bg-surface hover:bg-active border border-status-danger/50 text-status-danger flex items-center justify-center transition-colors cursor-pointer"
              title="停止生成"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          )}

          {(!isStreaming || hasText) && (
            <button
              type="button"
              onClick={onSend}
              disabled={!isModelConfigured || !hasText}
              data-testid="composer-send-btn"
              className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
                isModelConfigured && hasText
                  ? isStreaming
                    ? "bg-status-warning hover:opacity-90 text-accent-fg cursor-pointer"
                    : "bg-accent hover:opacity-90 text-accent-fg cursor-pointer"
                  : "bg-panel border border-hairline text-fg-muted cursor-not-allowed opacity-60"
              }`}
              title={
                !isModelConfigured
                  ? "未配置模型，点击前往设置"
                  : isStreaming
                  ? hasPendingConfirmation
                    ? "发送新指令并替换当前确认"
                    : "加入排队队列"
                  : currentRunMode === "plan"
                  ? "以 /plan 规划模式发送"
                  : "发送 (Enter)"
              }
            >
              <ArrowUp className="w-4 h-4 stroke-[2.4]" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
