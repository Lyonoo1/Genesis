import { useUIStore } from "../useUIStore";
import {
  DEFAULT_INITIAL_SESSION,
  createDefaultSessionWorkbench,
  extractSubagentsFromMessages,
  inferAgentDisplayName,
} from "./helpers";
import type {
  MutateSessionFn,
  SubagentInstance,
  SubagentMode,
  SubagentPanelTabConfig,
  SubagentStatus,
  SubagentStep,
  WorkbenchGetState,
  WorkbenchSubagentSlice,
} from "./types";

function mergeSpawnStatus(
  existingStatus: SubagentStatus | undefined,
  incomingStatus: SubagentStatus | undefined
): SubagentStatus {
  if (!incomingStatus) return existingStatus || "running";
  if (!existingStatus) return incomingStatus;
  // 严禁 spawn_agent 初始返回状态（running / waiting_lock）倒退覆盖已进入终态或已取得锁的子代理状态
  const terminal: ReadonlySet<SubagentStatus> = new Set<SubagentStatus>([
    "completed",
    "failed",
    "terminated",
  ]);
  if (terminal.has(existingStatus) && !terminal.has(incomingStatus)) {
    return existingStatus;
  }
  if (
    incomingStatus === "waiting_lock" &&
    (existingStatus === "running" || existingStatus === "awaiting_approval")
  ) {
    return existingStatus;
  }
  return incomingStatus;
}

