import { AgentLifecycleState } from "@/types/stream";
import type { AttachedContextItem } from "@/types";
import { useWorkbenchStore } from "../useWorkbenchStore";
import { isSessionCurrentlyActive, resolveScopeSessionId } from "./helpers";
import type { ChatGetState, ChatSetState, ComposerContextSlice } from "./types";

function isSameAttachedContext(
  a: AttachedContextItem,
  b: AttachedContextItem
): boolean {
  if (a.id === b.id) return true;
  if (a.kind !== b.kind) return false;
  if (a.path !== undefined || b.path !== undefined) {
    return (
      a.path === b.path &&
      (a.start_line ?? null) === (b.start_line ?? null) &&
      (a.end_line ?? null) === (b.end_line ?? null)
    );
  }
  if (a.kind === "git-diff" || a.kind === "terminal") {
    return true;
  }
  return a.label === b.label;
}

export function createComposerContextSlice(
  set: ChatSetState,
  get: ChatGetState
): ComposerContextSlice {
  return {
    runModeBySession: {},
    swarmModeBySession: {},
    lifecycleStateBySession: {},
    proposedPlanBySession: {},
    contextTelemetryBySession: {},
    attachedContextsBySession: {},
    runMode: "act",
    lifecycleState: AgentLifecycleState.IDLE,
    proposedPlan: null,
    contextTelemetry: null,

    setRunMode: (mode, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        const syncGlobal = !sessionId || isSessionCurrentlyActive(sid);
        return {
          ...(syncGlobal ? { runMode: mode } : {}),
          runModeBySession: {
            ...state.runModeBySession,
            [sid]: mode,
          },
        };
      });
    },

    setSwarmMode: (enabled, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        return {
          swarmModeBySession: {
            ...state.swarmModeBySession,
            [sid]: enabled,
          },
        };
      });
    },

    setLifecycleState: (lifecycleState, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        const syncGlobal = !sessionId || isSessionCurrentlyActive(sid);
        return {
          ...(syncGlobal ? { lifecycleState } : {}),
          lifecycleStateBySession: {
            ...state.lifecycleStateBySession,
            [sid]: lifecycleState,
          },
        };
      });
    },

    setProposedPlan: (proposedPlan, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        const syncGlobal = !sessionId || isSessionCurrentlyActive(sid);
        return {
          ...(syncGlobal ? { proposedPlan } : {}),
          proposedPlanBySession: {
            ...state.proposedPlanBySession,
            [sid]: proposedPlan,
          },
        };
      });
    },

    setContextTelemetry: (contextTelemetry, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        const syncGlobal = !sessionId || isSessionCurrentlyActive(sid);
        return {
          ...(syncGlobal ? { contextTelemetry } : {}),
          contextTelemetryBySession: {
            ...state.contextTelemetryBySession,
            [sid]: contextTelemetry,
          },
        };
      });
    },

    submitPlanDecision: async (
      sessionId,
      approved,
      feedback,
      autoContinue = true
    ) => {
      try {
        const { submitPlanDecisionApi } = await import("@/lib/api/chat");
        await submitPlanDecisionApi(sessionId, approved, feedback);
        const nextMode: "plan" | "act" = approved ? "act" : "plan";
        const nextLifecycle = approved
          ? AgentLifecycleState.COMPILING_CONTEXT
          : AgentLifecycleState.PLANNING;
        const syncGlobal = isSessionCurrentlyActive(sessionId);

        set((state) => ({
          ...(syncGlobal
            ? {
                runMode: nextMode,
                lifecycleState: nextLifecycle,
                proposedPlan: null,
              }
            : {}),
          runModeBySession: {
            ...state.runModeBySession,
            [sessionId]: nextMode,
          },
          lifecycleStateBySession: {
            ...state.lifecycleStateBySession,
            [sessionId]: nextLifecycle,
          },
          proposedPlanBySession: {
            ...state.proposedPlanBySession,
            [sessionId]: null,
          },
        }));

        useWorkbenchStore.getState().setActivePlanState(
          approved
            ? null
            : {
                planId: `plan_rev_${Date.now()}`,
                plan: feedback || "",
                status: "rejected",
              },
          sessionId
        );

        if (autoContinue && sessionId && !get().isStreamingForSession(sessionId)) {
          if (approved) {
            void get().sendStreamMessage(
              sessionId,
              "计划已批准，请切换至 Act 模式按计划逐步实施执行。",
              null,
              null,
              "act"
            );
          } else if (feedback && feedback.trim()) {
            void get().sendStreamMessage(
              sessionId,
              `请根据以下修改意见修订实现计划：\n${feedback.trim()}`,
              null,
              null,
              "plan"
            );
          }
        }

        return true;
      } catch (err) {
        console.error("[useChatStore] submitPlanDecision failed:", err);
        return false;
      }
    },

    addAttachedContext: (item, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        const current = state.attachedContextsBySession[sid] || [];
        const existingIndex = current.findIndex((existing) =>
          isSameAttachedContext(existing, item)
        );
        const next =
          existingIndex >= 0
            ? current.map((existing, idx) =>
                idx === existingIndex ? item : existing
              )
            : [...current, item];
        return {
          attachedContextsBySession: {
            ...state.attachedContextsBySession,
            [sid]: next,
          },
        };
      });
    },

    removeAttachedContext: (id, sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        const current = state.attachedContextsBySession[sid] || [];
        const next = current.filter((item) => item.id !== id);
        if (next.length === current.length) return state;
        return {
          attachedContextsBySession: {
            ...state.attachedContextsBySession,
            [sid]: next,
          },
        };
      });
    },

    clearAttachedContexts: (sessionId) => {
      set((state) => {
        const sid = resolveScopeSessionId(sessionId);
        if (!state.attachedContextsBySession[sid]?.length) return state;
        return {
          attachedContextsBySession: {
            ...state.attachedContextsBySession,
            [sid]: [],
          },
        };
      });
    },

    getAttachedContexts: (sessionId) => {
      const sid = resolveScopeSessionId(sessionId);
      return get().attachedContextsBySession[sid] || [];
    },
  };
}
