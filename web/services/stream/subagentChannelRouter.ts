import type { StreamEnvelope } from "@/types/stream";
import {
  useWorkbenchStore,
  type BatchedSubagentUpdate,
  type SubagentInstance,
  type SubagentPanelTabConfig,
} from "@/stores/useWorkbenchStore";
import { normalizeSubagentMode, normalizeSubagentStatus } from "./envelopeNormalizer";

export function recordDiffFromResult(
  sessionId: string,
  resObj: Record<string, unknown>,
  agentId?: string
): void {
  const diffStr = resObj.diff || resObj.unified_diff;
  const filePath = typeof resObj.path === "string" ? resObj.path : "";
  if (!diffStr || typeof diffStr !== "string" || !filePath) return;
  const realPatchId =
    typeof resObj.patch_id === "string" && resObj.patch_id ? resObj.patch_id : undefined;
  useWorkbenchStore.getState().recordFileDiff(
    {
      path: filePath,
      name:
        (typeof resObj.name === "string" && resObj.name) ||
        filePath.split("/").pop() ||
        "modified_file",
      additions: typeof resObj.additions === "number" ? resObj.additions : 0,
      deletions: typeof resObj.deletions === "number" ? resObj.deletions : 0,
      originalContent:
        typeof resObj.original_content === "string" ? resObj.original_content : "",
      modifiedContent:
        typeof resObj.modified_content === "string" ? resObj.modified_content : "",
      unifiedDiff: diffStr,
      ...(realPatchId ? { patchId: realPatchId, patch_id: realPatchId } : {}),
      ...(agentId ? { agentId } : {}),
      status: "pending",
    },
    sessionId
  );
}

export function findSubagent(sessionId: string, agentId: string): SubagentInstance | null {
  const wb = useWorkbenchStore.getState();
  const tabs = wb.workbenchBySession[sessionId]?.tabs || wb.tabs || [];
  const panel = tabs.find((t): t is SubagentPanelTabConfig => t.kind === "subagent-panel");
  return panel?.agents?.find((a) => a.id === agentId) || null;
}

export function formatToolArgsPreview(name: string, args: Record<string, unknown>): string | undefined {
  if (args.path) return String(args.path);
  if (args.query) return `query: ${String(args.query)}`;
  if (args.pattern) return `pattern: ${String(args.pattern)}`;
  if (args.command) return `$ ${String(args.command).slice(0, 80)}`;
  if (name) return name.replace(/^workspace__/, "");
  return undefined;
}

export function formatToolResultPreview(name: string, resObj?: Record<string, unknown>): string | undefined {
  if (!resObj) return undefined;
  if (typeof resObj.message === "string") return resObj.message.slice(0, 120);
  if (typeof resObj.path === "string") {
    if (typeof resObj.additions === "number" || typeof resObj.deletions === "number") {
      return `${resObj.path} (+${Number(resObj.additions || 0)}/-${Number(resObj.deletions || 0)})`;
    }
    return resObj.path;
  }
  if (typeof resObj.stdout === "string" && resObj.stdout.trim()) return resObj.stdout.trim().slice(0, 120);
  if (Array.isArray(resObj.matches)) return `命中 ${resObj.matches.length} 处匹配`;
  if (Array.isArray(resObj.files)) return `找到 ${resObj.files.length} 个文件`;
  return name ? `${name.replace(/^workspace__/, "")} 完成` : undefined;
}

export function handleSubagentToolStart(
  sessionId: string,
  effectiveAgentId: string,
  envelope: StreamEnvelope<Record<string, unknown>>,
  toolCallId: string,
  name: string,
  args: Record<string, unknown>
): void {
  const targetAgent = findSubagent(sessionId, effectiveAgentId);
  const nextIdx = (targetAgent?.steps?.length || 0) + 1;
  useWorkbenchStore.getState().applyBatchedSubagentFrame(sessionId, [
    {
      agentId: effectiveAgentId,
      parentCallId: envelope.parent_call_id || undefined,
      status: "running",
      step: {
        index: nextIdx,
        toolCallId,
        toolName: name || "tool",
        status: "running",
        preview: formatToolArgsPreview(name, args),
      },
    },
  ]);
}

export function handleSubagentToolResult(
  sessionId: string,
  effectiveAgentId: string,
  envelope: StreamEnvelope<Record<string, unknown>>,
  toolCallId: string,
  name: string,
  isError: boolean,
  resObj?: Record<string, unknown>
): void {
  const wbStore = useWorkbenchStore.getState();
  const targetAgent = findSubagent(sessionId, effectiveAgentId);
  const matchedStep = targetAgent?.steps?.find((s) => s.toolCallId === toolCallId);
  const stepIndex = matchedStep?.index || targetAgent?.steps?.length || 1;
  const preview = isError ? String(resObj?.error || "执行失败") : formatToolResultPreview(name, resObj);
  const modifiedFilePath =
    !isError &&
    (name.includes("write_file") || name.includes("edit_file") || name.includes("delete_file")) &&
    typeof resObj?.path === "string" &&
    resObj.path
      ? resObj.path
      : undefined;

  if (resObj && !isError) recordDiffFromResult(sessionId, resObj, effectiveAgentId);

  wbStore.applyBatchedSubagentFrame(sessionId, [
    {
      agentId: effectiveAgentId,
      parentCallId: envelope.parent_call_id || undefined,
      ...(modifiedFilePath ? { modifiedFiles: [modifiedFilePath] } : {}),
      step: {
        index: stepIndex,
        toolCallId,
        toolName: name || matchedStep?.toolName || "tool",
        status: "done",
        preview,
      },
    },
  ]);
}