export function createSubagentSlice(
  get: WorkbenchGetState,
  mutateSession: MutateSessionFn
): WorkbenchSubagentSlice {
  return {
    openSubagentPanel: (sessionId, autoFocus = true) => {
      if (sessionId && get().activeSessionId !== sessionId) {
        get().switchSessionWorkbench(sessionId);
      }
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      const currentData =
        get().workbenchBySession[sid] || createDefaultSessionWorkbench(sid);
      const existingPanel = currentData.tabs.find(
        (t) => t.kind === "subagent-panel"
      ) as SubagentPanelTabConfig | undefined;

      if (existingPanel) {
        if (autoFocus && currentData.activeTabId !== existingPanel.id) {
          mutateSession(
            () => ({
              activeTabId: existingPanel.id,
            }),
            sid
          );
        }
        if (autoFocus) {
          useUIStore.getState().openRightSidebar();
        }
        return existingPanel.id;
      }

      let restoredAgents: SubagentInstance[] = currentData.cachedSubagents || [];
      if (restoredAgents.length === 0) {
        restoredAgents = extractSubagentsFromMessages(sid);
      }

      const panelTabId = `tab-subagent-panel-${Date.now()}`;
      const newPanelTab: SubagentPanelTabConfig = {
        id: panelTabId,
        kind: "subagent-panel",
        title: "协作代理",
        agents: restoredAgents,
        activeAgentId: restoredAgents[0]?.id || null,
        closable: true,
      };

      mutateSession((data) => {
        const hasOnlyDefaultNewTab =
          data.tabs.length === 0 ||
          (data.tabs.length === 1 && data.tabs[0].kind === "new-tab");
        const newTabs = hasOnlyDefaultNewTab
          ? [newPanelTab]
          : [...data.tabs, newPanelTab];
        return {
          tabs: newTabs,
          activeTabId: autoFocus ? panelTabId : data.activeTabId || panelTabId,
          cachedSubagents:
            restoredAgents.length > 0 ? restoredAgents : data.cachedSubagents,
        };
      }, sid);

      if (autoFocus) {
        useUIStore.getState().openRightSidebar();
      }
      return panelTabId;
    },

    addAgentInstance: (agentId, agentType, taskPrompt, sessionId, meta) => {
      get().openSubagentPanel(sessionId, false);
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      const currentData =
        get().workbenchBySession[sid] || createDefaultSessionWorkbench(sid);
      const panelTab = currentData.tabs.find(
        (t) => t.kind === "subagent-panel"
      ) as SubagentPanelTabConfig | undefined;
      const existingAgents =
        panelTab?.agents || currentData.cachedSubagents || [];
      const displayName = inferAgentDisplayName(
        agentType,
        taskPrompt,
        existingAgents,
        agentId
      );

      mutateSession((data) => {
        let nextAgents: SubagentInstance[] = [];
        const nextTabs = data.tabs.map((t) => {
          if (t.kind === "subagent-panel") {
            const panel = t as SubagentPanelTabConfig;
            const existingAgentIndex = panel.agents.findIndex(
              (a) =>
                a.id === agentId ||
                (meta?.parentCallId && a.parentCallId === meta.parentCallId)
            );
            if (existingAgentIndex >= 0) {
              nextAgents = panel.agents.map((a, idx) =>
                idx === existingAgentIndex
                  ? {
                      ...a,
                      id: agentId,
                      parentCallId: meta?.parentCallId || a.parentCallId,
                      agentType,
                      writeScope: meta?.writeScope || a.writeScope,
                      maxSteps: meta?.maxSteps || a.maxSteps,
                      taskPrompt: taskPrompt || a.taskPrompt,
                      displayName: displayName || a.displayName,
                    }
                  : a
              );
            } else {
              const nowMs = Date.now();
              const newAgent: SubagentInstance = {
                id: agentId,
                parentCallId: meta?.parentCallId,
                agentType,
                writeScope: meta?.writeScope,
                maxSteps: meta?.maxSteps,
                displayName,
                taskPrompt,
                status: "running",
                steps: [],
                createdAt: new Date(nowMs).toISOString(),
                startedAtMs: nowMs,
              };
              nextAgents = [...panel.agents, newAgent];
            }
            return {
              ...panel,
              agents: nextAgents,
              activeAgentId: agentId,
            };
          }
          return t;
        });

        return {
          tabs: nextTabs,
          cachedSubagents:
            nextAgents.length > 0 ? nextAgents : data.cachedSubagents,
        };
      }, sid);
    },

    bindSubagentId: (parentCallId, realAgentId, meta, sessionId) => {
      if (!realAgentId) return;
      get().openSubagentPanel(sessionId, false);
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      mutateSession((data) => {
        let updatedList: SubagentInstance[] = [];
        const nextTabs = data.tabs.map((t) => {
          if (t.kind === "subagent-panel") {
            const panel = t as SubagentPanelTabConfig;
            const realIdx = panel.agents.findIndex((a) => a.id === realAgentId);
            const placeholderIdx = panel.agents.findIndex(
              (a) =>
                a.id !== realAgentId &&
                (a.parentCallId === parentCallId || a.id === parentCallId)
            );

            let nextAgents = [...panel.agents];
            if (realIdx >= 0 && placeholderIdx >= 0) {
              const real = nextAgents[realIdx];
              const ph = nextAgents[placeholderIdx];
              const mergedStatus = mergeSpawnStatus(real.status, meta?.status);
              nextAgents[realIdx] = {
                ...ph,
                ...real,
                id: realAgentId,
                parentCallId:
                  parentCallId || real.parentCallId || ph.parentCallId,
                agentType: meta?.agentType || real.agentType || ph.agentType,
                displayName:
                  real.displayName || meta?.displayName || ph.displayName,
                writeScope:
                  meta?.writeScope && meta.writeScope.length > 0
                    ? meta.writeScope
                    : real.writeScope || ph.writeScope,
                waitingOnAgentId:
                  mergedStatus === "waiting_lock"
                    ? real.waitingOnAgentId ?? meta?.waitingOnAgentId ?? null
                    : real.waitingOnAgentId ?? null,
                waitingScope:
                  mergedStatus === "waiting_lock"
                    ? real.waitingScope ?? meta?.waitingScope ?? null
                    : real.waitingScope ?? null,
                taskPrompt:
                  meta?.taskPrompt || real.taskPrompt || ph.taskPrompt,
                status: mergedStatus,
                steps: real.steps.length > 0 ? real.steps : ph.steps,
                thinkingContent: real.thinkingContent || ph.thinkingContent,
              };
              nextAgents = nextAgents.filter((_, i) => i !== placeholderIdx);
            } else if (placeholderIdx >= 0) {
              const ph = nextAgents[placeholderIdx];
              const mergedStatus = mergeSpawnStatus(ph.status, meta?.status);
              nextAgents[placeholderIdx] = {
                ...ph,
                id: realAgentId,
                parentCallId: parentCallId || ph.parentCallId,
                agentType: meta?.agentType || ph.agentType,
                displayName: meta?.displayName || ph.displayName,
                writeScope:
                  meta?.writeScope && meta.writeScope.length > 0
                    ? meta.writeScope
                    : ph.writeScope,
                waitingOnAgentId:
                  mergedStatus === "waiting_lock"
                    ? meta?.waitingOnAgentId ?? ph.waitingOnAgentId ?? null
                    : null,
                waitingScope:
                  mergedStatus === "waiting_lock"
                    ? meta?.waitingScope ?? ph.waitingScope ?? null
                    : null,
                taskPrompt: meta?.taskPrompt || ph.taskPrompt,
                status: mergedStatus,
              };
            } else if (realIdx >= 0) {
              const real = nextAgents[realIdx];
              const mergedStatus = mergeSpawnStatus(real.status, meta?.status);
              nextAgents[realIdx] = {
                ...real,
                parentCallId: parentCallId || real.parentCallId,
                agentType: meta?.agentType || real.agentType,
                displayName: meta?.displayName || real.displayName,
                writeScope:
                  meta?.writeScope && meta.writeScope.length > 0
                    ? meta.writeScope
                    : real.writeScope,
                waitingOnAgentId:
                  mergedStatus === "waiting_lock"
                    ? real.waitingOnAgentId ?? meta?.waitingOnAgentId ?? null
                    : real.waitingOnAgentId ?? null,
                waitingScope:
                  mergedStatus === "waiting_lock"
                    ? real.waitingScope ?? meta?.waitingScope ?? null
                    : real.waitingScope ?? null,
                taskPrompt: meta?.taskPrompt || real.taskPrompt,
                status: mergedStatus,
              };
            } else {
              const nowMs = Date.now();
              const mode = meta?.agentType || "explore";
              const prompt = meta?.taskPrompt || "";
              const initStatus = meta?.status || "running";
              nextAgents.push({
                id: realAgentId,
                parentCallId,
                agentType: mode,
                writeScope: meta?.writeScope,
                waitingOnAgentId:
                  initStatus === "waiting_lock"
                    ? meta?.waitingOnAgentId ?? null
                    : null,
                waitingScope:
                  initStatus === "waiting_lock"
                    ? meta?.waitingScope ?? null
                    : null,
                displayName:
                  meta?.displayName ||
                  inferAgentDisplayName(mode, prompt, nextAgents, realAgentId),
                taskPrompt: prompt,
                status: initStatus,
                steps: [],
                createdAt: new Date(nowMs).toISOString(),
                startedAtMs: nowMs,
              });
            }

            updatedList = nextAgents;
            return {
              ...panel,
              agents: nextAgents,
              activeAgentId:
                panel.activeAgentId === parentCallId
                  ? realAgentId
                  : panel.activeAgentId || realAgentId,
            };
          }
          return t;
        });

        return {
          tabs: nextTabs,
          cachedSubagents:
            updatedList.length > 0 ? updatedList : data.cachedSubagents,
        };
      }, sid);
    },

    markSubagentStopped: (agentId, sessionId) => {
      get().updateAgentInstance(
        agentId,
        {
          status: "terminated",
          heldScopes: [],
          waitingOnAgentId: null,
          waitingScope: null,
          endedAtMs: Date.now(),
        },
        sessionId
      );
    },

    setLockSnapshot: (snapshot, sessionId) => {
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      mutateSession(
        () => ({
          lockSnapshot: snapshot,
        }),
        sid
      );
    },

    updateAgentInstance: (agentId, updates, sessionId) => {
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      mutateSession((data) => {
        let updatedList: SubagentInstance[] = [];
        const nextTabs = data.tabs.map((t) => {
          if (t.kind === "subagent-panel") {
            const panel = t as SubagentPanelTabConfig;
            const nextAgents = panel.agents.map((a) => {
              if (a.id === agentId || a.parentCallId === agentId) {
                const updated = { ...a, ...updates };
                if (updates.taskPrompt && !updates.displayName) {
                  updated.displayName = inferAgentDisplayName(
                    updated.agentType,
                    updated.taskPrompt,
                    panel.agents,
                    a.id
                  );
                }
                if (
                  updates.status === "completed" ||
                  updates.status === "failed" ||
                  updates.status === "terminated"
                ) {
                  updated.endedAtMs =
                    updates.endedAtMs || updated.endedAtMs || Date.now();
                  updated.steps = updated.steps.map((s) => ({
                    ...s,
                    status: "done" as const,
                  }));
                }
                return updated;
              }
              return a;
            });
            updatedList = nextAgents;
            return {
              ...panel,
              agents: nextAgents,
            };
          }
          return t;
        });

        return {
          tabs: nextTabs,
          cachedSubagents:
            updatedList.length > 0 ? updatedList : data.cachedSubagents,
        };
      }, sid);
    },

    addAgentStep: (agentId, step, sessionId) => {
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      mutateSession((data) => {
        let updatedList: SubagentInstance[] = [];
        const nextTabs = data.tabs.map((t) => {
          if (t.kind === "subagent-panel") {
            const panel = t as SubagentPanelTabConfig;
            const nextAgents = panel.agents.map((a) => {
              if (a.id === agentId) {
                const existingIndex = a.steps.findIndex(
                  (s) => s.index === step.index
                );
                let updatedSteps: SubagentStep[];
                if (existingIndex >= 0) {
                  updatedSteps = a.steps.map((s, idx) =>
                    idx === existingIndex ? { ...s, ...step } : s
                  );
                } else {
                  const prevFinished = a.steps.map((s) => ({
                    ...s,
                    status: "done" as const,
                  }));
                  updatedSteps = [...prevFinished, step];
                }
                return { ...a, steps: updatedSteps };
              }
              return a;
            });
            updatedList = nextAgents;
            return {
              ...panel,
              agents: nextAgents,
            };
          }
          return t;
        });

        return {
          tabs: nextTabs,
          cachedSubagents:
            updatedList.length > 0 ? updatedList : data.cachedSubagents,
        };
      }, sid);
    },

    setActiveAgent: (agentId, sessionId) => {
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      mutateSession(
        (data) => ({
          tabs: data.tabs.map((t) => {
            if (t.kind === "subagent-panel") {
              return {
                ...t,
                activeAgentId: agentId,
              };
            }
            return t;
          }),
        }),
        sid
      );
    },

    applyBatchedSubagentFrame: (sessionId, updates) => {
      if (!updates || updates.length === 0) return;
      const sid = sessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
      mutateSession((data) => {
        const currentTabs = [...(data.tabs || [])];
        let panelTab = currentTabs.find(
          (t) => t.kind === "subagent-panel"
        ) as SubagentPanelTabConfig | undefined;
        if (!panelTab) {
          const newTabId = `tab-subagent-panel-${Date.now()}`;
          panelTab = {
            id: newTabId,
            kind: "subagent-panel",
            title: "协作代理",
            agents: [],
            activeAgentId: null,
            closable: true,
          };
          currentTabs.push(panelTab);
        }

        const nextAgents = [...(panelTab.agents || [])];
        let nextLockSnapshot = data.lockSnapshot ?? null;
        for (const u of updates) {
          if (u.lockSnapshot) {
            nextLockSnapshot = u.lockSnapshot;
          }
          const idx = nextAgents.findIndex(
            (a) =>
              a.id === u.agentId ||
              (u.parentCallId && a.parentCallId === u.parentCallId) ||
              (u.parentCallId && a.id === u.parentCallId)
          );

          if (idx >= 0) {
            const target = nextAgents[idx];
            const nextId =
              u.agentId && u.agentId !== "unknown" ? u.agentId : target.id;
            const updatedThinking =
              u.thinking !== undefined
                ? u.thinking
                : u.thinkingDelta
                ? (target.thinkingContent || "") + u.thinkingDelta
                : target.thinkingContent;
            const updatedSummary =
              u.summary !== undefined
                ? u.summary
                : u.summaryDelta
                ? (target.summary || "") + u.summaryDelta
                : target.summary;

            let updatedSteps = target.steps;
            if (u.step) {
              const s = u.step;
              const existingStepIdx = target.steps.findIndex(
                (item) =>
                  (s.toolCallId && item.toolCallId === s.toolCallId) ||
                  (!s.toolCallId &&
                    item.index === s.index &&
                    item.toolName === s.toolName)
              );
              if (existingStepIdx >= 0) {
                updatedSteps = target.steps.map((item, sIdx) =>
                  sIdx === existingStepIdx
                    ? {
                        ...item,
                        toolName: s.toolName || item.toolName,
                        status: s.status,
                        preview:
                          s.preview !== undefined ? s.preview : item.preview,
                        thinking:
                          s.thinking !== undefined ? s.thinking : item.thinking,
                      }
                    : item
                );
              } else {
                const prevNormalized =
                  s.status === "running"
                    ? target.steps
                    : target.steps.map((item) => ({
                        ...item,
                        status: "done" as const,
                      }));
                updatedSteps = [
                  ...prevNormalized,
                  {
                    index: s.index,
                    toolCallId: s.toolCallId,
                    toolName: s.toolName,
                    status: s.status,
                    preview: s.preview,
                    thinking: s.thinking,
                    timestamp: new Date().toISOString(),
                  },
                ];
              }
            }

            const nextStatus = u.status || target.status;
            const isTerminal =
              nextStatus === "completed" ||
              nextStatus === "failed" ||
              nextStatus === "terminated";
            if (isTerminal) {
              updatedSteps = updatedSteps.map((st) => ({
                ...st,
                status: "done" as const,
              }));
            }

            const nextType = u.agentType || target.agentType;
            const nextPrompt = u.taskPrompt || target.taskPrompt;
            const mergedModifiedFiles =
              u.modifiedFiles && u.modifiedFiles.length > 0
                ? Array.from(
                    new Set([...(target.modifiedFiles || []), ...u.modifiedFiles])
                  )
                : target.modifiedFiles;

            nextAgents[idx] = {
              ...target,
              id: nextId,
              parentCallId: u.parentCallId || target.parentCallId,
              agentType: nextType,
              writeScope:
                u.writeScope && u.writeScope.length > 0
                  ? u.writeScope
                  : target.writeScope,
              heldScopes:
                u.heldScopes !== undefined
                  ? u.heldScopes
                  : isTerminal
                  ? []
                  : target.heldScopes,
              waitingOnAgentId:
                u.waitingOnAgentId !== undefined
                  ? u.waitingOnAgentId
                  : isTerminal || nextStatus === "running"
                  ? null
                  : target.waitingOnAgentId,
              waitingScope:
                u.waitingScope !== undefined
                  ? u.waitingScope
                  : isTerminal || nextStatus === "running"
                  ? null
                  : target.waitingScope,
              taskPrompt: nextPrompt,
              displayName:
                u.displayName ||
                (u.taskPrompt && !target.taskPrompt
                  ? inferAgentDisplayName(
                      nextType,
                      nextPrompt,
                      nextAgents,
                      nextId
                    )
                  : target.displayName),
              thinkingContent: updatedThinking,
              summary: updatedSummary,
              errorMessage: u.errorMessage ?? target.errorMessage,
              errorCode: u.errorCode ?? target.errorCode,
              status: nextStatus,
              currentStep:
                u.currentStep !== undefined
                  ? Math.max(u.currentStep, target.currentStep || 0)
                  : target.currentStep,
              maxSteps:
                u.maxSteps !== undefined ? u.maxSteps : target.maxSteps,
              tokensUsed:
                u.tokensUsed !== undefined
                  ? Math.max(u.tokensUsed, target.tokensUsed || 0)
                  : target.tokensUsed,
              durationMs:
                u.durationMs !== undefined ? u.durationMs : target.durationMs,
              modifiedFiles: mergedModifiedFiles,
              endedAtMs: isTerminal
                ? target.endedAtMs || Date.now()
                : target.endedAtMs,
              steps: updatedSteps,
            };
          } else {
            const nowMs = Date.now();
            const initType: SubagentMode = u.agentType || "explore";
            const initPrompt = u.taskPrompt || "";
            const initStatus: SubagentStatus = u.status || "running";
            const isTerminal =
              initStatus === "completed" ||
              initStatus === "failed" ||
              initStatus === "terminated";
            nextAgents.push({
              id: u.agentId,
              parentCallId: u.parentCallId,
              agentType: initType,
              writeScope: u.writeScope,
              heldScopes: u.heldScopes,
              waitingOnAgentId: u.waitingOnAgentId ?? null,
              waitingScope: u.waitingScope ?? null,
              displayName:
                u.displayName ||
                inferAgentDisplayName(
                  initType,
                  initPrompt,
                  nextAgents,
                  u.agentId
                ),
              taskPrompt: initPrompt,
              status: initStatus,
              currentStep: u.currentStep,
              maxSteps: u.maxSteps,
              tokensUsed: u.tokensUsed,
              durationMs: u.durationMs,
              modifiedFiles: u.modifiedFiles,
              steps: u.step
                ? [
                    {
                      index: u.step.index,
                      toolCallId: u.step.toolCallId,
                      toolName: u.step.toolName,
                      status: u.step.status,
                      preview: u.step.preview,
                      thinking: u.step.thinking,
                      timestamp: new Date().toISOString(),
                    },
                  ]
                : [],
              thinkingContent: u.thinking || u.thinkingDelta || "",
              summary: u.summary || u.summaryDelta,
              errorMessage: u.errorMessage,
              errorCode: u.errorCode,
              createdAt: new Date(nowMs).toISOString(),
              startedAtMs: nowMs,
              endedAtMs: isTerminal ? nowMs : undefined,
            });
          }
        }

        return {
          tabs: currentTabs.map((t) =>
            t.id === panelTab!.id
              ? {
                  ...t,
                  agents: nextAgents,
                  activeAgentId:
                    (t as SubagentPanelTabConfig).activeAgentId ||
                    nextAgents[nextAgents.length - 1]?.id ||
                    null,
                }
              : t
          ),
          cachedSubagents: nextAgents,
          lockSnapshot: nextLockSnapshot,
        };
      }, sid);
    },
  };
}
