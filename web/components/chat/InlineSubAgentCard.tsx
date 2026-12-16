"use client";

import React, { useState, useMemo, useEffect } from "react";
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  CheckCircle2,
  XCircle,
  Square,
  Send,
  PanelRightOpen,
  Lock,
  ShieldAlert,
  Terminal,
  Eye,
  FileSearch,
  ListTree,
  FileCode,
  Clock,
  Check,
  AlertCircle,
} from "lucide-react";
import { ToolCallItem } from "@/types";
import {
  useWorkbenchStore,
  SubagentInstance,
  SubagentMode,
  SubagentStatus,
  inferAgentDisplayName,
} from "@/stores/useWorkbenchStore";
import { useUIStore } from "@/stores/useUIStore";
import { steerSubagentApi, stopSubagentApi } from "@/lib/api/chat";

export interface InlineSubAgentCardProps {
  toolCall: ToolCallItem;
  sessionId?: string;
  isStreaming?: boolean;
  toolResultOutput?: unknown;
  /** 是否嵌套在 ParallelSubAgentGroup 中（去外边框贴合列表） */
  grouped?: boolean;
}

const ACTIVE_STATUSES: ReadonlySet<SubagentStatus> = new Set<SubagentStatus>([
  "running",
  "waiting_lock",
  "awaiting_approval",
]);

function normalizeMode(raw?: unknown): SubagentMode {
  const val = String(raw || "").toLowerCase();
  if (val === "code_worker") return "code_worker";
  if (val === "verify") return "verify";
  return "explore";
}

function getModeLabel(mode: SubagentMode): string {
  if (mode === "code_worker") return "Code";
  if (mode === "verify") return "Verify";
  return "Explore";
}

