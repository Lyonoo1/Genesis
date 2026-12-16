"use client";

import React, { useState, useMemo, useEffect, useRef } from "react";
import { ChevronDown, Loader2, X, CheckCircle2, Layers } from "lucide-react";
import { ToolCallItem } from "@/types";
import { ActionTimelineEntry } from "./ActionTimelineEntry";
import { ParallelSubAgentGroup } from "./ParallelSubAgentGroup";

function isSubagentToolCall(tc: ToolCallItem): boolean {
  const name = tc.name || "";
  return name.includes("spawn_agent") || name.includes("dispatch_subagent");
}

interface ActionTimelineProps {
  toolCalls: ToolCallItem[];
  isStreaming?: boolean;
  hasContent?: boolean;
  durationMs?: number;
  sessionId?: string;
}

interface GroupedToolEntry {
  toolCall: ToolCallItem;
  repeatCount: number;
}

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) {
    return `${Math.max(0.1, totalSeconds).toFixed(1)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = (totalSeconds % 60).toFixed(1);
  return `${minutes}m ${seconds}s`;
}

function buildActionSummary(toolCalls: ToolCallItem[]): string {
  let reads = 0;
  let searches = 0;
  let edits = 0;
  let execs = 0;
  let subagents = 0;

  for (const tc of toolCalls) {
    const name = tc.name || "";
    if (
      name.includes("write_file") ||
      name.includes("create_file") ||
      name.includes("edit_file")
    ) {
      edits++;
    } else if (name.includes("read_file") || name.includes("list_dir")) {
      reads++;
    } else if (name.includes("grep") || name.includes("find")) {
      searches++;
    } else if (
      name.includes("execute_command") ||
      name.includes("exec_command") ||
      name.includes("write_stdin")
    ) {
      execs++;
    } else if (
      name.includes("dispatch_subagent") ||
      name.includes("spawn_agent")
    ) {
      subagents++;
    }
  }

  const parts: string[] = [];
  if (reads > 0) parts.push(`读取 ${reads} 次`);
  if (searches > 0) parts.push(`检索 ${searches} 次`);
  if (edits > 0) parts.push(`编辑 ${edits} 处`);
  if (execs > 0) parts.push(`命令 ${execs} 条`);
  if (subagents > 0) parts.push(`子代理 ${subagents} 个`);

  if (parts.length === 0) {
    return `${toolCalls.length} 项操作`;
  }
  return `执行 ${toolCalls.length} 步操作（${parts.join(" · ")}）`;
}

function getMergeKey(tc: ToolCallItem): string | null {
  const name = tc.name || "";
  if (name.includes("read_file") || name.includes("list_dir")) {
    const p = String(tc.args?.path || "").trim();
    return p ? `${name}::${p}` : null;
  }
  return null;
}

export function ActionTimeline({
  toolCalls,
  isStreaming = false,
  hasContent = false,
  durationMs,
  sessionId,
}: ActionTimelineProps) {
  const nonTodoCalls = useMemo(
    () => toolCalls.filter((tc) => !tc.name.includes("todo_write")),
    [toolCalls]
  );

  const callsToRender =
    nonTodoCalls.length > 0 ? nonTodoCalls : toolCalls.slice(0, 1);

  const subagentCalls = useMemo(
    () => callsToRender.filter(isSubagentToolCall),
    [callsToRender]
  );

  const regularCalls = useMemo(
    () =>
      subagentCalls.length >= 2
        ? callsToRender.filter((tc) => !isSubagentToolCall(tc))
        : callsToRender,
    [callsToRender, subagentCalls.length]
  );

  const groupedCalls = useMemo<GroupedToolEntry[]>(() => {
    const result: GroupedToolEntry[] = [];
    for (const tc of regularCalls) {
      const key = getMergeKey(tc);
      const prev = result[result.length - 1];
      if (key && prev && getMergeKey(prev.toolCall) === key) {
        prev.repeatCount += 1;
        prev.toolCall = tc;
      } else {
        result.push({ toolCall: tc, repeatCount: 1 });
      }
    }
    return result;
  }, [regularCalls]);

  const finishedCount = toolCalls.filter(
    (t) =>
      t.output !== undefined || t.status === "success" || t.status === "failed"
  ).length;
  const isAllDone = !isStreaming || finishedCount >= toolCalls.length;
  const hasError = toolCalls.some((t) => t.status === "failed");

  const shouldAutoCollapse =
    groupedCalls.length > 4 && (!isStreaming || hasContent);
  const [isOpen, setIsOpen] = useState(!shouldAutoCollapse);
  const userToggledRef = useRef(false);

  useEffect(() => {
    if (!userToggledRef.current && shouldAutoCollapse) {
      setIsOpen(false);
    }
  }, [shouldAutoCollapse]);

  const handleToggle = () => {
    userToggledRef.current = true;
    setIsOpen((prev) => !prev);
  };

  const totalDuration = useMemo(() => {
    if (durationMs) return durationMs / 1000;
    const sumMs = toolCalls.reduce((acc, cur) => acc + (cur.latency_ms || 0), 0);
    return sumMs > 0 ? sumMs / 1000 : 0;
  }, [toolCalls, durationMs]);

  const actionSummary = useMemo(
    () => buildActionSummary(nonTodoCalls.length > 0 ? nonTodoCalls : toolCalls),
    [nonTodoCalls, toolCalls]
  );

  if (!toolCalls || toolCalls.length === 0) return null;

  return (
    <div className="my-1.5 text-xs select-none">
      {/* 0. 同轮 >= 2 个并行子代理自动聚合为紧凑并行组视图（始终可见，不受常规工具自动折叠隐藏） */}
      {subagentCalls.length >= 2 && (
        <ParallelSubAgentGroup
          toolCalls={subagentCalls}
          sessionId={sessionId}
          isStreaming={isStreaming}
        />
      )}

      {/* 1. 无外框单行摘要切换器（若有常规工具或单个子代理时展示） */}
      {groupedCalls.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={handleToggle}
            className="inline-flex items-center gap-1.5 py-1 text-xs text-fg-secondary hover:text-fg-primary transition-colors cursor-pointer group"
            title={isOpen ? "收起操作步骤" : "展开查看详细操作步骤"}
          >
            {!isAllDone ? (
              <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0" />
            ) : hasError ? (
              <X className="w-3.5 h-3.5 text-status-danger shrink-0" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-status-success shrink-0" />
            )}
            <span className="font-medium">{actionSummary}</span>

            {totalDuration > 0 && (
              <span className="text-2xs font-mono tabular-nums text-fg-muted">
                {formatDuration(totalDuration)}
              </span>
            )}

            <ChevronDown
              className={`w-3.5 h-3.5 text-fg-muted group-hover:text-fg-primary transition-transform duration-150 ${
                !isOpen ? "-rotate-90" : ""
              }`}
            />
          </button>

          {/* 2. 展开态：左侧 1px 垂直引导轨 + 无盒套盒工具条目 */}
          {isOpen && (
            <div
              data-testid="action-timeline-rail"
              className="mt-1 ml-1.5 pl-3 border-l border-hairline space-y-0.5 max-h-80 overflow-y-auto scrollbar-thin"
            >
              {groupedCalls.map(({ toolCall, repeatCount }) => (
                <div key={toolCall.id} className="flex items-center gap-1.5">
                  <div className="min-w-0 flex-1">
                    <ActionTimelineEntry
                      toolCall={toolCall}
                      isStreaming={isStreaming}
                      sessionId={sessionId}
                    />
                  </div>
                  {repeatCount > 1 && (
                    <span
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-ctrl bg-surface border border-hairline text-2xs font-mono tabular-nums text-fg-muted shrink-0"
                      title={`该操作连续执行了 ${repeatCount} 次`}
                    >
                      <Layers className="w-2.5 h-2.5" />×{repeatCount}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
