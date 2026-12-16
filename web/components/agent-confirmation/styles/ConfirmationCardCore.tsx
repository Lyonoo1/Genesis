"use client";

import React, { useLayoutEffect } from "react";
import { ChevronUp, Pencil, X } from "lucide-react";
import type { ConfirmationEngineAPI } from "../engine/useConfirmationEngine";
import { parseUnifiedDiff, splitCodeLines } from "../engine/diffParser";
import type { BadgeTone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Badge } from "@/components/ui/Badge";

export const COMPACT_CODE_LINE_LIMIT = 8;

export function formatCountdown(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const SUBAGENT_ROLE_LABELS: Record<string, string> = {
  code_worker: "代码实现",
  verify: "测试验证",
  explore: "代码探索",
};

export function formatSubagentLabel(
  agentId?: string | null,
  agentRole?: string | null,
  displayName?: string | null
): string | null {
  if (!agentId) return null;
  const trimmed = String(agentId).trim();
  if (!trimmed) return null;
  const lowered = trimmed.toLowerCase();
  if (lowered === "root" || lowered === "main") return null;
  const cleanName = displayName ? String(displayName).trim() : "";
  const roleLabel = agentRole
    ? SUBAGENT_ROLE_LABELS[String(agentRole).toLowerCase()] || String(agentRole)
    : "";
  if (cleanName && roleLabel) {
    return `子代理 · ${roleLabel} · ${cleanName}`;
  }
  if (cleanName) {
    return `子代理 · ${cleanName}`;
  }
  if (roleLabel) {
    return `子代理 · ${roleLabel}`;
  }
  return `子代理 · ${trimmed.slice(-8)}`;
}

/**
 * 切题或重新展开后，按 Store 记忆还原输入框焦点与末尾光标位置
 */
export function useConfirmationFocusRestore(
  cardRef: React.RefObject<HTMLDivElement>,
  engine: ConfirmationEngineAPI
) {
  const focusedField = engine.entry?.draft.focusedField;
  const requestId = engine.entry?.request.request_id;
  const activeIndex = engine.activeIndex;

  useLayoutEffect(() => {
    if (!focusedField || !cardRef.current) return;
    const el = cardRef.current.querySelector<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >(`[data-cf-field="${focusedField}"]`);
    if (el && document.activeElement !== el) {
      el.focus();
      if ("setSelectionRange" in el && typeof el.value === "string") {
        const len = el.value.length;
        try {
          el.setSelectionRange(len, len);
        } catch {}
      }
    }
  }, [cardRef, focusedField, requestId, activeIndex]);
}

export function deriveConfirmationContext(engine: ConfirmationEngineAPI) {
  const { entry, currentItem } = engine;
  const request = entry?.request;
  const draft = entry?.draft;

  const isPlan = request?.kind === "plan_approval";
  const isBatch = engine.isBatchMode;
  const isToolApproval =
    request?.kind === "tool_approval" || isPlan || isBatch;
  const isHighRisk = currentItem?.risk_level === "high";
  const hasSessionScope = Boolean(currentItem?.scope_signature);
  const canWorkspaceRule = hasSessionScope && !isHighRisk;
  const isExpiringSoon = engine.countdownSeconds !== null;

  const currentBatchKey = isBatch
    ? engine.batchItemKeys[engine.activeIndex]
    : null;
  const currentBatchSource = isBatch
    ? engine.batchItemSources[engine.activeIndex] || "主代理"
    : null;
  const currentBatchDecision = currentBatchKey
    ? engine.batchDecisions[currentBatchKey]
    : undefined;

  const allowAllLabel =
    engine.batchHighRiskCount > 0
      ? `Approve all (${engine.batchNonHighCount})，${engine.batchHighRiskCount} 项需单独确认`
      : `Approve all (${engine.batchItems.length})`;

  const riskMeta: { label: string; tone: BadgeTone } = isPlan
    ? { label: "实现计划", tone: "accent" }
    : currentItem?.risk_level === "high"
    ? { label: "高风险", tone: "danger" }
    : currentItem?.risk_level === "medium"
    ? { label: "中风险", tone: "warning" }
    : { label: "低风险", tone: "success" };

  const codePreview = currentItem?.code_preview;
  const parsedDiff =
    codePreview?.language === "diff"
      ? parseUnifiedDiff(codePreview.content)
      : null;
  const plainLines =
    codePreview && codePreview.language !== "diff"
      ? splitCodeLines(codePreview.content)
      : [];
  const totalCodeLines = parsedDiff ? parsedDiff.lines.length : plainLines.length;
  const isTruncatable = totalCodeLines > COMPACT_CODE_LINE_LIMIT;
  const codeExpanded = Boolean(draft?.codeExpanded);
  const visibleDiffLines = parsedDiff
    ? codeExpanded
      ? parsedDiff.lines
      : parsedDiff.lines.slice(0, COMPACT_CODE_LINE_LIMIT)
    : [];
  const visiblePlainLines = codeExpanded
    ? plainLines
    : plainLines.slice(0, COMPACT_CODE_LINE_LIMIT);
  const hiddenLineCount = Math.max(0, totalCodeLines - COMPACT_CODE_LINE_LIMIT);

  return {
    isPlan,
    isBatch,
    isToolApproval,
    isHighRisk,
    hasSessionScope,
    canWorkspaceRule,
    isExpiringSoon,
    currentBatchKey,
    currentBatchSource,
    currentBatchDecision,
    allowAllLabel,
    riskMeta,
    codePreview,
    parsedDiff,
    plainLines,
    totalCodeLines,
    isTruncatable,
    codeExpanded,
    visibleDiffLines,
    visiblePlainLines,
    hiddenLineCount,
  };
}

export type DerivedConfirmationContext = ReturnType<
  typeof deriveConfirmationContext
>;

export function ConfirmationResolvedCard({
  engine,
  agentName,
  cardRef,
}: {
  engine: ConfirmationEngineAPI;
  agentName: string;
  cardRef: React.RefObject<HTMLDivElement>;
}) {
  const { entry } = engine;
  if (!entry) return null;
  const isTimeout = entry.resolvedDecision === "timeout";

  return (
    <div
      ref={cardRef}
      className="w-full px-3.5 py-3 rounded-card bg-elevated border border-hairline text-fg-primary"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-mono text-xs tabular-nums text-fg-secondary">
            <span className="w-1.5 h-1.5 rounded-full bg-fg-muted shrink-0" />
            <span>{isTimeout ? "已超时自动结案" : "确认已结案"}</span>
          </div>
          <div className="text-xs mt-1 text-fg-secondary">
            {engine.timeoutDraftText
              ? `可一键将草稿填入主输入框并发送给 ${agentName}`
              : `${agentName} 已收到结案信号`}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {engine.timeoutDraftText && (
            <Button
              variant="primary"
              size="sm"
              onClick={engine.sendTimeoutDraftAsMessage}
            >
              作为消息发送
            </Button>
          )}
          <IconButton
            size="sm"
            onClick={engine.dismiss}
            aria-label="关闭确认卡片"
          >
            <X className="w-3.5 h-3.5" />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

export function ConfirmationMinimizedBar({
  engine,
  cardRef,
}: {
  engine: ConfirmationEngineAPI;
  cardRef: React.RefObject<HTMLDivElement>;
}) {
  const { currentItem } = engine;
  if (!currentItem) return null;
  const isExpiringSoon = engine.countdownSeconds !== null;

  return (
    <div
      ref={cardRef}
      data-testid="cf-minimized-bar"
      onClick={engine.toggleMinimized}
      className="w-full h-9 px-3 rounded-card bg-elevated border border-strong hover:bg-hover flex items-center justify-between gap-3 cursor-pointer select-none transition-colors"
    >
      <div className="flex items-center gap-2 min-w-0">
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            isExpiringSoon ? "bg-status-warning" : "bg-status-success"
          }`}
        />
        <span className="text-xs font-medium text-fg-primary truncate">
          {currentItem.title}
        </span>
        {engine.totalItems > 1 && (
          <Badge>
            {engine.activeIndex + 1}/{engine.totalItems}
          </Badge>
        )}
        {engine.queueLength > 1 && (
          <Badge>+{engine.queueLength - 1} 待处理</Badge>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {isExpiringSoon && (
          <span className="font-mono text-2xs tabular-nums text-status-warning">
            {formatCountdown(engine.countdownSeconds!)}
          </span>
        )}
        <IconButton
          size="xs"
          aria-label="展开确认卡片"
          onClick={(e) => {
            e.stopPropagation();
            engine.toggleMinimized();
          }}
        >
          <ChevronUp className="w-3.5 h-3.5" />
        </IconButton>
      </div>
    </div>
  );
}

export function ConfirmationWriteInRow({
  engine,
  agentName,
  isToolApproval,
}: {
  engine: ConfirmationEngineAPI;
  agentName: string;
  isToolApproval: boolean;
}) {
  const { currentItem, entry } = engine;
  if (
    !currentItem ||
    currentItem.selection_mode === "form" ||
    currentItem.custom_input?.enabled === false
  ) {
    return null;
  }

  const isPlan = entry?.request.kind === "plan_approval";
  const placeholder =
    currentItem.custom_input?.placeholder ||
    (isPlan
      ? "输入计划修改意见（例如：先改后端再改前端）…"
      : isToolApproval
      ? `拒绝并告诉 ${agentName} 如何调整…`
      : currentItem.selection_mode === "multi"
      ? "输入补充要求（将附加至已选项）…"
      : "输入其他想法（将覆盖上方预设）…");

  const showAppendBadge =
    currentItem.selection_mode === "multi" &&
    engine.appendSelectedCount > 0 &&
    engine.customText.trim().length > 0;

  return (
    <div className="flex items-center gap-2 px-2.5 h-8 rounded-ctrl bg-canvas border border-hairline focus-within:border-accent transition-colors">
      <Pencil className="w-3 h-3 text-fg-muted shrink-0" />
      <input
        type="text"
        data-cf-field="writein"
        value={engine.customText}
        disabled={engine.isSubmitting}
        onFocus={() => engine.setFocusedField("writein")}
        onBlur={() => engine.setFocusedField(null)}
        onChange={(e) => engine.setCustomText(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-transparent text-xs text-fg-primary placeholder:text-fg-muted outline-none"
      />
      {engine.isOverrideActive && !isToolApproval && (
        <Badge tone="accent" mono={false}>
          已覆盖上方预设
        </Badge>
      )}
      {showAppendBadge && (
        <Badge tone="accent" mono={false}>
          + 附加至已选 {engine.appendSelectedCount} 项
        </Badge>
      )}
    </div>
  );
}