export function handleRootSpawnAgentStart(
  sessionId: string,
  toolCallId: string,
  args: Record<string, unknown>
): void {
  try {
    const mode = normalizeSubagentMode(args.mode);
    const taskPrompt =
      typeof args.task === "string" ? args.task : typeof args.prompt === "string" ? args.prompt : "";
    const writeScope = Array.isArray(args.write_scope)
      ? args.write_scope.map((s: unknown) => String(s))
      : undefined;
    useWorkbenchStore.getState().addAgentInstance(toolCallId, mode, taskPrompt, sessionId, {
      parentCallId: toolCallId,
      writeScope,
      maxSteps: typeof args.max_steps === "number" ? args.max_steps : 12,
    });
  } catch (e) {
    console.warn("[StreamDispatcher] Failed to init subagent:", e);
  }
}

export function handleRootSpawnAgentResult(
  sessionId: string,
  toolCallId: string,
  isError: boolean,
  resObj: Record<string, unknown>
): void {
  const wbStore = useWorkbenchStore.getState();
  const realAgentId = typeof resObj.agent_id === "string" ? resObj.agent_id : "";
  if (realAgentId) {
    wbStore.bindSubagentId(
      toolCallId,
      realAgentId,
      {
        agentType: resObj.mode ? normalizeSubagentMode(resObj.mode) : undefined,
        displayName:
          typeof resObj.display_name === "string" && resObj.display_name ? resObj.display_name : undefined,
        writeScope: Array.isArray(resObj.write_scope)
          ? resObj.write_scope.map((s: unknown) => String(s))
          : undefined,
        waitingOnAgentId:
          typeof resObj.waiting_on_agent_id === "string" && resObj.waiting_on_agent_id
            ? resObj.waiting_on_agent_id
            : undefined,
        waitingScope:
          typeof resObj.waiting_scope === "string" && resObj.waiting_scope ? resObj.waiting_scope : undefined,
        status: isError ? "failed" : normalizeSubagentStatus(resObj.status) || "running",
      },
      sessionId
    );
  } else if (isError) {
    wbStore.updateAgentInstance(
      toolCallId,
      { status: "failed", summary: String(resObj.error || "派发失败") },
      sessionId
    );
  }
}

export function handleWaitAgentResult(sessionId: string, completedMap: Record<string, unknown>): void {
  const updates: BatchedSubagentUpdate[] = [];
  for (const [aid, rawInfo] of Object.entries(completedMap)) {
    if (!rawInfo || typeof rawInfo !== "object") continue;
    const info = rawInfo as Record<string, unknown>;
    const mappedStatus = normalizeSubagentStatus(info.status) || "completed";
    const summaryText =
      typeof info.full_summary === "string" && info.full_summary
        ? info.full_summary
        : typeof info.summary === "string"
        ? info.summary
        : undefined;
    updates.push({
      agentId: aid,
      status: mappedStatus,
      summary: mappedStatus === "completed" ? summaryText : undefined,
      tokensUsed: typeof info.tokens_used === "number" ? info.tokens_used : undefined,
      durationMs: typeof info.duration_ms === "number" ? info.duration_ms : undefined,
      modifiedFiles: Array.isArray(info.modified_files)
        ? info.modified_files.map((f: unknown) => String(f)).filter(Boolean)
        : undefined,
      errorMessage: typeof info.error === "string" && info.error ? info.error : undefined,
      errorCode: typeof info.error_code === "string" && info.error_code ? info.error_code : undefined,
      currentStep: typeof info.steps_taken === "number" ? info.steps_taken : undefined,
    });
  }
  if (updates.length > 0) {
    useWorkbenchStore.getState().applyBatchedSubagentFrame(sessionId, updates);
  }
}

export function cleanupSessionSubagents(sessionId: string, targetStatus: "failed" | "completed"): void {
  try {
    const wb = useWorkbenchStore.getState();
    const tabs = (sessionId && wb.workbenchBySession[sessionId]?.tabs) || wb.tabs || [];
    for (const t of tabs) {
      if (t.kind !== "subagent-panel") continue;
      for (const agent of (t as SubagentPanelTabConfig).agents || []) {
        if (
          agent.status === "running" ||
          agent.status === "waiting_lock" ||
          agent.status === "awaiting_approval"
        ) {
          wb.updateAgentInstance(
            agent.id,
            { status: targetStatus, summary: agent.summary || (targetStatus === "failed" ? "*(已中止)*" : undefined) },
            sessionId
          );
        }
      }
    }
  } catch (e) {
    console.warn("[StreamDispatcher] Failed to cleanup subagents:", e);
  }
}
