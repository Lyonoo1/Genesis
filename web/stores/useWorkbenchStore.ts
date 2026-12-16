import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createTabsSlice } from "./workbench/tabsSlice";
import { createFileExplorerSlice } from "./workbench/fileExplorerSlice";
import { createPatchSlice } from "./workbench/patchSlice";
import { createSubagentSlice } from "./workbench/subagentSlice";
import {
  DEFAULT_INITIAL_SESSION,
  createDefaultSessionWorkbench,
  inferAgentDisplayName,
  sanitizeWorkbenchForPersist,
} from "./workbench/helpers";
import type {
  MutateSessionFn,
  SessionWorkbenchData,
  SubagentInstance,
  SubagentMode,
  SubagentPanelTabConfig,
  SubagentStatus,
  SubagentStep,
  WorkbenchState,
  WorkbenchTab,
} from "./workbench/types";

// 100% 保持原对外导出类型与辅助函数兼容
export type {
  WorkbenchTabKind,
  NewTabConfig,
  FileExplorerTabConfig,
  DiffFileItem,
  PlanStateData,
  SubagentMode,
  SubagentStatus,
  LockWaitingEntry,
  WorkspaceLockSnapshot,
  BatchedSubagentUpdate,
  ChangesTabConfig,
  TerminalTabConfig,
  BrowserTabConfig,
  SubagentStep,
  SubagentInstance,
  SubagentPanelTabConfig,
  WorkbenchTab,
  SessionWorkbenchData,
  WorkbenchState,
} from "./workbench/types";

export {
  inferAgentDisplayName,
  createDefaultSessionWorkbench,
  extractSubagentsFromMessages,
  sanitizeWorkbenchForPersist,
} from "./workbench/helpers";

const WORKBENCH_OWNER_KEY = "genesis-workbench-owner-uid";

function getCurrentAuthUserId(): string | null {
  if (typeof window === "undefined") return null;
  const token = localStorage.getItem("genesis_auth_token");
  if (!token) return null;
  try {
    const parts = token.split(".");
    if (parts.length === 3) {
      const payload = JSON.parse(
        atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))
      );
      return typeof payload?.sub === "string" && payload.sub ? payload.sub : null;
    }
  } catch {}
  return null;
}

