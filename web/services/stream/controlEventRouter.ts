import {
  AgentLifecycleState,
  StreamChannel,
  type ContextTelemetryPayload,
  type PlanProposedPayload,
  type StateTransitionPayload,
  type StreamEnvelope,
  type WorkbenchDiffPayload,
  type WorkbenchPtyPayload,
} from "@/types/stream";
import { useChatStore } from "@/stores/useChatStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useProcessStore } from "@/stores/useProcessStore";
import { useTodoStore } from "@/stores/useTodoStore";
import { useSessionStore } from "@/stores/useSessionStore";
import {
  useConfirmationStore,
  buildLegacyPermissionEvent,
} from "@/components/agent-confirmation/store/useConfirmationStore";
import type {
  ConfirmationRequestEvent,
  ConfirmationResolvedEvent,
} from "@/components/agent-confirmation/types/protocol";
import { isSubagentId, normalizePtySessionId, type DispatchContext } from "./envelopeNormalizer";
import {
  cleanupSessionSubagents,
  handleRootSpawnAgentResult,
  handleRootSpawnAgentStart,
  handleSubagentToolResult,
  handleSubagentToolStart,
  handleWaitAgentResult,
  recordDiffFromResult,
} from "./subagentChannelRouter";

export interface ControlRouterDeps {
  registerToolCall: (sessionId: string, messageId: string, toolCallId: string, name: string) => void;
  deleteToolCall: (sessionId: string, messageId: string, toolCallId: string) => void;
  clearToolArgBuffersForSession: (sessionId: string) => void;
}

function handlePlanStateChannel(sessionId: string, event: string, payload: Record<string, unknown>): void {
  const chatStore = useChatStore.getState();
  const wbStore = useWorkbenchStore.getState();
  if (event === "plan_proposed") {
    const proposed = payload as unknown as PlanProposedPayload;
    const planText = proposed.plan || "";
    const planId = proposed.plan_id || `plan_${Date.now()}`;
    chatStore.setLifecycleState(AgentLifecycleState.AWAITING_PLAN_APPROVAL, sessionId);
    chatStore.setProposedPlan({ planId, plan: planText, step: proposed.step }, sessionId);
    wbStore.setActivePlanState({ planId, plan: planText, status: "awaiting_approval", step: proposed.step }, sessionId);
  } else if (event === "state_transition") {
    const trans = payload as unknown as StateTransitionPayload;
    if (trans.to_state) chatStore.setLifecycleState(trans.to_state, sessionId);
    if (trans.mode === "plan" || trans.mode === "act") chatStore.setRunMode(trans.mode, sessionId);
  }
}

function handleWorkbenchDiffChannel(
  sessionId: string,
  envelope: StreamEnvelope<Record<string, unknown>>,
  payload: Record<string, unknown>
): void {
  const diffPayload = payload as unknown as WorkbenchDiffPayload;
  if (!diffPayload.path) return;
  const realPatchId = diffPayload.patch_id || diffPayload.snapshot_id || undefined;
  const diffAgentId =
    (typeof diffPayload.agent_id === "string" && isSubagentId(diffPayload.agent_id) ? diffPayload.agent_id : undefined) ||
    (isSubagentId(envelope.agent_id) ? envelope.agent_id : undefined);
  recordDiffFromResult(sessionId, payload, diffAgentId);
  useWorkbenchStore.getState().triggerPreviewReload();
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("genesis:workspace-refresh", {
        detail: { path: diffPayload.path, patchId: realPatchId, agentId: diffAgentId },
      })
    );
  }
}

function handleConfirmationRequired(
  sessionId: string,
  envelope: StreamEnvelope<Record<string, unknown>>,
  payload: Record<string, unknown>
): void {
  const rawAgentId = payload.agent_id !== undefined && payload.agent_id !== null ? String(payload.agent_id).trim() : "";
  const normalizedAgentId = isSubagentId(rawAgentId)
    ? rawAgentId
    : isSubagentId(envelope.agent_id)
    ? envelope.agent_id
    : null;
  const reqEvent: ConfirmationRequestEvent = {
    request_id: String(payload.request_id || ""),
    session_id: String(payload.session_id || sessionId),
    agent_id: normalizedAgentId,
    agent_role: typeof payload.agent_role === "string" && payload.agent_role ? payload.agent_role : null,
    display_name: typeof payload.display_name === "string" && payload.display_name ? payload.display_name : null,
    kind: (payload.kind as ConfirmationRequestEvent["kind"]) || "tool_approval",
    ui_hint: payload.ui_hint as ConfirmationRequestEvent["ui_hint"],
    dismissible: payload.dismissible !== false,
    allow_chat_override: payload.allow_chat_override !== false,
    timeout_ms: typeof payload.timeout_ms === "number" ? payload.timeout_ms : undefined,
    expires_at: typeof payload.expires_at === "string" ? payload.expires_at : undefined,
    items: Array.isArray(payload.items) ? (payload.items as ConfirmationRequestEvent["items"]) : [],
  };
  if (reqEvent.request_id && reqEvent.items.length > 0) {
    useConfirmationStore.getState().enqueue(reqEvent);
  }
}

