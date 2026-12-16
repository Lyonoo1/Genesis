import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getBasePath,
  getSupabaseStudioUrl,
  isElectronDesktop,
  isElectronMac,
  withBasePath,
} from "@/lib/env";
import { useChatStore } from "@/stores/useChatStore";
import {
  sanitizeWorkbenchForPersist,
  useWorkbenchStore,
  type SessionWorkbenchData,
  type WorkbenchState,
} from "@/stores/useWorkbenchStore";
import { AgentLifecycleState } from "@/types/stream";

describe("Phase 3 双端环境抽象、工作台持久化裁剪与流式定时器清理回归测试", () => {
  const originalBasePath = process.env.NEXT_PUBLIC_BASE_PATH;
  const originalStudioUrl = process.env.NEXT_PUBLIC_SUPABASE_STUDIO_URL;

  beforeEach(() => {
    localStorage.clear();
    delete (window as Window & { electronAPI?: unknown }).electronAPI;
    useWorkbenchStore.getState().resetWorkbenchStore();
    useChatStore.getState().resetChatStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as Window & { electronAPI?: unknown }).electronAPI;
    if (originalBasePath === undefined) {
      delete process.env.NEXT_PUBLIC_BASE_PATH;
    } else {
      process.env.NEXT_PUBLIC_BASE_PATH = originalBasePath;
    }
    if (originalStudioUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_STUDIO_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_STUDIO_URL = originalStudioUrl;
    }
  });

  it("双端环境判定仅信任 window.electronAPI.isDesktop，不因 NEXT_PUBLIC_BASE_PATH='' 误判根路径 Web 部署", () => {
    process.env.NEXT_PUBLIC_BASE_PATH = "";
    expect(isElectronDesktop()).toBe(false);
    expect(isElectronMac()).toBe(false);
    expect(getBasePath()).toBe("");
    expect(withBasePath("/login")).toBe("/login");

    process.env.NEXT_PUBLIC_BASE_PATH = "/genesis/";
    expect(getBasePath()).toBe("/genesis");
    expect(withBasePath("/login")).toBe("/genesis/login");
    expect(withBasePath("/genesis/login")).toBe("/genesis/login");

    (window as Window & { electronAPI?: unknown }).electronAPI = {
      isDesktop: true,
      platform: "darwin",
    };
    expect(isElectronDesktop()).toBe(true);
    expect(isElectronMac()).toBe(true);

    (window as Window & { electronAPI?: unknown }).electronAPI = {
      isDesktop: true,
      platform: "win32",
    };
    expect(isElectronDesktop()).toBe(true);
    expect(isElectronMac()).toBe(false);
  });

  it("getSupabaseStudioUrl 在桌面端与非法协议时返回空串，仅 Web 端且配置 http(s) 时返回规范化地址", () => {
    process.env.NEXT_PUBLIC_SUPABASE_STUDIO_URL = "https://studio.example.com/app/";
    expect(getSupabaseStudioUrl()).toBe("https://studio.example.com/app");

    // 桌面端强制屏蔽
    (window as Window & { electronAPI?: unknown }).electronAPI = {
      isDesktop: true,
      platform: "darwin",
    };
    expect(getSupabaseStudioUrl()).toBe("");

    // 非法协议屏蔽
    delete (window as Window & { electronAPI?: unknown }).electronAPI;
    process.env.NEXT_PUBLIC_SUPABASE_STUDIO_URL = "javascript:alert(1)";
    expect(getSupabaseStudioUrl()).toBe("");
  });

  it("sanitizeWorkbenchForPersist 剥离大体积 Diff 源码与子代理缓存，并限制最多保留 20 个会话（必含活跃会话）", () => {
    const workbenchBySession: Record<string, SessionWorkbenchData> = {};
    for (let i = 0; i < 25; i++) {
      const sid = `sess-${i}`;
      workbenchBySession[sid] = {
        tabs: [
          {
            id: `changes-${i}`,
            kind: "changes",
            title: "变更",
            activeTurnIndex: 0,
            selectedFilePath: `src/file_${i}.ts`,
            totalAdditions: 10,
            totalDeletions: 2,
            diffFiles: [
              {
                path: `src/file_${i}.ts`,
                name: `file_${i}.ts`,
                additions: 10,
                deletions: 2,
                originalContent: "X".repeat(5000),
                modifiedContent: "Y".repeat(5000),
                unifiedDiff: "@@ -1 +1 @@\n-X\n+Y",
                patchId: `patch-${i}`,
                status: "pending",
              },
            ],
            closable: true,
          },
          {
            id: `sub-${i}`,
            kind: "subagent-panel",
            title: "子代理",
            agents: [
              {
                id: `ag-${i}`,
                agentType: "explore",
                displayName: "探索者",
                taskPrompt: "analyze",
                status: "completed",
                steps: [],
                summary: "huge summary ".repeat(200),
                createdAt: new Date().toISOString(),
              },
            ],
            activeAgentId: `ag-${i}`,
            closable: true,
          },
        ],
        activeTabId: `changes-${i}`,
        activeSection: "changes",
        selectedFilePath: null,
        previewUrl: "genesis://newtab",
        allDiffFiles: [
          {
            path: `src/file_${i}.ts`,
            name: `file_${i}.ts`,
            additions: 10,
            deletions: 2,
            originalContent: "X".repeat(5000),
            modifiedContent: "Y".repeat(5000),
            unifiedDiff: "Z".repeat(5000),
            patchId: `patch-${i}`,
            status: "pending",
          },
        ],
        cachedSubagents: [
          {
            id: `ag-${i}`,
            agentType: "explore",
            displayName: "探索者",
            taskPrompt: "analyze",
            status: "completed",
            steps: [],
            summary: "cached",
            createdAt: new Date().toISOString(),
          },
        ],
        activePlanState: {
          planId: `plan-${i}`,
          plan: "plan",
          status: "awaiting_approval",
        },
      };
    }

    const fakeState = {
      ...useWorkbenchStore.getState(),
      activeSessionId: "sess-0",
      workbenchBySession,
    } as WorkbenchState;

    const persisted = sanitizeWorkbenchForPersist(fakeState);
    const persistedKeys = Object.keys(persisted.workbenchBySession);
    expect(persistedKeys).toHaveLength(20);
    // 即使是最老的活跃会话 sess-0 也必须保留
    expect(persisted.workbenchBySession["sess-0"]).toBeDefined();

    const activeData = persisted.workbenchBySession["sess-0"];
    expect(activeData.cachedSubagents).toEqual([]);
    expect(activeData.activePlanState).toBeNull();
    expect(activeData.allDiffFiles[0].originalContent).toBe("");
    expect(activeData.allDiffFiles[0].modifiedContent).toBe("");
    expect(activeData.allDiffFiles[0].unifiedDiff).toBe("");
    expect(activeData.allDiffFiles[0].patchId).toBe("patch-0");

    const changesTab = activeData.tabs.find((t) => t.kind === "changes");
    expect(changesTab?.kind === "changes" && changesTab.diffFiles[0].originalContent).toBe("");
    const subTab = activeData.tabs.find((t) => t.kind === "subagent-panel");
    expect(subTab?.kind === "subagent-panel" && subTab.agents).toEqual([]);
  });

  it("useWorkbenchStore 模块化 Slice 拆分后核心动作保持 100% 行为兼容", () => {
    const store = useWorkbenchStore.getState();
    store.switchSessionWorkbench("s-slice-1");
    store.openFileInExplorer({
      filePath: "src/app.ts",
      content: "export const a = 1;",
    });
    expect(useWorkbenchStore.getState().selectedFilePath).toBe("src/app.ts");

    store.recordFileDiff(
      {
        path: "src/app.ts",
        name: "app.ts",
        additions: 3,
        deletions: 1,
        originalContent: "old",
        modifiedContent: "new",
        patchId: "p-1",
        status: "pending",
      },
      "s-slice-1"
    );
    expect(useWorkbenchStore.getState().allDiffFiles).toHaveLength(1);

    store.updateDiffStatus("p-1", "accepted", "s-slice-1");
    expect(useWorkbenchStore.getState().allDiffFiles[0].status).toBe("accepted");

    store.addAgentInstance("agent-1", "explore", "分析前端状态管理", "s-slice-1");
    const subTab = useWorkbenchStore
      .getState()
      .tabs.find((t) => t.kind === "subagent-panel");
    expect(subTab?.kind === "subagent-panel" && subTab.agents.length).toBe(1);

    store.resetWorkbenchStore();
    expect(useWorkbenchStore.getState().activeSessionId).toBe("draft");
    expect(useWorkbenchStore.getState().allDiffFiles).toEqual([]);
  });

  it("useChatStore.applyStreamDone 调度的 100ms steering 出队定时器在 clearSteeringQueue/resetChatStore 时被彻底取消", () => {
    vi.useFakeTimers();

    const sid = "s-steer-timer";
    const sendSpy = vi
      .spyOn(useChatStore.getState(), "sendStreamMessage")
      .mockResolvedValue(undefined);

    useChatStore.setState({
      messagesBySession: {
        [sid]: [
          {
            id: "msg-1",
            session_id: sid,
            role: "assistant",
            content: "hello",
            status: "streaming",
            created_at: new Date().toISOString(),
          },
        ],
      },
      steeringQueueBySession: {
        [sid]: [
          {
            id: "st-1",
            content: "follow-up instruction",
            createdAt: Date.now(),
            status: "queued",
          },
        ],
      },
    });

    // 触发流结束 -> 调度 100ms 后自动出队 sendStreamMessage
    useChatStore.getState().applyStreamDone(sid, "msg-1", {
      durationMs: 120,
      finalLifecycleState: AgentLifecycleState.COMPLETED,
    });

    // 在 100ms 触发前清空队列 -> 必须 cancel 对应定时器
    useChatStore.getState().clearSteeringQueue(sid);
    vi.advanceTimersByTime(500);
    expect(sendSpy).not.toHaveBeenCalled();

    // 再次安排并调用 resetChatStore -> 同样不能触发悬空回调
    useChatStore.setState({
      steeringQueueBySession: {
        [sid]: [
          {
            id: "st-2",
            content: "another instruction",
            createdAt: Date.now(),
            status: "queued",
          },
        ],
      },
    });
    useChatStore.getState().applyStreamDone(sid, "msg-1", {
      durationMs: 120,
      finalLifecycleState: AgentLifecycleState.COMPLETED,
    });
    useChatStore.getState().resetChatStore();
    vi.advanceTimersByTime(500);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});