export const useWorkbenchStore = create<WorkbenchState>()(
  persist(
    (set, get) => {
      // 共享会话更新原语：更新指定 session 工作台，并在命中当前活跃 session 时同步顶层兼容字段
      const mutateSession: MutateSessionFn = (updater, explicitSid) => {
        set((state) => {
          const sid =
            explicitSid || state.activeSessionId || DEFAULT_INITIAL_SESSION;
          const current =
            state.workbenchBySession[sid] || createDefaultSessionWorkbench(sid);
          const partial = updater(current);
          const updated: SessionWorkbenchData = { ...current, ...partial };
          const nextMap = {
            ...state.workbenchBySession,
            [sid]: updated,
          };
          if (sid === (state.activeSessionId || DEFAULT_INITIAL_SESSION)) {
            return {
              workbenchBySession: nextMap,
              tabs: updated.tabs,
              activeTabId: updated.activeTabId,
              activeSection: updated.activeSection,
              selectedFilePath: updated.selectedFilePath,
              previewUrl: updated.previewUrl,
              allDiffFiles: updated.allDiffFiles,
              activePlanState: updated.activePlanState || null,
            };
          }
          return {
            workbenchBySession: nextMap,
          };
        });
      };

      return {
        ...createTabsSlice(set, get, mutateSession),
        ...createFileExplorerSlice(get, mutateSession),
        ...createPatchSlice(get, mutateSession),
        ...createSubagentSlice(get, mutateSession),
      };
    },
    {
      name: "genesis-workbench-tabs-state",
      partialize: (state) => {
        if (typeof window !== "undefined") {
          try {
            const uid = getCurrentAuthUserId();
            if (uid) {
              localStorage.setItem(WORKBENCH_OWNER_KEY, uid);
            }
          } catch {}
        }
        return sanitizeWorkbenchForPersist(state);
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;

        // 账号隔离防线：若当前登录用户与持久化工作台归属用户不一致，立即丢弃残留工作台状态
        if (typeof window !== "undefined") {
          try {
            const currentUid = getCurrentAuthUserId();
            const storedOwnerUid = localStorage.getItem(WORKBENCH_OWNER_KEY);
            if (currentUid && storedOwnerUid && currentUid !== storedOwnerUid) {
              localStorage.setItem(WORKBENCH_OWNER_KEY, currentUid);
              useWorkbenchStore.getState().resetWorkbenchStore();
              return;
            }
            if (currentUid && !storedOwnerUid) {
              localStorage.setItem(WORKBENCH_OWNER_KEY, currentUid);
            }
          } catch {}
        }

        const targetId = state.activeSessionId || DEFAULT_INITIAL_SESSION;
        let map = state.workbenchBySession || {};

        // 1. 兼容历史数据迁移 (若旧版 localStorage 只有顶层的 tabs)
        if (
          !state.workbenchBySession ||
          Object.keys(state.workbenchBySession).length === 0
        ) {
          const oldTabs = state.tabs;
          if (Array.isArray(oldTabs) && oldTabs.length > 0) {
            const migrated: SessionWorkbenchData = {
              tabs: oldTabs.map((t) => ({ ...t, closable: true })),
              activeTabId: state.activeTabId || oldTabs[0].id,
              activeSection: state.activeSection || "files",
              selectedFilePath: state.selectedFilePath || null,
              previewUrl: state.previewUrl || "genesis://newtab",
              allDiffFiles: state.allDiffFiles || [],
            };
            map = { [targetId]: migrated };
          }
        }

        // 2. 迁移旧版 kind: "subagent" 的 tab 数据为统一的 "subagent-panel"
        interface LegacySubagentTab {
          id: string;
          kind: "subagent";
          agentType?: SubagentMode;
          taskPrompt?: string;
          status?: SubagentStatus;
          steps?: SubagentStep[];
          summary?: string;
        }
        const isLegacySubagentTab = (
          tab: WorkbenchTab | LegacySubagentTab
        ): tab is LegacySubagentTab => tab.kind === "subagent";

        Object.keys(map).forEach((sid) => {
          const sessionData = map[sid];
          if (sessionData?.tabs) {
            const rawTabs = sessionData.tabs as Array<
              WorkbenchTab | LegacySubagentTab
            >;
            const oldSubagentTabs = rawTabs.filter(isLegacySubagentTab);
            if (oldSubagentTabs.length > 0) {
              const migratedAgents: SubagentInstance[] = oldSubagentTabs.map(
                (t) => ({
                  id: t.id,
                  agentType: t.agentType || "explore",
                  displayName: inferAgentDisplayName(
                    t.agentType || "explore",
                    t.taskPrompt || ""
                  ),
                  taskPrompt: t.taskPrompt || "",
                  status: t.status || "completed",
                  steps: t.steps || [],
                  summary: t.summary,
                  createdAt: new Date().toISOString(),
                })
              );

              const existingPanelIndex = rawTabs.findIndex(
                (t) => t.kind === "subagent-panel"
              );
              if (existingPanelIndex >= 0) {
                const existingPanel = rawTabs[
                  existingPanelIndex
                ] as SubagentPanelTabConfig;
                const existingAgentIds = new Set(
                  existingPanel.agents.map((a) => a.id)
                );
                const mergedAgents = [
                  ...existingPanel.agents,
                  ...migratedAgents.filter((a) => !existingAgentIds.has(a.id)),
                ];
                rawTabs[existingPanelIndex] = {
                  ...existingPanel,
                  agents: mergedAgents,
                };
                sessionData.tabs = rawTabs.filter(
                  (t): t is WorkbenchTab => !isLegacySubagentTab(t)
                );
              } else {
                const panelTab: SubagentPanelTabConfig = {
                  id: `tab-subagent-panel-${Date.now()}`,
                  kind: "subagent-panel",
                  title: "协作代理",
                  agents: migratedAgents,
                  activeAgentId:
                    migratedAgents[migratedAgents.length - 1]?.id || null,
                  closable: true,
                };
                sessionData.tabs = [
                  ...rawTabs.filter(
                    (t): t is WorkbenchTab => !isLegacySubagentTab(t)
                  ),
                  panelTab,
                ];
              }
            }
          }
        });

        // 3. 保证每个 session 的 tabs 都有至少一个标签页，且 closable: true
        Object.keys(map).forEach((sid) => {
          if (!map[sid].tabs || map[sid].tabs.length === 0) {
            map[sid] = createDefaultSessionWorkbench(sid);
          } else {
            map[sid].tabs = map[sid].tabs.map((t) => ({
              ...t,
              closable: true,
            }));
          }
        });

        if (!map[targetId]) {
          map[targetId] = createDefaultSessionWorkbench(targetId);
        }

        const current = map[targetId];
        useWorkbenchStore.setState({
          activeSessionId: targetId,
          workbenchBySession: map,
          tabs: current.tabs,
          activeTabId: current.activeTabId,
          activeSection: current.activeSection,
          selectedFilePath: current.selectedFilePath,
          previewUrl: current.previewUrl,
          allDiffFiles: current.allDiffFiles,
          activePlanState: current.activePlanState || null,
        });
      },
    }
  )
);
