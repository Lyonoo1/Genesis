"use client";

import React, { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  Bot,
  Folder,
  GitCompareArrows,
  MessageSquare,
  PanelLeft,
  PanelLeftOpen,
  PanelRight,
  Search,
  Terminal,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore } from "@/stores/useSessionStore";
import { useChatStore } from "@/stores/useChatStore";
import { useUIStore } from "@/stores/useUIStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useProcessStore } from "@/stores/useProcessStore";
import { Sidebar } from "@/components/sidebar/Sidebar";
import { RightSidebar } from "@/components/inspector/RightSidebar";
import { IconButton, Tooltip } from "@/components/ui";
import { getAuthToken } from "@/lib/api/client";
import {
  getElectronAPI,
  isElectronDesktop,
  isElectronMac,
  withBasePath,
} from "@/lib/env";

export default function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname() || "";
  const { sessions, projects, activeSessionId, openHistoryModal } =
    useSessionStore(
      useShallow((s) => ({
        sessions: s.sessions,
        projects: s.projects,
        activeSessionId: s.activeSessionId,
        openHistoryModal: s.openHistoryModal,
      }))
    );
  const isMaximized = useWorkbenchStore((s) => s.isMaximized);
  const {
    isRightSidebarOpen,
    openRightSidebar,
    toggleRightSidebar,
    isLeftSidebarOpen,
    toggleLeftSidebar,
    setLeftSidebarHovered,
    toggleTerminal,
  } = useUIStore(
    useShallow((s) => ({
      isRightSidebarOpen: s.isRightSidebarOpen,
      openRightSidebar: s.openRightSidebar,
      toggleRightSidebar: s.toggleRightSidebar,
      isLeftSidebarOpen: s.isLeftSidebarOpen,
      toggleLeftSidebar: s.toggleLeftSidebar,
      setLeftSidebarHovered: s.setLeftSidebarHovered,
      toggleTerminal: s.toggleTerminal,
    }))
  );

  // 双向互锁防抖，彻底消除 Hover 抽搐抖动
  const isHoveringButtonRef = useRef(false);
  const isHoveringSidebarRef = useRef(false);
  const closeTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  const pathSessionId = pathname.startsWith("/chat/")
    ? pathname.slice("/chat/".length).split("/")[0] || null
    : null;
  const currentSessionId =
    isElectronDesktop() || !pathSessionId || pathSessionId === "default"
      ? activeSessionId ||
        (pathSessionId && pathSessionId !== "default" ? pathSessionId : null)
      : pathSessionId;

  const activeSession = (sessions || []).find(
    (s) => s && s.id === currentSessionId && !s.is_archived
  );

  // 顶栏右侧工作台快捷态势数据（仅订阅标量计数，防止高频流式重渲染；严格按会话隔离）
  const pendingChangesCount = useWorkbenchStore((s) => {
    const sid = currentSessionId || s.activeSessionId;
    const sessionData = sid ? s.workbenchBySession[sid] : undefined;
    const files = sessionData
      ? sessionData.allDiffFiles || []
      : !sid || sid === s.activeSessionId
      ? s.allDiffFiles || []
      : [];
    return files.filter(
      (f) => f.status !== "accepted" && f.status !== "rejected"
    ).length;
  });

  const activeSubagentsCount = useWorkbenchStore((s) => {
    const sid = currentSessionId || s.activeSessionId;
    const sessionData = sid ? s.workbenchBySession[sid] : undefined;
    const tabs = sessionData
      ? sessionData.tabs || []
      : !sid || sid === s.activeSessionId
      ? s.tabs || []
      : [];
    const tabAgents = tabs.flatMap((t) =>
      t.kind === "subagent-panel" ? t.agents || [] : []
    );
    const cached = sessionData?.cachedSubagents || [];
    const seen = new Set<string>();
    let count = 0;
    // 实时 Tab 状态优先于缓存快照，避免已结束子代理被旧缓存覆盖误判为 running
    for (const a of [...tabAgents, ...cached]) {
      if (a && !seen.has(a.id)) {
        seen.add(a.id);
        if (a.status === "running") count += 1;
      }
    }
    return count;
  });

  const hasTerminalTab = useWorkbenchStore((s) => {
    const sid = currentSessionId || s.activeSessionId;
    const sessionData = sid ? s.workbenchBySession[sid] : undefined;
    const tabs = sessionData
      ? sessionData.tabs || []
      : !sid || sid === s.activeSessionId
      ? s.tabs || []
      : [];
    return tabs.some((t) => t.kind === "terminal");
  });

  const runningProcessCount = useProcessStore((s) => s.runningProcesses.length);

  // 随着会话切换无缝切换右侧工作台（各会话 Tabs 独立隔离）
  useEffect(() => {
    useWorkbenchStore.getState().switchSessionWorkbench(currentSessionId);
  }, [currentSessionId]);

  // 登录态前置校验 (杜绝未登录用户看到工作台闪烁；桌面端自动静默免密登录)
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [isDesktopMac, setIsDesktopMac] = useState(false);

  useEffect(() => {
    setIsDesktopMac(isElectronMac());
  }, []);

  useEffect(() => {
    const initAuth = async () => {
      let token = getAuthToken();
      const electronAPI = getElectronAPI();
      const isDesktopEnv = isElectronDesktop();

      if (
        !token &&
        isDesktopEnv &&
        typeof electronAPI?.silentLogin === "function"
      ) {
        try {
          const data = await electronAPI.silentLogin();
          if (data?.access_token) {
            localStorage.setItem("genesis_auth_token", data.access_token);
            const maxAge = data.expires_in || 43200;
            document.cookie = `genesis_auth_token=${encodeURIComponent(
              data.access_token
            )}; path=/; max-age=${maxAge}; SameSite=Lax;`;
            token = data.access_token;
          }
        } catch (e) {
          console.warn("Desktop silent login failed:", e);
        }
      }

      if (!token) {
        window.location.href = withBasePath("/login");
        return;
      }
      setIsAuthorized(true);
    };

    initAuth();
  }, []);

  // 保持滑动无感续期与多账号切换数据隔离，并监听跨 Tab 登出广播
  useEffect(() => {
    const handleRemoteLogout = () => {
      import("@/stores/resetAllUserStores")
        .then(({ resetAllUserStores }) => resetAllUserStores())
        .catch(() => {
          useSessionStore.getState().resetSessionStore();
          useChatStore.getState().resetChatStore();
          localStorage.removeItem("genesis_auth_token");
        })
        .finally(() => {
          document.cookie =
            "genesis_auth_token=; path=/; max-age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax";
          window.location.href = withBasePath("/login");
        });
    };

    let bc: BroadcastChannel | null = null;
    try {
      if (typeof window !== "undefined" && window.BroadcastChannel) {
        bc = new BroadcastChannel("genesis_auth_channel");
        bc.onmessage = (event) => {
          if (event.data?.type === "LOGOUT") {
            handleRemoteLogout();
          }
        };
      }
    } catch {}

    const handleStorage = (e: StorageEvent) => {
      if (
        e.key === "genesis_logout_timestamp" ||
        (e.key === "genesis_auth_token" && !e.newValue)
      ) {
        handleRemoteLogout();
      }
    };
    window.addEventListener("storage", handleStorage);

    return () => {
      window.removeEventListener("storage", handleStorage);
      if (bc) bc.close();
    };
  }, [router]);

  const handleButtonMouseEnter = () => {
    isHoveringButtonRef.current = true;
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (!isLeftSidebarOpen) {
      setLeftSidebarHovered(true);
    }
  };

  const handleButtonMouseLeave = () => {
    isHoveringButtonRef.current = false;
    if (!isLeftSidebarOpen) {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        if (!isHoveringButtonRef.current && !isHoveringSidebarRef.current) {
          setLeftSidebarHovered(false);
        }
      }, 220);
    }
  };

  const handleSidebarMouseEnter = () => {
    isHoveringSidebarRef.current = true;
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (!isLeftSidebarOpen) {
      setLeftSidebarHovered(true);
    }
  };

  const handleSidebarMouseLeave = () => {
    isHoveringSidebarRef.current = false;
    if (!isLeftSidebarOpen) {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        if (!isHoveringButtonRef.current && !isHoveringSidebarRef.current) {
          setLeftSidebarHovered(false);
        }
      }, 220);
    }
  };

  const handleToggleClick = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    toggleLeftSidebar();
  };

  // 全局 ⌘, 与 ⌘B 快捷键监听，以及 ⌘` 终端快捷键
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        (e.key === "`" || e.code === "Backquote")
      ) {
        e.preventDefault();
        toggleTerminal();
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        if (pathname.startsWith("/settings")) {
          router.push("/chat");
        } else {
          router.push("/settings");
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleLeftSidebar();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [pathname, router, toggleLeftSidebar, toggleTerminal]);

  if (!isAuthorized) {
    return <div className="h-screen w-screen bg-canvas" />;
  }

  if (pathname.startsWith("/settings")) {
    return <>{children}</>;
  }

  const boundProject = activeSession?.project_id
    ? (projects || []).find((p) => p && p.id === activeSession.project_id)
    : null;

  const showHeader = pathname !== "/login" && !pathname.startsWith("/marketplace");
  const showTerminalCapsule = runningProcessCount > 0 || hasTerminalTab;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-canvas text-fg-primary select-none">
      {/* 统一物理锚定的常驻控制组 (z-50)：PanelLeft (⌘B) + Search (⌘K) */}
      {showHeader && (
        <div
          className={`fixed top-2 z-50 flex items-center gap-0.5 pointer-events-auto app-no-drag transition-[left] duration-300 ${
            isDesktopMac ? "left-[78px]" : "left-3"
          }`}
        >
          <Tooltip
            content={isLeftSidebarOpen ? "收起侧边栏" : "展开侧边栏"}
            shortcut="⌘B"
            align="start"
          >
            <IconButton
              size="sm"
              onClick={handleToggleClick}
              onMouseEnter={handleButtonMouseEnter}
              onMouseLeave={handleButtonMouseLeave}
              aria-label={isLeftSidebarOpen ? "收起侧边栏" : "展开侧边栏"}
            >
              {isLeftSidebarOpen ? (
                <PanelLeft className="w-3.5 h-3.5" />
              ) : (
                <PanelLeftOpen className="w-3.5 h-3.5" />
              )}
            </IconButton>
          </Tooltip>

          <Tooltip content="搜索会话与历史" shortcut="⌘K" align="start">
            <IconButton
              size="sm"
              onClick={() => openHistoryModal("all")}
              aria-label="搜索历史记录与命令"
            >
              <Search className="w-3.5 h-3.5" />
            </IconButton>
          </Tooltip>
        </div>
      )}

      {/* 1. 左侧项目与会话树 (240px) */}
      <Sidebar
        onSidebarMouseEnter={handleSidebarMouseEnter}
        onSidebarMouseLeave={handleSidebarMouseLeave}
      />

      {/* 2. 主工作区：中间同轴对话舞台 + 右侧复合工作台 */}
      <div className="flex-1 flex flex-row min-w-0 h-full overflow-hidden bg-canvas relative">
        <div
          id="main-chat-container"
          className={`flex-1 flex flex-col min-w-[400px] h-full overflow-hidden bg-canvas ${
            isMaximized ? "hidden" : ""
          }`}
        >
          {/* 顶部标题栏：Precision Graphite 1px hairline */}
          {showHeader && (
            <header className="relative z-10 h-11 px-4 flex items-center justify-between gap-3 shrink-0 bg-canvas border-b border-hairline transition-all duration-300 ease-out app-drag">
              {/* 左侧会话面包屑 */}
              <div
                className={`flex-1 flex items-center gap-2 min-w-0 transition-[margin] duration-300 ease-out pointer-events-none select-none ${
                  !isLeftSidebarOpen
                    ? isDesktopMac
                      ? "ml-[136px]"
                      : "ml-[60px]"
                    : "ml-0"
                }`}
              >
                {boundProject ? (
                  <div
                    className="flex items-center gap-1.5 text-xs font-medium text-fg-primary min-w-0 max-w-lg"
                    title={
                      boundProject.folder_path
                        ? `${boundProject.name} (${boundProject.folder_path})`
                        : boundProject.name
                    }
                  >
                    <Folder className="w-3.5 h-3.5 text-fg-muted shrink-0" />
                    <span className="text-fg-secondary truncate max-w-[140px] shrink-0">
                      {boundProject.name}
                    </span>
                    <span className="text-fg-muted shrink-0">/</span>
                    <span className="truncate min-w-0">
                      {activeSession ? activeSession.title : "新对话"}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-xs font-medium text-fg-primary min-w-0 max-w-md">
                    <MessageSquare className="w-3.5 h-3.5 text-fg-muted shrink-0" />
                    <span className="truncate min-w-0">
                      {activeSession ? activeSession.title : "新对话"}
                    </span>
                  </div>
                )}
              </div>

              {/* 右侧：工作台快捷态势胶囊组（未展开工作台时展示待审变更数、活跃子代理数、终端运行指示） */}
              {!isRightSidebarOpen && (
                <div
                  data-testid="workbench-status-capsules"
                  className="flex items-center gap-1.5 shrink-0 app-no-drag"
                >
                  {pendingChangesCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        useWorkbenchStore
                          .getState()
                          .openChangesTab(
                            undefined,
                            true,
                            currentSessionId || undefined
                          );
                        openRightSidebar();
                      }}
                      className="h-7 px-2 rounded-ctrl bg-surface border border-hairline hover:bg-hover hover:border-strong text-2xs font-mono tabular-nums text-fg-secondary hover:text-fg-primary inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                      title={`查看 ${pendingChangesCount} 项待审变更`}
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-status-warning shrink-0" />
                      <GitCompareArrows className="w-3 h-3 text-fg-muted" />
                      <span>待审 {pendingChangesCount}</span>
                    </button>
                  )}

                  {activeSubagentsCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        useWorkbenchStore
                          .getState()
                          .openSubagentPanel(
                            currentSessionId || undefined,
                            true
                          );
                        openRightSidebar();
                      }}
                      className="h-7 px-2 rounded-ctrl bg-surface border border-hairline hover:bg-hover hover:border-strong text-2xs font-mono tabular-nums text-fg-secondary hover:text-fg-primary inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                      title={`查看 ${activeSubagentsCount} 个活跃子代理`}
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse shrink-0" />
                      <Bot className="w-3 h-3 text-fg-muted" />
                      <span>代理 {activeSubagentsCount}</span>
                    </button>
                  )}

                  {showTerminalCapsule && (
                    <button
                      type="button"
                      onClick={() => {
                        useWorkbenchStore
                          .getState()
                          .openTerminalTab(currentSessionId || undefined);
                        openRightSidebar();
                      }}
                      className="h-7 px-2 rounded-ctrl bg-surface border border-hairline hover:bg-hover hover:border-strong text-2xs font-mono tabular-nums text-fg-secondary hover:text-fg-primary inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                      title={
                        runningProcessCount > 0
                          ? `${runningProcessCount} 个后台进程运行中`
                          : "打开工作台终端"
                      }
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full bg-status-success shrink-0 ${
                          runningProcessCount > 0 ? "animate-pulse" : ""
                        }`}
                      />
                      <Terminal className="w-3 h-3 text-fg-muted" />
                      <span>
                        {runningProcessCount > 0
                          ? `终端 ${runningProcessCount}`
                          : "终端"}
                      </span>
                    </button>
                  )}

                  <Tooltip content="展开工作台" align="end">
                    <IconButton
                      size="sm"
                      onClick={toggleRightSidebar}
                      aria-label="展开工作台"
                    >
                      <PanelRight className="w-3.5 h-3.5" />
                    </IconButton>
                  </Tooltip>
                </div>
              )}
            </header>
          )}

          {/* 主内容舞台 */}
          <main className="flex-1 overflow-hidden relative select-text flex flex-col min-h-0 min-w-0 bg-canvas">
            {children}
          </main>
        </div>

        {/* 2.2 右侧一体化工作台 */}
        <RightSidebar />
      </div>

      {/* /marketplace 等无聊天顶栏页面，右侧栏收起时保留轻量展开按钮 */}
      {pathname.startsWith("/marketplace") && !isRightSidebarOpen && (
        <div className="fixed top-2 right-2.5 z-40 app-no-drag">
          <IconButton
            size="sm"
            onClick={toggleRightSidebar}
            aria-label="展开工作台"
            title="展开工作台"
          >
            <PanelRight className="w-4 h-4" />
          </IconButton>
        </div>
      )}
    </div>
  );
}
