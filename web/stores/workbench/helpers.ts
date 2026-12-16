import type { Message } from "@/types";
import { useChatStore } from "../useChatStore";
import type {
  DiffFileItem,
  SessionWorkbenchData,
  SubagentInstance,
  SubagentMode,
  SubagentStep,
  WorkbenchState,
  WorkbenchTab,
} from "./types";

export const DEFAULT_INITIAL_SESSION = "draft";
const MAX_PERSISTED_SESSIONS = 20;

function extractTaskFocus(taskPrompt: string): string | null {
  if (!taskPrompt) return null;
  const fileMatch = taskPrompt.match(
    /[a-zA-Z0-9_.-]+\.(?:json|toml|txt|ts|tsx|js|jsx|py|yaml|yml)/i
  );
  if (fileMatch && fileMatch[0].length < 24) {
    return fileMatch[0];
  }
  const pathMatch = taskPrompt.match(
    /(?:[a-zA-Z0-9_-]+\/)+[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?/
  );
  if (pathMatch) {
    const parts = pathMatch[0].split("/").filter(Boolean);
    const lastPart = parts[parts.length - 1];
    if (lastPart && lastPart.length < 20) {
      return lastPart.replace(/\.[^/.]+$/, "");
    }
  }
  const bracketMatch = taskPrompt.match(/[【「“"']([^【】「」“”"'\s]{2,10})[】」”"']/);
  if (bracketMatch && bracketMatch[1]) {
    return bracketMatch[1];
  }
  const lower = taskPrompt.toLowerCase();
  const keywords = [
    { k: "前端依赖", label: "前端依赖" },
    { k: "后端依赖", label: "后端依赖" },
    { k: "前端", label: "前端" },
    { k: "后端", label: "后端" },
    { k: "路由", label: "路由" },
    { k: "状态", label: "状态管理" },
    { k: "组件", label: "组件" },
    { k: "鉴权", label: "鉴权" },
    { k: "auth", label: "Auth" },
    { k: "chat", label: "Chat" },
    { k: "workbench", label: "工作台" },
    { k: "terminal", label: "终端" },
    { k: "preview", label: "预览" },
    { k: "database", label: "数据库" },
    { k: "中间件", label: "中间件" },
  ];
  for (const item of keywords) {
    if (lower.includes(item.k)) return item.label;
  }
  return null;
}

export function inferAgentDisplayName(
  agentType: string,
  taskPrompt: string,
  existingAgents: { displayName?: string; id?: string }[] = [],
  currentAgentId?: string
): string {
  const prompt = (taskPrompt || "").toLowerCase();
  let baseName = "代码库探索者";

  if (agentType === "code_worker") {
    if (prompt.includes("前端") || prompt.includes("component") || prompt.includes("ui") || prompt.includes("页面")) baseName = "前端实现工程师";
    else if (prompt.includes("后端") || prompt.includes("api") || prompt.includes("server") || prompt.includes("服务")) baseName = "后端实现工程师";
    else if (prompt.includes("test") || prompt.includes("测试")) baseName = "测试编写工程师";
    else baseName = "代码实现工程师";
  } else if (agentType === "verify") {
    if (prompt.includes("test") || prompt.includes("测试")) baseName = "测试验证工程师";
    else if (prompt.includes("性能") || prompt.includes("performance")) baseName = "性能诊断工程师";
    else if (prompt.includes("bug") || prompt.includes("error") || prompt.includes("debug") || prompt.includes("排查")) baseName = "问题排查工程师";
    else baseName = "运行验证工程师";
  } else {
    if (prompt.includes("前端") || prompt.includes("frontend") || prompt.includes("component") || prompt.includes("组件") || prompt.includes("页面")) baseName = "前端架构分析师";
    else if (prompt.includes("后端") || prompt.includes("backend") || prompt.includes("api") || prompt.includes("server") || prompt.includes("服务")) baseName = "后端架构分析师";
    else if (prompt.includes("数据库") || prompt.includes("database") || prompt.includes("schema") || prompt.includes("sql")) baseName = "数据模型分析师";
    else if (prompt.includes("依赖") || prompt.includes("dependency") || prompt.includes("package")) baseName = "依赖关系分析师";
    else if (prompt.includes("配置") || prompt.includes("config") || prompt.includes("deploy") || prompt.includes("部署")) baseName = "配置架构分析师";
    else if (prompt.includes("样式") || prompt.includes("css") || prompt.includes("style") || prompt.includes("ui")) baseName = "UI/UX 分析师";
  }

  const others = existingAgents.filter((a) => !currentAgentId || a.id !== currentAgentId);
  const nameCollision = others.some(
    (a) => a.displayName === baseName || (a.displayName && a.displayName.startsWith(baseName))
  );

  if (!nameCollision) {
    return baseName;
  }

  const focus = extractTaskFocus(taskPrompt);
  if (focus) {
    const candidate = `${baseName} · ${focus}`;
    if (!others.some((a) => a.displayName === candidate)) {
      return candidate;
    }
  }

  let counter = 1;
  while (others.some((a) => a.displayName === `${baseName} #${counter}`)) {
    counter++;
  }
  return `${baseName} #${counter}`;
}

export function createDefaultSessionWorkbench(
  prefix: string = "tab-file"
): SessionWorkbenchData {
  const fileTabId = `${prefix}-${Date.now()}`;
  return {
    tabs: [
      {
        id: fileTabId,
        kind: "file-explorer",
        title: "文件",
        selectedFilePath: null,
        artifactId: null,
        closable: true,
      },
    ],
    activeTabId: fileTabId,
    activeSection: "files",
    selectedFilePath: null,
    previewUrl: "genesis://newtab",
    allDiffFiles: [],
    cachedSubagents: [],
    lockSnapshot: null,
    activePlanState: null,
  };
}

/**
 * 从会话的历史消息中提取并恢复所有已调度的子代理及其执行分析结果
 */
export function extractSubagentsFromMessages(sessionId: string): SubagentInstance[] {
  let messages: Message[] = [];
  try {
    messages = useChatStore.getState().messagesBySession[sessionId] || [];
  } catch {
    messages = [];
  }

  const result: SubagentInstance[] = [];

  for (const m of messages) {
    if (!m.raw_tool_calls || !Array.isArray(m.raw_tool_calls)) continue;
    for (const tc of m.raw_tool_calls) {
      const isSubagentTool =
        tc.name &&
        (tc.name.includes("dispatch_subagent") || tc.name.includes("spawn_agent"));
      if (isSubagentTool) {
        let outObj: Record<string, unknown> | null = null;
        if (typeof tc.output === "string") {
          try {
            const parsed: unknown = JSON.parse(tc.output);
            outObj =
              typeof parsed === "object" && parsed !== null
                ? (parsed as Record<string, unknown>)
                : { summary: tc.output };
          } catch {
            outObj = { summary: tc.output };
          }
        } else if (typeof tc.output === "object" && tc.output !== null) {
          outObj = tc.output;
        }

        const rawId = tc.id || "";
        const returnedAgentId =
          outObj !== null && typeof outObj.agent_id === "string"
            ? outObj.agent_id
            : null;
        const agentId =
          returnedAgentId ||
          (rawId || `subagent_legacy_${result.length + 1}`);
        if (result.some((a) => a.id === agentId || (rawId && a.parentCallId === rawId))) continue;

        const rawMode = String(
          tc.args?.mode || tc.args?.agent_type || outObj?.mode || outObj?.agent_type || "explore"
        ).toLowerCase();
        const agentType: SubagentMode =
          rawMode === "code_worker"
            ? "code_worker"
            : rawMode === "verify"
            ? "verify"
            : "explore";
        const taskPrompt =
          typeof tc.args?.task === "string"
            ? tc.args.task
            : typeof tc.args?.task_prompt === "string"
            ? tc.args.task_prompt
            : "";
        const rawScope = tc.args?.write_scope || outObj?.write_scope;
        const writeScope = Array.isArray(rawScope)
          ? rawScope.map((s: unknown) => String(s))
          : undefined;
        const displayName =
          (typeof outObj?.display_name === "string" && outObj.display_name) ||
          inferAgentDisplayName(agentType, taskPrompt, result, agentId);

        let summary: string | undefined = undefined;
        let steps: SubagentStep[] = [];
        let thinkingContent: string | undefined = undefined;
        let modifiedFiles: string[] | undefined = undefined;
        let tokensUsed: number | undefined = undefined;
        let durationMs: number | undefined = undefined;

        if (outObj !== null) {
          const rawSummary =
            outObj.full_summary ||
            outObj.summary ||
            outObj.result ||
            (outObj.success === false ? outObj.error : undefined);
          if (typeof rawSummary === "string") {
            summary = rawSummary;
          } else if (rawSummary !== undefined && rawSummary !== null) {
            summary = String(rawSummary);
          }
          if (Array.isArray(outObj.steps)) {
            steps = outObj.steps as SubagentStep[];
          }
          if (outObj.thinking) {
            thinkingContent = String(outObj.thinking);
          }
          if (Array.isArray(outObj.modified_files)) {
            modifiedFiles = outObj.modified_files.map((f: unknown) => String(f)).filter(Boolean);
          }
          if (typeof outObj.tokens_used === "number") {
            tokensUsed = outObj.tokens_used;
          }
          if (typeof outObj.duration_ms === "number") {
            durationMs = outObj.duration_ms;
          }
        }

        result.push({
          id: agentId,
          parentCallId: rawId || undefined,
          agentType,
          writeScope,
          displayName,
          taskPrompt,
          status:
            tc.status === "failed" || outObj?.success === false ? "failed" : "completed",
          steps,
          summary,
          thinkingContent,
          modifiedFiles,
          tokensUsed,
          durationMs,
          createdAt: m.created_at || new Date().toISOString(),
        });
      }
    }
  }

  return result;
}

/**
 * 裁剪 DiffFileItem：严禁将完整源码原文/修改文/UnifiedDiff 写入 localStorage，
 * 避免触发 5MB QuotaExceededError。
 */
function stripDiffFileContent(file: DiffFileItem): DiffFileItem {
  return {
    path: file.path,
    name: file.name,
    additions: file.additions,
    deletions: file.deletions,
    originalContent: "",
    modifiedContent: "",
    unifiedDiff: "",
    ...(file.patchId ? { patchId: file.patchId } : {}),
    ...(file.patch_id ? { patch_id: file.patch_id } : {}),
    ...(file.agentId ? { agentId: file.agentId } : {}),
    ...(file.status ? { status: file.status } : {}),
  };
}

function sanitizeTabForPersist(tab: WorkbenchTab): WorkbenchTab {
  if (tab.kind === "changes") {
    return {
      ...tab,
      diffFiles: (tab.diffFiles || []).map(stripDiffFileContent),
    };
  }
  if (tab.kind === "subagent-panel") {
    return {
      ...tab,
      agents: [],
      activeAgentId: null,
    };
  }
  return tab;
}

/**
 * 持久化白名单裁剪器：仅保留轻量 UI 布局与 Tab 骨架元数据
 */
export function sanitizeWorkbenchForPersist(state: WorkbenchState) {
  const entries = Object.entries(state.workbenchBySession || {});
  // 优先保留当前活跃会话与最近会话，限制最多 20 个会话防止 localStorage 无限膨胀
  const activeEntry = entries.find(([sid]) => sid === state.activeSessionId);
  const otherEntries = entries
    .filter(([sid]) => sid !== state.activeSessionId)
    .slice(-(MAX_PERSISTED_SESSIONS - (activeEntry ? 1 : 0)));
  const selectedEntries = activeEntry
    ? [...otherEntries, activeEntry]
    : otherEntries;

  const lightweightMap: Record<string, SessionWorkbenchData> = {};
  for (const [sid, sessionData] of selectedEntries) {
    if (!sessionData) continue;
    lightweightMap[sid] = {
      tabs: (sessionData.tabs || []).map(sanitizeTabForPersist),
      activeTabId: sessionData.activeTabId,
      activeSection: sessionData.activeSection,
      selectedFilePath: sessionData.selectedFilePath,
      previewUrl: sessionData.previewUrl,
      allDiffFiles: (sessionData.allDiffFiles || []).map(stripDiffFileContent),
      cachedSubagents: [],
      lockSnapshot: null,
      activePlanState: null,
    };
  }

  return {
    activeSessionId: state.activeSessionId,
    workbenchBySession: lightweightMap,
    isFileTreeVisible: state.isFileTreeVisible,
    isFullscreen: state.isFullscreen,
    isMaximized: state.isMaximized,
    savedWidthBeforeMaximize: state.savedWidthBeforeMaximize,
  };
}
