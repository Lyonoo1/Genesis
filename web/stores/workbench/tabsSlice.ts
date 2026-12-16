import { useUIStore } from "../useUIStore";
import { deleteTerminalSession } from "@/lib/api/terminal";
import {
  DEFAULT_INITIAL_SESSION,
  createDefaultSessionWorkbench,
  extractSubagentsFromMessages,
} from "./helpers";
import type {
  BrowserTabConfig,
  MutateSessionFn,
  NewTabConfig,
  SessionWorkbenchData,
  SubagentInstance,
  SubagentPanelTabConfig,
  TerminalTabConfig,
  WorkbenchGetState,
  WorkbenchSetState,
  WorkbenchTab,
  WorkbenchTabsSlice,
} from "./types";

const initialDefaultData = createDefaultSessionWorkbench(DEFAULT_INITIAL_SESSION);

export function createTabsSlice(
  set: WorkbenchSetState,
  get: WorkbenchGetState,
  mutateSession: MutateSessionFn
): WorkbenchTabsSlice {
  return {
    activeSessionId: DEFAULT_INITIAL_SESSION,
    workbenchBySession: {
      [DEFAULT_INITIAL_SESSION]: initialDefaultData,
    },

    activeSection: initialDefaultData.activeSection,
    selectedFilePath: initialDefaultData.selectedFilePath,
    previewUrl: initialDefaultData.previewUrl,
    reloadTrigger: 0,
    allDiffFiles: initialDefaultData.allDiffFiles,
    activePlanState: null,
    terminalPtyBufferBySession: {},
    tabs: initialDefaultData.tabs,
    activeTabId: initialDefaultData.activeTabId,
    isFileTreeVisible: true,
    isFullscreen: false,
    isMaximized: false,
    savedWidthBeforeMaximize: 260,

    resetWorkbenchStore: () => {
      const freshDefault = createDefaultSessionWorkbench(DEFAULT_INITIAL_SESSION);
      set({
        activeSessionId: DEFAULT_INITIAL_SESSION,
        workbenchBySession: {
          [DEFAULT_INITIAL_SESSION]: freshDefault,
        },
        activeSection: freshDefault.activeSection,
        selectedFilePath: freshDefault.selectedFilePath,
        previewUrl: freshDefault.previewUrl,
        reloadTrigger: 0,
        allDiffFiles: freshDefault.allDiffFiles,
        activePlanState: null,
        terminalPtyBufferBySession: {},
        tabs: freshDefault.tabs,
        activeTabId: freshDefault.activeTabId,
        isFileTreeVisible: true,
        isFullscreen: false,
        isMaximized: false,
        savedWidthBeforeMaximize: 260,
      });
      if (typeof window !== "undefined") {
        try {
          localStorage.removeItem("genesis-workbench-tabs-state");
        } catch {}
      }
    },

    switchSessionWorkbench: (sessionId: string | null) => {
      const targetId = sessionId || DEFAULT_INITIAL_SESSION;
      const { activeSessionId, workbenchBySession } = get();
      if (activeSessionId === targetId && workbenchBySession[targetId]) {
        return;
      }
      let existing =
        workbenchBySession[targetId] || createDefaultSessionWorkbench(targetId);
      if (existing.tabs.length === 1 && existing.tabs[0].kind === "new-tab") {
        const fileTabId = `tab-file-${Date.now()}`;
        existing = {
          ...existing,
          tabs: [
            {
              id: fileTabId,
              kind: "file-explorer",
              title: "文件",
              selectedFilePath: null,
              artifactId: null,
              closable: true,
            },
          ],
          activeTabId: fileTabId,
          activeSection: "files",
        };
      }
      set((state) => ({
        activeSessionId: targetId,
        workbenchBySession: {
          ...state.workbenchBySession,
          [targetId]: existing,
        },
        tabs: existing.tabs,
        activeTabId: existing.activeTabId,
        activeSection: existing.activeSection,
        selectedFilePath: existing.selectedFilePath,
        previewUrl: existing.previewUrl,
        allDiffFiles: existing.allDiffFiles,
        activePlanState: existing.activePlanState || null,
      }));
    },

    deleteSessionWorkbench: (sessionId: string) => {
      set((state) => {
        const nextMap = { ...state.workbenchBySession };
        delete nextMap[sessionId];
        return { workbenchBySession: nextMap };
      });
    },

    migrateDraftWorkbench: (newSessionId: string) => {
      if (!newSessionId || newSessionId === DEFAULT_INITIAL_SESSION) return;
      set((state) => {
        const draftData = state.workbenchBySession[DEFAULT_INITIAL_SESSION];
        if (draftData) {
          const baseData = state.workbenchBySession[newSessionId] || draftData;
          const sharedPtyId = newSessionId.startsWith("pty_")
            ? newSessionId
            : `pty_${newSessionId}`;
          const migratedTabs = baseData.tabs.map((t) => {
            if (
              t.kind === "terminal" &&
              (!t.sessionId ||
                t.sessionId === "pty_default" ||
                t.sessionId === "pty_draft")
            ) {
              return { ...t, sessionId: sharedPtyId, title: "共管终端" };
            }
            return t;
          });
          const targetData: SessionWorkbenchData = {
            ...baseData,
            tabs: migratedTabs,
          };
          const nextMap = {
            ...state.workbenchBySession,
            [newSessionId]: targetData,
          };
          delete nextMap[DEFAULT_INITIAL_SESSION];
          return {
            activeSessionId: newSessionId,
            workbenchBySession: nextMap,
            tabs: targetData.tabs,
            activeTabId: targetData.activeTabId,
            activeSection: targetData.activeSection,
            selectedFilePath: targetData.selectedFilePath,
            previewUrl: targetData.previewUrl,
            allDiffFiles: targetData.allDiffFiles,
            activePlanState: targetData.activePlanState || null,
          };
        }
        return {};
      });
    },

    setActiveSection: (activeSection) => {
      mutateSession(() => ({ activeSection }));
    },

    setActiveTabId: (id, targetSessionId) => {
      if (targetSessionId && get().activeSessionId !== targetSessionId) {
        get().switchSessionWorkbench(targetSessionId);
      }
      mutateSession((data) => {
        const target = data.tabs.find((t) => t.id === id);
        let section = data.activeSection;
        if (target) {
          if (target.kind === "file-explorer") section = "files";
          else if (target.kind === "browser") section = "browser";
          else if (target.kind === "terminal") section = "terminal";
          else if (target.kind === "changes") section = "changes";
        }
        return { activeTabId: id, activeSection: section };
      }, targetSessionId);
    },

    toggleFileTree: () =>
      set((s) => ({ isFileTreeVisible: !s.isFileTreeVisible })),
    toggleFullscreen: () => set((s) => ({ isFullscreen: !s.isFullscreen })),
    toggleMaximize: () => set((s) => ({ isMaximized: !s.isMaximized })),
    setIsMaximized: (val) => set({ isMaximized: val }),
    setSavedWidthBeforeMaximize: (w) => set({ savedWidthBeforeMaximize: w }),

    reorderTabs: (sourceIndex, targetIndex) => {
      if (sourceIndex === targetIndex || sourceIndex < 0 || targetIndex < 0) {
        return;
      }
      mutateSession((data) => {
        const newTabs = [...data.tabs];
        const [moved] = newTabs.splice(sourceIndex, 1);
        newTabs.splice(targetIndex, 0, moved);
        return { tabs: newTabs };
      });
    },

    openTab: (tab) => {
      mutateSession((data) => {
        const existing = data.tabs.find((t) => t.id === tab.id);
        if (existing) {
          return { activeTabId: tab.id };
        }
        return {
          tabs: [...data.tabs, tab],
          activeTabId: tab.id,
        };
      });
    },

    closeTab: (id) => {
      const { tabs } = get();
      const targetTab = tabs.find((t) => t.id === id);

      if (
        targetTab &&
        targetTab.kind === "terminal" &&
        targetTab.sessionId &&
        !targetTab.sessionId.startsWith("pty_")
      ) {
        deleteTerminalSession(targetTab.sessionId).catch((err) => {
          console.warn("[closeTab] 终止终端进程失败或已关闭:", err);
        });
      }

      mutateSession((data) => {
        const targetIndex = data.tabs.findIndex((t) => t.id === id);
        const closingTab = data.tabs[targetIndex];
        const newTabs = data.tabs.filter((t) => t.id !== id);

        const extraUpdates: Partial<SessionWorkbenchData> = {};
        if (closingTab && closingTab.kind === "subagent-panel") {
          const panel = closingTab as SubagentPanelTabConfig;
          if (panel.agents && panel.agents.length > 0) {
            extraUpdates.cachedSubagents = panel.agents;
          }
        }

        if (newTabs.length === 0) {
          const fallbackTab: NewTabConfig = {
            id: `tab-new-${Date.now()}`,
            kind: "new-tab",
            title: "新标签页",
            closable: true,
          };
          return {
            ...extraUpdates,
            tabs: [fallbackTab],
            activeTabId: fallbackTab.id,
            selectedFilePath: null,
          };
        }

        let nextActiveId = data.activeTabId;
        if (data.activeTabId === id) {
          const nextIndex = Math.max(0, targetIndex - 1);
          nextActiveId = newTabs[nextIndex]?.id || newTabs[0]?.id || "";
        }

        return {
          ...extraUpdates,
          tabs: newTabs,
          activeTabId: nextActiveId,
        };
      });
    },

    updateTab: (id, updates) => {
      mutateSession((data) => ({
        tabs: data.tabs.map((tab) =>
          tab.id === id ? ({ ...tab, ...updates } as WorkbenchTab) : tab
        ),
      }));
    },

    openNewTab: () => {
      const newId = `tab-new-${Date.now()}`;
      const newTab: NewTabConfig = {
        id: newId,
        kind: "new-tab",
        title: "新标签页",
        closable: true,
      };
      get().openTab(newTab);
    },

    switchNewTabToTool: (
      tabId: string,
      tool: "file-explorer" | "terminal" | "browser" | "subagent-panel"
    ) => {
      mutateSession((data) => {
        if (tool === "file-explorer") {
          return {
            activeSection: "files",
            tabs: data.tabs.map((t) =>
              t.id === tabId
                ? {
                    id: tabId,
                    kind: "file-explorer" as const,
                    title: "文件",
                    selectedFilePath: null,
                    artifactId: null,
                    closable: true,
                  }
                : t
            ),
          };
        } else if (tool === "terminal") {
          const sid = get().activeSessionId || DEFAULT_INITIAL_SESSION;
          const sharedPtyId =
            sid && sid !== DEFAULT_INITIAL_SESSION
              ? sid.startsWith("pty_")
                ? sid
                : `pty_${sid}`
              : "pty_default";
          const alreadyHasShared = data.tabs.some(
            (t) => t.kind === "terminal" && t.sessionId === sharedPtyId
          );
          const nextTerminalSid = alreadyHasShared
            ? `term-${Date.now()}`
            : sharedPtyId;
          return {
            activeSection: "terminal",
            tabs: data.tabs.map((t) =>
              t.id === tabId
                ? {
                    id: tabId,
                    kind: "terminal" as const,
                    title: alreadyHasShared ? "终端" : "共管终端",
                    sessionId: nextTerminalSid,
                    closable: true,
                  }
                : t
            ),
          };
        } else if (tool === "browser") {
          return {
            activeSection: "browser",
            tabs: data.tabs.map((t) =>
              t.id === tabId
                ? {
                    id: tabId,
                    kind: "browser" as const,
                    title: "浏览器",
                    url: "genesis://newtab",
                    closable: true,
                  }
                : t
            ),
          };
        } else if (tool === "subagent-panel") {
          const sid = get().activeSessionId || DEFAULT_INITIAL_SESSION;
          let restoredAgents: SubagentInstance[] = data.cachedSubagents || [];
          if (restoredAgents.length === 0) {
            restoredAgents = extractSubagentsFromMessages(sid);
          }
          return {
            tabs: data.tabs.map((t) =>
              t.id === tabId
                ? {
                    id: tabId,
                    kind: "subagent-panel" as const,
                    title: "协作代理",
                    agents: restoredAgents,
                    activeAgentId: restoredAgents[0]?.id || null,
                    closable: true,
                  }
                : t
            ),
            activeTabId: tabId,
            cachedSubagents:
              restoredAgents.length > 0 ? restoredAgents : data.cachedSubagents,
          };
        }
        return {};
      });
    },

    setPreviewUrl: (
      url: string,
      autoSwitchTab: boolean = true,
      targetSessionId?: string
    ) => {
      let targetTabId: string | null = null;
      let tabTitle = "浏览器";
      if (url && url !== "genesis://newtab") {
        try {
          const u = new URL(url);
          tabTitle = u.port ? `:${u.port}` : u.hostname || "预览";
        } catch {
          tabTitle = "预览";
        }
      }

      mutateSession((data) => {
        const exactTab = data.tabs.find(
          (t) => t.kind === "browser" && t.url === url
        );
        const activeTab = data.tabs.find((t) => t.id === data.activeTabId);
        const canReplaceActiveTab =
          activeTab &&
          (activeTab.kind === "new-tab" ||
            (activeTab.kind === "browser" &&
              (!activeTab.url || activeTab.url === "genesis://newtab")));
        const anyBrowserTab = data.tabs.find((t) => t.kind === "browser");

        if (exactTab) {
          targetTabId = exactTab.id;
          return { previewUrl: url };
        } else if (canReplaceActiveTab && activeTab) {
          targetTabId = activeTab.id;
          return {
            previewUrl: url,
            tabs: data.tabs.map((t) =>
              t.id === activeTab.id
                ? { ...t, kind: "browser" as const, title: tabTitle, url }
                : t
            ),
          };
        } else if (anyBrowserTab) {
          targetTabId = anyBrowserTab.id;
          return {
            previewUrl: url,
            tabs: data.tabs.map((t) =>
              t.id === anyBrowserTab.id ? { ...t, url, title: tabTitle } : t
            ),
          };
        } else {
          const newTabId = `tab-browser-${Date.now()}`;
          targetTabId = newTabId;
          const newTab: BrowserTabConfig = {
            id: newTabId,
            kind: "browser",
            title: tabTitle,
            url,
            closable: true,
          };
          return {
            previewUrl: url,
            tabs: [...data.tabs, newTab],
          };
        }
      }, targetSessionId);

      if (autoSwitchTab && targetTabId) {
        const isCurrentSession =
          !targetSessionId ||
          targetSessionId ===
            (get().activeSessionId || DEFAULT_INITIAL_SESSION);
        if (isCurrentSession) {
          mutateSession(() => ({
            activeSection: "browser",
            activeTabId: targetTabId!,
          }));
          useUIStore.getState().openRightSidebar("preview");
        }
      }
    },

    triggerPreviewReload: () => {
      set((state) => ({ reloadTrigger: state.reloadTrigger + 1 }));
    },

    openNewBrowserTab: (url = "genesis://newtab", title = "浏览器") => {
      const newTabId = `tab-browser-${Date.now()}`;
      const newTab: BrowserTabConfig = {
        id: newTabId,
        kind: "browser",
        title,
        url,
        closable: true,
      };
      mutateSession(() => ({
        activeSection: "browser",
        previewUrl: url,
      }));
      get().openTab(newTab);
    },

    openTerminalTab: (sessionId, title) => {
      const activeSid = get().activeSessionId || DEFAULT_INITIAL_SESSION;
      const defaultSharedPty =
        activeSid && activeSid !== DEFAULT_INITIAL_SESSION
          ? activeSid.startsWith("pty_")
            ? activeSid
            : `pty_${activeSid}`
          : "pty_default";
      const existingSharedTab = !sessionId
        ? get().tabs.find(
            (t) => t.kind === "terminal" && t.sessionId === defaultSharedPty
          )
        : undefined;
      const finalSessionId =
        sessionId ||
        (existingSharedTab ? `term-${Date.now()}` : defaultSharedPty);
      const finalTitle =
        title || (finalSessionId === defaultSharedPty ? "共管终端" : "终端");
      const newTab: TerminalTabConfig = {
        id: `tab-term-${Date.now()}`,
        kind: "terminal",
        title: finalTitle,
        sessionId: finalSessionId,
        closable: true,
      };
      mutateSession(() => ({ activeSection: "terminal" }));
      get().openTab(newTab);
    },

    setActivePlanState: (planState, targetSessionId) => {
      mutateSession(
        () => ({
          activePlanState: planState,
        }),
        targetSessionId
      );
    },

    appendPtyBuffer: (ptySessionId, chunk) => {
      set((state) => {
        const current = state.terminalPtyBufferBySession[ptySessionId] || [];
        return {
          terminalPtyBufferBySession: {
            ...state.terminalPtyBufferBySession,
            [ptySessionId]: [...current.slice(-500), chunk],
          },
        };
      });
    },
  };
}
