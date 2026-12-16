"use client";

import React from "react";
import {
  Code2,
  FileCode,
  Folder,
  GitCompare,
  Sparkles,
  SquareTerminal,
  Wrench,
  X,
} from "lucide-react";
import type { AttachedContextItem, AttachedContextKind } from "@/types";
import { fetchWorkspaceGitDiffApi } from "@/lib/api/workspace";
import { fetchTerminalHistoryApi } from "@/lib/api/terminal";
import { getCachedLocalFileTree } from "@/hooks/useLocalWorkspace";
import { isElectronDesktop } from "@/lib/env";
import {
  getDirectoryHandle,
  readLocalFile,
  type WorkspaceFileNode,
} from "@/lib/workspace/localWorkspaceManager";
import { useChatStore } from "@/stores/useChatStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { ActiveSkillChip } from "./ActiveSkillChip";
import type { SkillOption } from "./SkillMentionDropdown";

const MAX_LOCAL_FILE_LINES = 400;
const MAX_LOCAL_FILE_BYTES = 24 * 1024;
const MAX_LOCAL_FOLDER_ENTRIES = 100;

function truncateLocalFileContent(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n").slice(0, MAX_LOCAL_FILE_LINES);
  let joined = lines.join("\n");
  if (typeof TextEncoder !== "undefined") {
    const encoder = new TextEncoder();
    if (encoder.encode(joined).length > MAX_LOCAL_FILE_BYTES) {
      let low = 0;
      let high = joined.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (encoder.encode(joined.slice(0, mid)).length <= MAX_LOCAL_FILE_BYTES) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }
      joined = joined.slice(0, low);
    }
  } else if (joined.length > MAX_LOCAL_FILE_BYTES) {
    joined = joined.slice(0, MAX_LOCAL_FILE_BYTES);
  }
  return joined;
}

function findFolderNode(
  nodes: WorkspaceFileNode[],
  normTarget: string
): WorkspaceFileNode | null {
  for (const node of nodes) {
    const normNodePath = (node.path || node.name).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (normNodePath === normTarget && node.kind === "directory") {
      return node;
    }
    if (node.children && node.children.length > 0) {
      const found = findFolderNode(node.children, normTarget);
      if (found) return found;
    }
  }
  return null;
}

function extractFolderChildrenEntries(
  tree: WorkspaceFileNode[],
  folderPath: string,
  limit = MAX_LOCAL_FOLDER_ENTRIES
): string[] {
  const normTarget = folderPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const rootNode = findFolderNode(tree, normTarget);
  if (!rootNode || !rootNode.children || rootNode.children.length === 0) {
    return [];
  }
  const entries: string[] = [];
  const visit = (nodes: WorkspaceFileNode[]) => {
    for (const child of nodes) {
      if (entries.length >= limit) return;
      const normChild = (child.path || child.name).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const rel =
        normTarget && normChild.startsWith(`${normTarget}/`)
          ? normChild.slice(normTarget.length + 1)
          : normChild;
      entries.push(child.kind === "directory" ? `${rel}/` : rel);
      if (child.children && child.children.length > 0 && entries.length < limit) {
        visit(child.children);
      }
    }
  };
  visit(rootNode.children);
  return entries;
}

export async function enrichLocalPathContextItem(
  baseItem: AttachedContextItem,
  projectId?: string | null
): Promise<AttachedContextItem> {
  if (isElectronDesktop() || !baseItem.path) {
    return baseItem;
  }
  try {
    const targetKey = projectId || "genesis-default-workspace";
    let handle = await getDirectoryHandle(targetKey);
    if (!handle && targetKey !== "genesis-default-workspace") {
      handle = await getDirectoryHandle("genesis-default-workspace");
    }
    if (!handle) {
      return baseItem;
    }

    if (baseItem.kind === "file") {
      const res = await readLocalFile(handle, baseItem.path);
      if (res && res.content !== undefined) {
        return {
          ...baseItem,
          content: truncateLocalFileContent(res.content),
        };
      }
    } else if (baseItem.kind === "folder") {
      const entries = extractFolderChildrenEntries(
        getCachedLocalFileTree(),
        baseItem.path,
        MAX_LOCAL_FOLDER_ENTRIES
      );
      if (entries.length > 0) {
        return {
          ...baseItem,
          content: entries.join("\n"),
        };
      }
    }
  } catch {
    // 浏览器本地句柄不可用或读取失败时安全降级，由服务端兜底
  }
  return baseItem;
}

