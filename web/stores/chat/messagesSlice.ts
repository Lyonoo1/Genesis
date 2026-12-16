import type { Message } from "@/types";
import { AgentLifecycleState } from "@/types/stream";
import { fetchSessionMessagesApi } from "@/lib/api/chat";
import { useWorkbenchStore } from "../useWorkbenchStore";
import {
  fetchMessagesSeqBySession,
  normalizeSessionMessages,
} from "./helpers";
import type { ChatGetState, ChatSetState, MessagesSlice } from "./types";

const INITIAL_DEMO_MESSAGES: Record<string, Message[]> = {};

export function createMessagesSlice(
  set: ChatSetState,
  get: ChatGetState
): MessagesSlice {
  return {
    messagesBySession: INITIAL_DEMO_MESSAGES,

    getMessages: (sessionId: string) => {
      return get().messagesBySession[sessionId] || [];
    },

    addMessage: (sessionId: string, message: Message) => {
      set((state) => {
        const current = state.messagesBySession[sessionId] || [];
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: [...current, message],
          },
        };
      });
    },

    updateMessage: (
      sessionId: string,
      messageId: string,
      updates: Partial<Message>
    ) => {
      set((state) => {
        const current = state.messagesBySession[sessionId] || [];
        return {
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId]: current.map((m) =>
              m.id === messageId ? { ...m, ...updates } : m
            ),
          },
        };
      });
    },

    switchSession: (newSessionId: string) => {
      const { fetchMessages } = get();
      if (newSessionId) {
        set((state) => ({
          runMode: state.runModeBySession[newSessionId] || "act",
          lifecycleState:
            state.lifecycleStateBySession[newSessionId] ||
            AgentLifecycleState.IDLE,
          proposedPlan: state.proposedPlanBySession[newSessionId] || null,
          contextTelemetry:
            state.contextTelemetryBySession[newSessionId] || null,
        }));
        fetchMessages(newSessionId);
        useWorkbenchStore.getState().switchSessionWorkbench(newSessionId);
      }
    },

    fetchMessages: async (sessionId: string) => {
      if (!sessionId) return;
      if (get().isStreamingForSession(sessionId)) {
        return;
      }
      const requestSeq = (fetchMessagesSeqBySession[sessionId] || 0) + 1;
      fetchMessagesSeqBySession[sessionId] = requestSeq;
      try {
        const res = await fetchSessionMessagesApi(sessionId);
        if (
          fetchMessagesSeqBySession[sessionId] !== requestSeq ||
          get().isStreamingForSession(sessionId)
        ) {
          return;
        }
        if (res && Array.isArray(res.items)) {
          const local = get().messagesBySession[sessionId] || [];
          if (res.items.length === 0 && local.length > 0) {
            return;
          }
          const normalized = normalizeSessionMessages(res.items);
          set((state) => ({
            messagesBySession: {
              ...state.messagesBySession,
              [sessionId]: normalized,
            },
          }));
        }
      } catch (err) {
        console.warn(`[useChatStore] fetchMessages failed for ${sessionId}:`, err);
      }
    },

    editAndResendMessage: async (
      sessionId: string,
      messageId: string,
      newContent: string
    ) => {
      const current = get().messagesBySession[sessionId] || [];
      const index = current.findIndex((m) => m.id === messageId);
      if (index === -1) return;

      const target = current[index];
      const pruned = current.slice(0, index);

      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: pruned,
        },
      }));

      await get().sendStreamMessage(
        sessionId,
        newContent,
        target.active_skill_id,
        target.parent_id
      );
    },

    regenerateAssistantMessage: async (
      sessionId: string,
      messageId: string
    ) => {
      const current = get().messagesBySession[sessionId] || [];
      const index = current.findIndex((m) => m.id === messageId);
      if (index === -1) return;

      const parentUserMsg = current
        .slice(0, index)
        .reverse()
        .find((m) => m.role === "user");

      if (!parentUserMsg || !parentUserMsg.content) return;

      const pruned = current.slice(0, index);
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: pruned,
        },
      }));

      await get().sendStreamMessage(
        sessionId,
        parentUserMsg.content,
        parentUserMsg.active_skill_id,
        parentUserMsg.id
      );
    },

    setMessages: (sessionId: string, messages: Message[]) => {
      const normalized = normalizeSessionMessages(messages);
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: normalized,
        },
      }));
    },
  };
}
