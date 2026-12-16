"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Bug,
  Compass,
  FileCode,
  FlaskConical,
  Folder,
  GitCompare,
  Layers,
  Loader2,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Terminal,
  Wrench,
  Zap,
} from "lucide-react";
import {
  searchLocalTreeCache,
  searchWorkspacePathsApi,
  type WorkspaceSearchPathItem,
} from "@/lib/api/workspace";
import { getCachedLocalFileTree } from "@/hooks/useLocalWorkspace";

export interface SkillOption {
  id: string;
  name: string;
  label?: string;
  category: "mode" | "context" | "skill" | "mcp" | "path";
  description: string;
  modeValue?: "plan" | "act" | "swarm";
  contextKind?: "file" | "folder" | "git-diff" | "terminal";
  path?: string;
}

export const BUILTIN_MENTION_OPTIONS: SkillOption[] = [
  {
    id: "mode-plan",
    name: "plan",
    label: "规划模式",
    category: "mode",
    modeValue: "plan",
    description: "只读探索代码库并输出待审批实现方案，拦截所有写操作",
  },
  {
    id: "mode-act",
    name: "act",
    label: "执行模式",
    category: "mode",
    modeValue: "act",
    description: "恢复默认全功能读写编辑与命令执行模式",
  },
  {
    id: "mode-swarm",
    name: "swarm",
    label: "并行协同",
    category: "mode",
    modeValue: "swarm",
    description: "开启多智能体并行探索、无冲突写作用域实现与独立测试验证",
  },
  {
    id: "ctx-file",
    name: "file",
    label: "工作区文件",
    category: "context",
    contextKind: "file",
    description: "检索并挂载工作区文件内容到当前上下文",
  },
  {
    id: "ctx-folder",
    name: "folder",
    label: "工作区目录",
    category: "context",
    contextKind: "folder",
    description: "检索并挂载工作区目录结构到当前上下文",
  },
  {
    id: "ctx-git-diff",
    name: "git-diff",
    label: "Git 变更",
    category: "context",
    contextKind: "git-diff",
    description: "附加当前工作区未提交的 Git Diff 变更",
  },
  {
    id: "ctx-terminal",
    name: "terminal",
    label: "终端输出",
    category: "context",
    contextKind: "terminal",
    description: "附加共管终端最近 80 行输出日志",
  },
  {
    id: "code-review",
    name: "code-review",
    label: "代码审查",
    category: "skill",
    description: "深度分析代码质量、边界缺陷、安全风险与重构建议",
  },
  {
    id: "unit-test",
    name: "unit-test",
    label: "单测生成",
    category: "skill",
    description: "自动推演边界场景并编写高覆盖率 PyTest / Jest 单元测试",
  },
  {
    id: "debug",
    name: "debug",
    label: "根因排查",
    category: "skill",
    description: "系统性定位报错日志、调用链与最小化修复方案",
  },
];

// 兼容旧导入名
export const AVAILABLE_OPTIONS = BUILTIN_MENTION_OPTIONS;

interface SkillMentionDropdownProps {
  query: string;
  selectedIndex: number;
  onSelect: (skill: SkillOption) => void;
  onClose: () => void;
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  extraOptions?: SkillOption[];
  sessionId?: string | null;
  projectId?: string | null;
  drilldownKind?: "file" | "folder" | null;
  onExitDrilldown?: () => void;
  onVisibleOptionsChange?: (options: SkillOption[]) => void;
}

export function filterMentionOptions(
  query: string,
  extraOptions: SkillOption[] = []
): SkillOption[] {
  const seen = new Set<string>();
  const merged: SkillOption[] = [];
  for (const item of [...BUILTIN_MENTION_OPTIONS, ...extraOptions]) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  const q = query.trim().toLowerCase();
  if (!q) return merged;
  return merged.filter(
    (opt) =>
      opt.name.toLowerCase().includes(q) ||
      (opt.label && opt.label.toLowerCase().includes(q)) ||
      (opt.path && opt.path.toLowerCase().includes(q)) ||
      opt.description.toLowerCase().includes(q)
  );
}