const ANSI_ESCAPE_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsiAndTail(raw: string, maxLines = 80): string {
  const cleaned = raw.replace(ANSI_ESCAPE_REGEX, "").replace(/\r\n/g, "\n");
  const lines = cleaned.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }
  return lines.slice(-maxLines).join("\n");
}

export async function buildGitDiffContextItem(
  sessionId?: string | null,
  projectId?: string | null
): Promise<AttachedContextItem> {
  try {
    const res = await fetchWorkspaceGitDiffApi({ sessionId, projectId });
    const content = res?.diff?.trim()
      ? res.diff
      : res?.is_git_repo === false
      ? "当前工作区尚未初始化 Git 仓库"
      : "当前工作区暂无未提交的 Git 变更";
    return {
      id: "ctx:git-diff",
      kind: "git-diff",
      label: res?.branch ? `git-diff (${res.branch})` : "git-diff",
      content,
      meta: {
        is_git_repo: res?.is_git_repo,
        branch: res?.branch,
        files_changed: res?.files_changed,
        truncated: res?.truncated,
      },
    };
  } catch {
    return {
      id: "ctx:git-diff",
      kind: "git-diff",
      label: "git-diff",
      content: "无法读取工作区 Git Diff",
    };
  }
}

export async function buildTerminalContextItem(
  sessionId?: string | null
): Promise<AttachedContextItem> {
  const wb = useWorkbenchStore.getState();
  const activeTermTab = wb.tabs.find((t) => t.kind === "terminal");
  const ptyId =
    (activeTermTab && activeTermTab.kind === "terminal" && activeTermTab.sessionId) ||
    (sessionId
      ? sessionId.startsWith("pty_")
        ? sessionId
        : `pty_${sessionId}`
      : "pty_default");
  const liveChunks = wb.terminalPtyBufferBySession[ptyId] || [];
  let snippet = liveChunks.length > 0 ? stripAnsiAndTail(liveChunks.join(""), 80) : "";

  if (!snippet) {
    try {
      const res = await fetchTerminalHistoryApi(ptyId, 80);
      const raw = res?.text || (Array.isArray(res?.lines) ? res.lines.join("\n") : "");
      snippet = raw ? stripAnsiAndTail(raw, 80) : "";
    } catch {
      // ignore missing terminal session
    }
  }

  return {
    id: "ctx:terminal",
    kind: "terminal",
    label: "terminal (80行)",
    content: snippet || "当前终端暂无输出日志",
    meta: { pty_session_id: ptyId, lines: 80 },
  };
}

export function applySelectedMentionOption(params: {
  option: SkillOption;
  sessionScopeKey: string;
  effectiveSessionId: string | null;
  targetProjectId: string | null;
  currentRunMode: "plan" | "act";
  currentSwarmMode: boolean;
  onSelectSkill: (skill: SkillOption) => void;
}): void {
  const { option, sessionScopeKey, effectiveSessionId, targetProjectId, currentRunMode, currentSwarmMode, onSelectSkill } = params;
  const chat = useChatStore.getState();
  if (option.category === "path" && option.path) {
    const kind = option.contextKind === "folder" ? "folder" : "file";
    const baseItem: AttachedContextItem = {
      id: `ctx:${kind}:${option.path}`,
      kind,
      label: option.name || option.path,
      path: option.path,
    };
    chat.addAttachedContext(baseItem, sessionScopeKey);
    void enrichLocalPathContextItem(baseItem, targetProjectId).then((enriched) => {
      if (enriched.content !== undefined) {
        useChatStore.getState().addAttachedContext(enriched, sessionScopeKey);
      }
    });
  } else if (option.category === "context" && option.contextKind === "git-diff") {
    void buildGitDiffContextItem(effectiveSessionId, targetProjectId).then((item) => useChatStore.getState().addAttachedContext(item, sessionScopeKey));
  } else if (option.category === "context" && option.contextKind === "terminal") {
    void buildTerminalContextItem(effectiveSessionId).then((item) => useChatStore.getState().addAttachedContext(item, sessionScopeKey));
  } else if (option.category === "mode" && option.modeValue) {
    if (option.modeValue === "swarm") {
      chat.setSwarmMode(true, sessionScopeKey);
      if (currentRunMode === "plan") chat.setRunMode("act", sessionScopeKey);
    } else {
      chat.setRunMode(option.modeValue, sessionScopeKey);
      if (option.modeValue === "plan" && currentSwarmMode) chat.setSwarmMode(false, sessionScopeKey);
    }
  } else if (option.category === "mcp") {
    chat.addAttachedContext({ id: `ctx:mcp:${option.id}`, kind: "mcp", label: option.label || option.name, meta: { id: option.id, name: option.name } }, sessionScopeKey);
  } else {
    onSelectSkill(option);
  }
}