function StepMiniIcon({ toolName }: { toolName: string }) {
  if (toolName.includes("read_file")) {
    return <Eye className="w-3 h-3 text-fg-muted shrink-0" />;
  }
  if (toolName.includes("list_dir")) {
    return <ListTree className="w-3 h-3 text-fg-muted shrink-0" />;
  }
  if (toolName.includes("grep") || toolName.includes("find")) {
    return <FileSearch className="w-3 h-3 text-fg-muted shrink-0" />;
  }
  if (
    toolName.includes("write") ||
    toolName.includes("edit") ||
    toolName.includes("delete")
  ) {
    return <FileCode className="w-3 h-3 text-accent shrink-0" />;
  }
  return <Terminal className="w-3 h-3 text-fg-muted shrink-0" />;
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(100, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${m}m ${rem}s`;
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function InlineSubAgentCard({
  toolCall,
  sessionId,
  isStreaming = false,
  toolResultOutput,
  grouped = false,
}: InlineSubAgentCardProps) {
  const effectiveSessionId = useWorkbenchStore(
    (s) => sessionId || s.activeSessionId || "default"
  );

  const parsedOutput = useMemo<Record<string, unknown> | null>(() => {
    const raw =
      toolResultOutput !== undefined ? toolResultOutput : toolCall.output;
    if (!raw) return null;
    if (typeof raw === "object" && raw !== null) {
      return raw as Record<string, unknown>;
    }
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return { summary: raw };
      }
    }
    return null;
  }, [toolCall.output, toolResultOutput]);

  const rawToolCallId = toolCall.id || "";
  const outputAgentId =
    typeof parsedOutput?.agent_id === "string" && parsedOutput.agent_id
      ? parsedOutput.agent_id
      : null;

  const subagentInstance = useWorkbenchStore((s): SubagentInstance | null => {
    const sessionTabs =
      (effectiveSessionId && s.workbenchBySession[effectiveSessionId]?.tabs) ||
      s.tabs ||
      [];
    const panel = sessionTabs.find((t) => t.kind === "subagent-panel") as
      | { agents?: SubagentInstance[] }
      | undefined;
    const pool =
      panel?.agents ||
      (effectiveSessionId
        ? s.workbenchBySession[effectiveSessionId]?.cachedSubagents
        : undefined) ||
      [];
    return (
      pool.find(
        (a) =>
          (outputAgentId && a.id === outputAgentId) ||
          (rawToolCallId && a.parentCallId === rawToolCallId) ||
          (rawToolCallId && a.id === rawToolCallId)
      ) || null
    );
  });

  const resolvedAgentId =
    subagentInstance?.id ||
    outputAgentId ||
    rawToolCallId ||
    `subagent_ro_${toolCall.name}`;

  const isLegacyReadOnly = toolCall.name.includes("dispatch_subagent");

  const mode: SubagentMode =
    subagentInstance?.agentType ||
    normalizeMode(
      toolCall.args?.mode ||
        toolCall.args?.agent_type ||
        parsedOutput?.mode ||
        parsedOutput?.agent_type
    );

  const writeScope = useMemo<string[]>(() => {
    if (subagentInstance?.writeScope && subagentInstance.writeScope.length > 0) {
      return subagentInstance.writeScope;
    }
    const raw = toolCall.args?.write_scope || parsedOutput?.write_scope;
    if (Array.isArray(raw)) {
      return raw.map((item) => String(item)).filter(Boolean);
    }
    return [];
  }, [
    subagentInstance?.writeScope,
    toolCall.args?.write_scope,
    parsedOutput?.write_scope,
  ]);

  const taskPrompt =
    subagentInstance?.taskPrompt ||
    (typeof toolCall.args?.task === "string" ? toolCall.args.task : "") ||
    (typeof toolCall.args?.task_prompt === "string"
      ? toolCall.args.task_prompt
      : "") ||
    "委派子代理执行任务";

  const displayName =
    subagentInstance?.displayName ||
    (typeof parsedOutput?.display_name === "string" &&
      parsedOutput.display_name) ||
    inferAgentDisplayName(mode, taskPrompt, [], resolvedAgentId);

  const status: SubagentStatus = useMemo(() => {
    if (subagentInstance) {
      return subagentInstance.status;
    }
    if (toolCall.status === "failed" || parsedOutput?.success === false) {
      return "failed";
    }
    const outStatus = String(parsedOutput?.status || "").toUpperCase();
    if (outStatus === "TERMINATED") return "terminated";
    if (outStatus === "WAITING_LOCK") return "waiting_lock";
    if (outStatus === "AWAITING_APPROVAL") return "awaiting_approval";
    if (outStatus === "RUNNING") {
      return isStreaming ? "running" : "completed";
    }
    if (toolCall.status === "success" || parsedOutput !== null) {
      return "completed";
    }
    return isStreaming ? "running" : "completed";
  }, [subagentInstance, toolCall.status, parsedOutput, isStreaming]);

  const isActive = ACTIVE_STATUSES.has(status) && !isLegacyReadOnly;

  // 默认收敛为 32px 单行状态条，点击按需展开
  const [isExpanded, setIsExpanded] = useState<boolean>(false);
  const [steerInput, setSteerInput] = useState("");
  const [isSteering, setIsSteering] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const startMsRef = React.useRef<number>(
    subagentInstance?.startedAtMs || Date.now()
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (subagentInstance?.startedAtMs) {
      startMsRef.current = subagentInstance.startedAtMs;
    }
  }, [subagentInstance?.startedAtMs]);

  useEffect(() => {
    if (!isActive) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => clearInterval(timer);
  }, [isActive]);

  const elapsedMs = useMemo(() => {
    if (typeof subagentInstance?.durationMs === "number" && !isActive) {
      return subagentInstance.durationMs;
    }
    if (subagentInstance?.startedAtMs && subagentInstance?.endedAtMs) {
      return Math.max(
        100,
        subagentInstance.endedAtMs - subagentInstance.startedAtMs
      );
    }
    if (isActive) {
      return Math.max(100, nowMs - startMsRef.current);
    }
    if (typeof parsedOutput?.duration_ms === "number") {
      return parsedOutput.duration_ms;
    }
    if (toolCall.latency_ms) return toolCall.latency_ms;
    return 0;
  }, [
    subagentInstance?.durationMs,
    subagentInstance?.startedAtMs,
    subagentInstance?.endedAtMs,
    isActive,
    nowMs,
    parsedOutput?.duration_ms,
    toolCall.latency_ms,
  ]);

  const steps = subagentInstance?.steps || [];
  const currentStep = subagentInstance?.currentStep ?? steps.length;
  const maxSteps =
    subagentInstance?.maxSteps ||
    (typeof toolCall.args?.max_steps === "number"
      ? toolCall.args.max_steps
      : 12);
  const tokensUsed =
    subagentInstance?.tokensUsed ??
    (typeof parsedOutput?.tokens_used === "number"
      ? parsedOutput.tokens_used
      : 0);
  const summary =
    subagentInstance?.summary ||
    (typeof parsedOutput?.full_summary === "string"
      ? parsedOutput.full_summary
      : "") ||
    (typeof parsedOutput?.summary === "string" ? parsedOutput.summary : "") ||
    (typeof parsedOutput?.error === "string" ? parsedOutput.error : "");
  const waitingScope =
    subagentInstance?.waitingScope ||
    (typeof parsedOutput?.waiting_scope === "string"
      ? parsedOutput.waiting_scope
      : null);

  const showFeedback = (type: "success" | "error", text: string) => {
    setFeedbackBanner({ type, text });
    setTimeout(() => {
      setFeedbackBanner((prev) => (prev?.text === text ? null : prev));
    }, 3500);
  };

  const handleSteerSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const content = steerInput.trim();
    if (!content || isSteering || !isActive) return;
    setIsSteering(true);
    try {
      const res = await steerSubagentApi(
        effectiveSessionId,
        resolvedAgentId,
        content,
        true
      );
      if (res?.success !== false) {
        setSteerInput("");
        showFeedback("success", "纠偏指令已实时注入子代理");
      } else {
        showFeedback("error", res?.message || "纠偏指令投递失败");
      }
    } catch (err) {
      showFeedback(
        "error",
        err instanceof Error ? err.message : "纠偏失败：子代理可能已结束"
      );
    } finally {
      setIsSteering(false);
    }
  };

  const handleStopSubagent = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isStopping || !isActive) return;
    setIsStopping(true);
    try {
      await stopSubagentApi(effectiveSessionId, resolvedAgentId);
      useWorkbenchStore
        .getState()
        .markSubagentStopped(resolvedAgentId, effectiveSessionId);
      showFeedback("success", "已单点终止该子代理并释放写锁");
    } catch (err) {
      useWorkbenchStore
        .getState()
        .markSubagentStopped(resolvedAgentId, effectiveSessionId);
      showFeedback(
        "error",
        err instanceof Error ? err.message : "已标记终止"
      );
    } finally {
      setIsStopping(false);
    }
  };

  const handleFocusInWorkbench = (e: React.MouseEvent) => {
    e.stopPropagation();
    const wb = useWorkbenchStore.getState();
    const panelTabId = wb.openSubagentPanel(effectiveSessionId, true);
    if (panelTabId) {
      const updatedTabs =
        wb.workbenchBySession[effectiveSessionId]?.tabs || wb.tabs || [];
      const currentPanel = updatedTabs.find((t) => t.id === panelTabId) as
        | { agents?: SubagentInstance[] }
        | undefined;
      const exists = currentPanel?.agents?.some(
        (a) =>
          a.id === resolvedAgentId ||
          (rawToolCallId && a.parentCallId === rawToolCallId)
      );
      if (!exists) {
        wb.addAgentInstance(
          resolvedAgentId,
          mode,
          taskPrompt,
          effectiveSessionId,
          {
            parentCallId: rawToolCallId || undefined,
            writeScope: writeScope.length > 0 ? writeScope : undefined,
            maxSteps,
          }
        );
        if (summary || status !== "running") {
          wb.updateAgentInstance(
            resolvedAgentId,
            {
              status,
              summary: summary || undefined,
              tokensUsed: tokensUsed || undefined,
              durationMs: elapsedMs || undefined,
            },
            effectiveSessionId
          );
        }
      }
      wb.setActiveAgent(resolvedAgentId, effectiveSessionId);
    }
    useUIStore.getState().openRightSidebar();
  };

  const statusMeta = useMemo(() => {
    switch (status) {
      case "running":
        return {
          text: "运行中",
          dot: "bg-accent animate-pulse",
          textClass: "text-accent",
        };
      case "waiting_lock":
        return {
          text: "等待写锁",
          dot: "bg-status-warning animate-pulse",
          textClass: "text-status-warning",
        };
      case "awaiting_approval":
        return {
          text: "等待审批",
          dot: "bg-status-warning animate-pulse",
          textClass: "text-status-warning",
        };
      case "completed":
        return {
          text: "已完成",
          dot: "bg-status-success",
          textClass: "text-status-success",
        };
      case "terminated":
        return {
          text: "已中断",
          dot: "bg-fg-muted",
          textClass: "text-fg-secondary",
        };
      case "failed":
        return {
          text: "失败",
          dot: "bg-status-danger",
          textClass: "text-status-danger",
        };
    }
  }, [status]);

  return (
    <div
      data-testid="inline-subagent-card"
      data-agent-status={status}
      className={
        grouped
          ? "bg-surface transition-colors select-none"
          : "my-1.5 rounded-ctrl border border-hairline bg-surface overflow-hidden transition-colors select-none"
      }
    >
      {/* 1. 32px 单行高密度状态条（不暴露内部哈希 ID） */}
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
        className="h-8 px-2.5 flex items-center justify-between gap-2 cursor-pointer hover:bg-hover transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusMeta.dot}`}
          />

          <span className="px-1.5 py-0.5 rounded-ctrl bg-elevated border border-hairline font-mono text-2xs text-fg-secondary shrink-0 leading-none">
            {getModeLabel(mode)}
          </span>

          <span className="text-xs font-medium text-fg-primary truncate">
            {displayName}
          </span>

          {status === "waiting_lock" && waitingScope && (
            <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ctrl bg-panel border border-hairline font-mono text-2xs text-status-warning truncate max-w-[140px]">
              <Lock className="w-2.5 h-2.5 shrink-0" />
              <span className="truncate">{waitingScope}</span>
            </span>
          )}

          {status === "awaiting_approval" && (
            <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ctrl bg-panel border border-hairline text-2xs text-status-warning shrink-0">
              <ShieldAlert className="w-2.5 h-2.5 shrink-0" />
              <span>待审批</span>
            </span>
          )}

          {status !== "waiting_lock" && writeScope.length > 0 && (
            <span
              className="hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ctrl bg-panel border border-hairline font-mono text-2xs text-fg-muted truncate max-w-[140px]"
              title={writeScope.join(", ")}
            >
              <Lock className="w-2.5 h-2.5 shrink-0" />
              <span className="truncate">
                {writeScope[0]}
                {writeScope.length > 1 ? ` +${writeScope.length - 1}` : ""}
              </span>
            </span>
          )}
        </div>

        {/* 右侧：步数、Token、耗时、状态与右侧态势舱跳转 */}
        <div className="flex items-center gap-2 shrink-0">
          {(currentStep > 0 || isActive) && (
            <span className="font-mono tabular-nums text-2xs text-fg-muted">
              {currentStep}/{maxSteps}
            </span>
          )}

          {tokensUsed > 0 && (
            <span className="hidden sm:inline font-mono tabular-nums text-2xs text-fg-muted">
              {formatTokens(tokensUsed)} tok
            </span>
          )}

          {elapsedMs > 0 && (
            <span className="inline-flex items-center gap-1 font-mono tabular-nums text-2xs text-fg-muted">
              <Clock className="w-2.5 h-2.5" />
              {formatElapsed(elapsedMs)}
            </span>
          )}

          <span
            className={`inline-flex items-center gap-1 text-2xs font-medium ${statusMeta.textClass}`}
          >
            {status === "running" ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : status === "waiting_lock" ? (
              <Lock className="w-2.5 h-2.5" />
            ) : status === "awaiting_approval" ? (
              <ShieldAlert className="w-3 h-3" />
            ) : status === "completed" ? (
              <CheckCircle2 className="w-3 h-3" />
            ) : status === "terminated" ? (
              <Square className="w-2.5 h-2.5 fill-current" />
            ) : (
              <XCircle className="w-3 h-3" />
            )}
            <span className="hidden sm:inline">{statusMeta.text}</span>
          </span>

          <button
            type="button"
            onClick={handleFocusInWorkbench}
            className="p-1 rounded-ctrl text-fg-muted hover:text-fg-primary hover:bg-active transition-colors cursor-pointer"
            title="在右侧多智能体态势舱查看完整报告与写锁状态"
            aria-label="在右侧态势舱查看"
          >
            <PanelRightOpen className="w-3.5 h-3.5" />
          </button>

          {isExpanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-fg-muted" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-fg-muted" />
          )}
        </div>
      </div>

      {/* 2. 按需展开的紧凑详情抽屉 */}
      {isExpanded && (
        <div className="border-t border-hairline bg-panel px-3 py-2.5 space-y-2 text-xs select-text">
          <p className="text-xs text-fg-secondary leading-relaxed line-clamp-3 break-words">
            {taskPrompt}
          </p>

          {steps.length > 0 && (
            <div className="pl-2.5 border-l border-hairline space-y-1 max-h-32 overflow-y-auto scrollbar-thin">
              {steps.map((step, idx) => (
                <div
                  key={`${step.toolCallId || step.index}-${idx}`}
                  className="flex items-center gap-1.5 text-2xs font-mono text-fg-secondary"
                >
                  {step.status === "running" ? (
                    <Loader2 className="w-3 h-3 text-accent animate-spin shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3 text-status-success shrink-0" />
                  )}
                  <StepMiniIcon toolName={step.toolName} />
                  <span className="text-fg-primary shrink-0">
                    {step.toolName.replace(/^workspace__/, "")}
                  </span>
                  {step.preview && (
                    <span className="text-fg-muted truncate">
                      {step.preview}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {summary && (
            <div className="rounded-ctrl border border-hairline bg-surface px-2.5 py-2 text-xs text-fg-secondary whitespace-pre-wrap break-words max-h-36 overflow-y-auto scrollbar-thin leading-relaxed">
              {summary}
            </div>
          )}

          {feedbackBanner && (
            <div
              className={`flex items-center gap-1.5 px-2 py-1 rounded-ctrl text-2xs border border-hairline bg-surface ${
                feedbackBanner.type === "success"
                  ? "text-status-success"
                  : "text-status-danger"
              }`}
            >
              {feedbackBanner.type === "success" ? (
                <Check className="w-3 h-3 shrink-0" />
              ) : (
                <AlertCircle className="w-3 h-3 shrink-0" />
              )}
              <span>{feedbackBanner.text}</span>
            </div>
          )}

          {/* 单点控制栏 */}
          {!isLegacyReadOnly && (
            <div className="pt-1.5 border-t border-hairline flex items-center gap-1.5">
              <form
                onSubmit={handleSteerSubmit}
                className="flex-1 flex items-center gap-1.5 h-7 bg-surface border border-hairline focus-within:border-strong rounded-ctrl px-2 transition-colors"
              >
                <input
                  type="text"
                  value={steerInput}
                  onChange={(e) => setSteerInput(e.target.value)}
                  disabled={!isActive || isSteering}
                  placeholder={
                    isActive
                      ? "插话纠偏该子代理 (Enter 发送)..."
                      : "子代理已结束，可在右侧态势舱查看完整报告"
                  }
                  className="bg-transparent text-xs text-fg-primary placeholder:text-fg-muted outline-none flex-1 min-w-0 disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={!isActive || isSteering || !steerInput.trim()}
                  className="inline-flex items-center gap-1 px-2 h-5 rounded-ctrl bg-accent text-white text-2xs font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed shrink-0"
                >
                  {isSteering ? (
                    <Loader2 className="w-2.5 h-2.5 animate-spin" />
                  ) : (
                    <Send className="w-2.5 h-2.5" />
                  )}
                  <span>发送</span>
                </button>
              </form>

              {isActive && (
                <button
                  type="button"
                  onClick={handleStopSubagent}
                  disabled={isStopping}
                  className="inline-flex items-center gap-1 px-2 h-7 rounded-ctrl bg-surface hover:bg-hover border border-hairline text-status-danger text-2xs font-medium transition-colors cursor-pointer shrink-0"
                  title="单点终止该子代理并释放写锁"
                >
                  {isStopping ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Square className="w-2.5 h-2.5 fill-current" />
                  )}
                  <span>终止</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
