import type { AttachedContextItem, Message, ToolCallItem } from "@/types";
import { AgentLifecycleState } from "@/types/stream";
import { sendMessageStream, stopGenerationApi } from "@/lib/api/chat";
import { useModelConfigStore } from "../useModelConfigStore";
import { useWorkbenchStore } from "../useWorkbenchStore";
import { useTodoStore } from "../useTodoStore";
import { useConfirmationStore } from "@/components/agent-confirmation/store/useConfirmationStore";
import {
  cleanupRunningSubagents,
  computeStreamingState,
  fetchMessagesSeqBySession,
  isSessionCurrentlyActive,
} from "./helpers";
import {
  clearAllSteeringDequeueTimers,
  clearSteeringDequeueTimer,
  scheduleSteeringDequeue,
} from "./steeringSlice";
import type {
  BatchedChatFrame,
  ChatGetState,
  ChatSetState,
  StreamFrameSlice,
  SubagentToolCallSyncItem,
} from "./types";

export function createStreamFrameSlice(
  set: ChatSetState,
  get: ChatGetState
): StreamFrameSlice {
  return {
    streamingSessions: {},
    isStreamingForSession: (sessionId) => {
      if (!sessionId) return get().isStreaming;
      return !!get().streamingSessions[sessionId]?.isStreaming;
    },
    getActiveStreamingMessageId: (sessionId) => {
      if (!sessionId) return get().activeStreamingMessageId;
      return get().streamingSessions[sessionId]?.activeStreamingMessageId || null;
    },
    isStreaming: false,
    activeStreamingMessageId: null,
    streamingSessionId: null,
    abortController: null,

    applyBatchedStreamFrame: (frame: BatchedChatFrame) => {
      const {
        sessionId,
        messageId,
        textDelta,
        reasoningDelta,
        toolCallDeltas,
        parsedToolCallArgs,
      } = frame;
      set((state) => {
        const currentMessages = state.messagesBySession[sessionId];
        if (!currentMessages || currentMessages.length === 0) return state;

        let msgIndex = currentMessages.findIndex((m) => m.id === messageId);
        if (msgIndex === -1) {
          for (let i = currentMessages.length - 1; i >= 0; i--) {
            if (
              currentMessages[i].role === "assistant" &&
              currentMessages[i].status === "streaming"
            ) {
              msgIndex = i;
              break;
            }
          }
        }
        if (msgIndex === -1) return state;

        const targetMsg = currentMessages[msgIndex];
        const nextContent = textDelta
          ? (targetMsg.content || "") + textDelta
          : targetMsg.content || "";
        const nextReasoning = reasoningDelta
          ? (targetMsg.reasoning_content || "") + reasoningDelta
          : targetMsg.reasoning_content || "";

        const hasDeltas = Boolean(
          toolCallDeltas && Object.keys(toolCallDeltas).length > 0
        );
        const hasParsed = Boolean(
          parsedToolCallArgs && Object.keys(parsedToolCallArgs).length > 0
        );

        let nextToolCalls = targetMsg.raw_tool_calls;
        if ((hasDeltas || hasParsed) && targetMsg.raw_tool_calls) {
          nextToolCalls = targetMsg.raw_tool_calls.map((tc) => {
            const parsed = parsedToolCallArgs?.[tc.id];
            const delta = toolCallDeltas?.[tc.id];
            if (!parsed && !delta) return tc;

            const baseArgs: Record<string, unknown> = { ...(tc.args || {}) };
            if (parsed) {
              delete baseArgs.raw_delta;
              return { ...tc, args: { ...baseArgs, ...parsed } };
            }

            if (delta) {
              const combined = ((baseArgs.raw_delta as string) || "") + delta;
              try {
                const maybeParsed: unknown = JSON.parse(combined);
                if (
                  typeof maybeParsed === "object" &&
                  maybeParsed !== null &&
                  !Array.isArray(maybeParsed)
                ) {
                  delete baseArgs.raw_delta;
                  return {
                    ...tc,
                    args: {
                      ...baseArgs,
                      ...(maybeParsed as Record<string, unknown>),
                    },
                  };
                }
              } catch {
                // 半截 JSON，暂存 raw_delta 等待后续分片补全
              }
              return { ...tc, args: { ...baseArgs, raw_delta: combined } };
            }

            return tc;
          });
        }

        const updatedMessages = currentMessages.slice();
        updatedMessages[msgIndex] = {
          ...targetMsg,
          content: nextContent,
          reasoning_content: nextReasoning || undefined,
          raw_tool_calls: nextToolCalls,
        };

        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: updatedMessages,
          },
        };
      });
    },

    appendToolCall: (sessionId, messageId, toolCall: ToolCallItem) => {
      set((state) => {
        const list = state.messagesBySession[sessionId];
        if (!list) return state;
        const msgIdx = list.findIndex((m) => m.id === messageId);
        if (msgIdx === -1) return state;
        const target = list[msgIdx];
        const existingTools = target.raw_tool_calls || [];
        const dupIdx = existingTools.findIndex((t) => t.id === toolCall.id);
        const nextTools =
          dupIdx >= 0
            ? existingTools.map((t, i) =>
                i === dupIdx ? { ...t, ...toolCall } : t
              )
            : [...existingTools, toolCall];
        const nextList = list.slice();
        nextList[msgIdx] = { ...target, raw_tool_calls: nextTools };
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: nextList,
          },
        };
      });
    },

    updateToolCallResult: (sessionId, messageId, params) => {
      const { toolCallId, agentId, output, latencyMs, isError } = params;
      set((state) => {
        const list = state.messagesBySession[sessionId];
        if (!list) return state;
        const msgIdx = list.findIndex((m) => m.id === messageId);
        if (msgIdx === -1) return state;
        const target = list[msgIdx];
        if (!target.raw_tool_calls || target.raw_tool_calls.length === 0)
          return state;

        const nextTools = target.raw_tool_calls.map((tc) => {
          const isMatch =
            tc.id === toolCallId || (agentId && tc.id === agentId);
          if (!isMatch) return tc;
          return {
            ...tc,
            output: output as string | Record<string, unknown> | undefined,
            latency_ms: latencyMs ?? tc.latency_ms,
            status: isError ? ("failed" as const) : ("success" as const),
          };
        });

        const nextList = list.slice();
        nextList[msgIdx] = { ...target, raw_tool_calls: nextTools };
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: nextList,
          },
        };
      });
    },

    syncSubagentToolCalls: (sessionId, items: SubagentToolCallSyncItem[]) => {
      if (!items || items.length === 0) return;
      set((state) => {
        const list = state.messagesBySession[sessionId];
        if (!list || list.length === 0) return state;

        let changed = false;
        const nextList = list.map((m) => {
          if (!m.raw_tool_calls || m.raw_tool_calls.length === 0) return m;
          let msgChanged = false;
          const nextTools = m.raw_tool_calls.map((tc) => {
            const matched = items.find((item) => {
              const outputAgentId =
                typeof tc.output === "object" && tc.output !== null
                  ? (tc.output as Record<string, unknown>).agent_id
                  : undefined;
              return (
                tc.id === item.agentId ||
                (item.parentCallId && tc.id === item.parentCallId) ||
                (typeof outputAgentId === "string" &&
                  outputAgentId === item.agentId)
              );
            });
            if (!matched) return tc;

            const updatedStatus =
              matched.status === "completed"
                ? ("success" as const)
                : matched.status === "failed" || matched.status === "terminated"
                ? ("failed" as const)
                : tc.status;

            const nextArgs = {
              ...(tc.args || {}),
              ...(matched.taskPrompt ? { task_prompt: matched.taskPrompt } : {}),
              ...(matched.agentType
                ? { agent_type: matched.agentType, mode: matched.agentType }
                : {}),
              ...(matched.writeScope
                ? { write_scope: matched.writeScope }
                : {}),
            };

            const nextOutput =
              matched.summary &&
              (matched.status === "completed" ||
                matched.status === "failed" ||
                matched.status === "terminated")
                ? typeof tc.output === "object" && tc.output !== null
                  ? {
                      ...(tc.output as Record<string, unknown>),
                      summary: matched.summary,
                      agent_id: matched.agentId,
                    }
                  : { summary: matched.summary, agent_id: matched.agentId }
                : tc.output;

            msgChanged = true;
            changed = true;
            return {
              ...tc,
              status: updatedStatus,
              args: nextArgs,
              output: nextOutput,
            };
          });
          return msgChanged ? { ...m, raw_tool_calls: nextTools } : m;
        });

        if (!changed) return state;
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: nextList,
          },
        };
      });
    },

    updateMessageMetrics: (sessionId, messageId, metrics) => {
      set((state) => {
        const list = state.messagesBySession[sessionId];
        if (!list) return state;
        const msgIdx = list.findIndex((m) => m.id === messageId);
        if (msgIdx === -1) return state;
        const nextList = list.slice();
        nextList[msgIdx] = {
          ...nextList[msgIdx],
          metrics: { ...(nextList[msgIdx].metrics || {}), ...metrics },
        };
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: nextList,
          },
        };
      });
    },

    applyMidTaskSteered: (sessionId, messageId, steerText) => {
      set((state) => {
        const curQueue = state.steeringQueueBySession[sessionId] || [];
        const matched =
          curQueue.find((item) => item.content === steerText) || curQueue[0];
        const remaining = matched
          ? curQueue.filter((item) => item.id !== matched.id)
          : curQueue;

        const resolvedContent = steerText || matched?.content || "实时转向指令";
        const list = state.messagesBySession[sessionId] || [];

        let optimisticSteerIdx = -1;
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const msg = list[i];
          if (
            msg.role === "user" &&
            msg.id.startsWith("steer_") &&
            msg.status === "streaming" &&
            msg.content === resolvedContent
          ) {
            optimisticSteerIdx = i;
            break;
          }
        }

        const updatedList = list.map((m, idx) => {
          if (m.id === messageId || idx === optimisticSteerIdx) {
            return { ...m, status: "success" as const };
          }
          return m;
        });

        const nextAiId = `ai_steered_${Date.now()}`;
        const nextAiMsg: Message = {
          id: nextAiId,
          session_id: sessionId,
          role: "assistant",
          content: "",
          raw_tool_calls: [],
          status: "streaming",
          created_at: new Date().toISOString(),
        };

        const nextMessages =
          optimisticSteerIdx !== -1
            ? [...updatedList, nextAiMsg]
            : [
                ...updatedList,
                {
                  id: `user_steered_${Date.now()}`,
                  session_id: sessionId,
                  role: "user" as const,
                  content: resolvedContent,
                  status: "success" as const,
                  created_at: new Date().toISOString(),
                },
                nextAiMsg,
              ];

        const curSessionStream = state.streamingSessions[sessionId];
        const nextStreamingSessions = curSessionStream
          ? {
              ...state.streamingSessions,
              [sessionId]: {
                ...curSessionStream,
                activeStreamingMessageId: nextAiId,
              },
            }
          : state.streamingSessions;

        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: nextMessages,
          },
          steeringQueueBySession: {
            ...state.steeringQueueBySession,
            [sessionId]: remaining,
          },
          ...computeStreamingState(nextStreamingSessions),
        };
      });
    },

    applyStreamDone: (sessionId, messageId, params) => {
      const { durationMs, totalTokens, finalLifecycleState, mode } = params;
      set((state) => {
        const list = state.messagesBySession[sessionId] || [];
        const nextStreaming = { ...state.streamingSessions };
        delete nextStreaming[sessionId];
        const syncGlobal = isSessionCurrentlyActive(sessionId);

        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: list.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    status: "success",
                    created_at: new Date().toISOString(),
                    metrics: {
                      latency_ms: durationMs,
                      tokens: totalTokens ?? m.metrics?.tokens,
                    },
                    raw_tool_calls: (m.raw_tool_calls || []).map((tc) => ({
                      ...tc,
                      status: tc.status === "failed" ? "failed" : "success",
                    })),
                  }
                : m
            ),
          },
          ...computeStreamingState(nextStreaming),
          ...(syncGlobal ? { lifecycleState: finalLifecycleState } : {}),
          lifecycleStateBySession: {
            ...state.lifecycleStateBySession,
            [sessionId]: finalLifecycleState,
          },
          ...(mode === "act"
            ? {
                ...(syncGlobal ? { runMode: "act" } : {}),
                runModeBySession: { ...state.runModeBySession, [sessionId]: "act" },
              }
            : {}),
        };
      });

      if (finalLifecycleState !== AgentLifecycleState.AWAITING_PLAN_APPROVAL) {
        const q = get().steeringQueueBySession[sessionId] || [];
        if (q.length > 0) {
          const nextItem = q[0];
          get().removeSteeringItem(sessionId, nextItem.id);
          scheduleSteeringDequeue(
            sessionId,
            () => {
              void get().sendStreamMessage(sessionId, nextItem.content);
            },
            100
          );
        }
      }
    },

    applyStreamError: (sessionId, messageId, errorMessage) => {
      useConfirmationStore.getState().resolveAllForSession(sessionId);
      set((state) => {
        const list = state.messagesBySession[sessionId] || [];
        const nextStreaming = { ...state.streamingSessions };
        delete nextStreaming[sessionId];
        const syncGlobal = isSessionCurrentlyActive(sessionId);

        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: list.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    status: "failed",
                    content:
                      (m.content || "") + `\n\n*(生成中断: ${errorMessage})*`,
                  }
                : m
            ),
          },
          ...computeStreamingState(nextStreaming),
          ...(syncGlobal
            ? { lifecycleState: AgentLifecycleState.INTERRUPTED }
            : {}),
          lifecycleStateBySession: {
            ...state.lifecycleStateBySession,
            [sessionId]: AgentLifecycleState.INTERRUPTED,
          },
        };
      });
    },

    sendStreamMessage: async (
      sessionId: string,
      content: string,
      skillId?: string | null,
      parentId?: string | null,
      mode?: "plan" | "act",
      swarmMode?: boolean,
      attachedContexts?: AttachedContextItem[]
    ) => {
      clearSteeringDequeueTimer(sessionId);
      useConfirmationStore.getState().resolveAllForSession(sessionId);

      const sessionStreaming = get().streamingSessions[sessionId]?.isStreaming;
      if (sessionStreaming) {
        await get().stopGeneration(sessionId);
      }

      fetchMessagesSeqBySession[sessionId] =
        (fetchMessagesSeqBySession[sessionId] || 0) + 1;

      const sessionContexts = get().attachedContextsBySession[sessionId] || [];
      const draftContexts =
        sessionId !== "draft"
          ? get().attachedContextsBySession["draft"] || []
          : [];
      const usedDraftFallback =
        attachedContexts === undefined &&
        sessionContexts.length === 0 &&
        draftContexts.length > 0;
      const effectiveContexts =
        attachedContexts !== undefined
          ? attachedContexts
          : sessionContexts.length > 0
          ? sessionContexts
          : draftContexts;

      const effectiveMode: "plan" | "act" =
        mode || get().runModeBySession[sessionId] || get().runMode || "act";
      const effectiveSwarmMode: boolean =
        swarmMode !== undefined
          ? Boolean(swarmMode)
          : Boolean(
              get().swarmModeBySession[sessionId] ??
                (sessionId !== "draft"
                  ? get().swarmModeBySession["draft"]
                  : undefined) ??
                false
            );

      const turnStartTime = Date.now();
      const userMsgId = `user_${turnStartTime}`;
      const aiMsgId = `ai_${turnStartTime + 1}`;

      useWorkbenchStore.getState().switchSessionWorkbench(sessionId);

      const userMsg: Message = {
        id: userMsgId,
        session_id: sessionId,
        parent_id: parentId,
        role: "user",
        content,
        active_skill_id: skillId,
        status: "success",
        created_at: new Date().toISOString(),
      };

      const aiMsg: Message = {
        id: aiMsgId,
        session_id: sessionId,
        parent_id: userMsgId,
        role: "assistant",
        content: "",
        raw_tool_calls: [],
        status: "streaming",
        created_at: new Date().toISOString(),
      };

      const controller = new AbortController();
      const currentMessages = get().messagesBySession[sessionId] || [];
      const nextInitialState =
        effectiveMode === "plan"
          ? AgentLifecycleState.PLANNING
          : AgentLifecycleState.COMPILING_CONTEXT;

      set((state) => {
        const nextStreamingSessions = {
          ...state.streamingSessions,
          [sessionId]: {
            isStreaming: true,
            activeStreamingMessageId: aiMsgId,
            abortController: controller,
          },
        };
        const nextAttachedBySession = usedDraftFallback
          ? {
              ...state.attachedContextsBySession,
              [sessionId]: draftContexts,
              draft: [],
            }
          : state.attachedContextsBySession;
        const nextSwarmModeBySession = {
          ...state.swarmModeBySession,
          [sessionId]: false,
          ...(sessionId !== "draft" && state.swarmModeBySession["draft"]
            ? { draft: false }
            : {}),
        };

        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: [...currentMessages, userMsg, aiMsg],
          },
          attachedContextsBySession: nextAttachedBySession,
          ...computeStreamingState(nextStreamingSessions),
          runMode: "act",
          runModeBySession: {
            ...state.runModeBySession,
            [sessionId]: "act",
            ...(sessionId !== "draft" && state.runModeBySession["draft"] === "plan"
              ? { draft: "act" as const }
              : {}),
          },
          swarmModeBySession: nextSwarmModeBySession,
          lifecycleState: nextInitialState,
          lifecycleStateBySession: {
            ...state.lifecycleStateBySession,
            [sessionId]: nextInitialState,
          },
        };
      });

      const activeModel = useModelConfigStore.getState().getActiveModel();
      const confirmPrefs = useConfirmationStore.getState();

      let dispatchHandled = false;
      const clearDispatchedContexts = () => {
        if (effectiveContexts.length > 0) {
          get().clearAttachedContexts(sessionId);
        }
      };

      try {
        await sendMessageStream({
          sessionId,
          content,
          parentId: userMsgId,
          skillId,
          model: activeModel?.modelId || "deepseek-chat",
          mode: effectiveMode,
          swarm_mode: effectiveSwarmMode,
          permission_mode: confirmPrefs.permissionMode,
          allow_ask_user: confirmPrefs.allowAskUser,
          attached_contexts:
            effectiveContexts.length > 0 ? effectiveContexts : undefined,
          api_key:
            activeModel?.apiKey && !activeModel.apiKey.includes("****")
              ? activeModel.apiKey
              : undefined,
          base_url: activeModel?.baseUrl || undefined,
          provider: activeModel?.provider || "openai",
          max_tokens: activeModel?.maxTokens || undefined,
          context_window: activeModel?.contextWindow || undefined,
          signal: controller.signal,
          useDispatcher: true,
          dispatchContext: {
            sessionId,
            messageId: aiMsgId,
            turnStartTime,
          },
          onDispatchSuccess: () => {
            dispatchHandled = true;
            clearDispatchedContexts();
          },
          onDispatchFailure: () => {
            dispatchHandled = true;
          },
        });

        if (!dispatchHandled && !controller.signal.aborted) {
          const latestMsgs = get().messagesBySession[sessionId] || [];
          const latestAi = latestMsgs.find((m) => m.id === aiMsgId);
          if (latestAi?.status !== "failed") {
            clearDispatchedContexts();
          }
        }
      } catch (err: unknown) {
        const currentEntry = get().streamingSessions[sessionId];
        const isStillOwner =
          !currentEntry || currentEntry.abortController === controller;
        if (!isStillOwner) {
          return;
        }

        try {
          const { streamDispatcher } = await import("@/services/streamDispatcher");
          streamDispatcher.flush();
        } catch {}

        if (controller.signal.aborted) {
          try {
            const todoStore = useTodoStore.getState();
            const currentTodos = todoStore.todosBySession[sessionId] || [];
            if (currentTodos.some((t) => t.status === "in_progress")) {
              todoStore.setTodos(
                sessionId,
                currentTodos.map((t) =>
                  t.status === "in_progress" ? { ...t, status: "pending" } : t
                )
              );
            }
          } catch {}

          cleanupRunningSubagents(sessionId, "failed");

          set((state) => {
            const list = state.messagesBySession[sessionId] || [];
            const syncGlobal = isSessionCurrentlyActive(sessionId);
            return {
              messagesBySession: {
                ...state.messagesBySession,
                [sessionId]: list.map((m) =>
                  m.id === aiMsgId
                    ? {
                        ...m,
                        status: "success",
                        created_at: new Date().toISOString(),
                        content:
                          (m.content || "") + "\n\n*(用户已手动终止生成)*",
                      }
                    : m
                ),
              },
              ...(syncGlobal
                ? { lifecycleState: AgentLifecycleState.INTERRUPTED }
                : {}),
              lifecycleStateBySession: {
                ...state.lifecycleStateBySession,
                [sessionId]: AgentLifecycleState.INTERRUPTED,
              },
            };
          });
        } else {
          cleanupRunningSubagents(sessionId, "failed");

          set((state) => {
            const list = state.messagesBySession[sessionId] || [];
            const syncGlobal = isSessionCurrentlyActive(sessionId);
            return {
              messagesBySession: {
                ...state.messagesBySession,
                [sessionId]: list.map((m) =>
                  m.id === aiMsgId
                    ? {
                        ...m,
                        status: "failed",
                        content:
                          (m.content || "") +
                          `\n\n*(连接失败: ${err instanceof Error ? err.message : "未知错误"})*`,
                      }
                    : m
                ),
              },
              ...(syncGlobal
                ? { lifecycleState: AgentLifecycleState.INTERRUPTED }
                : {}),
              lifecycleStateBySession: {
                ...state.lifecycleStateBySession,
                [sessionId]: AgentLifecycleState.INTERRUPTED,
              },
            };
          });
        }
      } finally {
        if (get().streamingSessions[sessionId]?.abortController === controller) {
          set((state) => {
            if (
              state.streamingSessions[sessionId]?.abortController !== controller
            ) {
              return {};
            }
            const nextStreamingSessions = { ...state.streamingSessions };
            delete nextStreamingSessions[sessionId];
            return { ...computeStreamingState(nextStreamingSessions) };
          });
        }
      }
    },

    stopGeneration: async (sessionId: string) => {
      clearSteeringDequeueTimer(sessionId);
      useConfirmationStore.getState().resolveAllForSession(sessionId);
      try {
        const { streamDispatcher } = await import("@/services/streamDispatcher");
        streamDispatcher.flush();
        streamDispatcher.clearSession(sessionId);
      } catch {}
      const sessionStream = get().streamingSessions[sessionId];
      if (sessionStream?.abortController) {
        sessionStream.abortController.abort();
      } else if (get().abortController && get().streamingSessionId === sessionId) {
        get().abortController?.abort();
      }
      cleanupRunningSubagents(sessionId, "failed");
      try {
        const todoStore = useTodoStore.getState();
        const currentTodos = todoStore.todosBySession[sessionId] || [];
        if (currentTodos.some((t) => t.status === "in_progress")) {
          todoStore.setTodos(
            sessionId,
            currentTodos.map((t) =>
              t.status === "in_progress" ? { ...t, status: "pending" } : t
            )
          );
        }
      } catch {}
      set((state) => {
        const list = state.messagesBySession[sessionId] || [];
        const updatedList = list.map((m) => {
          if (!m.raw_tool_calls?.some((tc) => tc.status === "running")) return m;
          return {
            ...m,
            raw_tool_calls: m.raw_tool_calls.map((tc) =>
              tc.status === "running" ? { ...tc, status: "failed" as const } : tc
            ),
          };
        });
        const nextStreamingSessions = { ...state.streamingSessions };
        delete nextStreamingSessions[sessionId];
        const syncGlobal = isSessionCurrentlyActive(sessionId);
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: updatedList,
          },
          ...computeStreamingState(nextStreamingSessions),
          ...(syncGlobal
            ? { lifecycleState: AgentLifecycleState.INTERRUPTED }
            : {}),
          lifecycleStateBySession: {
            ...state.lifecycleStateBySession,
            [sessionId]: AgentLifecycleState.INTERRUPTED,
          },
        };
      });
      await stopGenerationApi(sessionId);
    },

    resetChatStore: () => {
      clearAllSteeringDequeueTimers();
      const current = get();
      const abortedControllers = new Set<AbortController>();
      Object.values(current.streamingSessions).forEach((entry) => {
        if (
          entry?.abortController &&
          !abortedControllers.has(entry.abortController)
        ) {
          abortedControllers.add(entry.abortController);
          try {
            entry.abortController.abort();
          } catch {}
        }
      });
      if (
        current.abortController &&
        !abortedControllers.has(current.abortController)
      ) {
        try {
          current.abortController.abort();
        } catch {}
      }
      import("@/services/streamDispatcher")
        .then(({ streamDispatcher }) => {
          streamDispatcher.reset();
        })
        .catch(() => {});
      Object.keys(fetchMessagesSeqBySession).forEach((k) => {
        delete fetchMessagesSeqBySession[k];
      });
      useConfirmationStore.getState().resetStore();
      set({
        messagesBySession: {},
        streamingSessions: {},
        steeringQueueBySession: {},
        attachedContextsBySession: {},
        isStreaming: false,
        activeStreamingMessageId: null,
        streamingSessionId: null,
        abortController: null,
        runMode: "act",
        runModeBySession: {},
        swarmModeBySession: {},
        lifecycleState: AgentLifecycleState.IDLE,
        lifecycleStateBySession: {},
        proposedPlan: null,
        proposedPlanBySession: {},
        contextTelemetry: null,
        contextTelemetryBySession: {},
      });
    },
  };
}
