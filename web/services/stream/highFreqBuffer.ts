import type { StreamEnvelope } from "@/types/stream";
import {
  useChatStore,
  type BatchedChatFrame,
  type SubagentToolCallSyncItem,
} from "@/stores/useChatStore";
import {
  useWorkbenchStore,
  type BatchedSubagentUpdate,
} from "@/stores/useWorkbenchStore";
import {
  isSubagentId,
  normalizePtySessionId,
  normalizeSubagentMode,
  normalizeSubagentStatus,
  parseLockSnapshot,
} from "./envelopeNormalizer";

export interface HighFreqBuffer {
  sessionId: string;
  messageId: string;
  textDelta: string;
  reasoningDelta: string;
  toolCallDeltas: Record<string, string>;
  subagentUpdates: Map<string, BatchedSubagentUpdate>;
  ptyChunks: Map<string, string[]>;
}

export function isHighFrequencyEvent(event: string): boolean {
  return (
    event === "text_delta" ||
    event === "reasoning_delta" ||
    event === "tool_call_delta" ||
    event === "pty_output" ||
    event === "terminal_output" ||
    event === "subagent_progress"
  );
}

const s = (v: unknown): string => (typeof v === "string" ? v : "");
const os = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const on = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const sl = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.map((x) => String(x)) : undefined;

export class HighFreqBatchBuffer {
  public buffers: Map<string, HighFreqBuffer> = new Map();
  public toolCallArgBuffers: Map<string, string> = new Map();
  public toolCallNames: Map<string, string> = new Map();
  private rafId: number | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private isFlushScheduled = false;

  public isHighFrequencyEvent(event: string): boolean {
    return isHighFrequencyEvent(event);
  }

  public registerToolCall(sessionId: string, messageId: string, toolCallId: string, name: string): void {
    const argKey = `${sessionId}:${messageId}:${toolCallId}`;
    this.toolCallNames.set(argKey, name);
    this.toolCallArgBuffers.set(argKey, "");
  }

  public deleteToolCall(sessionId: string, messageId: string, toolCallId: string): void {
    const argKey = `${sessionId}:${messageId}:${toolCallId}`;
    this.toolCallArgBuffers.delete(argKey);
    this.toolCallNames.delete(argKey);
  }

  public bufferEvent(
    sessionId: string,
    messageId: string,
    envelope: StreamEnvelope<Record<string, unknown>>
  ): void {
    const bufferKey = `${sessionId}:${messageId}`;
    let buf = this.buffers.get(bufferKey);
    if (!buf) {
      buf = {
        sessionId,
        messageId,
        textDelta: "",
        reasoningDelta: "",
        toolCallDeltas: {},
        subagentUpdates: new Map(),
        ptyChunks: new Map(),
      };
      this.buffers.set(bufferKey, buf);
    }

    const payload = envelope.payload || {};
    const event = envelope.event;
    const effectiveAgentId = os(payload.agent_id) || envelope.agent_id || "root";
    const fromSubagent = isSubagentId(effectiveAgentId);

    if (event === "text_delta" || event === "reasoning_delta") {
      const delta = s(payload.delta) || s(payload.text);
      if (!delta) return;
      if (fromSubagent) {
        const prev = buf.subagentUpdates.get(effectiveAgentId) || {
          agentId: effectiveAgentId,
          parentCallId: envelope.parent_call_id || undefined,
        };
        buf.subagentUpdates.set(effectiveAgentId, {
          ...prev,
          parentCallId: prev.parentCallId || envelope.parent_call_id || undefined,
          ...(event === "text_delta"
            ? { summaryDelta: (prev.summaryDelta || "") + delta }
            : { thinkingDelta: (prev.thinkingDelta || "") + delta }),
        });
      } else if (event === "text_delta") {
        buf.textDelta += delta;
      } else {
        buf.reasoningDelta += delta;
      }
      return;
    }

    if (event === "tool_call_delta") {
      const tcId = (payload.tool_call_id as string) || "unknown";
      const delta = s(payload.delta);
      if (delta) {
        buf.toolCallDeltas[tcId] = (buf.toolCallDeltas[tcId] || "") + delta;
        const argKey = `${sessionId}:${messageId}:${tcId}`;
        this.toolCallArgBuffers.set(argKey, (this.toolCallArgBuffers.get(argKey) || "") + delta);
      }
      return;
    }

    if (event === "pty_output" || event === "terminal_output") {
      const ptySid = normalizePtySessionId(payload.pty_session_id || payload.session_id, sessionId);
      const chunk = s(payload.chunk) || s(payload.output);
      if (chunk) {
        const list = buf.ptyChunks.get(ptySid) || [];
        list.push(chunk);
        buf.ptyChunks.set(ptySid, list);
      }
      return;
    }

    if (event === "subagent_progress") {
      this.bufferSubagentProgress(buf, envelope, payload, effectiveAgentId, fromSubagent);
    }
  }

