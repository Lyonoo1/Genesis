"use client";

import React, { useState, useMemo, useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  Bot,
  CheckCircle2,
  Circle,
  Loader2,
  Eye,
  ListTree,
  Terminal,
  FileSearch,
  ChevronDown,
  Copy,
  Check,
  ShieldAlert,
  Settings,
  FileText,
  Lock,
  Send,
  Square,
  GitCompare,
  ArrowRight,
  Clock,
  FileCode,
  AlertCircle,
} from "lucide-react";
import {
  SubagentPanelTabConfig,
  SubagentInstance,
  SubagentStatus,
  useWorkbenchStore,
} from "@/stores/useWorkbenchStore";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { ThinkingPulse } from "@/components/chat/ThinkingPulse";
import { Badge, Button, PanelHeader, SegmentedControl } from "@/components/ui";
import { steerSubagentApi, stopSubagentApi } from "@/lib/api/chat";

interface SubagentPanelViewProps {
  tab: SubagentPanelTabConfig;
}

type DetailSection = "report" | "thinking" | "files";

const ACTIVE_STATUSES: ReadonlySet<SubagentStatus> = new Set<SubagentStatus>([
  "running",
  "waiting_lock",
  "awaiting_approval",
]);

function StepIcon({ toolName }: { toolName: string }) {
  if (toolName.includes("read_file"))
    return <Eye className="w-3 h-3 text-fg-muted shrink-0" />;
  if (toolName.includes("list_dir"))
    return <ListTree className="w-3 h-3 text-fg-muted shrink-0" />;
  if (toolName.includes("grep") || toolName.includes("find"))
    return <FileSearch className="w-3 h-3 text-fg-muted shrink-0" />;
  if (
    toolName.includes("write") ||
    toolName.includes("edit") ||
    toolName.includes("delete")
  )
    return <FileCode className="w-3 h-3 text-accent shrink-0" />;
  if (toolName.includes("execute"))
    return <Terminal className="w-3 h-3 text-fg-muted shrink-0" />;
  return <Circle className="w-2.5 h-2.5 text-fg-muted shrink-0" />;
}

