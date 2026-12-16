"use client";

import React, { useRef } from "react";
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Minus,
} from "lucide-react";
import type { ConfirmationEngineAPI } from "./engine/useConfirmationEngine";
import type { PermissionMode } from "./types/protocol";
import {
  ConfirmationMinimizedBar,
  ConfirmationResolvedCard,
  ConfirmationWriteInRow,
  deriveConfirmationContext,
  formatCountdown,
  formatSubagentLabel,
  useConfirmationFocusRestore,
} from "./styles/ConfirmationCardCore";
import { ToolApprovalBody, ToolApprovalFooter } from "./ToolApprovalBody";
import {
  ClarificationFormBody,
  ClarificationFormFooter,
} from "./ClarificationFormBody";
import { Badge, Button, IconButton } from "@/components/ui";

export interface IDEConfirmationCardProps {
  engine: ConfirmationEngineAPI;
  agentName: string;
  showTabHint: boolean;
  /** Phase 3 子代理冒泡审批槽位：支持外部注入自定义徽章，否则自动根据 request.agent_id 渲染 */
  subagentBadge?: React.ReactNode;
}

function getPermissionModeLabel(mode: PermissionMode): string {
  if (mode === "review_all") return "全量审阅";
  if (mode === "default") return "标准审批";
  return "编辑放行";
}

/**
 * 唯一原生 IDE 风格审批组件（Precision Graphite 单色规范，<= 320 行）
 */