  private bufferSubagentProgress(
    buf: HighFreqBuffer,
    envelope: StreamEnvelope<Record<string, unknown>>,
    p: Record<string, unknown>,
    effectiveAgentId: string,
    fromSubagent: boolean
  ): void {
    const agentId = os(p.agent_id) || (fromSubagent ? effectiveAgentId : "unknown");
    if (agentId === "unknown") return;
    const prev = buf.subagentUpdates.get(agentId) || {
      agentId,
      parentCallId: envelope.parent_call_id || undefined,
    };
    const rawMode = p.mode || p.agent_type;
    const deltaThinking = s(p.thinking_delta);
    const fullThinking = os(p.thinking) || os(p.thinking_content);
    const mappedStatus = normalizeSubagentStatus(p.status);
    const fullSummary =
      os(p.full_summary) ||
      (mappedStatus === "completed" ? os(p.summary_preview) : undefined) ||
      prev.summary;
    const hasStep =
      typeof p.step === "number" &&
      p.step > 0 &&
      (p.status === "executing_tools" ||
        p.status === "step_done" ||
        (Array.isArray(p.tool_calls) && p.tool_calls.length > 0));

    buf.subagentUpdates.set(agentId, {
      ...prev,
      parentCallId: prev.parentCallId || envelope.parent_call_id || undefined,
      agentType: rawMode ? normalizeSubagentMode(rawMode) : prev.agentType,
      displayName: os(p.display_name) || prev.displayName,
      writeScope: sl(p.write_scope) ?? prev.writeScope,
      heldScopes: sl(p.held_scopes) ?? prev.heldScopes,
      waitingOnAgentId:
        p.waiting_on_agent_id !== undefined
          ? p.waiting_on_agent_id ? String(p.waiting_on_agent_id) : null
          : prev.waitingOnAgentId,
      waitingScope:
        p.waiting_scope !== undefined
          ? p.waiting_scope ? String(p.waiting_scope) : null
          : prev.waitingScope,
      taskPrompt: os(p.task_prompt) || prev.taskPrompt,
      thinking: fullThinking !== undefined ? fullThinking : prev.thinking,
      thinkingDelta: deltaThinking ? (prev.thinkingDelta || "") + deltaThinking : prev.thinkingDelta,
      status: mappedStatus || prev.status,
      currentStep: on(p.step) ?? prev.currentStep,
      maxSteps: on(p.max_steps) ?? prev.maxSteps,
      tokensUsed: on(p.tokens_used) ?? prev.tokensUsed,
      durationMs: on(p.duration_ms) ?? prev.durationMs,
      modifiedFiles: sl(p.modified_files)?.filter(Boolean) ?? prev.modifiedFiles,
      lockSnapshot: parseLockSnapshot(p.lock_snapshot) || prev.lockSnapshot,
      summary: fullSummary,
      errorMessage: os(p.error_message) || os(p.error) || prev.errorMessage,
      errorCode: os(p.error_code) || prev.errorCode,
      step: hasStep
        ? {
            index: p.step as number,
            toolName: (Array.isArray(p.tool_calls) && p.tool_calls[0]) || "tool",
            status: p.status === "step_done" || p.status === "completed" ? "done" : "running",
            preview: os(p.summary_preview),
            thinking: fullThinking || deltaThinking || undefined,
          }
        : prev.step,
    });
  }

  public scheduleFlush(): void {
    if (this.isFlushScheduled) return;
    this.isFlushScheduled = true;
    const isBrowser = typeof window !== "undefined";
    const isHidden = isBrowser && typeof document !== "undefined" && document.hidden;
    if (isBrowser && !isHidden && typeof window.requestAnimationFrame === "function") {
      this.rafId = window.requestAnimationFrame(() => this.runFlushCycle());
    } else {
      this.timerId = setTimeout(() => this.runFlushCycle(), 16);
    }
  }

