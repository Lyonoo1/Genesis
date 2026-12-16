import type { Message } from "@/types";
import {
  useWorkbenchStore,
  type SubagentPanelTabConfig,
} from "../useWorkbenchStore";
import type { SessionStreamInfo } from "./types";

export const fetchMessagesSeqBySession: Record<string, number> = {};

export function resolveScopeSessionId(sessionId?: string | null): string {
  return sessionId || useWorkbenchStore.getState().activeSessionId || "draft";
}

export function isSessionCurrentlyActive(sessionId?: string | null): boolean {
  if (!sessionId) return true;
  const activeWbSid = useWorkbenchStore.getState().activeSessionId;
  return !activeWbSid || activeWbSid === sessionId;
}

/**
 * 安全收拢指定 session 中所有仍处于 running 状态的子代理实例与步骤，防止界面持续转圈 loading
 */
export function cleanupRunningSubagents(
  sessionId: string,
  targetStatus: "failed" | "terminated" = "failed"
): void {
  try {
    const wb = useWorkbenchStore.getState();
    const currentSessionTabs =
      (sessionId && wb.workbenchBySession[sessionId]?.tabs) || wb.tabs || [];
    for (const t of currentSessionTabs) {
      if (t.kind === "subagent-panel") {
        const panel = t as SubagentPanelTabConfig;
        for (const agent of panel.agents || []) {
          if (
            agent.status === "running" ||
            agent.status === "waiting_lock" ||
            agent.status === "awaiting_approval"
          ) {
            wb.updateAgentInstance(
              agent.id,
              {
                status: targetStatus,
                heldScopes: [],
                waitingOnAgentId: null,
                waitingScope: null,
                summary: agent.summary || "*(已中止)*",
              },
              sessionId
            );
          }
        }
      }
    }
  } catch (e) {
    console.warn("[useChatStore] Failed to cleanup running subagents:", e);
  }
}

export function computeStreamingState(
  streamingSessions: Record<string, SessionStreamInfo>
) {
  const activeKeys = Object.keys(streamingSessions).filter(
    (k) => streamingSessions[k]?.isStreaming
  );
  const isStreaming = activeKeys.length > 0;
  const currentKey = activeKeys[0] || null;
  const current = currentKey ? streamingSessions[currentKey] : null;
  return {
    streamingSessions,
    isStreaming,
    streamingSessionId: currentKey,
    activeStreamingMessageId: current?.activeStreamingMessageId || null,
    abortController: current?.abortController || null,
  };
}

/**
 * 规整会话消息列表：
 * 1. 提取所有 role === "tool" 消息的执行结果，通过 tool_call_id 精准挂载回对应 assistant 的 raw_tool_calls。
 * 2. 剥离裸露在外部的 role === "tool" 与 "system" 协议消息，确保聊天流仅展示用户与助手的对话卡片。
 */
export function normalizeSessionMessages(messages: Message[]): Message[] {
  const toolResultsMap: Record<string, { output: unknown; isError?: boolean }> =
    {};

  for (const m of messages) {
    if (m.role === "tool" && m.tool_call_id) {
      let parsedOutput: unknown = m.content;
      if (typeof m.content === "string") {
        const trimmed = m.content.trim();
        if (
          (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
          (trimmed.startsWith("[") && trimmed.endsWith("]"))
        ) {
          try {
            parsedOutput = JSON.parse(trimmed);
          } catch {
            parsedOutput = m.content;
          }
        }
      }
      toolResultsMap[m.tool_call_id] = {
        output: parsedOutput,
        isError: m.status === "failed",
      };
    }
  }

  const stepMessages: Message[] = [];
  for (const m of messages) {
    if (m.role === "tool" || m.role === "system") {
      continue;
    }

    if (
      m.role === "assistant" &&
      m.raw_tool_calls &&
      m.raw_tool_calls.length > 0
    ) {
      const enrichedTools = m.raw_tool_calls.map((tc) => {
        const res = toolResultsMap[tc.id];
        if (res) {
          return {
            ...tc,
            output: (tc.output !== undefined ? tc.output : res.output) as
              | string
              | Record<string, unknown>
              | undefined,
            status:
              tc.status && tc.status !== "running"
                ? tc.status
                : res.isError
                ? ("failed" as const)
                : ("success" as const),
          };
        }
        return {
          ...tc,
          status:
            m.status === "streaming"
              ? tc.status || ("running" as const)
              : tc.status || ("success" as const),
        };
      });

      stepMessages.push({
        ...m,
        raw_tool_calls: enrichedTools,
      });
    } else {
      stepMessages.push(m);
    }
  }

  const normalized: Message[] = [];
  let lastUserTime = 0;

  for (const item of stepMessages) {
    if (item.role === "user") {
      lastUserTime = item.created_at ? new Date(item.created_at).getTime() : 0;
      normalized.push(item);
      continue;
    }

    if (item.role === "assistant") {
      const prev =
        normalized.length > 0 ? normalized[normalized.length - 1] : null;

      if (prev && prev.role === "assistant") {
        const existingTools = prev.raw_tool_calls || [];
        const newTools = item.raw_tool_calls || [];
        const existingIds = new Set(existingTools.map((t) => t.id));
        const mergedTools = [...existingTools];
        for (const t of newTools) {
          if (!existingIds.has(t.id)) {
            mergedTools.push(t);
            existingIds.add(t.id);
          }
        }

        let mergedContent = prev.content || "";
        const nextContent = item.content ? item.content.trim() : "";
        if (nextContent) {
          if (!mergedContent.trim()) {
            mergedContent = nextContent;
          } else if (!mergedContent.includes(nextContent)) {
            mergedContent = `${mergedContent.trim()}\n\n${nextContent}`;
          }
        }

        let mergedReasoning = prev.reasoning_content || "";
        const nextReasoning = item.reasoning_content
          ? item.reasoning_content.trim()
          : "";
        if (nextReasoning) {
          if (!mergedReasoning.trim()) {
            mergedReasoning = nextReasoning;
          } else if (!mergedReasoning.includes(nextReasoning)) {
            mergedReasoning = `${mergedReasoning.trim()}\n\n${nextReasoning}`;
          }
        }

        let mergedMetrics = item.metrics || prev.metrics;
        if (!mergedMetrics && lastUserTime && item.created_at) {
          const itemTime = new Date(item.created_at).getTime();
          const diffMs = Math.max(200, itemTime - lastUserTime);
          if (diffMs > 0 && diffMs < 300000) {
            mergedMetrics = { latency_ms: diffMs };
          }
        }

        prev.id = item.id;
        prev.content = mergedContent || null;
        prev.reasoning_content = mergedReasoning || null;
        prev.raw_tool_calls = mergedTools.length > 0 ? mergedTools : null;
        prev.metrics = mergedMetrics;
        if (item.created_at) {
          prev.created_at = item.created_at;
        }
        if (item.status === "failed") {
          prev.status = "failed";
        }
        continue;
      }

      if (!item.metrics && lastUserTime && item.created_at) {
        const itemTime = new Date(item.created_at).getTime();
        const diffMs = Math.max(200, itemTime - lastUserTime);
        if (diffMs > 0 && diffMs < 300000) {
          item.metrics = { latency_ms: diffMs };
        }
      }

      normalized.push({ ...item });
    }
  }

  return normalized;
}
