"use client";

import React from "react";
import {
  Eye,
  FilePlus,
  FileCode,
  ListTree,
  Terminal,
  Search,
  Bot,
  Loader2,
  ChevronRight,
} from "lucide-react";
import { ToolCallItem } from "@/types";
import {
  useWorkbenchStore,
  inferAgentDisplayName,
} from "@/stores/useWorkbenchStore";
import { InlineSubAgentCard } from "./InlineSubAgentCard";

interface ActionTimelineEntryProps {
  toolCall: ToolCallItem;
  isStreaming?: boolean;
  sessionId?: string;
}

function getActionMeta(name: string, args?: Record<string, unknown>) {
  if (name.includes("read_file")) {
    const p = (args?.path as string) || "";
    return { icon: Eye, label: `已读取 ${p || "文件"}`, category: "read" };
  }
  if (name.includes("write_file") || name.includes("create_file")) {
    const p = (args?.path as string) || "";
    return { icon: FilePlus, label: `已创建 ${p || "文件"}`, category: "write" };
  }
  if (name.includes("edit_file")) {
    const p = (args?.path as string) || "";
    return { icon: FileCode, label: `已编辑 ${p || "文件"}`, category: "write" };
  }
  if (name.includes("list_dir")) {
    const p = (args?.path as string) || "";
    return {
      icon: ListTree,
      label: `已列出 ${p || "目录"} 中的文件`,
      category: "read",
    };
  }
  if (name.includes("execute_command") || name.includes("exec_command")) {
    const cmd = String(args?.command || args?.cmd || "").trim();
    const short = cmd.length > 48 ? cmd.slice(0, 48) + "..." : cmd;
    return {
      icon: Terminal,
      label: `已运行 ${short || "终端命令"}`,
      category: "exec",
    };
  }
  if (name.includes("grep_search")) {
    const q = (args?.query as string) || "";
    return { icon: Search, label: `已检索 "${q}"`, category: "read" };
  }
  if (name.includes("find_by_name")) {
    const pat = (args?.pattern as string) || "";
    return { icon: Search, label: `已查找文件 "${pat}"`, category: "read" };
  }
  if (name.includes("dispatch_subagent") || name.includes("spawn_agent")) {
    const t =
      (args?.mode as string) || (args?.agent_type as string) || "explore";
    const prompt =
      (args?.task as string) || (args?.task_prompt as string) || "";
    const displayName = inferAgentDisplayName(t, prompt);
    return {
      icon: Bot,
      label: `已调度: ${displayName}`,
      category: "subagent",
    };
  }
  if (name.includes("todo_write")) {
    const todos = Array.isArray(args?.todos) ? args.todos : [];
    return {
      icon: ListTree,
      label: `已更新任务清单 (${todos.length} 项)`,
      category: "todo",
    };
  }
  return { icon: Terminal, label: name, category: "other" };
}

function parseDiffStats(
  output: unknown
): { additions: number; deletions: number } | null {
  if (!output) return null;
  let obj: unknown = output;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (typeof obj === "object" && obj !== null) {
    const rec = obj as Record<string, unknown>;
    const a = typeof rec.additions === "number" ? rec.additions : 0;
    const d = typeof rec.deletions === "number" ? rec.deletions : 0;
    if (a > 0 || d > 0) return { additions: a, deletions: d };
  }
  return null;
}