function resolveAgentFailure(agent: SubagentInstance): {
  isFailed: boolean;
  errorCode?: string;
  errorMessage: string;
} {
  const rawSummary = (agent.summary || "").trim();
  const legacyFailPrefix =
    /^\[(?:子代理执行完成|Subagent 异常终止|Subagent 调查结束)\][^\n]*未能生成(?:最终)?完整报告:\s*/i;
  const isLegacyFakeCompleted = legacyFailPrefix.test(rawSummary);

  const isFailed = agent.status === "failed" || isLegacyFakeCompleted;
  if (!isFailed) {
    return { isFailed: false, errorMessage: "" };
  }

  let rawErr =
    (agent.errorMessage || "").trim() ||
    (isLegacyFakeCompleted
      ? rawSummary.replace(legacyFailPrefix, "").trim()
      : rawSummary) ||
    "子代理执行中断，未能生成有效分析报告";

  let errorCode = agent.errorCode;

  const msgMatch = rawErr.match(/['"]message['"]\s*:\s*['"]([^'"]+)['"]/);
  const codeMatch = rawErr.match(/['"]code['"]\s*:\s*['"]([^'"]+)['"]/);
  if (msgMatch?.[1]) {
    rawErr = msgMatch[1].trim();
  }
  if (!errorCode && codeMatch?.[1]) {
    errorCode = codeMatch[1].trim();
  }

  return {
    isFailed: true,
    errorCode,
    errorMessage: rawErr,
  };
}

function getAgentRoleLabel(agentType: SubagentInstance["agentType"]): string {
  if (agentType === "code_worker") return "Code Worker";
  if (agentType === "verify") return "Verify";
  return "Explore";
}

function getStatusDisplay(status: SubagentStatus, isFailed: boolean) {
  if (isFailed || status === "failed") {
    return {
      label: "失败",
      dotClass: "bg-status-danger",
      textClass: "text-status-danger",
      tone: "danger" as const,
    };
  }
  switch (status) {
    case "running":
      return {
        label: "运行中",
        dotClass: "bg-accent animate-pulse",
        textClass: "text-accent",
        tone: "accent" as const,
      };
    case "waiting_lock":
      return {
        label: "等待写锁",
        dotClass: "bg-status-warning animate-pulse",
        textClass: "text-status-warning",
        tone: "warning" as const,
      };
    case "awaiting_approval":
      return {
        label: "等待审批",
        dotClass: "bg-status-warning animate-pulse",
        textClass: "text-status-warning",
        tone: "warning" as const,
      };
    case "terminated":
      return {
        label: "已终止",
        dotClass: "bg-fg-muted",
        textClass: "text-fg-secondary",
        tone: "neutral" as const,
      };
    default:
      return {
        label: "已完成",
        dotClass: "bg-status-success",
        textClass: "text-status-success",
        tone: "success" as const,
      };
  }
}

function sanitizePromptDisplay(prompt: string): string {
  if (!prompt) return "自主代码库架构与依赖分析任务";
  return prompt.replace(/\/Users\/[^/\s]+\/Desktop\/[^/\s]+\//g, "");
}

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${m}m ${rem}s`;
}

function formatTokens(n?: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * 右侧多智能体态势控制台（Precision Graphite 上下双区）：
 * - 上半区：并行泳道进度列表 + WorkspaceLockManager 实时写锁占用/等待矩阵
 * - 下半区：选中代理详情（步骤与完整 Markdown 报告 / 思考链 / 修改文件一键跳 Review 过滤 Diff）+ 底部常驻 Inline Steer & 单点终止释放写锁
 */
export function SubagentPanelView({ tab }: SubagentPanelViewProps) {
  const router = useRouter();
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId);
  const setActiveAgent = useWorkbenchStore((s) => s.setActiveAgent);
  const openChangesTab = useWorkbenchStore((s) => s.openChangesTab);
  const markSubagentStopped = useWorkbenchStore((s) => s.markSubagentStopped);
  const allDiffFiles = useWorkbenchStore((s) => s.allDiffFiles);
  const lockSnapshot = useWorkbenchStore(
    (s) => s.workbenchBySession[s.activeSessionId]?.lockSnapshot ?? null
  );

  const [detailSection, setDetailSection] = useState<DetailSection>("report");
  const [isPromptExpanded, setIsPromptExpanded] = useState(false);
  const [isStepsOpen, setIsStepsOpen] = useState(true);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [steerInput, setSteerInput] = useState("");
  const [isSteering, setIsSteering] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [controlFeedback, setControlFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const agents = useMemo(() => tab.agents || [], [tab.agents]);
  const activeAgent =
    agents.find((a) => a.id === tab.activeAgentId) || agents[0] || null;
  const activeFailure = activeAgent
    ? resolveAgentFailure(activeAgent)
    : { isFailed: false, errorMessage: "" };

  const activeCount = agents.filter((a) => ACTIVE_STATUSES.has(a.status)).length;
  const waitingLockCount = agents.filter(
    (a) => a.status === "waiting_lock"
  ).length;
  const awaitingApprovalCount = agents.filter(
    (a) => a.status === "awaiting_approval"
  ).length;
  const completedCount = agents.filter(
    (a) => a.status === "completed" && !resolveAgentFailure(a).isFailed
  ).length;
  const failedCount = agents.filter(
    (a) => resolveAgentFailure(a).isFailed
  ).length;
  const totalTokens = agents.reduce((acc, a) => acc + (a.tokensUsed || 0), 0);

  // 实时计时用于运行中的泳道耗时展示
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (activeCount === 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeCount]);

  useEffect(() => {
    setIsPromptExpanded(false);
    setControlFeedback(null);
  }, [activeAgent?.id]);

  // 名称解析映射：矩阵中始终展示人类可读 displayName，隐藏内部哈希 ID
  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) {
      map.set(a.id, a.displayName || getAgentRoleLabel(a.agentType));
    }
    return map;
  }, [agents]);

  // 聚合写锁矩阵：优先使用后端 WorkspaceLockManager 实时快照，缺失时由活跃代理状态派生
  const lockMatrix = useMemo(() => {
    const held: Array<{ agentId: string; agentName: string; scopes: string[] }> =
      [];
    const waiting: Array<{
      agentId: string;
      agentName: string;
      waitingOnId: string;
      waitingOnName: string;
      conflictScope: string;
    }> = [];

    if (lockSnapshot) {
      for (const [aid, scopes] of Object.entries(
        lockSnapshot.writeLocks || {}
      )) {
        if (scopes && scopes.length > 0) {
          held.push({
            agentId: aid,
            agentName: agentNameById.get(aid) || "代码实现代理",
            scopes,
          });
        }
      }
      for (const w of lockSnapshot.waitingQueue || []) {
        waiting.push({
          agentId: w.agentId,
          agentName: agentNameById.get(w.agentId) || "排队代理",
          waitingOnId: w.waitingOnAgentId,
          waitingOnName:
            agentNameById.get(w.waitingOnAgentId) || "持锁代理",
          conflictScope: w.conflictScope || w.writeScope.join(", "),
        });
      }
    } else {
      for (const a of agents) {
        if (
          a.agentType === "code_worker" &&
          (a.status === "running" || a.status === "awaiting_approval")
        ) {
          const scopes =
            a.heldScopes && a.heldScopes.length > 0
              ? a.heldScopes
              : a.writeScope || [];
          if (scopes.length > 0) {
            held.push({
              agentId: a.id,
              agentName: a.displayName || "代码实现代理",
              scopes,
            });
          }
        } else if (a.status === "waiting_lock" && a.waitingOnAgentId) {
          waiting.push({
            agentId: a.id,
            agentName: a.displayName || "排队代理",
            waitingOnId: a.waitingOnAgentId,
            waitingOnName:
              agentNameById.get(a.waitingOnAgentId) || "持锁代理",
            conflictScope: a.waitingScope || (a.writeScope || []).join(", "),
          });
        }
      }
    }

    return { held, waiting };
  }, [lockSnapshot, agents, agentNameById]);

  // 计算当前选中代理修改的文件（合并 modifiedFiles 与带 agentId 标签的 Diff）
  const activeAgentModifiedFiles = useMemo(() => {
    if (!activeAgent) return [];
    const byPath = new Map<
      string,
      { path: string; additions?: number; deletions?: number; hasDiff: boolean }
    >();
    for (const p of activeAgent.modifiedFiles || []) {
      if (p) byPath.set(p, { path: p, hasDiff: false });
    }
    for (const df of allDiffFiles || []) {
      if (df.agentId === activeAgent.id) {
        byPath.set(df.path, {
          path: df.path,
          additions: df.additions,
          deletions: df.deletions,
          hasDiff: true,
        });
      }
    }
    return Array.from(byPath.values());
  }, [activeAgent, allDiffFiles]);

  const isAuthError =
    activeFailure.isFailed &&
    (activeFailure.errorCode === "VALIDATION_ERROR" ||
      activeFailure.errorCode === "AUTH_ERROR" ||
      /api\s*key|密钥|401|鉴权/i.test(activeFailure.errorMessage));

  const isActiveSelected = Boolean(
    activeAgent && ACTIVE_STATUSES.has(activeAgent.status)
  );

  const showControlFeedback = (type: "success" | "error", text: string) => {
    setControlFeedback({ type, text });
    setTimeout(() => {
      setControlFeedback((prev) => (prev?.text === text ? null : prev));
    }, 3500);
  };

  const handleCopySummary = async () => {
    if (!activeAgent?.summary) return;
    try {
      await navigator.clipboard.writeText(activeAgent.summary);
      setCopiedSummary(true);
      setTimeout(() => setCopiedSummary(false), 1500);
    } catch {}
  };

  const handleJumpToAgentDiff = (selectedPath?: string) => {
    if (!activeAgent) return;
    const agentDiffs = (allDiffFiles || []).filter(
      (f) =>
        f.agentId === activeAgent.id ||
        (activeAgent.modifiedFiles || []).includes(f.path)
    );
    openChangesTab(
      {
        diffFiles: allDiffFiles && allDiffFiles.length > 0 ? allDiffFiles : agentDiffs,
        selectedFilePath: selectedPath || agentDiffs[0]?.path,
        agentFilterId: activeAgent.id,
      },
      true,
      activeSessionId
    );
  };

  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeAgent || !isActiveSelected || isSteering) return;
    const content = steerInput.trim();
    if (!content) return;
    setIsSteering(true);
    try {
      const res = await steerSubagentApi(
        activeSessionId,
        activeAgent.id,
        content,
        true
      );
      if (res?.success !== false) {
        setSteerInput("");
        showControlFeedback("success", "已实时注入纠偏指令");
      } else {
        showControlFeedback("error", res?.message || "纠偏投递失败");
      }
    } catch (err) {
      showControlFeedback(
        "error",
        err instanceof Error ? err.message : "纠偏失败"
      );
    } finally {
      setIsSteering(false);
    }
  };

  const handleStopAgent = async () => {
    if (!activeAgent || !isActiveSelected || isStopping) return;
    setIsStopping(true);
    try {
      await stopSubagentApi(activeSessionId, activeAgent.id);
      markSubagentStopped(activeAgent.id, activeSessionId);
      showControlFeedback("success", "已单点终止代理并释放全部写锁");
    } catch (err) {
      markSubagentStopped(activeAgent.id, activeSessionId);
      showControlFeedback(
        "error",
        err instanceof Error ? err.message : "已标记终止"
      );
    } finally {
      setIsStopping(false);
    }
  };

  return (
    <div
      data-testid="subagent-situation-console"
      className="h-full flex flex-col overflow-hidden bg-canvas text-fg-primary"
    >
      {/* 顶栏：态势统计摘要 */}
      <PanelHeader
        title="多智能体态势舱"
        badge={
          agents.length > 0 ? (
            <div className="flex items-center gap-1.5">
              {activeCount > 0 && (
                <Badge tone="accent" dot>
                  {activeCount} 活跃
                </Badge>
              )}
              {waitingLockCount > 0 && (
                <Badge tone="warning" dot>
                  {waitingLockCount} 等锁
                </Badge>
              )}
              {awaitingApprovalCount > 0 && (
                <Badge tone="warning" dot>
                  {awaitingApprovalCount} 待审
                </Badge>
              )}
              <Badge tone={failedCount > 0 ? "danger" : "neutral"}>
                {completedCount}/{agents.length}
                {failedCount > 0 ? ` · ${failedCount} 失败` : " 完成"}
              </Badge>
            </div>
          ) : null
        }
        actions={
          totalTokens > 0 ? (
            <span className="font-mono tabular-nums text-2xs text-fg-muted">
              {formatTokens(totalTokens)} tok
            </span>
          ) : null
        }
      />

      {agents.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center text-fg-muted p-6 space-y-2">
          <Bot className="w-7 h-7 opacity-40" />
          <p className="text-xs font-medium text-fg-secondary">
            暂无多智能体协作任务
          </p>
          <p className="text-2xs text-fg-muted max-w-xs leading-relaxed">
            输入 @swarm 或在复杂任务中派发并行子代理后，并行泳道、写锁矩阵与完整报告将实时汇集于此。
          </p>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {/* ================================================================= */}
          {/* 上半区：并行泳道进度列表 + WorkspaceLockManager 实时写锁矩阵       */}
          {/* ================================================================= */}
          <div
            data-testid="subagent-upper-pane"
            className="shrink-0 max-h-[44%] overflow-y-auto border-b border-hairline bg-panel px-3 py-2.5 space-y-2.5 scrollbar-thin"
          >
            {/* 1. 并行泳道进度列表 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-2xs font-medium text-fg-muted uppercase tracking-wider px-0.5">
                <span>并行泳道 ({agents.length})</span>
                <span className="font-mono tabular-nums">
                  步数 / 耗时 / Token
                </span>
              </div>

              <div className="space-y-1">
                {agents.map((agent) => {
                  const isSelected = activeAgent?.id === agent.id;
                  const fail = resolveAgentFailure(agent);
                  const st = getStatusDisplay(agent.status, fail.isFailed);
                  const isRunning = ACTIVE_STATUSES.has(agent.status);
                  const curStep = agent.currentStep ?? agent.steps.length;
                  const maxSteps = agent.maxSteps || 12;
                  const pct =
                    agent.status === "completed"
                      ? 100
                      : Math.min(
                          95,
                          Math.round((curStep / Math.max(1, maxSteps)) * 100)
                        );
                  const elapsed =
                    agent.durationMs ??
                    (agent.startedAtMs
                      ? (agent.endedAtMs || (isRunning ? nowMs : agent.startedAtMs)) -
                        agent.startedAtMs
                      : 0);

                  return (
                    <button
                      key={agent.id}
                      type="button"
                      data-testid={`swimlane-row-${agent.id}`}
                      onClick={() => setActiveAgent(agent.id)}
                      className={`w-full text-left px-2.5 py-2 rounded-ctrl border transition-colors cursor-pointer space-y-1.5 ${
                        isSelected
                          ? "bg-active border-strong"
                          : "bg-surface border-hairline hover:bg-hover"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${st.dotClass}`}
                          />
                          <span className="px-1.5 py-0.5 rounded-ctrl bg-elevated border border-hairline font-mono text-2xs text-fg-secondary shrink-0 leading-none">
                            {getAgentRoleLabel(agent.agentType)}
                          </span>
                          <span className="text-xs font-medium text-fg-primary truncate">
                            {agent.displayName || "协作代理"}
                          </span>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 font-mono tabular-nums text-2xs text-fg-muted">
                          <span>
                            {curStep}/{maxSteps}
                          </span>
                          {elapsed > 0 && <span>{formatDuration(elapsed)}</span>}
                          {agent.tokensUsed ? (
                            <span>{formatTokens(agent.tokensUsed)} tok</span>
                          ) : null}
                          <span className={`font-sans font-medium ${st.textClass}`}>
                            {st.label}
                          </span>
                        </div>
                      </div>

                      {/* 极细进度轨 + 锁/审批提示 */}
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-1 rounded-full bg-canvas overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${
                              fail.isFailed
                                ? "bg-status-danger"
                                : agent.status === "waiting_lock" ||
                                  agent.status === "awaiting_approval"
                                ? "bg-status-warning"
                                : agent.status === "completed"
                                ? "bg-status-success"
                                : "bg-accent"
                            }`}
                            style={{ width: `${Math.max(4, pct)}%` }}
                          />
                        </div>

                        {agent.status === "waiting_lock" && agent.waitingScope && (
                          <span className="inline-flex items-center gap-1 text-2xs font-mono text-status-warning truncate max-w-[160px]">
                            <Lock className="w-2.5 h-2.5 shrink-0" />
                            <span>等锁: {agent.waitingScope}</span>
                          </span>
                        )}
                        {agent.status === "awaiting_approval" && (
                          <span className="inline-flex items-center gap-1 text-2xs text-status-warning shrink-0">
                            <ShieldAlert className="w-2.5 h-2.5" />
                            <span>挂起审批中</span>
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. WorkspaceLockManager 实时写锁占用 / 等待矩阵 */}
            <div
              data-testid="workspace-lock-matrix"
              className="rounded-ctrl border border-hairline bg-surface p-2 space-y-1.5"
            >
              <div className="flex items-center justify-between text-2xs text-fg-muted">
                <span className="inline-flex items-center gap-1 font-medium text-fg-secondary">
                  <Lock className="w-3 h-3" />
                  <span>写锁占用与等待矩阵</span>
                </span>
                <span className="font-mono tabular-nums">
                  持有 {lockMatrix.held.length} · 排队 {lockMatrix.waiting.length}
                </span>
              </div>

              {lockMatrix.held.length === 0 && lockMatrix.waiting.length === 0 ? (
                <p className="text-2xs text-fg-muted px-0.5">
                  当前无排他写锁占用（只读共享模式）
                </p>
              ) : (
                <div className="space-y-1">
                  {lockMatrix.held.map((entry) => (
                    <div
                      key={`held-${entry.agentId}`}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded-ctrl bg-panel border border-hairline text-2xs"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-status-success shrink-0" />
                        <span className="font-medium text-fg-primary truncate">
                          {entry.agentName}
                        </span>
                        <span className="text-fg-muted shrink-0">持有</span>
                      </div>
                      <div className="flex items-center gap-1 flex-wrap justify-end">
                        {entry.scopes.map((sc) => (
                          <span
                            key={sc}
                            className="px-1.5 py-0.5 rounded-ctrl bg-elevated border border-hairline font-mono text-2xs text-fg-secondary"
                          >
                            {sc}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}

                  {lockMatrix.waiting.map((w) => (
                    <div
                      key={`wait-${w.agentId}`}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded-ctrl bg-panel border border-hairline text-2xs"
                    >
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-status-warning animate-pulse shrink-0" />
                        <span className="font-medium text-fg-primary truncate">
                          {w.agentName}
                        </span>
                        <ArrowRight className="w-2.5 h-2.5 text-fg-muted shrink-0" />
                        <span className="text-status-warning truncate">
                          等待 {w.waitingOnName}
                        </span>
                      </div>
                      <span className="px-1.5 py-0.5 rounded-ctrl bg-elevated border border-hairline font-mono text-2xs text-status-warning shrink-0">
                        {w.conflictScope}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* ================================================================= */}
          {/* 下半区：选中代理详情 + 底部常驻 Inline Steer & 单点终止释放写锁   */}
          {/* ================================================================= */}
          {activeAgent && (
            <div
              data-testid="subagent-lower-pane"
              className="flex-1 min-h-0 flex flex-col overflow-hidden"
            >
              {/* 详情子导航条 */}
              <div className="px-3 py-2 border-b border-hairline bg-canvas flex items-center justify-between gap-2 shrink-0 flex-wrap">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-xs font-semibold text-fg-primary truncate">
                    {activeAgent.displayName || "协作代理"}
                  </span>
                  <Badge
                    tone={
                      getStatusDisplay(
                        activeAgent.status,
                        activeFailure.isFailed
                      ).tone
                    }
                    dot
                  >
                    {
                      getStatusDisplay(
                        activeAgent.status,
                        activeFailure.isFailed
                      ).label
                    }
                  </Badge>
                  {activeAgent.tokensUsed ? (
                    <span className="font-mono tabular-nums text-2xs text-fg-muted">
                      {formatTokens(activeAgent.tokensUsed)} tok
                    </span>
                  ) : null}
                  {activeAgent.durationMs ? (
                    <span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-2xs text-fg-muted">
                      <Clock className="w-2.5 h-2.5" />
                      {formatDuration(activeAgent.durationMs)}
                    </span>
                  ) : null}
                </div>

                <SegmentedControl<DetailSection>
                  ariaLabel="代理详情视图切换"
                  value={detailSection}
                  onChange={setDetailSection}
                  options={[
                    { value: "report", label: "步骤与报告" },
                    { value: "thinking", label: "思考链" },
                    {
                      value: "files",
                      label: `修改文件 (${activeAgentModifiedFiles.length})`,
                    },
                  ]}
                />
              </div>

              {/* 详情可滚动内容体 */}
              <div className="flex-1 min-h-0 overflow-y-auto px-3.5 py-3 space-y-3 scrollbar-thin select-text">
                {detailSection === "report" && (
                  <>
                    {/* 可折叠任务指令 */}
                    <div className="rounded-ctrl border border-hairline bg-surface overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setIsPromptExpanded((prev) => !prev)}
                        className="w-full flex items-center justify-between px-2.5 py-1.5 text-2xs text-fg-secondary hover:bg-hover transition-colors cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <FileText className="w-3 h-3 text-fg-muted" />
                          <span>任务指令</span>
                        </span>
                        <ChevronDown
                          className={`w-3 h-3 text-fg-muted transition-transform ${
                            isPromptExpanded ? "rotate-180" : ""
                          }`}
                        />
                      </button>
                      <div
                        className={`px-2.5 pb-2 text-xs text-fg-secondary leading-relaxed whitespace-pre-wrap break-words ${
                          isPromptExpanded
                            ? "max-h-56 overflow-y-auto scrollbar-thin"
                            : "line-clamp-2"
                        }`}
                      >
                        {sanitizePromptDisplay(activeAgent.taskPrompt)}
                      </div>
                    </div>

                    {/* 执行步骤左轨时间线 */}
                    {activeAgent.steps.length > 0 && (
                      <div className="space-y-1">
                        <button
                          type="button"
                          onClick={() => setIsStepsOpen((prev) => !prev)}
                          className="inline-flex items-center gap-1.5 text-2xs font-medium text-fg-secondary hover:text-fg-primary cursor-pointer"
                        >
                          <ChevronDown
                            className={`w-3 h-3 text-fg-muted transition-transform ${
                              !isStepsOpen ? "-rotate-90" : ""
                            }`}
                          />
                          <span>执行步骤 ({activeAgent.steps.length})</span>
                        </button>
                        {isStepsOpen && (
                          <div className="ml-1.5 pl-3 border-l border-hairline space-y-1">
                            {activeAgent.steps.map((step, idx) => (
                              <div
                                key={`${step.toolCallId || step.index}-${idx}`}
                                className="flex items-start gap-2 py-0.5 text-xs"
                              >
                                {step.status === "running" ? (
                                  <Loader2 className="w-3 h-3 text-accent animate-spin shrink-0 mt-0.5" />
                                ) : (
                                  <CheckCircle2 className="w-3 h-3 text-status-success shrink-0 mt-0.5" />
                                )}
                                <StepIcon toolName={step.toolName} />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 font-mono text-2xs">
                                    <span className="text-fg-muted tabular-nums">
                                      #{step.index}
                                    </span>
                                    <span className="text-fg-primary truncate">
                                      {step.toolName.replace(/^workspace__/, "")}
                                    </span>
                                  </div>
                                  {step.preview && (
                                    <p className="text-2xs text-fg-muted truncate mt-0.5">
                                      {step.preview}
                                    </p>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* 等待脉冲 */}
                    {isActiveSelected &&
                      !activeAgent.summary &&
                      !activeFailure.isFailed && (
                        <div className="py-1">
                          <ThinkingPulse />
                        </div>
                      )}

                    {/* 失败态或完整 Markdown 报告（无 200 字截断） */}
                    {activeFailure.isFailed ? (
                      <div className="rounded-card bg-surface border border-hairline border-l-2 border-l-status-danger p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-status-danger">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            <span>子代理执行失败</span>
                          </span>
                          {activeFailure.errorCode && (
                            <Badge tone="danger">
                              {activeFailure.errorCode}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-fg-secondary leading-relaxed break-words">
                          {activeFailure.errorMessage}
                        </p>
                        {isAuthError && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => router.push("/settings?tab=models")}
                          >
                            <Settings className="w-3 h-3" />
                            <span>前往配置 API Key</span>
                          </Button>
                        )}
                      </div>
                    ) : activeAgent.summary ? (
                      <div className="space-y-2 pt-1">
                        <div className="flex items-center justify-between pb-1.5 border-b border-hairline">
                          <span className="text-2xs font-medium text-fg-secondary uppercase tracking-wider">
                            完整执行报告
                          </span>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={handleCopySummary}
                          >
                            {copiedSummary ? (
                              <>
                                <Check className="w-3 h-3 text-status-success" />
                                <span>已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>复制报告</span>
                              </>
                            )}
                          </Button>
                        </div>
                        <div
                          data-testid="subagent-full-report"
                          className="text-prose text-fg-primary"
                        >
                          <MarkdownRenderer
                            content={activeAgent.summary}
                            isStreaming={activeAgent.status === "running"}
                          />
                        </div>
                      </div>
                    ) : null}
                  </>
                )}

                {detailSection === "thinking" && (
                  <div className="space-y-2">
                    {activeAgent.thinkingContent ? (
                      <pre className="p-3 rounded-ctrl border border-hairline bg-surface font-mono text-code text-fg-secondary whitespace-pre-wrap break-words leading-relaxed">
                        {activeAgent.thinkingContent}
                      </pre>
                    ) : (
                      <p className="text-xs text-fg-muted py-6 text-center">
                        该子代理暂无思考链输出
                      </p>
                    )}
                  </div>
                )}

                {detailSection === "files" && (
                  <div className="space-y-2">
                    {activeAgentModifiedFiles.length === 0 ? (
                      <p className="text-xs text-fg-muted py-6 text-center">
                        该子代理未修改工作区文件
                      </p>
                    ) : (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="text-2xs text-fg-secondary">
                            共修改 {activeAgentModifiedFiles.length} 个文件
                          </span>
                          <Button
                            variant="secondary"
                            size="sm"
                            data-testid="jump-agent-diff-btn"
                            onClick={() => handleJumpToAgentDiff()}
                          >
                            <GitCompare className="w-3 h-3" />
                            <span>在 Review 中过滤该代理 Diff</span>
                          </Button>
                        </div>
                        <div className="space-y-1">
                          {activeAgentModifiedFiles.map((file) => (
                            <button
                              key={file.path}
                              type="button"
                              onClick={() => handleJumpToAgentDiff(file.path)}
                              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-ctrl bg-surface hover:bg-hover border border-hairline text-left transition-colors cursor-pointer"
                            >
                              <span className="inline-flex items-center gap-1.5 min-w-0 font-mono text-xs text-fg-primary">
                                <FileCode className="w-3.5 h-3.5 text-fg-muted shrink-0" />
                                <span className="truncate">{file.path}</span>
                              </span>
                              <span className="flex items-center gap-1.5 font-mono tabular-nums text-2xs shrink-0">
                                {typeof file.additions === "number" && (
                                  <span className="text-status-success">
                                    +{file.additions}
                                  </span>
                                )}
                                {typeof file.deletions === "number" &&
                                  file.deletions > 0 && (
                                    <span className="text-status-danger">
                                      -{file.deletions}
                                    </span>
                                  )}
                                <ArrowRight className="w-3 h-3 text-fg-muted" />
                              </span>
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* 底部常驻控制栏：Inline Steer 实时插话框 + 单点终止释放写锁 */}
              <div className="shrink-0 px-3 py-2 border-t border-hairline bg-panel space-y-1.5">
                {controlFeedback && (
                  <div
                    className={`flex items-center gap-1.5 text-2xs ${
                      controlFeedback.type === "success"
                        ? "text-status-success"
                        : "text-status-danger"
                    }`}
                  >
                    {controlFeedback.type === "success" ? (
                      <Check className="w-3 h-3 shrink-0" />
                    ) : (
                      <AlertCircle className="w-3 h-3 shrink-0" />
                    )}
                    <span>{controlFeedback.text}</span>
                  </div>
                )}

                <div className="flex items-center gap-1.5">
                  <form
                    onSubmit={handleSteerSubmit}
                    className="flex-1 flex items-center gap-1.5 h-8 bg-surface border border-hairline focus-within:border-strong rounded-ctrl px-2 transition-colors"
                  >
                    <input
                      type="text"
                      data-testid="subagent-steer-input"
                      value={steerInput}
                      onChange={(e) => setSteerInput(e.target.value)}
                      disabled={!isActiveSelected || isSteering}
                      placeholder={
                        isActiveSelected
                          ? `向「${activeAgent.displayName}」实时插话纠偏...`
                          : "该代理已结束（仅活跃代理支持实时插话）"
                      }
                      className="bg-transparent text-xs text-fg-primary placeholder:text-fg-muted outline-none flex-1 min-w-0 disabled:opacity-50"
                    />
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={
                        !isActiveSelected || isSteering || !steerInput.trim()
                      }
                      loading={isSteering}
                    >
                      <Send className="w-3 h-3" />
                      <span>插话</span>
                    </Button>
                  </form>

                  <Button
                    type="button"
                    variant="danger"
                    size="md"
                    data-testid="subagent-stop-btn"
                    disabled={!isActiveSelected || isStopping}
                    loading={isStopping}
                    onClick={handleStopAgent}
                    title="单点终止当前代理并立即释放其写锁（唤醒排队代理）"
                  >
                    <Square className="w-2.5 h-2.5 fill-current" />
                    <span>终止并释放锁</span>
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export { SubagentPanelView as SubagentTabView };