interface ContextChipsBarProps {
  runMode: "plan" | "act";
  swarmMode: boolean;
  selectedSkill: SkillOption | null;
  attachedContexts: AttachedContextItem[];
  onRemovePlan: () => void;
  onRemoveSwarm: () => void;
  onRemoveSkill: () => void;
  onRemoveContext: (id: string) => void;
}

function getContextIcon(kind: AttachedContextKind) {
  switch (kind) {
    case "file":
      return <FileCode className="w-3 h-3 shrink-0 text-fg-secondary" />;
    case "folder":
      return <Folder className="w-3 h-3 shrink-0 text-fg-secondary" />;
    case "git-diff":
      return <GitCompare className="w-3 h-3 shrink-0 text-accent" />;
    case "terminal":
      return <SquareTerminal className="w-3 h-3 shrink-0 text-fg-secondary" />;
    case "selection":
      return <Code2 className="w-3 h-3 shrink-0 text-accent" />;
    case "mcp":
      return <Wrench className="w-3 h-3 shrink-0 text-fg-secondary" />;
    case "skill":
    default:
      return <Sparkles className="w-3 h-3 shrink-0 text-fg-secondary" />;
  }
}

function getKindBadge(item: AttachedContextItem): string {
  switch (item.kind) {
    case "file":
      return "FILE";
    case "folder":
      return "DIR";
    case "git-diff":
      return "DIFF";
    case "terminal":
      return "TERM";
    case "selection":
      return item.start_line && item.end_line
        ? `L${item.start_line}-${item.end_line}`
        : item.start_line
        ? `L${item.start_line}`
        : "SEL";
    case "mcp":
      return "MCP";
    case "skill":
      return "SKILL";
  }
}

export function ContextChipsBar({
  runMode,
  swarmMode,
  selectedSkill,
  attachedContexts,
  onRemovePlan,
  onRemoveSwarm,
  onRemoveSkill,
  onRemoveContext,
}: ContextChipsBarProps) {
  const hasAny =
    runMode === "plan" ||
    swarmMode ||
    Boolean(selectedSkill) ||
    attachedContexts.length > 0;

  if (!hasAny) return null;

  return (
    <div
      data-testid="context-chips-bar"
      className="flex items-center flex-wrap gap-1.5 px-1.5 pb-2"
    >
      {runMode === "plan" && (
        <ActiveSkillChip
          skillName="plan"
          label="规划模式"
          variant="mode"
          onRemove={onRemovePlan}
        />
      )}
      {swarmMode && (
        <ActiveSkillChip
          skillName="swarm"
          label="并行协同"
          variant="swarm"
          onRemove={onRemoveSwarm}
        />
      )}
      {selectedSkill && (
        <ActiveSkillChip
          skillName={selectedSkill.name}
          label={selectedSkill.label}
          variant="skill"
          onRemove={onRemoveSkill}
        />
      )}

      {attachedContexts.map((item) => {
        const isHighlighted = item.kind === "selection" || item.kind === "git-diff";
        const badge = getKindBadge(item);
        return (
          <div
            key={item.id}
            data-testid={`context-chip-${item.kind}`}
            title={item.path ? `${item.path}` : item.label}
            className={`inline-flex items-center gap-1.5 h-6 px-2 rounded-ctrl text-xs select-none border transition-colors max-w-[260px] ${
              isHighlighted
                ? "bg-elevated border-strong text-fg-primary"
                : "bg-surface border-hairline hover:border-strong text-fg-primary"
            }`}
          >
            {getContextIcon(item.kind)}
            <span className="font-mono text-2xs text-fg-muted uppercase tracking-tight tabular-nums shrink-0">
              {badge}
            </span>
            <span className="font-mono text-2xs text-fg-primary truncate tabular-nums">
              {item.label}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemoveContext(item.id);
              }}
              aria-label={`移除 ${item.label}`}
              title={`移除 ${item.label}`}
              className="p-0.5 rounded-ctrl hover:bg-active text-fg-muted hover:text-fg-primary transition-colors ml-0.5 cursor-pointer shrink-0"
            >
              <X className="w-2.5 h-2.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
