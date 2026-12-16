import { StreamChannel } from "@/types/stream";
import { useChatStore } from "@/stores/useChatStore";
import {
  isSubagentId,
  normalizeEnvelope,
  type DispatchContext,
} from "./envelopeNormalizer";
import { HighFreqBatchBuffer } from "./highFreqBuffer";
import { routeControlEvent } from "./controlEventRouter";

/**
 * 16ms requestAnimationFrame 批量流分发器 (StreamDispatcher)
 * 维护 (session_id, turn_id, agent_id) seq 水位线、高频缓冲批处理与低频控制事件精确路由。
 */
export class StreamDispatcher {
  private watermarkMap: Map<string, number> = new Map();
  private activeTurnBySession: Map<string, string> = new Map();
  private expiredTurnsBySession: Map<string, Set<string>> = new Map();
  private highFreqBuffer = new HighFreqBatchBuffer();

  private markTurnExpired(sessionId: string, turnId: string): void {
    if (!turnId) return;
    let set = this.expiredTurnsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.expiredTurnsBySession.set(sessionId, set);
    }
    set.add(turnId);
    if (set.size > 32) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
    const oldPrefix = `${sessionId}:${turnId}:`;
    for (const key of Array.from(this.watermarkMap.keys())) {
      if (key.startsWith(oldPrefix)) {
        this.watermarkMap.delete(key);
      }
    }
  }

  public dispatch(rawMessage: unknown, context?: DispatchContext): void {
    const envelope = normalizeEnvelope(rawMessage, context);
    if (!envelope) return;

    const sessionId =
      context?.sessionId ||
      (typeof envelope.payload?.session_id === "string" &&
      envelope.payload.session_id
        ? envelope.payload.session_id
        : "default");

    const chatState = useChatStore.getState();
    const messageId =
      chatState.getActiveStreamingMessageId(sessionId) ||
      context?.messageId ||
      (typeof envelope.payload?.message_id === "string" &&
      envelope.payload.message_id
        ? envelope.payload.message_id
        : `msg_${Date.now()}`);

    const effectiveAgentId =
      (typeof envelope.payload?.agent_id === "string" &&
        envelope.payload.agent_id) ||
      envelope.agent_id ||
      "root";
    const isSubagentChannelFrame =
      envelope.channel === StreamChannel.SUBAGENT ||
      isSubagentId(effectiveAgentId);

    if (typeof envelope.seq === "number" && envelope.seq >= 0) {
      const turnId = envelope.turn_id || "default_turn";

      if (isSubagentChannelFrame) {
        const subKey = `${sessionId}:subagent:${envelope.agent_id || "unknown"}:${turnId}`;
        const lastSubSeq = this.watermarkMap.get(subKey);
        if (lastSubSeq !== undefined && envelope.seq <= lastSubSeq) {
          return;
        }
        this.watermarkMap.set(subKey, envelope.seq);
      } else {
        const expiredTurns = this.expiredTurnsBySession.get(sessionId);
        if (expiredTurns?.has(turnId)) {
          return;
        }

        const prevTurn = this.activeTurnBySession.get(sessionId);
        if (prevTurn && prevTurn !== turnId) {
          if (envelope.seq > 1) {
            this.markTurnExpired(sessionId, turnId);
            return;
          }
          this.markTurnExpired(sessionId, prevTurn);
        }
        this.activeTurnBySession.set(sessionId, turnId);

        const agentKey = envelope.agent_id || "root";
        const watermarkKey = `${sessionId}:${turnId}:${agentKey}`;
        const lastSeq = this.watermarkMap.get(watermarkKey);
        if (lastSeq !== undefined && envelope.seq <= lastSeq) {
          return;
        }
        this.watermarkMap.set(watermarkKey, envelope.seq);
      }
    }

    if (this.highFreqBuffer.isHighFrequencyEvent(envelope.event)) {
      this.highFreqBuffer.bufferEvent(sessionId, messageId, envelope);
      this.highFreqBuffer.scheduleFlush();
    } else {
      this.flush();
      routeControlEvent(
        {
          registerToolCall: (sid, mid, tcId, name) =>
            this.highFreqBuffer.registerToolCall(sid, mid, tcId, name),
          deleteToolCall: (sid, mid, tcId) =>
            this.highFreqBuffer.deleteToolCall(sid, mid, tcId),
          clearToolArgBuffersForSession: (sid) =>
            this.highFreqBuffer.clearToolArgBuffersForSession(sid),
        },
        sessionId,
        messageId,
        envelope,
        context
      );
      if (
        !isSubagentChannelFrame &&
        (envelope.event === "done" || envelope.event === "error") &&
        typeof envelope.seq === "number" &&
        envelope.seq >= 0 &&
        envelope.turn_id
      ) {
        this.markTurnExpired(sessionId, envelope.turn_id);
        if (this.activeTurnBySession.get(sessionId) === envelope.turn_id) {
          this.activeTurnBySession.delete(sessionId);
        }
      }
    }
  }

  public flush(): void {
    this.highFreqBuffer.flush();
  }

  public clearSession(sessionId: string): void {
    this.flush();
    const prefix = `${sessionId}:`;
    for (const key of Array.from(this.watermarkMap.keys())) {
      if (key.startsWith(prefix)) {
        this.watermarkMap.delete(key);
      }
    }
    this.activeTurnBySession.delete(sessionId);
    this.expiredTurnsBySession.delete(sessionId);
    this.highFreqBuffer.clearToolArgBuffersForSession(sessionId);
  }

  public reset(): void {
    this.watermarkMap.clear();
    this.activeTurnBySession.clear();
    this.expiredTurnsBySession.clear();
    this.highFreqBuffer.reset();
  }
}

export const streamDispatcher = new StreamDispatcher();