export function ActionTimelineEntry({
  toolCall,
  isStreaming,
  sessionId,
}: ActionTimelineEntryProps) {
  const [isDetailOpen, setIsDetailOpen] = React.useState(false);
  const meta = getActionMeta(toolCall.name, toolCall.args);
  const isSubagent = meta?.category === "subagent";

  if (isSubagent) {
    return (
      <InlineSubAgentCard
        toolCall={toolCall}
        isStreaming={isStreaming}
        sessionId={sessionId}
      />
    );
  }

  if (!meta) return null;

  const Icon = meta.icon;

  let status: "running" | "success" | "failed" = "success";
  if (toolCall.status === "failed") {
    status = "failed";
  } else if (toolCall.status === "success" || toolCall.output !== undefined) {
    status = "success";
  } else if (toolCall.status === "running") {
    status = isStreaming ? "running" : "success";
  } else {
    status = isStreaming ? "running" : "success";
  }

  const displayLabel = meta.label;
  const diffStats = parseDiffStats(toolCall.output);
  const isFileAction = meta.category === "write";

  const handleClick = () => {
    if (isFileAction && toolCall.output) {
      let obj: unknown = toolCall.output;
      if (typeof obj === "string") {
        try {
          obj = JSON.parse(obj);
        } catch {
          obj = null;
        }
      }
      const rec =
        typeof obj === "object" && obj !== null
          ? (obj as Record<string, unknown>)
          : null;
      const path =
        (typeof rec?.path === "string" && rec.path) ||
        (toolCall.args?.path as string);
      if (path) {
        const patchId =
          (typeof rec?.patch_id === "string" && rec.patch_id) ||
          (typeof rec?.snapshot_id === "string" && rec.snapshot_id) ||
          undefined;
        const wb = useWorkbenchStore.getState();
        wb.openChangesTab(
          {
            diffFiles: [
              {
                path,
                name: path.split("/").pop() || "file",
                additions: diffStats?.additions || 0,
                deletions: diffStats?.deletions || 0,
                originalContent:
                  typeof rec?.original_content === "string"
                    ? rec.original_content
                    : "",
                modifiedContent:
                  (typeof rec?.modified_content === "string" &&
                    rec.modified_content) ||
                  (toolCall.args?.content as string) ||
                  "",
                unifiedDiff:
                  (typeof rec?.diff === "string" && rec.diff) ||
                  (typeof rec?.unified_diff === "string" && rec.unified_diff) ||
                  "",
                ...(patchId ? { patchId, patch_id: patchId } : {}),
              },
            ],
            selectedFilePath: path,
          },
          true,
          sessionId
        );
        return;
      }
    }
    setIsDetailOpen(!isDetailOpen);
  };

  const outputString = toolCall.output
    ? typeof toolCall.output === "object"
      ? JSON.stringify(toolCall.output, null, 2)
      : String(toolCall.output)
    : null;

  const isInteractive = isFileAction || Boolean(outputString);

  return (
    <div className="group select-none">
      <div
        role={isInteractive ? "button" : undefined}
        tabIndex={isInteractive ? 0 : undefined}
        aria-expanded={!isFileAction && Boolean(outputString) ? isDetailOpen : undefined}
        onClick={isInteractive ? handleClick : undefined}
        onKeyDown={
          isInteractive
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleClick();
                }
              }
            : undefined
        }
        className={`flex items-center gap-2 py-1 px-1.5 rounded-ctrl transition-colors text-xs ${
          isInteractive
            ? "cursor-pointer hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            : "cursor-default"
        }`}
      >
        {status === "running" ? (
          <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0" />
        ) : status === "failed" ? (
          <Icon className="w-3.5 h-3.5 text-status-danger shrink-0" />
        ) : (
          <Icon className="w-3.5 h-3.5 text-fg-muted shrink-0" />
        )}

        <span className="text-fg-secondary group-hover:text-fg-primary truncate flex-1 font-mono text-xs transition-colors">
          {displayLabel}
        </span>

        {diffStats && (
          <div className="flex items-center gap-1 font-mono text-2xs tabular-nums shrink-0">
            {diffStats.additions > 0 && (
              <span className="text-status-success font-medium">
                +{diffStats.additions}
              </span>
            )}
            {diffStats.deletions > 0 && (
              <span className="text-status-danger font-medium">
                -{diffStats.deletions}
              </span>
            )}
          </div>
        )}

        {isFileAction && (
          <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
        )}

        {(isFileAction || outputString) && (
          <ChevronRight
            className={`w-3 h-3 text-fg-muted transition-transform shrink-0 ${
              isDetailOpen
                ? "rotate-90 text-fg-secondary"
                : "opacity-0 group-hover:opacity-100"
            }`}
          />
        )}

        {toolCall.latency_ms && (
          <span className="text-2xs text-fg-muted font-mono tabular-nums shrink-0">
            {toolCall.latency_ms > 1000
              ? `${(toolCall.latency_ms / 1000).toFixed(1)}s`
              : `${toolCall.latency_ms}ms`}
          </span>
        )}
      </div>

      {/* 展开详情：无盒套盒，沿左侧 1px 引导轨展开 */}
      {isDetailOpen && outputString && !isFileAction && (
        <div className="ml-4 my-1 pl-3 border-l border-hairline py-1 text-2xs font-mono text-fg-secondary max-h-48 overflow-y-auto select-text scrollbar-thin">
          <pre className="whitespace-pre-wrap m-0">{outputString}</pre>
        </div>
      )}
    </div>
  );
}
