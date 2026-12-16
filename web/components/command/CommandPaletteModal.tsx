"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Bot,
  Compass,
  Copy,
  FileCode,
  Folder,
  GitCompareArrows,
  Globe,
  HardDrive,
  Layers,
  Loader2,
  MessageSquare,
  Monitor,
  Moon,
  OctagonX,
  Search,
  SquarePen,
  SquareTerminal,
  Sun,
  Zap,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Badge, Kbd } from "@/components/ui";
import { useSessionStore, navigateToSession } from "@/stores/useSessionStore";
import { useUIStore } from "@/stores/useUIStore";
import {
  useWorkbenchStore,
  type SubagentPanelTabConfig,
} from "@/stores/useWorkbenchStore";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { useChatStore } from "@/stores/useChatStore";
import { useProcessStore } from "@/stores/useProcessStore";
import {
  fetchWorkspaceFileApi,
  searchLocalTreeCache,
  searchWorkspacePathsApi,
  type WorkspaceSearchPathItem,
} from "@/lib/api/workspace";
import { stopSubagentApi } from "@/lib/api/chat";
import { getCachedLocalFileTree } from "@/hooks/useLocalWorkspace";
import {
  getDirectoryHandle,
  readLocalFile,
  saveDirectoryHandle,
} from "@/lib/workspace/localWorkspaceManager";
import { pickFolder } from "@/lib/workspace/pickFolder";
import { isElectronDesktop } from "@/lib/env";
import { copyToClipboard } from "@/lib/clipboard";
import type { Session } from "@/types";

type PaletteScope = "all" | "files";

interface PaletteItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  badge?: string;
  tone?: "default" | "danger";
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