export function parsePromptModeDirective(
  rawText: string,
  fallbackMode: "plan" | "act",
  fallbackSwarm: boolean
): {
  prompt: string;
  mode: "plan" | "act";
  swarmMode: boolean;
  explicitModeChanged: boolean;
} {
  const trimmed = rawText.trim();
  if (/^@swarm(?:\s+|$)/i.test(trimmed)) {
    return {
      prompt: trimmed.replace(/^@swarm\s*/i, "").trim(),
      mode: "act",
      swarmMode: true,
      explicitModeChanged: true,
    };
  }
  if (/^@plan(?:\s+|$)/i.test(trimmed)) {
    return {
      prompt: trimmed.replace(/^@plan\s*/i, "").trim(),
      mode: "plan",
      swarmMode: false,
      explicitModeChanged: true,
    };
  }
  if (/^@act(?:\s+|$)/i.test(trimmed)) {
    return {
      prompt: trimmed.replace(/^@act\s*/i, "").trim(),
      mode: "act",
      swarmMode: fallbackSwarm,
      explicitModeChanged: true,
    };
  }
  return {
    prompt: trimmed,
    mode: fallbackMode,
    swarmMode: fallbackSwarm,
    explicitModeChanged: false,
  };
}

function toPathSkillOption(item: WorkspaceSearchPathItem): SkillOption {
  return {
    id: `path:${item.kind}:${item.path}`,
    name: item.name,
    label: item.kind === "folder" ? "目录" : "文件",
    category: "path",
    contextKind: item.kind,
    path: item.path,
    description: item.path,
  };
}

function getOptionIcon(item: SkillOption) {
  if (item.category === "mode") {
    if (item.modeValue === "swarm") {
      return <Layers className="w-3.5 h-3.5 text-accent mt-0.5 shrink-0" />;
    }
    return item.modeValue === "plan" ? (
      <Compass className="w-3.5 h-3.5 text-accent mt-0.5 shrink-0" />
    ) : (
      <Zap className="w-3.5 h-3.5 text-fg-secondary mt-0.5 shrink-0" />
    );
  }
  if (item.category === "context" || item.category === "path") {
    if (item.contextKind === "folder") {
      return <Folder className="w-3.5 h-3.5 text-fg-secondary mt-0.5 shrink-0" />;
    }
    if (item.contextKind === "git-diff") {
      return <GitCompare className="w-3.5 h-3.5 text-accent mt-0.5 shrink-0" />;
    }
    if (item.contextKind === "terminal") {
      return <SquareTerminal className="w-3.5 h-3.5 text-fg-secondary mt-0.5 shrink-0" />;
    }
    return <FileCode className="w-3.5 h-3.5 text-fg-secondary mt-0.5 shrink-0" />;
  }
  if (item.id === "code-review") {
    return <ShieldCheck className="w-3.5 h-3.5 text-status-success mt-0.5 shrink-0" />;
  }
  if (item.id === "unit-test") {
    return <FlaskConical className="w-3.5 h-3.5 text-status-warning mt-0.5 shrink-0" />;
  }
  if (item.id === "debug") {
    return <Bug className="w-3.5 h-3.5 text-status-danger mt-0.5 shrink-0" />;
  }
  if (item.category === "mcp") {
    return <Wrench className="w-3.5 h-3.5 text-accent mt-0.5 shrink-0" />;
  }
  return <Terminal className="w-3.5 h-3.5 text-fg-secondary mt-0.5 shrink-0" />;
}

