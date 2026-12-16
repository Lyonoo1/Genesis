"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Message, ToolCallItem } from "@/types";
import { useChatStore } from "@/stores/useChatStore";
import { inferAgentDisplayName } from "@/stores/useWorkbenchStore";

export interface LiveFocusSummary {
  verb: string;
  target?: string;
  stepCount: number;
}

const EMPTY_MESSAGES: Message[] = [];

function describeToolFocus(tc: ToolCallItem): { verb: string; target?: string } {
  const name = tc.name || "";
  const args = tc.args || {};

  if (name.includes("read_file")) {
    return { verb: "正在读取", target: String(args.path || "文件") };
  }
  if (name.includes("edit_file")) {
    return { verb: "正在编辑", target: String(args.path || "文件") };
  }
  if (name.includes("write_file") || name.includes("create_file")) {
    return { verb: "正在写入", target: String(args.path || "文件") };
  }
  if (name.includes("list_dir")) {
    return { verb: "正在浏览目录", target: String(args.path || ".") };
  }
  if (name.includes("grep_search")) {
    return { verb: "正在检索", target: String(args.query || "") };
  }
  if (name.includes("find_by_name")) {
    return { verb: "正在查找", target: String(args.pattern || "") };
  }
  if (
    name.includes("execute_command") ||
    name.includes("exec_command") ||
    name.includes("write_stdin")
  ) {
    const cmd = String(args.command || args.cmd || "").trim();
    const shortCmd = cmd.length > 48 ? `${cmd.slice(0, 48)}…` : cmd;
    return { verb: "正在运行命令", target: shortCmd || undefined };
  }
  if (name.includes("spawn_agent") || name.includes("dispatch_subagent")) {
    const mode = String(args.mode || args.agent_type || "explore");
    const task = String(args.task || args.task_prompt || "");
    return { verb: "正在协同子代理", target: inferAgentDisplayName(mode, task) };
  }
  if (name.includes("delete_file")) {
    return { verb: "正在删除", target: String(args.path || "文件") };
  }
  if (name.includes("wait_agent")) {
    return { verb: "正在等待子代理返回" };
  }
  if (name.includes("todo_write")) {
    return { verb: "正在更新执行计划" };
  }
  const cleanName = name.replace(/^workspace__/, "");
  return { verb: "正在执行", target: cleanName || undefined };
}

export function deriveLiveFocusSummary(message: Message): LiveFocusSummary {
  const toolCalls = message.raw_tool_calls || [];
  const stepCount = toolCalls.filter(
    (tc) => !tc.name.includes("todo_write")
  ).length;

  const activeTool =
    [...toolCalls]
      .reverse()
      .find(
        (tc) =>
          tc.status === "running" ||
          (tc.status !== "success" &&
            tc.status !== "failed" &&
            tc.output === undefined)
      ) || null;

  if (activeTool) {
    const desc = describeToolFocus(activeTool);
    return { verb: desc.verb, target: desc.target, stepCount };
  }

  if (message.reasoning_content && !message.content) {
    return { verb: "正在深度推理与规划", stepCount };
  }

  if (message.content) {
    return { verb: "正在生成回复", stepCount };
  }

  if (toolCalls.length > 0) {
    return { verb: "正在汇总结果并规划下一步", stepCount };
  }

  return { verb: "正在理解上下文与规划下一步", stepCount: 0 };
}

export interface LiveFocusBarProps {
  sessionId?: string | null;
}

/**
 * 流式生成顶部单行高阶执行焦点汇总条（非流式自动隐藏，零占位）
 */
export function LiveFocusBar({ sessionId }: LiveFocusBarProps) {
  const messages = useChatStore((s) =>
    sessionId ? s.messagesBySession[sessionId] || EMPTY_MESSAGES : EMPTY_MESSAGES
  );

  const streamingMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role === "assistant" && m.status === "streaming") {
        return m;
      }
    }
    return null;
  }, [messages]);

  const [elapsedSec, setElapsedSec] = useState(0.1);
  const startRef = useRef<number>(Date.now());

  const streamingMsgId = streamingMessage?.id ?? null;
  const streamingCreatedAt = streamingMessage?.created_at ?? null;

  useEffect(() => {
    if (!streamingMsgId) return;
    const parsed = streamingCreatedAt ? Date.parse(streamingCreatedAt) : NaN;
    startRef.current =
      Number.isFinite(parsed) && Math.abs(Date.now() - parsed) < 600_000
        ? parsed
        : Date.now();
    setElapsedSec(Math.max(0.1, (Date.now() - startRef.current) / 1000));

    const timer = setInterval(() => {
      setElapsedSec(Math.max(0.1, (Date.now() - startRef.current) / 1000));
    }, 200);
    return () => clearInterval(timer);
  }, [streamingMsgId, streamingCreatedAt]);

  if (!streamingMessage) return null;

  const summary = deriveLiveFocusSummary(streamingMessage);

  return (
    <div
      data-testid="live-focus-bar"
      role="status"
      aria-live="polite"
      className="flex-shrink-0 h-8 px-4 bg-panel/95 backdrop-blur-sm border-b border-hairline flex items-center justify-center select-none"
    >
      <div className="max-w-3xl w-full flex items-center justify-between gap-3 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="relative flex items-center justify-center w-2 h-2 shrink-0">
            <span className="absolute inset-0 rounded-full bg-accent/50 animate-ping" />
            <span className="relative w-1.5 h-1.5 rounded-full bg-accent" />
          </span>
          <span className="text-xs text-fg-secondary shrink-0">
            {summary.verb}
          </span>
          {summary.target && (
            <span className="font-mono text-2xs text-fg-primary truncate px-1.5 py-0.5 rounded-ctrl bg-surface border border-hairline">
              {summary.target}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0 font-mono text-2xs tabular-nums text-fg-muted">
          {summary.stepCount > 0 && <span>{summary.stepCount} 步</span>}
          <span>{elapsedSec.toFixed(1)}s</span>
        </div>
      </div>
    </div>
  );
}
