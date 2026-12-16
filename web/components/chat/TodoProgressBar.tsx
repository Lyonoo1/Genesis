"use client";

import React, { useState } from "react";
import { ChevronDown, CheckCircle2, Circle, Loader2 } from "lucide-react";
import { useTodoStore, TodoItem } from "@/stores/useTodoStore";
import { useChatStore } from "@/stores/useChatStore";

interface TodoProgressBarProps {
  sessionId: string;
}

function StatusIcon({ status, isStreaming }: { status: TodoItem["status"]; isStreaming: boolean }) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="w-3.5 h-3.5 text-status-success shrink-0" />;
    case "in_progress":
      return isStreaming ? (
        <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0" />
      ) : (
        <Circle className="w-3.5 h-3.5 text-accent shrink-0" />
      );
    default:
      return <Circle className="w-3.5 h-3.5 text-fg-muted shrink-0" />;
  }
}

export function TodoProgressBar({ sessionId }: TodoProgressBarProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const todos = useTodoStore((s) => s.todosBySession[sessionId]);
  const isStreaming = useChatStore((s) => s.isStreamingForSession(sessionId));

  if (!todos || todos.length === 0) return null;

  const completed = todos.filter((t) => t.status === "completed").length;
  const inProgress = todos.some((t) => t.status === "in_progress");
  const pct = Math.round((completed / todos.length) * 100);
  const allDone = completed === todos.length;

  // 核心决策：任务全部完成或当前对话停止/非流式运行状态下，自动隐藏吸顶进度条，释放对话视口
  if (allDone || !isStreaming) return null;

  return (
    <div className="sticky top-0 z-20 mx-auto w-full max-w-3xl mb-3 select-none">
      <div className="rounded-card border border-hairline bg-panel/95 backdrop-blur-sm overflow-hidden">
        {/* 折叠态：进度条头部 */}
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => setIsExpanded(!isExpanded)}
          className="w-full h-9 px-3 flex items-center gap-2.5 cursor-pointer hover:bg-hover transition-colors text-left"
        >
          {/* 状态图标 */}
          {allDone ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-status-success shrink-0" />
          ) : inProgress && isStreaming ? (
            <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0" />
          ) : inProgress ? (
            <Circle className="w-3.5 h-3.5 text-accent shrink-0" />
          ) : (
            <Circle className="w-3.5 h-3.5 text-fg-muted shrink-0" />
          )}

          <span className="text-xs text-fg-primary font-medium shrink-0">
            任务进度
          </span>

          <span className="text-2xs text-fg-muted font-mono tabular-nums shrink-0">
            {completed}/{todos.length}
          </span>

          {/* 进度条 */}
          <div className="flex-1 h-1.5 rounded-full bg-active overflow-hidden mx-1">
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                allDone ? "bg-status-success" : "bg-accent"
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>

          <span className="text-2xs text-fg-muted font-mono tabular-nums shrink-0">
            {pct}%
          </span>

          <ChevronDown
            className={`w-3.5 h-3.5 text-fg-muted transition-transform duration-150 shrink-0 ${
              isExpanded ? "rotate-180" : ""
            }`}
          />
        </button>

        {/* 展开态：任务列表 */}
        {isExpanded && (
          <div className="border-t border-hairline px-3 py-2 space-y-1 max-h-[200px] overflow-y-auto scrollbar-thin animate-in fade-in slide-in-from-top-1 duration-150">
            {todos.map((todo) => (
              <div
                key={todo.id}
                className="flex items-start gap-2 py-1 text-xs"
              >
                <StatusIcon status={todo.status} isStreaming={isStreaming} />
                <span
                  className={`leading-snug ${
                    todo.status === "completed"
                      ? "text-fg-muted line-through"
                      : todo.status === "in_progress"
                      ? "text-fg-primary font-medium"
                      : "text-fg-secondary"
                  }`}
                >
                  {todo.content}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
