import type { StoreApi } from "zustand";
import type { AttachedContextItem, Message, ToolCallItem } from "@/types";
import type { AgentLifecycleState, ContextTelemetryPayload } from "@/types/stream";
import type { SubagentMode, SubagentStatus } from "../useWorkbenchStore";

export type { AttachedContextItem };

export interface BatchedChatFrame {
  sessionId: string;
  messageId: string;
  textDelta?: string;
  reasoningDelta?: string;
  toolCallDeltas?: Record<string, string>;
  parsedToolCallArgs?: Record<string, Record<string, unknown>>;
}

export interface SubagentToolCallSyncItem {
  agentId: string;
  parentCallId?: string;
  status?: SubagentStatus;
  summary?: string;
  taskPrompt?: string;
  agentType?: SubagentMode;
  writeScope?: string[];
}

export interface QueuedSteeringItem {
  id: string;
  content: string;
  createdAt: number;
  status: "queued" | "guided";
}

export interface SessionStreamInfo {
  isStreaming: boolean;
  activeStreamingMessageId: string | null;
  abortController: AbortController | null;
}

export interface MessagesSlice {
  messagesBySession: Record<string, Message[]>;
  getMessages: (sessionId: string) => Message[];
  addMessage: (sessionId: string, message: Message) => void;
  updateMessage: (
    sessionId: string,
    messageId: string,
    updates: Partial<Message>
  ) => void;
  editAndResendMessage: (
    sessionId: string,
    messageId: string,
    newContent: string
  ) => Promise<void>;
  regenerateAssistantMessage: (
    sessionId: string,
    messageId: string
  ) => Promise<void>;
  switchSession: (newSessionId: string) => void;
  fetchMessages: (sessionId: string) => Promise<void>;
  setMessages: (sessionId: string, messages: Message[]) => void;
}

export interface SteeringSlice {
  steeringQueueBySession: Record<string, QueuedSteeringItem[]>;
  enqueueSteering: (sessionId: string, content: string) => Promise<boolean>;
  guideSteeringItem: (sessionId: string, id: string) => Promise<boolean>;
  removeSteeringItem: (sessionId: string, id: string) => void;
  clearSteeringQueue: (sessionId: string) => void;
  reorderSteeringQueue: (
    sessionId: string,
    fromIndex: number,
    toIndex: number
  ) => void;
  sendSteerMessage: (sessionId: string, content: string) => Promise<boolean>;
}

export interface ComposerContextSlice {
  runModeBySession: Record<string, "plan" | "act">;
  swarmModeBySession: Record<string, boolean>;
  lifecycleStateBySession: Record<string, AgentLifecycleState>;
  proposedPlanBySession: Record<
    string,
    { planId: string; plan: string; step?: number } | null
  >;
  contextTelemetryBySession: Record<string, ContextTelemetryPayload | null>;
  attachedContextsBySession: Record<string, AttachedContextItem[]>;

  runMode: "plan" | "act";
  lifecycleState: AgentLifecycleState;
  proposedPlan: { planId: string; plan: string; step?: number } | null;
  contextTelemetry: ContextTelemetryPayload | null;

  setRunMode: (mode: "plan" | "act", sessionId?: string) => void;
  setSwarmMode: (enabled: boolean, sessionId?: string) => void;
  setLifecycleState: (state: AgentLifecycleState, sessionId?: string) => void;
  setProposedPlan: (
    plan: { planId: string; plan: string; step?: number } | null,
    sessionId?: string
  ) => void;
  setContextTelemetry: (
    telemetry: ContextTelemetryPayload | null,
    sessionId?: string
  ) => void;
  submitPlanDecision: (
    sessionId: string,
    approved: boolean,
    feedback?: string,
    autoContinue?: boolean
  ) => Promise<boolean>;

  addAttachedContext: (item: AttachedContextItem, sessionId?: string) => void;
  removeAttachedContext: (id: string, sessionId?: string) => void;
  clearAttachedContexts: (sessionId?: string) => void;
  getAttachedContexts: (sessionId?: string) => AttachedContextItem[];
}

export interface StreamFrameSlice {
  streamingSessions: Record<string, SessionStreamInfo>;
  isStreamingForSession: (sessionId?: string | null) => boolean;
  getActiveStreamingMessageId: (sessionId?: string | null) => string | null;

  isStreaming: boolean;
  activeStreamingMessageId: string | null;
  streamingSessionId: string | null;
  abortController: AbortController | null;

  applyBatchedStreamFrame: (frame: BatchedChatFrame) => void;
  appendToolCall: (
    sessionId: string,
    messageId: string,
    toolCall: ToolCallItem
  ) => void;
  updateToolCallResult: (
    sessionId: string,
    messageId: string,
    params: {
      toolCallId: string;
      agentId?: string;
      output: unknown;
      latencyMs?: number;
      isError: boolean;
    }
  ) => void;
  syncSubagentToolCalls: (
    sessionId: string,
    items: SubagentToolCallSyncItem[]
  ) => void;
  updateMessageMetrics: (
    sessionId: string,
    messageId: string,
    metrics: { latency_ms?: number; tokens?: number }
  ) => void;
  applyMidTaskSteered: (
    sessionId: string,
    messageId: string,
    steerText: string
  ) => void;
  applyStreamDone: (
    sessionId: string,
    messageId: string,
    params: {
      durationMs: number;
      totalTokens?: number;
      finalLifecycleState: AgentLifecycleState;
      mode?: "plan" | "act";
    }
  ) => void;
  applyStreamError: (
    sessionId: string,
    messageId: string,
    errorMessage: string
  ) => void;

  sendStreamMessage: (
    sessionId: string,
    content: string,
    skillId?: string | null,
    parentId?: string | null,
    mode?: "plan" | "act",
    swarmMode?: boolean,
    attachedContexts?: AttachedContextItem[]
  ) => Promise<void>;
  stopGeneration: (sessionId: string) => Promise<void>;
  resetChatStore: () => void;
}

export type ChatState = MessagesSlice &
  SteeringSlice &
  ComposerContextSlice &
  StreamFrameSlice;

export type ChatSetState = StoreApi<ChatState>["setState"];
export type ChatGetState = StoreApi<ChatState>["getState"];
