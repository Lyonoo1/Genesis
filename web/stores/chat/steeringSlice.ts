import type { Message } from "@/types";
import { steerChatApi } from "@/lib/api/chat";
import { useConfirmationStore } from "@/components/agent-confirmation/store/useConfirmationStore";
import type {
  ChatGetState,
  ChatSetState,
  QueuedSteeringItem,
  SteeringSlice,
} from "./types";

const steeringDequeueTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function clearSteeringDequeueTimer(sessionId: string): void {
  const timer = steeringDequeueTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    steeringDequeueTimers.delete(sessionId);
  }
}

export function clearAllSteeringDequeueTimers(): void {
  steeringDequeueTimers.forEach((timer) => clearTimeout(timer));
  steeringDequeueTimers.clear();
}

export function scheduleSteeringDequeue(
  sessionId: string,
  callback: () => void,
  delayMs: number = 100
): void {
  clearSteeringDequeueTimer(sessionId);
  const timer = setTimeout(() => {
    steeringDequeueTimers.delete(sessionId);
    callback();
  }, delayMs);
  steeringDequeueTimers.set(sessionId, timer);
}

export function createSteeringSlice(
  set: ChatSetState,
  get: ChatGetState
): SteeringSlice {
  return {
    steeringQueueBySession: {},

    enqueueSteering: async (sessionId: string, content: string) => {
      const trimmed = content.trim();
      if (!trimmed) return false;
      const item: QueuedSteeringItem = {
        id: `steer_q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        content: trimmed,
        createdAt: Date.now(),
        status: "queued",
      };

      set((state) => {
        const q = state.steeringQueueBySession[sessionId] || [];
        return {
          steeringQueueBySession: {
            ...state.steeringQueueBySession,
            [sessionId]: [...q, item],
          },
        };
      });

      return true;
    },

    guideSteeringItem: async (sessionId: string, id: string) => {
      const list = get().steeringQueueBySession[sessionId] || [];
      const target = list.find((item) => item.id === id);
      if (!target) return false;

      get().removeSteeringItem(sessionId, id);

      if (get().isStreaming) {
        await get().stopGeneration(sessionId);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      void get().sendStreamMessage(sessionId, target.content);
      return true;
    },

    removeSteeringItem: (sessionId: string, id: string) => {
      set((state) => ({
        steeringQueueBySession: {
          ...state.steeringQueueBySession,
          [sessionId]: (state.steeringQueueBySession[sessionId] || []).filter(
            (item) => item.id !== id
          ),
        },
      }));
    },

    clearSteeringQueue: (sessionId: string) => {
      clearSteeringDequeueTimer(sessionId);
      set((state) => ({
        steeringQueueBySession: {
          ...state.steeringQueueBySession,
          [sessionId]: [],
        },
      }));
    },

    reorderSteeringQueue: (
      sessionId: string,
      fromIndex: number,
      toIndex: number
    ) => {
      set((state) => {
        const q = [...(state.steeringQueueBySession[sessionId] || [])];
        if (
          fromIndex < 0 ||
          fromIndex >= q.length ||
          toIndex < 0 ||
          toIndex >= q.length
        ) {
          return state;
        }
        const [moved] = q.splice(fromIndex, 1);
        q.splice(toIndex, 0, moved);
        return {
          steeringQueueBySession: {
            ...state.steeringQueueBySession,
            [sessionId]: q,
          },
        };
      });
    },

    sendSteerMessage: async (sessionId: string, content: string) => {
      useConfirmationStore.getState().resolveAllForSession(sessionId);

      const steerId = `steer_${Date.now()}`;
      const steerMsg: Message = {
        id: steerId,
        session_id: sessionId,
        role: "user",
        content,
        status: "streaming",
        created_at: new Date().toISOString(),
      };

      get().addMessage(sessionId, steerMsg);

      try {
        const res = await steerChatApi(sessionId, content);
        if (!res.success) {
          get().updateMessage(sessionId, steerId, {
            status: "failed",
            content: `${content}\n\n*(插话失败: ${res.message || "当前会话未在运行"})*`,
          });
          return false;
        }
        return true;
      } catch (err) {
        get().updateMessage(sessionId, steerId, {
          status: "failed",
          content: `${content}\n\n*(插话请求失败: ${err instanceof Error ? err.message : String(err)})*`,
        });
        return false;
      }
    },
  };
}