  private runFlushCycle(): void {
    this.rafId = null;
    this.timerId = null;
    this.isFlushScheduled = false;
    this.flush();
  }

  public flush(): void {
    if (this.rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    this.isFlushScheduled = false;
    if (this.buffers.size === 0) return;

    const pendingEntries = Array.from(this.buffers.values());
    this.buffers.clear();
    const chatStore = useChatStore.getState();
    const wbStore = useWorkbenchStore.getState();

    for (const buf of pendingEntries) {
      const parsedToolCallArgs = this.parseAccumulatedToolArgs(buf);
      const deltaIds = Object.keys(buf.toolCallDeltas);
      if (buf.textDelta || buf.reasoningDelta || deltaIds.length > 0 || Object.keys(parsedToolCallArgs).length > 0) {
        const frame: BatchedChatFrame = {
          sessionId: buf.sessionId,
          messageId: buf.messageId,
          textDelta: buf.textDelta || undefined,
          reasoningDelta: buf.reasoningDelta || undefined,
          toolCallDeltas: deltaIds.length > 0 ? buf.toolCallDeltas : undefined,
          parsedToolCallArgs: Object.keys(parsedToolCallArgs).length > 0 ? parsedToolCallArgs : undefined,
        };
        chatStore.applyBatchedStreamFrame(frame);
      }
      if (buf.subagentUpdates.size > 0) {
        const updates = Array.from(buf.subagentUpdates.values());
        wbStore.applyBatchedSubagentFrame(buf.sessionId, updates);
        chatStore.syncSubagentToolCalls(
          buf.sessionId,
          updates.map((u): SubagentToolCallSyncItem => ({
            agentId: u.agentId,
            parentCallId: u.parentCallId,
            status: u.status,
            summary: u.summary,
            taskPrompt: u.taskPrompt,
            agentType: u.agentType,
            writeScope: u.writeScope,
          }))
        );
      }
      if (buf.ptyChunks.size > 0) {
        for (const [ptySid, chunks] of Array.from(buf.ptyChunks.entries())) {
          const merged = chunks.join("");
          wbStore.appendPtyBuffer(ptySid, merged);
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("genesis:pty-output", { detail: { ptySessionId: ptySid, chunk: merged } })
            );
          }
        }
      }
    }
  }

  private parseAccumulatedToolArgs(buf: HighFreqBuffer): Record<string, Record<string, unknown>> {
    const parsedToolCallArgs: Record<string, Record<string, unknown>> = {};
    for (const tcId of Object.keys(buf.toolCallDeltas)) {
      const argKey = `${buf.sessionId}:${buf.messageId}:${tcId}`;
      const accumulated = this.toolCallArgBuffers.get(argKey);
      if (!accumulated) continue;
      try {
        const parsed: unknown = JSON.parse(accumulated);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
        const parsedObj = parsed as Record<string, unknown>;
        parsedToolCallArgs[tcId] = parsedObj;
        const tcName = this.toolCallNames.get(argKey) || "";
        if (tcName.includes("spawn_agent")) {
          const prev = buf.subagentUpdates.get(tcId) || { agentId: tcId, parentCallId: tcId };
          const rawMode = parsedObj.mode || parsedObj.agent_type;
          const writeScope = sl(parsedObj.write_scope);
          buf.subagentUpdates.set(tcId, {
            ...prev,
            parentCallId: prev.parentCallId || tcId,
            agentType: rawMode ? normalizeSubagentMode(rawMode) : prev.agentType,
            taskPrompt: os(parsedObj.task) || os(parsedObj.task_prompt) || os(parsedObj.prompt) || prev.taskPrompt,
            writeScope: writeScope && writeScope.length > 0 ? writeScope : prev.writeScope,
            maxSteps: on(parsedObj.max_steps) ?? prev.maxSteps,
          });
        }
      } catch {
        // 仍在流式拼接 JSON 中，等待后续分片
      }
    }
    return parsedToolCallArgs;
  }

  public clearToolArgBuffersForSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of Array.from(this.toolCallArgBuffers.keys())) {
      if (key.startsWith(prefix)) this.toolCallArgBuffers.delete(key);
    }
    for (const key of Array.from(this.toolCallNames.keys())) {
      if (key.startsWith(prefix)) this.toolCallNames.delete(key);
    }
  }

  public reset(): void {
    this.flush();
    this.toolCallArgBuffers.clear();
    this.toolCallNames.clear();
    this.buffers.clear();
  }
}
