"use client";

import React, { useState, useMemo } from "react";
import { CheckCircle2, Circle, Loader2, ChevronDown } from "lucide-react";
import { ToolCallItem } from "@/types";
import { useChatStore } from "@/stores/useChatStore";

interface InMessageTodoPillProps {
  toolCall: ToolCallItem;
}

interface ParsedTodo {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export function InMessageTodoPill({ toolCall }: InMessageTodoPillProps) {
  const [isOpen, setIsOpen] = useState(false);
  const isStreaming = useChatStore((s) => s.isStreaming);

  const todos = useMemo<ParsedTodo[]>(() => {
    let raw: unknown =
      toolCall.args?.todos || toolCall.args?.tasks || toolCall.args?.items || [];
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw) as unknown;
      } catch {
        raw = [];
      }
    }
    if (!Array.isArray(raw)) return [];

    return raw.map((item: unknown, idx: number) => {
      if (typeof item === "string") {
        return { id: `todo-${idx}`, content: item, status: "pending" as const };
      }
      const record =
        item && typeof item === "object"
          ? (item as Record<string, unknown>)
          : {};
      return {
        id: String(record.id || `todo-${idx}`),
        content: String(record.content || record.title || record.task || ""),
        status: (record.status === "completed"
          ? "completed"
          : record.status === "in_progress"
          ? "in_progress"
          : "pending") as "pending" | "in_progress" | "completed",
      };
    });
  }, [toolCall.args]);

  if (todos.length === 0) return null;

  const completed = todos.filter((t) => t.status === "completed").length;
  const inProgress = todos.some((t) => t.status === "in_progress");
  const allDone = completed === todos.length;
  const isActivelyRunning = inProgress && isStreaming && toolCall.status === "running";

  return (
    <div className="my-2 select-none">
      {/* 极简胶囊行 (28px 高度，无吸顶，与对话内容自然融合) */}
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="inline-flex items-center gap-2 h-7 px-2.5 rounded-ctrl bg-surface hover:bg-hover border border-hairline hover:border-strong text-xs text-fg-secondary cursor-pointer transition-colors group"
        title={isOpen ? "收起任务清单" : "展开任务清单"}
      >
        {allDone ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-status-success shrink-0" />
        ) : isActivelyRunning ? (
          <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0" />
        ) : inProgress ? (
          <Circle className="w-3.5 h-3.5 text-accent shrink-0" />
        ) : (
          <Circle className="w-3.5 h-3.5 text-fg-muted shrink-0" />
        )}

        <span className="font-medium text-fg-primary">
          {allDone
            ? "计划任务已全部完成"
            : isActivelyRunning
            ? "计划任务执行中"
            : "计划任务清单"}
        </span>

        <span className="font-mono text-2xs tabular-nums text-fg-muted">
          ({completed}/{todos.length})
        </span>

        <ChevronDown
          className={`w-3 h-3 text-fg-muted group-hover:text-fg-primary transition-transform duration-150 ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>

      {/* 展开态：1px 左侧引导轨紧凑任务清单 */}
      {isOpen && (
        <div className="mt-1.5 ml-1.5 pl-3 border-l border-hairline space-y-1 max-w-md animate-in fade-in slide-in-from-top-1 duration-150">
          {todos.map((todo) => (
            <div key={todo.id} className="flex items-start gap-2 py-0.5 text-xs">
              {todo.status === "completed" ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-status-success shrink-0 mt-0.5" />
              ) : todo.status === "in_progress" && isActivelyRunning ? (
                <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0 mt-0.5" />
              ) : todo.status === "in_progress" ? (
                <Circle className="w-3.5 h-3.5 text-accent shrink-0 mt-0.5" />
              ) : (
                <Circle className="w-3.5 h-3.5 text-fg-muted shrink-0 mt-0.5" />
              )}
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
  );
}