export function IDEConfirmationCard({
  engine,
  agentName,
  showTabHint,
  subagentBadge,
}: IDEConfirmationCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const { entry, currentItem } = engine;

  useConfirmationFocusRestore(cardRef, engine);

  if (!entry || !currentItem) return null;

  const { request } = entry;
  const ctx = deriveConfirmationContext(engine);
  const {
    isPlan,
    isBatch,
    isToolApproval,
    isHighRisk,
    isExpiringSoon,
    currentBatchSource,
    currentBatchDecision,
    codePreview,
    parsedDiff,
    isTruncatable,
    codeExpanded,
  } = ctx;

  if (engine.isReadOnlyResolved) {
    return (
      <ConfirmationResolvedCard
        engine={engine}
        agentName={agentName}
        cardRef={cardRef}
      />
    );
  }

  if (engine.isMinimized) {
    return <ConfirmationMinimizedBar engine={engine} cardRef={cardRef} />;
  }

  const diffStatText =
    currentItem.diff_stat || (parsedDiff ? parsedDiff.statLabel : null);

  const defaultSubagentText = isBatch
    ? currentBatchSource
    : formatSubagentLabel(
        request.agent_id,
        request.agent_role,
        request.display_name
      );

  const statusDotClass = isExpiringSoon
    ? "bg-status-warning"
    : isHighRisk
    ? "bg-status-danger"
    : isPlan || !isToolApproval
    ? "bg-accent"
    : "bg-status-success";

  const statusLabel = isExpiringSoon
    ? `将于 ${formatCountdown(engine.countdownSeconds!)} 后超时`
    : isToolApproval
    ? isPlan
      ? "等待计划审批"
      : "等待审批"
    : engine.totalItems > 1
    ? `第 ${engine.activeIndex + 1} 题 / 共 ${engine.totalItems} 题`
    : request.kind === "parameter_form"
    ? "参数补全"
    : "等待确认";

  return (
    <div
      ref={cardRef}
      className="w-full p-3.5 rounded-card bg-elevated border border-strong text-fg-primary select-none"
    >
      {/* 1. 顶部状态栏（含 Phase 3 [Subagent Badge] 预留槽位） */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center flex-wrap gap-1.5 min-w-0">
          <span
            className="inline-flex items-center gap-1.5 text-xs font-mono font-medium tabular-nums"
            aria-live="polite"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass}`}
            />
            <span
              className={
                isExpiringSoon ? "text-status-warning" : "text-fg-primary"
              }
            >
              {statusLabel}
            </span>
          </span>

          {/* [Subagent Badge] 槽位 */}
          {subagentBadge ? (
            <span data-testid="cf-subagent-badge">{subagentBadge}</span>
          ) : defaultSubagentText ? (
            <Badge
              data-testid="cf-subagent-badge"
              tone={
                defaultSubagentText.includes("子代理") ? "accent" : "neutral"
              }
            >
              <Bot className="w-3 h-3 shrink-0" />
              <span>
                {defaultSubagentText}
                {currentBatchDecision
                  ? currentBatchDecision.decision === "approved"
                    ? " · 已批准"
                    : " · 已拒绝"
                  : ""}
              </span>
            </Badge>
          ) : null}

          {isToolApproval && (
            <Badge>
              {isPlan
                ? "Plan → Act"
                : getPermissionModeLabel(engine.permissionMode)}
            </Badge>
          )}

          {diffStatText && <Badge>{diffStatText}</Badge>}

          {currentItem.selection_mode === "multi" && (
            <Badge mono={false}>可多选</Badge>
          )}

          {engine.queueLength > 1 && (
            <Badge>+{engine.queueLength - 1} 待处理</Badge>
          )}

          {showTabHint && (
            <span className="text-2xs font-mono text-fg-muted">
              [Tab 进入审批]
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isToolApproval && codePreview && isTruncatable && (
            <Button
              variant="secondary"
              size="sm"
              onClick={engine.toggleCodeExpanded}
            >
              {codeExpanded ? (
                <>
                  <span>收起审阅</span>
                  <Minimize2 className="w-3 h-3" />
                </>
              ) : (
                <>
                  <span>展开审阅</span>
                  <Maximize2 className="w-3 h-3" />
                </>
              )}
            </Button>
          )}

          {engine.totalItems > 1 && (
            <div className="flex items-center gap-0.5 rounded-ctrl border border-hairline bg-panel p-0.5">
              <IconButton
                size="xs"
                onClick={engine.goPrev}
                disabled={engine.isFirstItem}
                aria-label="上一题"
              >
                <ChevronLeft className="w-3 h-3" />
              </IconButton>
              <IconButton
                size="xs"
                onClick={engine.goNext}
                disabled={engine.isLastItem}
                aria-label="下一题"
              >
                <ChevronRight className="w-3 h-3" />
              </IconButton>
            </div>
          )}

          <IconButton
            size="sm"
            onClick={engine.toggleMinimized}
            aria-label="最小化确认卡片"
            title="最小化（保留当前草稿）"
          >
            <Minus className="w-3.5 h-3.5" />
          </IconButton>
        </div>
      </div>

      {/* 2. 批量 / 并发聚合 Tabs */}
      {isBatch && (
        <div
          data-testid="ide-batch-tabs"
          className="mt-2.5 flex items-center gap-1 flex-wrap"
        >
          {engine.batchItems.map((bItem, idx) => {
            const bKey = engine.batchItemKeys[idx];
            const bDec = bKey ? engine.batchDecisions[bKey] : undefined;
            const isActive = idx === engine.activeIndex;
            const dotClass =
              bDec?.decision === "approved"
                ? "bg-status-success"
                : bDec?.decision === "rejected"
                ? "bg-status-danger"
                : bItem.risk_level === "high"
                ? "bg-status-warning"
                : "bg-fg-muted";
            return (
              <button
                key={bKey || idx}
                type="button"
                onClick={() => engine.goTo(idx)}
                className={`h-6 px-2 rounded-ctrl text-2xs font-mono tabular-nums border inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  isActive
                    ? "bg-active border-strong text-fg-primary"
                    : "bg-surface border-hairline text-fg-secondary hover:bg-hover hover:text-fg-primary"
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${dotClass}`} />
                <span>
                  {idx + 1}/{engine.batchItems.length}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 3. 主审阅问句与副标题 */}
      <div className="mt-2.5">
        <h3 className="text-sm font-semibold leading-snug text-fg-primary">
          {isToolApproval
            ? currentItem.review_title || currentItem.title
            : currentItem.title}
        </h3>
        {currentItem.subtitle && (
          <p className="text-xs mt-0.5 leading-relaxed text-fg-secondary">
            {currentItem.subtitle}
          </p>
        )}
      </div>

      {/* 4. 主体内容区 */}
      <div className="mt-3 space-y-2.5">
        {isToolApproval ? (
          <ToolApprovalBody engine={engine} ctx={ctx} />
        ) : (
          <ClarificationFormBody engine={engine} />
        )}
        {!isBatch && (
          <ConfirmationWriteInRow
            engine={engine}
            agentName={agentName}
            isToolApproval={isToolApproval}
          />
        )}
      </div>

      {/* 5. 底部操作栏 */}
      <div className="flex items-center justify-between gap-2 flex-wrap mt-3 pt-2.5 border-t border-hairline">
        {isToolApproval ? (
          <ToolApprovalFooter engine={engine} ctx={ctx} agentName={agentName} />
        ) : (
          <ClarificationFormFooter engine={engine} />
        )}
      </div>
    </div>
  );
}