function handleToolCallResultEvent(
  deps: ControlRouterDeps,
  sessionId: string,
  messageId: string,
  envelope: StreamEnvelope<Record<string, unknown>>,
  payload: Record<string, unknown>,
  effectiveAgentId: string,
  fromSubagent: boolean
): void {
  const name = (payload.name as string) || "";
  const toolCallId = (payload.tool_call_id as string) || "";
  const payloadAgentId = (payload.agent_id as string) || "";
  const isError = Boolean(payload.is_error);
  const rawOutput = payload.result !== undefined ? payload.result : payload.output;
  const resObj = typeof rawOutput === "object" && rawOutput !== null ? (rawOutput as Record<string, unknown>) : undefined;

  if (fromSubagent && (!envelope.parent_call_id || toolCallId !== envelope.parent_call_id) && !name.includes("spawn_agent")) {
    handleSubagentToolResult(sessionId, effectiveAgentId, envelope, toolCallId, name, isError, resObj);
    return;
  }

  const chatStore = useChatStore.getState();
  const wbStore = useWorkbenchStore.getState();
  deps.deleteToolCall(sessionId, messageId, toolCallId);

  if (name.includes("spawn_agent") && resObj) handleRootSpawnAgentResult(sessionId, toolCallId, isError, resObj);
  if (name.includes("close_agent") && resObj?.agent_id) {
    wbStore.markSubagentStopped(String(resObj.agent_id), sessionId);
  } else if (name.includes("wait_agent") && resObj?.completed && typeof resObj.completed === "object") {
    handleWaitAgentResult(sessionId, resObj.completed as Record<string, unknown>);
  }
  if (typeof window !== "undefined" && name.startsWith("workspace__") && !isError) {
    window.dispatchEvent(new CustomEvent("genesis:workspace-refresh"));
  }
  if (resObj) {
    if ((resObj.diff || resObj.unified_diff) && typeof resObj.path === "string" && resObj.path) {
      recordDiffFromResult(sessionId, resObj);
      wbStore.triggerPreviewReload();
    }
    const targetUrl = resObj.url || resObj.detected_url;
    if (targetUrl && typeof targetUrl === "string") wbStore.setPreviewUrl(targetUrl, false, sessionId);
    if (resObj.status === "running_in_background" && typeof resObj.pid === "number") {
      useProcessStore.getState().addProcess({
        pid: resObj.pid,
        command: typeof resObj.command === "string" ? resObj.command : "unknown",
        session_id: sessionId,
      });
    }
  }
  chatStore.updateToolCallResult(sessionId, messageId, {
    toolCallId,
    agentId: payloadAgentId || undefined,
    output: rawOutput,
    latencyMs: typeof payload.latency_ms === "number" ? payload.latency_ms : undefined,
    isError,
  });
}