export function CommandPaletteModal() {
  const router = useRouter();
  const {
    isHistoryModalOpen,
    openHistoryModal,
    closeHistoryModal,
    sessions,
    projects,
    activeSessionId,
    activeProjectId,
    setActiveProjectId,
    startNewChat,
    updateProject,
  } = useSessionStore(
    useShallow((s) => ({
      isHistoryModalOpen: s.isHistoryModalOpen,
      openHistoryModal: s.openHistoryModal,
      closeHistoryModal: s.closeHistoryModal,
      sessions: s.sessions,
      projects: s.projects,
      activeSessionId: s.activeSessionId,
      activeProjectId: s.activeProjectId,
      setActiveProjectId: s.setActiveProjectId,
      startNewChat: s.startNewChat,
      updateProject: s.updateProject,
    }))
  );

  const [paletteScope, setPaletteScope] = useState<PaletteScope>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [fileMatches, setFileMatches] = useState<WorkspaceSearchPathItem[]>([]);
  const [isSearchingFiles, setIsSearchingFiles] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const activeSession = useMemo(
    () => (sessions || []).find((s) => s && s.id === activeSessionId) || null,
    [sessions, activeSessionId]
  );
  const resolvedProjectId = activeSession?.project_id || activeProjectId || null;

  // 全局 ⌘K / ⌘P 捕获监听
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        e.stopPropagation();
        if (isHistoryModalOpen && paletteScope === "all") {
          closeHistoryModal();
        } else {
          setPaletteScope("all");
          openHistoryModal("all");
        }
      } else if (key === "p") {
        e.preventDefault();
        e.stopPropagation();
        if (isHistoryModalOpen && paletteScope === "files") {
          closeHistoryModal();
        } else {
          setPaletteScope("files");
          openHistoryModal("all");
        }
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", handleGlobalKeyDown, {
        capture: true,
      });
  }, [isHistoryModalOpen, paletteScope, openHistoryModal, closeHistoryModal]);

  // 每次打开重置搜索与光标
  useEffect(() => {
    if (isHistoryModalOpen) {
      setSearchQuery("");
      setSelectedIndex(0);
      const timer = setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(timer);
    }
    setPaletteScope("all");
  }, [isHistoryModalOpen]);

  // 工作区文件防抖搜索 (150ms + 本地目录树缓存回退)
  useEffect(() => {
    if (!isHistoryModalOpen) return;
    const trimmed = searchQuery.trim();
    if (paletteScope !== "files" && trimmed.length === 0) {
      const localQuick = searchLocalTreeCache(
        getCachedLocalFileTree(),
        "",
        8,
        "file"
      );
      setFileMatches(localQuick);
      setIsSearchingFiles(false);
      return;
    }

    let cancelled = false;
    setIsSearchingFiles(true);
    const delayMs = paletteScope === "files" && trimmed.length === 0 ? 0 : 150;
    const timer = setTimeout(async () => {
      try {
        const res = await searchWorkspacePathsApi(
          trimmed,
          30,
          activeSessionId,
          resolvedProjectId,
          "file"
        );
        if (cancelled) return;
        if (
          res?.success &&
          res.bound !== false &&
          Array.isArray(res.items) &&
          res.items.length > 0
        ) {
          setFileMatches(res.items);
          setIsSearchingFiles(false);
          return;
        }
      } catch {
        // 回退本地目录树缓存
      }

      if (cancelled) return;
      const localItems = searchLocalTreeCache(
        getCachedLocalFileTree(),
        trimmed,
        30,
        "file"
      );
      setFileMatches(localItems);
      setIsSearchingFiles(false);
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    isHistoryModalOpen,
    paletteScope,
    searchQuery,
    activeSessionId,
    resolvedProjectId,
  ]);

  const handleOpenWorkspaceFile = useCallback(
    async (file: WorkspaceSearchPathItem) => {
      closeHistoryModal();
      let content = "";

      if (!isElectronDesktop()) {
        try {
          const targetKey = resolvedProjectId || "genesis-default-workspace";
          let handle = await getDirectoryHandle(targetKey);
          if (!handle && targetKey !== "genesis-default-workspace") {
            handle = await getDirectoryHandle("genesis-default-workspace");
          }
          if (handle) {
            const local = await readLocalFile(handle, file.path);
            if (local.content !== undefined) {
              content = local.content;
            }
          }
        } catch {
          // ignore and try server API
        }
      }

      if (!content) {
        try {
          const res = await fetchWorkspaceFileApi(
            file.path,
            activeSessionId,
            resolvedProjectId
          );
          if (res?.success && res.content !== undefined) {
            content = res.content;
          }
        } catch {
          // FileExplorerTabView auto-load fallback will retry if needed
        }
      }

      useWorkbenchStore.getState().openFileInExplorer({
        filePath: file.path,
        title: file.name,
        content,
      });
      useUIStore.getState().openRightSidebar("files");
    },
    [activeSessionId, closeHistoryModal, resolvedProjectId]
  );

  const handleKillAllActive = useCallback(async () => {
    closeHistoryModal();
    const wb = useWorkbenchStore.getState();
    const stopPromises: Array<Promise<unknown>> = [];

    for (const [sid, data] of Object.entries(wb.workbenchBySession || {})) {
      const panel = data.tabs.find((t) => t.kind === "subagent-panel") as
        | SubagentPanelTabConfig
        | undefined;
      if (!panel) continue;
      for (const agent of panel.agents || []) {
        if (
          agent.status === "running" ||
          agent.status === "waiting_lock" ||
          agent.status === "awaiting_approval"
        ) {
          stopPromises.push(stopSubagentApi(sid, agent.id).catch(() => undefined));
          wb.markSubagentStopped(agent.id, sid);
        }
      }
    }

    const procStore = useProcessStore.getState();
    for (const proc of procStore.runningProcesses || []) {
      stopPromises.push(procStore.stopProcess(proc.pid).catch(() => undefined));
    }

    const chatStore = useChatStore.getState();
    for (const [sid, info] of Object.entries(chatStore.streamingSessions || {})) {
      if (info?.isStreaming) {
        stopPromises.push(chatStore.stopGeneration(sid).catch(() => undefined));
      }
    }

    await Promise.allSettled(stopPromises);
  }, [closeHistoryModal]);

  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    (projects || []).forEach((p) => {
      if (p?.id && p?.name) map.set(p.id, p.name);
    });
    return map;
  }, [projects]);

  const handleSelectSession = useCallback(
    (session: Session) => {
      if (session.project_id) {
        setActiveProjectId(session.project_id);
      }
      closeHistoryModal();
      navigateToSession(router, session.id);
    },
    [closeHistoryModal, router, setActiveProjectId]
  );

  const matchedSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const sorted = [...(sessions || [])].sort(
      (a, b) =>
        new Date(b.updated_at || b.created_at).getTime() -
        new Date(a.updated_at || a.created_at).getTime()
    );
    if (!q) return sorted.slice(0, 8);
    return sorted
      .filter((s) => {
        if (!s) return false;
        const titleMatch = s.title?.toLowerCase().includes(q) ?? false;
        const projName = s.project_id
          ? projectMap.get(s.project_id)?.toLowerCase() || ""
          : "";
        return titleMatch || projName.includes(q);
      })
      .slice(0, 12);
  }, [sessions, searchQuery, projectMap]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const scopeKey = activeSessionId || "draft";

    const fileItems: PaletteItem[] = fileMatches.map((f) => ({
      id: `file:${f.path}`,
      group: "工作区文件",
      title: f.name,
      subtitle: f.path,
      icon: <FileCode className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
      run: () => void handleOpenWorkspaceFile(f),
    }));

    if (paletteScope === "files") {
      return fileItems;
    }

    const workbenchItems: PaletteItem[] = [
      {
        id: "wb-code",
        group: "工作台视图与终端",
        title: "切换到 Code (文件编辑器)",
        subtitle: "打开右侧文件代码编辑器",
        icon: <FileCode className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          closeHistoryModal();
          const wb = useWorkbenchStore.getState();
          const existing = wb.tabs.find((t) => t.kind === "file-explorer");
          if (existing) {
            wb.setActiveTabId(existing.id);
          } else {
            wb.openNewFileTab();
          }
          useUIStore.getState().openRightSidebar("files");
        },
      },
      {
        id: "wb-review",
        group: "工作台视图与终端",
        title: "切换到 Review (变更 Diff)",
        subtitle: "审查当前会话的文件差异与补丁",
        icon: <GitCompareArrows className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          closeHistoryModal();
          useWorkbenchStore
            .getState()
            .openChangesTab(undefined, true, activeSessionId || undefined);
          useUIStore.getState().openRightSidebar();
        },
      },
      {
        id: "wb-agents",
        group: "工作台视图与终端",
        title: "切换到 Agents (协同代理)",
        subtitle: "查看子代理泳道、写锁矩阵与执行详情",
        icon: <Bot className="w-3.5 h-3.5 text-accent shrink-0" />,
        run: () => {
          closeHistoryModal();
          useWorkbenchStore
            .getState()
            .openSubagentPanel(activeSessionId || undefined, true);
          useUIStore.getState().openRightSidebar();
        },
      },
      {
        id: "wb-preview",
        group: "工作台视图与终端",
        title: "切换到 Preview (预览浏览器)",
        subtitle: "打开工作台内置网页预览标签页",
        icon: <Globe className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          closeHistoryModal();
          useWorkbenchStore.getState().openNewBrowserTab();
          useUIStore.getState().openRightSidebar("preview");
        },
      },
      {
        id: "wb-plan",
        group: "工作台视图与终端",
        title: "切换到 Plan (规划模式/方案)",
        subtitle: "启用只读规划并聚焦方案状态",
        icon: <Compass className="w-3.5 h-3.5 text-accent shrink-0" />,
        run: () => {
          closeHistoryModal();
          const chat = useChatStore.getState();
          chat.setRunMode("plan", scopeKey);
          chat.setSwarmMode(false, scopeKey);
          const wb = useWorkbenchStore.getState();
          if (wb.activePlanState) {
            useUIStore.getState().openRightSidebar();
          }
        },
      },
      {
        id: "wb-terminal",
        group: "工作台视图与终端",
        title: "开关底部终端",
        subtitle: "打开或切换共管终端视图",
        shortcut: "⌘`",
        icon: <SquareTerminal className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          closeHistoryModal();
          const ui = useUIStore.getState();
          const wb = useWorkbenchStore.getState();
          const activeTab = wb.tabs.find((t) => t.id === wb.activeTabId);
          if (ui.isRightSidebarOpen && activeTab?.kind === "terminal") {
            const fallback = wb.tabs.find((t) => t.kind !== "terminal");
            if (fallback) wb.setActiveTabId(fallback.id);
            else ui.closeRightSidebar();
          } else {
            wb.openTerminalTab(activeSessionId || undefined);
            ui.openRightSidebar();
          }
          ui.toggleTerminal();
        },
      },
    ];

    const themeItems: PaletteItem[] = [
      {
        id: "theme-dark",
        group: "主题切换",
        title: "深色主题 (Precision Graphite Dark)",
        subtitle: "切换为高对比石墨深色主题",
        icon: <Moon className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          useSettingsStore.getState().setTheme("dark");
          closeHistoryModal();
        },
      },
      {
        id: "theme-light",
        group: "主题切换",
        title: "浅色主题 (Minimal Light)",
        subtitle: "切换为极简浅色纸感主题",
        icon: <Sun className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          useSettingsStore.getState().setTheme("light");
          closeHistoryModal();
        },
      },
      {
        id: "theme-system",
        group: "主题切换",
        title: "跟随系统 (System)",
        subtitle: "自动同步操作系统外观偏好",
        icon: <Monitor className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          useSettingsStore.getState().setTheme("system");
          closeHistoryModal();
        },
      },
    ];

    const modeItems: PaletteItem[] = [
      {
        id: "mode-plan",
        group: "协同模式切换",
        title: "启用 @plan 规划模式",
        subtitle: "只读分析代码库并生成待审批实现方案",
        icon: <Compass className="w-3.5 h-3.5 text-accent shrink-0" />,
        run: () => {
          const chat = useChatStore.getState();
          chat.setRunMode("plan", scopeKey);
          chat.setSwarmMode(false, scopeKey);
          closeHistoryModal();
        },
      },
      {
        id: "mode-swarm",
        group: "协同模式切换",
        title: "启用 @swarm 并行协同",
        subtitle: "开启多智能体并行探索与无冲突作用域实现",
        icon: <Layers className="w-3.5 h-3.5 text-accent shrink-0" />,
        run: () => {
          const chat = useChatStore.getState();
          chat.setSwarmMode(true, scopeKey);
          chat.setRunMode("act", scopeKey);
          closeHistoryModal();
        },
      },
      {
        id: "mode-act",
        group: "协同模式切换",
        title: "切换 @act 执行模式",
        subtitle: "恢复全功能代码读写与命令执行",
        icon: <Zap className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          const chat = useChatStore.getState();
          chat.setRunMode("act", scopeKey);
          chat.setSwarmMode(false, scopeKey);
          closeHistoryModal();
        },
      },
    ];

    const controlItems: PaletteItem[] = [
      {
        id: "kill-all-active",
        group: "紧急终止控制",
        title: "一键终止所有活跃子代理与后台进程",
        subtitle: "安全中止运行中的子代理、后台命令及活跃流",
        tone: "danger",
        icon: <OctagonX className="w-3.5 h-3.5 text-status-danger shrink-0" />,
        run: () => void handleKillAllActive(),
      },
    ];

    const quickActionItems: PaletteItem[] = [
      {
        id: "quick-new-chat",
        group: "快捷操作",
        title: "新对话",
        subtitle: "开始一个全新的空白对话",
        shortcut: "⌘N",
        icon: <SquarePen className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: () => {
          startNewChat();
          closeHistoryModal();
          router.push("/chat");
        },
      },
      {
        id: "quick-link-folder",
        group: "快捷操作",
        title: "关联本地文件夹",
        subtitle: "选择本地项目目录并建立工作区绑定",
        shortcut: "⌘O",
        icon: <HardDrive className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: async () => {
          closeHistoryModal();
          const res = await pickFolder();
          if (res && resolvedProjectId) {
            await updateProject(resolvedProjectId, {
              folder_name: res.name,
              folder_path: res.path,
            });
            if (res.handle) {
              try {
                await saveDirectoryHandle(resolvedProjectId, res.handle);
              } catch {}
            }
          }
          router.push("/chat");
        },
      },
      {
        id: "quick-copy-session-id",
        group: "快捷操作",
        title: "复制当前会话 ID",
        subtitle: activeSessionId ?? "当前为草稿会话，暂无会话 ID",
        icon: <Copy className="w-3.5 h-3.5 text-fg-secondary shrink-0" />,
        run: async () => {
          if (!activeSessionId) return;
          await copyToClipboard(activeSessionId);
          closeHistoryModal();
        },
      },
    ];

    const sessionItems: PaletteItem[] = matchedSessions.map((s, idx) => {
      const projName = s.project_id ? projectMap.get(s.project_id) || "chat" : "chat";
      return {
        id: `session:${s.id}`,
        group: "会话搜索",
        title: s.title || "未命名对话",
        subtitle: projName,
        badge: s.is_archived ? "已归档" : undefined,
        shortcut: idx < 9 ? `⌘${idx + 1}` : undefined,
        icon: s.is_archived ? (
          <Folder className="w-3.5 h-3.5 text-fg-muted shrink-0" />
        ) : (
          <MessageSquare className="w-3.5 h-3.5 text-fg-secondary shrink-0" />
        ),
        run: () => handleSelectSession(s),
      };
    });

    const filterStatic = (items: PaletteItem[]) => {
      if (!q) return items;
      return items.filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
          item.group.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q)
      );
    };

    return [
      ...fileItems,
      ...sessionItems,
      ...filterStatic(workbenchItems),
      ...filterStatic(modeItems),
      ...filterStatic(themeItems),
      ...filterStatic(controlItems),
      ...filterStatic(quickActionItems),
    ];
  }, [
    searchQuery,
    activeSessionId,
    fileMatches,
    paletteScope,
    matchedSessions,
    projectMap,
    handleOpenWorkspaceFile,
    closeHistoryModal,
    handleKillAllActive,
    startNewChat,
    router,
    resolvedProjectId,
    updateProject,
    handleSelectSession,
  ]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [searchQuery, paletteScope]);

  useEffect(() => {
    if (selectedIndex >= allItems.length) {
      setSelectedIndex(Math.max(0, allItems.length - 1));
    }
  }, [allItems.length, selectedIndex]);

  // 弹窗内部键盘导航
  useEffect(() => {
    if (!isHistoryModalOpen) return;

    const handleModalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeHistoryModal();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (allItems.length > 0) {
          setSelectedIndex((prev) => (prev + 1) % allItems.length);
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (allItems.length > 0) {
          setSelectedIndex((prev) => (prev - 1 + allItems.length) % allItems.length);
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const current = allItems[selectedIndex];
        if (current) void current.run();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key) && paletteScope === "all") {
        const idx = parseInt(e.key, 10) - 1;
        const target = matchedSessions[idx];
        if (target) {
          e.preventDefault();
          handleSelectSession(target);
        }
      }
    };

    window.addEventListener("keydown", handleModalKeyDown);
    return () => window.removeEventListener("keydown", handleModalKeyDown);
  }, [
    isHistoryModalOpen,
    allItems,
    selectedIndex,
    closeHistoryModal,
    paletteScope,
    matchedSessions,
    handleSelectSession,
  ]);

  if (!isHistoryModalOpen) return null;

  // 按 group 分组渲染保持顺序
  const groupedSections: Array<{ group: string; items: Array<{ item: PaletteItem; index: number }> }> = [];
  const groupIndexMap = new Map<string, number>();
  allItems.forEach((item, index) => {
    const existingGroupIdx = groupIndexMap.get(item.group);
    if (existingGroupIdx === undefined) {
      groupIndexMap.set(item.group, groupedSections.length);
      groupedSections.push({ group: item.group, items: [{ item, index }] });
    } else {
      groupedSections[existingGroupIdx].items.push({ item, index });
    }
  });

  return (
    <div
      data-testid="command-palette-backdrop"
      className="fixed inset-0 z-[999] flex justify-center items-start pt-[11vh] p-4 bg-black/60 backdrop-blur-sm select-none animate-in fade-in duration-150"
      onClick={closeHistoryModal}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        data-testid="command-palette-modal"
        className="w-[560px] max-w-[94vw] bg-elevated border border-strong rounded-modal p-2 flex flex-col overflow-hidden animate-in zoom-in-95 duration-150 text-fg-primary"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部搜索框 */}
        <div className="flex items-center gap-2 px-2.5 py-2 border-b border-hairline">
          <Search className="w-4 h-4 text-fg-muted shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={
              paletteScope === "files"
                ? "搜索工作区文件并打开..."
                : "搜索工作区文件、历史/归档会话、视图、主题或命令..."
            }
            className="flex-1 bg-transparent text-sm text-fg-primary placeholder:text-fg-muted outline-none font-sans"
          />
          {isSearchingFiles && (
            <Loader2 className="w-3.5 h-3.5 text-fg-muted animate-spin shrink-0" />
          )}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() =>
                setPaletteScope((prev) => (prev === "files" ? "all" : "files"))
              }
              className="px-1.5 py-0.5 rounded-ctrl text-2xs font-mono border border-hairline bg-surface text-fg-secondary hover:text-fg-primary hover:border-strong cursor-pointer transition-colors"
            >
              {paletteScope === "files" ? "仅文件 ⌘P" : "全部 ⌘K"}
            </button>
          </div>
        </div>

        {/* 命令与结果列表 */}
        <div className="max-h-[420px] overflow-y-auto py-1.5 space-y-2 scrollbar-thin">
          {allItems.length === 0 ? (
            <div className="py-8 text-center text-xs text-fg-muted">
              {isSearchingFiles ? "正在检索工作区文件..." : "未找到匹配的命令、文件或会话"}
            </div>
          ) : (
            groupedSections.map((section) => (
              <div key={section.group} className="space-y-0.5">
                <div className="px-3 py-1 text-2xs font-medium text-fg-muted uppercase tracking-wider">
                  {section.group}
                </div>
                {section.items.map(({ item, index }) => {
                  const isSelected = index === selectedIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`palette-item-${item.id}`}
                      onClick={() => void item.run()}
                      onMouseEnter={() => setSelectedIndex(index)}
                      className={`w-full px-3 py-2 rounded-card flex items-center justify-between gap-3 text-left text-xs cursor-pointer transition-colors ${
                        isSelected
                          ? "bg-active text-fg-primary"
                          : "text-fg-secondary hover:bg-hover hover:text-fg-primary"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        {item.icon}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`truncate font-medium ${
                                item.tone === "danger"
                                  ? "text-status-danger"
                                  : "text-fg-primary"
                              }`}
                            >
                              {item.title}
                            </span>
                            {item.badge && (
                              <Badge tone="neutral" mono={false}>
                                {item.badge}
                              </Badge>
                            )}
                          </div>
                          {item.subtitle && (
                            <div className="text-2xs text-fg-muted font-mono truncate">
                              {item.subtitle}
                            </div>
                          )}
                        </div>
                      </div>
                      {item.shortcut && <Kbd>{item.shortcut}</Kbd>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {/* 底部操作提示 */}
        <div className="pt-1.5 px-3 pb-0.5 border-t border-hairline flex items-center justify-between text-2xs font-mono text-fg-muted">
          <span>↑↓ 导航 · Enter 执行</span>
          <span>⌘K 命令 · ⌘P 文件 · Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
