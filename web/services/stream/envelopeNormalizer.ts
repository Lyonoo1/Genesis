import {
  StreamChannel,
  StreamEnvelope,
  isStreamEnvelope,
} from "@/types/stream";
import type {
  SubagentMode,
  SubagentStatus,
  WorkspaceLockSnapshot,
} from "@/stores/useWorkbenchStore";

export interface DispatchContext {
  sessionId: string;
  messageId: string;
  turnStartTime?: number;
}

export function normalizeSubagentMode(raw?: unknown): SubagentMode {
  const val = String(raw || "").toLowerCase();
  if (val === "code_worker") return "code_worker";
  if (val === "verify") return "verify";
  return "explore";
}

export function normalizeSubagentStatus(raw?: unknown): SubagentStatus | undefined {
  if (!raw) return undefined;
  const val = String(raw).toLowerCase();
  if (val === "waiting_lock") return "waiting_lock";
  if (val === "awaiting_approval") return "awaiting_approval";
  if (val === "completed" || val === "success") return "completed";
  if (val === "failed" || val === "error") return "failed";
  if (val === "terminated" || val === "stopped" || val === "cancelled") {
    return "terminated";
  }
  if (
    val === "running" ||
    val === "started" ||
    val === "thinking" ||
    val === "executing_tools" ||
    val === "step_done"
  ) {
    return "running";
  }
  return undefined;
}

export function parseLockSnapshot(raw: unknown): WorkspaceLockSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const rawWrite =
    (obj.write_locks as Record<string, unknown>) ||
    (obj.writeLocks as Record<string, unknown>) ||
    {};
  const rawRead =
    (obj.read_locks as Record<string, unknown>) ||
    (obj.readLocks as Record<string, unknown>) ||
    {};
  const rawQueue = Array.isArray(obj.waiting_queue)
    ? obj.waiting_queue
    : Array.isArray(obj.waitingQueue)
    ? obj.waitingQueue
    : [];

  const writeLocks: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(rawWrite)) {
    if (Array.isArray(v)) writeLocks[k] = v.map((s) => String(s));
  }
  const readLocks: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(rawRead)) {
    if (Array.isArray(v)) readLocks[k] = v.map((s) => String(s));
  }
  const waitingQueue = rawQueue
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      agentId: String(item.agent_id || item.agentId || ""),
      writeScope: Array.isArray(item.write_scope)
        ? item.write_scope.map((s) => String(s))
        : Array.isArray(item.writeScope)
        ? item.writeScope.map((s) => String(s))
        : [],
      waitingOnAgentId: String(
        item.waiting_on_agent_id || item.waitingOnAgentId || ""
      ),
      conflictScope: String(item.conflict_scope || item.conflictScope || ""),
      since: typeof item.since === "number" ? item.since : undefined,
    }))
    .filter((entry) => Boolean(entry.agentId));

  return {
    writeLocks,
    readLocks,
    waitingQueue,
    updatedAt: Date.now(),
  };
}

export function isSubagentId(agentId?: string | null): boolean {
  return Boolean(agentId && agentId !== "root" && agentId !== "main");
}

export function normalizePtySessionId(
  rawSid: unknown,
  fallbackChatSessionId: string
): string {
  const candidate = typeof rawSid === "string" ? rawSid.trim() : "";
  if (candidate) {
    if (candidate.startsWith("pty_") || candidate.startsWith("term-")) {
      return candidate;
    }
    return `pty_${candidate}`;
  }
  const fallback = (fallbackChatSessionId || "default").trim();
  return fallback.startsWith("pty_") ? fallback : `pty_${fallback}`;
}

export function inferChannelByEvent(
  eventName: string,
  dataObj?: Record<string, unknown>
): StreamChannel {
  const explicit = dataObj?.channel;
  if (
    explicit === StreamChannel.CHAT ||
    explicit === StreamChannel.WORKBENCH_DIFF ||
    explicit === StreamChannel.WORKBENCH_PTY ||
    explicit === StreamChannel.PLAN_STATE ||
    explicit === StreamChannel.CONTEXT_TELEMETRY ||
    explicit === StreamChannel.SUBAGENT
  ) {
    return explicit;
  }

  if (eventName === "subagent_progress") return StreamChannel.SUBAGENT;
  if (eventName === "workbench_file_change" || eventName === "workbench_diff") {
    return StreamChannel.WORKBENCH_DIFF;
  }
  if (eventName === "pty_output" || eventName === "terminal_output") {
    return StreamChannel.WORKBENCH_PTY;
  }
  if (eventName === "state_transition" || eventName === "plan_proposed") {
    return StreamChannel.PLAN_STATE;
  }
  if (eventName === "context_telemetry") return StreamChannel.CONTEXT_TELEMETRY;
  return StreamChannel.CHAT;
}

/**
 * 统一解包标准 StreamEnvelope、parseSSEStream 封装帧 ({ event, data: StreamEnvelope }) 及旧版裸 SSE 载荷
 */
export function normalizeEnvelope(
  rawMessage: unknown,
  context?: DispatchContext
): StreamEnvelope<Record<string, unknown>> | null {
  if (!rawMessage || typeof rawMessage !== "object") return null;

  if (isStreamEnvelope(rawMessage)) {
    return rawMessage;
  }

  const wrapper = rawMessage as { event?: string; data?: unknown };
  if (isStreamEnvelope(wrapper.data)) {
    const inner = wrapper.data;
    return {
      ...inner,
      event: inner.event || wrapper.event || "unknown",
    };
  }

  const eventName = wrapper.event || "unknown";
  const dataObj: Record<string, unknown> =
    typeof wrapper.data === "object" && wrapper.data !== null
      ? (wrapper.data as Record<string, unknown>)
      : { raw: wrapper.data };

  return {
    seq: typeof dataObj.seq === "number" ? dataObj.seq : -1,
    turn_id:
      typeof dataObj.turn_id === "string" && dataObj.turn_id
        ? dataObj.turn_id
        : context?.messageId || context?.sessionId || "legacy_turn",
    agent_id:
      typeof dataObj.agent_id === "string" && dataObj.agent_id
        ? dataObj.agent_id
        : "root",
    parent_call_id:
      typeof dataObj.parent_call_id === "string" ? dataObj.parent_call_id : null,
    channel: inferChannelByEvent(eventName, dataObj),
    event: eventName,
    payload: dataObj,
    timestamp:
      typeof dataObj.timestamp === "number" ? dataObj.timestamp : Date.now(),
  };
}