export function routeControlEvent(
  deps: ControlRouterDeps,
  sessionId: string,
  messageId: string,
  envelope: StreamEnvelope<Record<string, unknown>>,
  context?: DispatchContext
): void {
  const payload = envelope.payload || {};
  const event = envelope.event;
  const channel = envelope.channel;
  const chatStore = useChatStore.getState();
  const wbStore = useWorkbenchStore.getState();

  if (channel === StreamChannel.PLAN_STATE || event === "plan_proposed" || event === "state_transition") {
    handlePlanStateChannel(sessionId, event, payload);
    return;
  }
  if (channel === StreamChannel.CONTEXT_TELEMETRY || event === "context_telemetry") {
    chatStore.setContextTelemetry(payload as unknown as ContextTelemetryPayload, sessionId);
    return;
  }
  if (channel === StreamChannel.WORKBENCH_DIFF || event === "workbench_file_change" || event === "workbench_diff") {
    handleWorkbenchDiffChannel(sessionId, envelope, payload);
    return;
  }
  if (channel === StreamChannel.WORKBENCH_PTY) {
    const ptyPayload = payload as unknown as WorkbenchPtyPayload;
    const chunk = ptyPayload.chunk || ptyPayload.output || "";
    if (chunk) {
      const ptySid = normalizePtySessionId(ptyPayload.pty_session_id || ptyPayload.session_id, sessionId);
      wbStore.appendPtyBuffer(ptySid, chunk);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("genesis:pty-output", { detail: { ptySessionId: ptySid, chunk } }));
      }
    }
    return;
  }

  const effectiveAgentId = (typeof payload.agent_id === "string" && payload.agent_id) || envelope.agent_id || "root";
  const fromSubagent = isSubagentId(effectiveAgentId);

  switch (event) {
    case "session_info":
      if (payload.mode === "plan" || payload.mode === "act") chatStore.setRunMode(payload.mode, sessionId);
      break;
    case "tool_call_start":
    case "tool_start": {
      const name = (payload.name as string) || "";
      const toolCallId = (payload.tool_call_id as string) || `tc_${Date.now()}`;
      const args = (payload.args || payload.arguments || {}) as Record<string, unknown>;
      if (fromSubagent && (!envelope.parent_call_id || toolCallId !== envelope.parent_call_id)) {
        handleSubagentToolStart(sessionId, effectiveAgentId, envelope, toolCallId, name, args);
        break;
      }
      deps.registerToolCall(sessionId, messageId, toolCallId, name);
      if (name.includes("spawn_agent")) handleRootSpawnAgentStart(sessionId, toolCallId, args);
      chatStore.appendToolCall(sessionId, messageId, { id: toolCallId, name, args, status: "running" });
      break;
    }
    case "tool_call_result":
    case "tool_result":
      handleToolCallResultEvent(deps, sessionId, messageId, envelope, payload, effectiveAgentId, fromSubagent);
      break;
    case "usage":
      chatStore.updateMessageMetrics(sessionId, messageId, {
        latency_ms: typeof payload.latency_ms === "number" ? payload.latency_ms : undefined,
        tokens: typeof payload.tokens === "number" ? payload.tokens : undefined,
      });
      break;
    case "workbench_preview":
      if (payload?.url) wbStore.setPreviewUrl(String(payload.url), false, sessionId);
      break;
    case "workbench_todos":
      if (Array.isArray(payload?.todos) && (payload.session_id || sessionId)) {
        useTodoStore.getState().setTodos(
          String(payload.session_id || sessionId),
          payload.todos as Array<{ id: string; content: string; status: "pending" | "in_progress" | "completed" }>
        );
      }
      break;
    case "session_title_updated":
      if (payload?.title) {
        useSessionStore.getState().updateSessionDetails(String(payload.session_id || sessionId), {
          title: String(payload.title),
        });
      }
      break;
    case "confirmation_required":
      handleConfirmationRequired(sessionId, envelope, payload);
      break;
    case "confirmation_resolved": {
      const resEvent: ConfirmationResolvedEvent = {
        request_id: String(payload.request_id || ""),
        decision: (payload.decision as ConfirmationResolvedEvent["decision"]) || "dismissed",
      };
      if (resEvent.request_id) useConfirmationStore.getState().resolveRemote(resEvent);
      break;
    }
    case "permission_request":
      useConfirmationStore.getState().enqueue(
        buildLegacyPermissionEvent({
          sessionId: String(payload.session_id || sessionId),
          approvalId: String(payload.approval_id || payload.tool_call_id || ""),
          toolName: String(payload.tool_name || payload.name || ""),
          arguments: (payload.arguments || payload.args || {}) as Record<string, unknown>,
          reason: typeof payload.reason === "string" && payload.reason ? payload.reason : undefined,
        })
      );
      break;
    case "preempted":
      chatStore.setLifecycleState(AgentLifecycleState.INTERRUPTED, sessionId);
      break;
    case "mid_task_steered":
      chatStore.applyMidTaskSteered(sessionId, messageId, (payload.content as string) || "");
      break;
    case "done": {
      if (fromSubagent) break;
      const turnStartTime = context?.turnStartTime || Date.now() - 1000;
      const durationMs =
        payload.duration_ms !== undefined ? Number(payload.duration_ms) : Math.max(100, Date.now() - turnStartTime);
      const tokensObj = payload.tokens as { input?: number; output?: number } | number | undefined;
      const totalTokens =
        typeof tokensObj === "number" ? tokensObj : tokensObj ? (tokensObj.input || 0) + (tokensObj.output || 0) : undefined;
      deps.clearToolArgBuffersForSession(sessionId);
      const currentLifecycle = chatStore.lifecycleStateBySession[sessionId];
      const finalState: AgentLifecycleState =
        payload.state === AgentLifecycleState.AWAITING_PLAN_APPROVAL ||
        currentLifecycle === AgentLifecycleState.AWAITING_PLAN_APPROVAL
          ? AgentLifecycleState.AWAITING_PLAN_APPROVAL
          : AgentLifecycleState.COMPLETED;
      chatStore.applyStreamDone(sessionId, messageId, {
        durationMs,
        totalTokens,
        finalLifecycleState: finalState,
        mode: payload.mode === "plan" || payload.mode === "act" ? payload.mode : undefined,
      });
      break;
    }
    case "system_notice": {
      const levelRaw = String(payload.level || "warning");
      const level: "info" | "warning" | "error" =
        levelRaw === "info" || levelRaw === "error" ? levelRaw : "warning";
      chatStore.updateMessage(sessionId, messageId, {
        system_notice: {
          level,
          reason: typeof payload.reason === "string" ? payload.reason : undefined,
          message: String(payload.message || "任务阶段性暂停"),
          detail: typeof payload.detail === "string" ? payload.detail : undefined,
          steps_taken: typeof payload.steps_taken === "number" ? payload.steps_taken : undefined,
          max_steps: typeof payload.max_steps === "number" ? payload.max_steps : undefined,
          can_continue: Boolean(payload.can_continue),
        },
      });
      break;
    }
    case "error":
      if (fromSubagent) break;
      cleanupSessionSubagents(sessionId, "failed");
      deps.clearToolArgBuffersForSession(sessionId);
      chatStore.applyStreamError(sessionId, messageId, String(payload.message || "服务异常"));
      break;
    default:
      break;
  }
}