export function SkillMentionDropdown({
  query,
  selectedIndex,
  onSelect,
  setSelectedIndex,
  extraOptions = [],
  sessionId = null,
  projectId = null,
  drilldownKind: controlledDrilldown,
  onExitDrilldown,
  onVisibleOptionsChange,
}: SkillMentionDropdownProps) {
  const [internalDrilldown, setInternalDrilldown] = useState<
    "file" | "folder" | null
  >(null);
  const activeDrilldown =
    controlledDrilldown !== undefined ? controlledDrilldown : internalDrilldown;

  const [pathOptions, setPathOptions] = useState<SkillOption[]>([]);
  const [isSearchingPaths, setIsSearchingPaths] = useState(false);

  const trimmedQuery = query.trim();

  // 异步检索工作区路径（支持 @file / @folder 钻取模式与直接 @路径 匹配）
  useEffect(() => {
    const shouldSearch = Boolean(activeDrilldown) || trimmedQuery.length > 0;
    if (!shouldSearch) {
      setPathOptions([]);
      setIsSearchingPaths(false);
      return;
    }

    let cancelled = false;
    const targetKind: "any" | "file" | "folder" = activeDrilldown || "any";
    const limit = activeDrilldown ? 30 : 8;
    const delayMs = activeDrilldown && trimmedQuery.length === 0 ? 0 : 120;

    setIsSearchingPaths(true);
    const timer = setTimeout(async () => {
      try {
        const res = await searchWorkspacePathsApi(
          trimmedQuery,
          limit,
          sessionId,
          projectId,
          targetKind
        );
        if (cancelled) return;
        if (
          res?.success &&
          res.bound !== false &&
          Array.isArray(res.items) &&
          res.items.length > 0
        ) {
          setPathOptions(res.items.map(toPathSkillOption));
          setIsSearchingPaths(false);
          return;
        }
      } catch {
        // 回退至前端本地目录树缓存
      }

      if (cancelled) return;
      const cachedTree = getCachedLocalFileTree();
      const localMatches = searchLocalTreeCache(
        cachedTree,
        trimmedQuery,
        limit,
        targetKind
      );
      setPathOptions(localMatches.map(toPathSkillOption));
      setIsSearchingPaths(false);
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeDrilldown, trimmedQuery, sessionId, projectId]);

  const staticFiltered = useMemo(
    () =>
      activeDrilldown
        ? []
        : filterMentionOptions(trimmedQuery, extraOptions),
    [activeDrilldown, trimmedQuery, extraOptions]
  );

  const modes = useMemo(
    () => staticFiltered.filter((item) => item.category === "mode"),
    [staticFiltered]
  );
  const contextSources = useMemo(
    () => staticFiltered.filter((item) => item.category === "context"),
    [staticFiltered]
  );
  const skills = useMemo(
    () => staticFiltered.filter((item) => item.category === "skill"),
    [staticFiltered]
  );
  const mcps = useMemo(
    () => staticFiltered.filter((item) => item.category === "mcp"),
    [staticFiltered]
  );

  const visibleOptions = useMemo(() => {
    if (activeDrilldown) {
      return pathOptions;
    }
    return [...modes, ...contextSources, ...pathOptions, ...skills, ...mcps];
  }, [activeDrilldown, pathOptions, modes, contextSources, skills, mcps]);

  useEffect(() => {
    onVisibleOptionsChange?.(visibleOptions);
  }, [visibleOptions, onVisibleOptionsChange]);

  useEffect(() => {
    if (selectedIndex >= visibleOptions.length) {
      setSelectedIndex(Math.max(0, visibleOptions.length - 1));
    }
  }, [visibleOptions.length, selectedIndex, setSelectedIndex]);

  const handleOptionActivate = (item: SkillOption) => {
    if (
      controlledDrilldown === undefined &&
      item.category === "context" &&
      (item.contextKind === "file" || item.contextKind === "folder")
    ) {
      setInternalDrilldown(item.contextKind);
      setSelectedIndex(0);
    }
    onSelect(item);
  };

  const handleBackFromDrilldown = () => {
    if (controlledDrilldown === undefined) {
      setInternalDrilldown(null);
    }
    onExitDrilldown?.();
  };

  let globalIndex = 0;

  const renderSection = (
    title: string,
    icon: React.ReactNode,
    items: SkillOption[],
    withDivider: boolean
  ) => {
    if (items.length === 0) return null;
    return (
      <div
        className={`space-y-0.5 ${
          withDivider ? "mt-1 pt-1 border-t border-hairline" : ""
        }`}
      >
        <div className="px-3 py-1 text-2xs font-medium text-fg-muted uppercase tracking-wider flex items-center gap-1.5">
          {icon}
          <span>{title}</span>
        </div>
        {items.map((item) => {
          const currentIndex = globalIndex++;
          const isSelected = currentIndex === selectedIndex;
          const isPath = item.category === "path";
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`mention-option-${item.id}`}
              onMouseDown={(e) => {
                e.preventDefault();
                handleOptionActivate(item);
              }}
              onMouseEnter={() => setSelectedIndex(currentIndex)}
              className={`w-[calc(100%-8px)] mx-1 px-2.5 py-2 rounded-card text-xs cursor-pointer flex items-start gap-2.5 text-left transition-colors ${
                isSelected
                  ? "bg-active text-fg-primary"
                  : "text-fg-secondary hover:bg-hover hover:text-fg-primary"
              }`}
            >
              {getOptionIcon(item)}
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono text-xs font-medium text-fg-primary truncate">
                      {isPath ? item.name : `@${item.name}`}
                    </span>
                    {!isPath && item.label && (
                      <span className="text-2xs text-fg-secondary truncate">
                        {item.label}
                      </span>
                    )}
                  </div>
                  <span className="text-2xs font-mono text-fg-muted shrink-0">
                    {item.category === "mode"
                      ? "模式"
                      : item.category === "context"
                      ? "上下文"
                      : item.category === "path"
                      ? item.contextKind === "folder"
                        ? "DIR"
                        : "FILE"
                      : item.category === "mcp"
                      ? "MCP"
                      : "技能"}
                  </span>
                </div>
                <p
                  className={`text-2xs text-fg-muted truncate mt-0.5 ${
                    isPath ? "font-mono" : ""
                  }`}
                >
                  {item.description}
                </p>
              </div>
            </button>
          );
        })}
      </div>
    );
  };

  if (activeDrilldown) {
    return (
      <div
        data-testid="mention-drilldown-panel"
        className="absolute left-0 bottom-full mb-2 w-[380px] max-w-[calc(100vw-32px)] max-h-80 overflow-y-auto bg-elevated border border-strong rounded-modal py-1.5 z-50 animate-in fade-in slide-in-from-bottom-2 duration-150 scrollbar-thin select-none text-fg-primary"
      >
        <div className="px-2.5 py-1.5 mb-1 border-b border-hairline flex items-center justify-between gap-2">
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              handleBackFromDrilldown();
            }}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ctrl text-2xs text-fg-secondary hover:text-fg-primary hover:bg-hover cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-3 h-3" />
            <span>返回</span>
          </button>
          <span className="text-2xs font-mono text-fg-secondary truncate">
            {activeDrilldown === "folder" ? "@folder 目录检索" : "@file 文件检索"}
            {trimmedQuery ? ` · ${trimmedQuery}` : ""}
          </span>
          {isSearchingPaths && (
            <Loader2 className="w-3 h-3 text-fg-muted animate-spin shrink-0" />
          )}
        </div>

        {pathOptions.length === 0 ? (
          <div className="px-3 py-5 text-center text-xs text-fg-muted">
            {isSearchingPaths
              ? "正在检索工作区路径..."
              : activeDrilldown === "folder"
              ? "未找到匹配的工作区目录"
              : "未找到匹配的工作区文件"}
          </div>
        ) : (
          renderSection(
            activeDrilldown === "folder" ? "选择目录" : "选择文件",
            activeDrilldown === "folder" ? (
              <Folder className="w-3 h-3 text-accent" />
            ) : (
              <FileCode className="w-3 h-3 text-accent" />
            ),
            pathOptions,
            false
          )
        )}

        <div className="mt-1 pt-1 px-3 pb-0.5 border-t border-hairline flex items-center justify-between text-2xs font-mono text-fg-muted">
          <span>↑↓ 选择 · Enter 挂载</span>
          <span>Esc 返回</span>
        </div>
      </div>
    );
  }

  if (visibleOptions.length === 0 && !isSearchingPaths) {
    return (
      <div className="absolute left-0 bottom-full mb-2 w-80 bg-elevated border border-strong rounded-modal p-3 z-50 text-xs text-fg-muted text-center animate-in fade-in zoom-in-95 duration-100">
        未找到匹配的模式、上下文或技能
      </div>
    );
  }

  return (
    <div
      data-testid="skill-mention-dropdown"
      className="absolute left-0 bottom-full mb-2 w-[380px] max-w-[calc(100vw-32px)] max-h-80 overflow-y-auto bg-elevated border border-strong rounded-modal py-1.5 z-50 animate-in fade-in slide-in-from-bottom-2 duration-150 scrollbar-thin select-none text-fg-primary"
    >
      {renderSection(
        "协作模式",
        <Compass className="w-3 h-3 text-accent" />,
        modes,
        false
      )}
      {renderSection(
        "上下文来源",
        <FileCode className="w-3 h-3 text-accent" />,
        contextSources,
        modes.length > 0
      )}
      {renderSection(
        "工作区路径匹配",
        <Folder className="w-3 h-3 text-fg-secondary" />,
        pathOptions,
        modes.length > 0 || contextSources.length > 0
      )}
      {renderSection(
        "快捷技能",
        <Sparkles className="w-3 h-3 text-fg-secondary" />,
        skills,
        modes.length > 0 || contextSources.length > 0 || pathOptions.length > 0
      )}
      {renderSection(
        "扩展工具 (MCP)",
        <Wrench className="w-3 h-3 text-fg-secondary" />,
        mcps,
        modes.length > 0 ||
          contextSources.length > 0 ||
          pathOptions.length > 0 ||
          skills.length > 0
      )}
      <div className="mt-1 pt-1 px-3 pb-0.5 border-t border-hairline flex items-center justify-between text-2xs font-mono text-fg-muted">
        <span>↑↓ 选择 · Enter / Tab 确认</span>
        <span>Esc 关闭</span>
      </div>
    </div>
  );
}
