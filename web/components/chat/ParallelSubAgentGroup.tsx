"use client";

import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Layers,
  PanelRightOpen,
} from "lucide-react";
import { ToolCallItem } from "@/types";
import {
  useWorkbenchStore,
  SubagentInstance,
  SubagentStatus,
} from "@/stores/useWorkbenchStore";
import { useUIStore } from "@/stores/useUIStore";
import { InlineSubAgentCard } from "./InlineSubAgentCard";

export interface ParallelSubAgentGroupProps {
  toolCalls: ToolCallItem[];
  sessionId?: string;
  isStreaming?: boolean;
}

function parseOutputAgentId(output: unknown): string | null {
  if (!output) return null;
  if (typeof output === "object" && output !== null) {
    const aid = (output as Record<string, unknown>).agent_id;
    return typeof aid === "string" && aid ? aid : null;
  }
  if (typeof output === "string") {
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed === "object") {
        const aid = (parsed as Record<string, unknown>).agent_id;
        return typeof aid === "string" && aid ? aid : null;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function formatCompactTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * 同轮 >= 2 个并行子代理自动聚合视图（Precision Graphite 高密度单色胶囊组）
 */
export function ParallelSubAgentGroup({
  toolCalls,
  sessionId,
  isStreaming = false,
}: ParallelSubAgentGroupProps) {
  const effectiveSessionId = useWorkbenchStore(
    (s) => sessionId || s.activeSessionId || "default"
  );

  const subagentPool = useWorkbenchStore((s): SubagentInstance[] => {
    const sessionTabs =
      (effectiveSessionId && s.workbenchBySession[effectiveSessionId]?.tabs) ||
      s.tabs ||
      [];
    const panel = sessionTabs.find((t) => t.kind === "subagent-panel") as
      | { agents?: SubagentInstance[] }
      | undefined;
    return (
      panel?.agents ||
      (effectiveSessionId
        ? s.workbenchBySession[effectiveSessionId]?.cachedSubagents
        : undefined) ||
      []
    );
  });

  const stats = useMemo(() => {
    let running = 0;
    let waitingLock = 0;
    let awaitingApproval = 0;
    let completed = 0;
    let failed = 0;
    let terminated = 0;
    let totalTokens = 0;

    for (const tc of toolCalls) {
      const outId = parseOutputAgentId(tc.output);
      const inst = subagentPool.find(
        (a) =>
          (outId && a.id === outId) ||
          (tc.id && a.parentCallId === tc.id) ||
          (tc.id && a.id === tc.id)
      );

      let st: SubagentStatus = "completed";
      if (inst) {
        st = inst.status;
        totalTokens += inst.tokensUsed || 0;
      } else if (tc.status === "failed") {
        st = "failed";
      } else if (tc.status === "running" && isStreaming) {
        st = "running";
      }

      if (st === "running") running += 1;
      else if (st === "waiting_lock") waitingLock += 1;
      else if (st === "awaiting_approval") awaitingApproval += 1;
      else if (st === "failed") failed += 1;
      else if (st === "terminated") terminated += 1;
      else completed += 1;
    }

    const activeCount = running + waitingLock + awaitingApproval;
    return {
      total: toolCalls.length,
      running,
      waitingLock,
      awaitingApproval,
      completed,
      failed,
      terminated,
      activeCount,
      totalTokens,
    };
  }, [toolCalls, subagentPool, isStreaming]);

  const [isExpanded, setIsExpanded] = useState<boolean>(true);

  const summaryParts: string[] = [];
  if (stats.running > 0) summaryParts.push(`${stats.running} 运行中`);
  if (stats.waitingLock > 0) summaryParts.push(`${stats.waitingLock} 等待锁`);
  if (stats.awaitingApproval > 0)
    summaryParts.push(`${stats.awaitingApproval} 待审批`);
  if (stats.completed > 0) summaryParts.push(`${stats.completed} 完成`);
  if (stats.failed > 0) summaryParts.push(`${stats.failed} 失败`);
  if (stats.terminated > 0) summaryParts.push(`${stats.terminated} 中断`);

  const groupDotClass =
    stats.awaitingApproval > 0 || stats.waitingLock > 0
      ? "bg-status-warning animate-pulse"
      : stats.running > 0
      ? "bg-accent animate-pulse"
      : stats.failed > 0
      ? "bg-status-danger"
      : "bg-status-success";

  const handleOpenConsole = (e: React.MouseEvent) => {
    e.stopPropagation();
    useWorkbenchStore.getState().openSubagentPanel(effectiveSessionId, true);
    useUIStore.getState().openRightSidebar();
  };

  return (
    <div
      data-testid="parallel-subagent-group"
      className="my-1.5 rounded-card border border-hairline bg-surface overflow-hidden select-none"
    >
      {/* 紧凑并行组顶栏 (32px) */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        onClick={() => setIsExpanded((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setIsExpanded((prev) => !prev);
          }
        }}
        className="h-8 px-2.5 bg-panel flex items-center justify-between gap-2 cursor-pointer hover:bg-hover transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${groupDotClass}`}
          />
          <Layers className="w-3.5 h-3.5 text-fg-secondary shrink-0" />
          <span className="text-xs font-medium text-fg-primary shrink-0">
            并行子代理组
          </span>
          <span className="px-1.5 py-0.5 rounded-ctrl bg-elevated border border-hairline font-mono tabular-nums text-2xs text-fg-secondary leading-none">
            {stats.total}
          </span>
          <span className="text-2xs text-fg-secondary truncate">
            {summaryParts.join(" · ")}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {stats.totalTokens > 0 && (
            <span className="hidden sm:inline font-mono tabular-nums text-2xs text-fg-muted">
              {formatCompactTokens(stats.totalTokens)} tok
            </span>
          )}

          <button
            type="button"
            onClick={handleOpenConsole}
            className="inline-flex items-center gap-1 px-1.5 h-5 rounded-ctrl bg-surface hover:bg-active border border-hairline text-2xs text-fg-secondary hover:text-fg-primary transition-colors cursor-pointer"
            title="在右侧多智能体态势舱查看泳道与写锁矩阵"
          >
            <PanelRightOpen className="w-3 h-3" />
            <span>态势舱</span>
          </button>

          {isExpanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-fg-muted" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-fg-muted" />
          )}
        </div>
      </div>

      {/* 堆叠 32px 单行子代理状态条 */}
      {isExpanded && (
        <div className="divide-y divide-hairline border-t border-hairline">
          {toolCalls.map((tc) => (
            <InlineSubAgentCard
              key={tc.id}
              toolCall={tc}
              sessionId={effectiveSessionId}
              isStreaming={isStreaming}
              grouped={true}
            />
          ))}
        </div>
      )}
    </div>
  );
}
