import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, fireEvent, cleanup, act } from "@testing-library/react";
import { streamDispatcher } from "@/services/streamDispatcher";
import { StreamChannel } from "@/types/stream";
import { useChatStore } from "@/stores/useChatStore";
import {
  useWorkbenchStore,
  extractSubagentsFromMessages,
  SubagentPanelTabConfig,
  ChangesTabConfig,
} from "@/stores/useWorkbenchStore";
import { useConfirmationStore } from "@/components/agent-confirmation/store/useConfirmationStore";
import { ConfirmationDock } from "@/components/agent-confirmation/ConfirmationDock";
import { formatSubagentLabel } from "@/components/agent-confirmation/styles/ConfirmationCardCore";
import { useSessionEventChannel } from "@/components/agent-confirmation/engine/useSessionEventChannel";
import { ActionTimeline } from "@/components/chat/ActionTimeline";
import { InlineSubAgentCard } from "@/components/chat/InlineSubAgentCard";
import { SubagentTabView } from "@/components/workbench/tabs/SubagentTabView";
import { ChangesTabView } from "@/components/workbench/tabs/ChangesTabView";
import { filterMentionOptions } from "@/components/chat/SkillMentionDropdown";
import type { ToolCallItem } from "@/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/components/canvas/MonacoDiffEditor", () => ({
  MonacoDiffEditor: ({ original, modified }: { original: string; modified: string }) => (
    <div data-testid="mock-monaco-diff">
      {original} -&gt; {modified}
    </div>
  ),
}));

vi.mock("@/lib/api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/chat")>();
  return {
    ...actual,
    steerSubagentApi: vi.fn().mockResolvedValue({ success: true }),
    stopSubagentApi: vi.fn().mockResolvedValue({ success: true }),
  };
});

vi.mock("@/components/agent-confirmation/engine/transport", () => ({
  submitConfirmation: vi.fn().mockResolvedValue({ success: true }),
  fetchSessionGrants: vi.fn().mockResolvedValue([]),
  clearSessionGrants: vi.fn().mockResolvedValue(undefined),
}));

describe("Phase 3: Multi-Agent Mesh 前后端协议收口、并行聚合与右侧态势舱", () => {
  beforeEach(() => {
    localStorage.clear();
    streamDispatcher.reset();
    useChatStore.getState().resetChatStore();
    useWorkbenchStore.getState().resetWorkbenchStore();
    useConfirmationStore.getState().resetStore();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("StreamChannel.SUBAGENT: 无 agent-${tcId} 脏映射、主轮 done 不误杀后台子代理、无 200 字截断且写锁/Diff 打上 agentId", () => {
    const sid = "sess_p3_subagent";
    const mid = "msg_p3_1";
    const turnId = "turn_p3_main";

    useWorkbenchStore.getState().switchSessionWorkbench(sid);
    useChatStore.getState().addMessage(sid, {
      id: mid,
      session_id: sid,
      role: "assistant",
      content: "",
      raw_tool_calls: [],
      status: "streaming",
      created_at: new Date().toISOString(),
    });

    // 1. 主代理发起 spawn_agent
    streamDispatcher.dispatch(
      {
        seq: 1,
        turn_id: turnId,
        agent_id: "root",
        channel: StreamChannel.CHAT,
        event: "tool_call_start",
        payload: {
          tool_call_id: "tc_spawn_1",
          name: "workspace__spawn_agent",
          arguments: {
            mode: "code_worker",
            task: "重构认证模块",
            write_scope: ["src/auth/**"],
          },
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: mid }
    );

    // 2. spawn_agent 返回真实 subagent_1_aabbccdd
    streamDispatcher.dispatch(
      {
        seq: 2,
        turn_id: turnId,
        agent_id: "root",
        channel: StreamChannel.CHAT,
        event: "tool_call_result",
        payload: {
          tool_call_id: "tc_spawn_1",
          name: "workspace__spawn_agent",
          is_error: false,
          result: {
            success: true,
            agent_id: "subagent_1_aabbccdd",
            status: "RUNNING",
            mode: "code_worker",
            write_scope: ["src/auth/**"],
          },
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: mid }
    );

    // 3. 主轮提前发射 done（后台子代理仍在运行）
    streamDispatcher.dispatch(
      {
        seq: 3,
        turn_id: turnId,
        agent_id: "root",
        channel: StreamChannel.CHAT,
        event: "done",
        payload: { session_id: sid, duration_ms: 500 },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: mid }
    );

    const getPanel = () =>
      useWorkbenchStore
        .getState()
        .workbenchBySession[sid]?.tabs.find(
          (t) => t.kind === "subagent-panel"
        ) as SubagentPanelTabConfig | undefined;

    const afterDoneAgent = getPanel()?.agents.find(
      (a) => a.id === "subagent_1_aabbccdd"
    );
    expect(afterDoneAgent).toBeDefined();
    // 绝不出现 agent-tc_spawn_1 脏 ID，且主轮 done 不得误杀为 completed
    expect(
      getPanel()?.agents.some((a) => a.id.startsWith("agent-tc_spawn"))
    ).toBe(false);
    expect(afterDoneAgent?.status).toBe("running");

    // 4. 主轮 done 之后，子代理通过 StreamChannel.SUBAGENT 和 WORKBENCH_DIFF 持续推送长报告与 Diff
    streamDispatcher.dispatch(
      {
        seq: 4,
        turn_id: turnId,
        agent_id: "subagent_1_aabbccdd",
        parent_call_id: "tc_spawn_1",
        channel: StreamChannel.WORKBENCH_DIFF,
        event: "workbench_file_change",
        payload: {
          agent_id: "subagent_1_aabbccdd",
          path: "src/auth/jwt.ts",
          name: "jwt.ts",
          additions: 12,
          deletions: 3,
          unified_diff: "@@ -1,1 +1,2 @@\n+export const ok = true;",
          diff: "@@ -1,1 +1,2 @@\n+export const ok = true;",
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: `bus_${sid}` }
    );

    const longMarkdownReport = "## 完整实现报告\n\n" + "实现细节段落-".repeat(120);
    expect(longMarkdownReport.length).toBeGreaterThan(600);

    streamDispatcher.dispatch(
      {
        seq: 5,
        turn_id: turnId,
        agent_id: "subagent_1_aabbccdd",
        parent_call_id: "tc_spawn_1",
        channel: StreamChannel.SUBAGENT,
        event: "subagent_progress",
        payload: {
          agent_id: "subagent_1_aabbccdd",
          mode: "code_worker",
          display_name: "后端实现工程师",
          status: "completed",
          step: 3,
          max_steps: 12,
          tokens_used: 1840,
          duration_ms: 4200,
          modified_files: ["src/auth/jwt.ts"],
          full_summary: longMarkdownReport,
          summary_preview: longMarkdownReport.slice(0, 200),
          lock_snapshot: {
            write_locks: {},
            read_locks: {},
            waiting_queue: [],
          },
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: `bus_${sid}` }
    );
    streamDispatcher.flush();

    const finalAgent = getPanel()?.agents.find(
      (a) => a.id === "subagent_1_aabbccdd"
    );
    expect(finalAgent?.status).toBe("completed");
    expect(finalAgent?.summary).toBe(longMarkdownReport);
    expect(finalAgent?.tokensUsed).toBe(1840);
    expect(finalAgent?.modifiedFiles).toEqual(["src/auth/jwt.ts"]);

    const diffs = useWorkbenchStore.getState().workbenchBySession[sid]?.allDiffFiles || [];
    expect(diffs).toHaveLength(1);
    expect(diffs[0].agentId).toBe("subagent_1_aabbccdd");
  });

  it("useSessionEventChannel 将 /api/chat/{sid}/events 旁路 subagent 帧统一喂入 StreamDispatcher", async () => {
    const sid = "sess_p3_bus";
    useWorkbenchStore.getState().switchSessionWorkbench(sid);

    const mockReader = vi.fn(
      async (
        _endpoint: string,
        opts: { signal?: AbortSignal; onEvent: (ev: string, data: unknown) => void }
      ) => {
        opts.onEvent("subagent_progress", {
          seq: 1,
          turn_id: "turn_bus_1",
          channel: "subagent",
          agent_id: "subagent_9_fedcba98",
          mode: "verify",
          display_name: "测试验证工程师",
          status: "waiting_lock",
          waiting_on_agent_id: "subagent_8_11223344",
          waiting_scope: "src/core/**",
          lock_snapshot: {
            write_locks: { subagent_8_11223344: ["src/core/**"] },
            read_locks: {},
            waiting_queue: [
              {
                agent_id: "subagent_9_fedcba98",
                write_scope: ["src/core/engine.py"],
                waiting_on_agent_id: "subagent_8_11223344",
                conflict_scope: "src/core/**",
              },
            ],
          },
        });
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    );

    function Harness() {
      useSessionEventChannel(sid, { reader: mockReader as never });
      return null;
    }

    const { unmount } = render(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
      streamDispatcher.flush();
    });

    const wb = useWorkbenchStore.getState().workbenchBySession[sid];
    const panel = wb?.tabs.find((t) => t.kind === "subagent-panel") as
      | SubagentPanelTabConfig
      | undefined;
    const agent = panel?.agents.find((a) => a.id === "subagent_9_fedcba98");
    expect(agent?.status).toBe("waiting_lock");
    expect(agent?.waitingScope).toBe("src/core/**");
    expect(wb?.lockSnapshot?.waitingQueue).toHaveLength(1);

    unmount();
  });

  it("单代理 32px 单行隐藏哈希 ID；同轮 >= 2 并行子代理自动聚合为 ParallelSubAgentGroup；兼容历史 dispatch_subagent 只读渲染", () => {
    const sid = "sess_p3_ui";
    useWorkbenchStore.getState().switchSessionWorkbench(sid);

    // 1. 单代理渲染且隐藏 subagent_1_deadbeef 原始哈希 ID
    const singleTc: ToolCallItem = {
      id: "tc_single_1",
      name: "workspace__spawn_agent",
      args: { mode: "explore", task: "分析路由架构" },
      output: {
        agent_id: "subagent_1_deadbeef",
        status: "COMPLETED",
        full_summary: "完整路由分析报告",
      },
      status: "success",
    };

    const { container, unmount } = render(
      <InlineSubAgentCard toolCall={singleTc} sessionId={sid} />
    );
    expect(container.textContent).not.toContain("subagent_1_deadbeef");
    expect(container.querySelector(".h-8")).toBeTruthy();
    unmount();

    // 2. 同轮 >= 2 个并行子代理自动聚合为 ParallelSubAgentGroup
    const parallelCalls: ToolCallItem[] = [
      {
        id: "tc_p_1",
        name: "workspace__spawn_agent",
        args: { mode: "explore", task: "探索前端组件" },
        status: "running",
      },
      {
        id: "tc_p_2",
        name: "workspace__spawn_agent",
        args: { mode: "code_worker", task: "修改后端路由", write_scope: ["api/**"] },
        status: "running",
      },
    ];
    const timeline = render(
      <ActionTimeline toolCalls={parallelCalls} sessionId={sid} isStreaming={true} />
    );
    expect(timeline.getByTestId("parallel-subagent-group")).toBeTruthy();
    expect(timeline.getAllByTestId("inline-subagent-card")).toHaveLength(2);
    timeline.unmount();

    // 3. 向下兼容历史持久化 dispatch_subagent 只读渲染（重规划守卫 #3）
    useChatStore.getState().setMessages(sid, [
      {
        id: "hist_1",
        session_id: sid,
        role: "assistant",
        content: "历史汇总",
        raw_tool_calls: [
          {
            id: "tc_legacy_ds",
            name: "workspace__dispatch_subagent",
            args: { agent_type: "explore", task_prompt: "旧版调研任务" },
            output: JSON.stringify({
              success: true,
              summary: "旧版历史子代理完整摘要内容",
            }),
            status: "success",
          },
        ],
        status: "success",
        created_at: new Date().toISOString(),
      },
    ]);
    const restored = extractSubagentsFromMessages(sid);
    expect(restored).toHaveLength(1);
    expect(restored[0].summary).toBe("旧版历史子代理完整摘要内容");
    expect(restored[0].status).toBe("completed");

    const legacyCard = render(
      <InlineSubAgentCard
        toolCall={{
          id: "tc_legacy_ds",
          name: "workspace__dispatch_subagent",
          args: { agent_type: "explore", task_prompt: "旧版调研任务" },
          output: { success: true, summary: "旧版历史子代理完整摘要内容" },
          status: "success",
        }}
        sessionId={sid}
      />
    );
    fireEvent.click(legacyCard.getByRole("button", { expanded: false }));
    expect(legacyCard.getByText("旧版历史子代理完整摘要内容")).toBeTruthy();
    legacyCard.unmount();
  });

  it("右侧 SubagentTabView 上下双区渲染泳道、写锁矩阵、完整报告、一键跳 Review 过滤 Diff 与插话/终止操作", async () => {
    const sid = "sess_p3_console";
    const wb = useWorkbenchStore.getState();
    wb.switchSessionWorkbench(sid);

    wb.recordFileDiff(
      {
        path: "src/auth/login.ts",
        name: "login.ts",
        additions: 15,
        deletions: 2,
        originalContent: "a",
        modifiedContent: "b",
        agentId: "subagent_1_alpha",
      },
      sid
    );
    wb.recordFileDiff(
      {
        path: "src/ui/header.tsx",
        name: "header.tsx",
        additions: 4,
        deletions: 1,
        originalContent: "x",
        modifiedContent: "y",
        agentId: "subagent_2_beta",
      },
      sid
    );

    const panelTab: SubagentPanelTabConfig = {
      id: "tab-subagent-test",
      kind: "subagent-panel",
      title: "多智能体态势舱",
      activeAgentId: "subagent_1_alpha",
      agents: [
        {
          id: "subagent_1_alpha",
          agentType: "code_worker",
          displayName: "后端实现工程师",
          taskPrompt: "实现登录态校验",
          writeScope: ["src/auth/**"],
          heldScopes: ["src/auth/**"],
          status: "running",
          currentStep: 2,
          maxSteps: 12,
          tokensUsed: 980,
          modifiedFiles: ["src/auth/login.ts"],
          steps: [],
          summary: "正在输出完整 Markdown 报告内容",
          createdAt: new Date().toISOString(),
        },
        {
          id: "subagent_2_beta",
          agentType: "code_worker",
          displayName: "鉴权测试工程师",
          taskPrompt: "修改同一目录单测",
          writeScope: ["src/auth/login.test.ts"],
          status: "waiting_lock",
          waitingOnAgentId: "subagent_1_alpha",
          waitingScope: "src/auth/**",
          currentStep: 0,
          maxSteps: 12,
          steps: [],
          createdAt: new Date().toISOString(),
        },
      ],
    };

    wb.setLockSnapshot(
      {
        writeLocks: { subagent_1_alpha: ["src/auth/**"] },
        readLocks: {},
        waitingQueue: [
          {
            agentId: "subagent_2_beta",
            writeScope: ["src/auth/login.test.ts"],
            waitingOnAgentId: "subagent_1_alpha",
            conflictScope: "src/auth/**",
          },
        ],
      },
      sid
    );

    const { getByTestId, getByText } = render(<SubagentTabView tab={panelTab} />);

    // 1. 上半区泳道与写锁矩阵
    expect(getByTestId("subagent-upper-pane")).toBeTruthy();
    const lockMatrix = getByTestId("workspace-lock-matrix");
    expect(lockMatrix.textContent).toContain("后端实现工程师");
    expect(lockMatrix.textContent).toContain("src/auth/**");
    expect(lockMatrix.textContent).toContain("等待 后端实现工程师");

    // 2. 切换至修改文件并一键跳 Review 过滤该代理 Diff，且在 ChangesTabView 切回「全部代理」可恢复全量变更
    fireEvent.click(getByText("修改文件 (1)"));
    fireEvent.click(getByTestId("jump-agent-diff-btn"));
    const changesTab = useWorkbenchStore
      .getState()
      .workbenchBySession[sid]?.tabs.find((t) => t.kind === "changes") as
      | ChangesTabConfig
      | undefined;
    expect(changesTab).toBeDefined();
    expect(changesTab?.agentFilterId).toBe("subagent_1_alpha");
    // 保留完整会话 diffFiles（非破坏性过滤），避免切换回「全部代理」时丢失其他子代理 Diff
    expect(changesTab?.diffFiles.map((f) => f.path)).toEqual([
      "src/auth/login.ts",
      "src/ui/header.tsx",
    ]);

    const changesRender = render(
      <ChangesTabView
        diffFiles={changesTab?.diffFiles}
        selectedFilePath={changesTab?.selectedFilePath}
      />
    );
    const filterSelect = changesRender.getByTestId(
      "changes-agent-filter"
    ) as HTMLSelectElement;
    expect(filterSelect.value).toBe("subagent_1_alpha");
    // 过滤态仅统计该代理的增删行（+15 / -2）
    expect(changesRender.container.textContent).toContain("+15");
    expect(changesRender.container.textContent).toContain("-2");
    expect(changesRender.container.textContent).not.toContain("+19");

    // 切回「全部代理」后完整恢复所有子代理变更（+19 / -3）
    fireEvent.change(filterSelect, { target: { value: "" } });
    expect(changesRender.container.textContent).toContain("+19");
    expect(changesRender.container.textContent).toContain("-3");
    changesRender.unmount();

    // 3. Inline Steer 插话与单点终止按钮
    const { steerSubagentApi, stopSubagentApi } = await import("@/lib/api/chat");
    const steerInput = getByTestId("subagent-steer-input") as HTMLInputElement;
    fireEvent.change(steerInput, { target: { value: "优先补充异常单测" } });
    fireEvent.submit(steerInput.closest("form")!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(steerSubagentApi).toHaveBeenCalledWith(
      sid,
      "subagent_1_alpha",
      "优先补充异常单测",
      true
    );

    fireEvent.click(getByTestId("subagent-stop-btn"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(stopSubagentApi).toHaveBeenCalledWith(sid, "subagent_1_alpha");
  });

  it("ConfirmationDock 子代理冒泡审批展示角色与名称徽章，且 @swarm 已注册在提及菜单中", () => {
    const swarmMatches = filterMentionOptions("swarm");
    expect(swarmMatches.some((opt) => opt.name === "swarm" && opt.modeValue === "swarm")).toBe(
      true
    );

    useConfirmationStore.getState().enqueue({
      request_id: "cf_sub_bubble_1",
      session_id: "sess_bubble_ui",
      agent_id: "subagent_3_99887766",
      agent_role: "verify",
      display_name: "测试验证工程师",
      kind: "tool_approval",
      dismissible: true,
      allow_chat_override: true,
      timeout_ms: 300_000,
      items: [
        {
          item_id: "item_1",
          tool_call_id: "tc_cmd_1",
          title: "运行 pytest",
          selection_mode: "approval",
          risk_level: "medium",
          tool_name: "workspace__execute_command",
          code_preview: { language: "bash", content: "pytest -q" },
        },
      ],
    });

    const { getByTestId } = render(
      <ConfirmationDock sessionId="sess_bubble_ui" agentName="Genesis" />
    );
    const badge = getByTestId("cf-subagent-badge");
    expect(badge.textContent).toContain("子代理");
    expect(badge.textContent).toContain("测试验证工程师");
  });

  it("并发双子代理冒泡审批聚合视图展示人类可读角色与名称（隐藏内部哈希 ID），且 bindSubagentId 不倒退终态", () => {
    // 1. 并发 2 个子代理冒泡审批：聚合视图 badge 应展示角色与名称，严禁裸露内部哈希 ID
    useConfirmationStore.getState().enqueue({
      request_id: "cf_sub_conc_1",
      session_id: "sess_conc_ui",
      agent_id: "subagent_1_aabbccdd",
      agent_role: "verify",
      display_name: "测试验证工程师",
      kind: "tool_approval",
      dismissible: true,
      allow_chat_override: true,
      items: [
        {
          item_id: "c1",
          title: "运行后端单测",
          selection_mode: "approval",
          risk_level: "medium",
        },
      ],
    });
    useConfirmationStore.getState().enqueue({
      request_id: "cf_sub_conc_2",
      session_id: "sess_conc_ui",
      agent_id: "subagent_2_11223344",
      agent_role: "code_worker",
      display_name: "后端实现工程师",
      kind: "tool_approval",
      dismissible: true,
      allow_chat_override: true,
      items: [
        {
          item_id: "c2",
          title: "写入路由补丁",
          selection_mode: "approval",
          risk_level: "low",
        },
      ],
    });

    const dockRender = render(
      <ConfirmationDock sessionId="sess_conc_ui" agentName="Genesis" />
    );
    const badge = dockRender.getByTestId("cf-subagent-badge");
    expect(badge.textContent).toContain("测试验证");
    expect(badge.textContent).toContain("测试验证工程师");
    expect(badge.textContent).not.toContain("aabbccdd");
    dockRender.unmount();

    // 2. 状态单调性保护：快速子代理若先发 completed，后到 spawn_agent result (status=RUNNING) 不得倒退为 running
    const sid = "sess_mono_p3";
    const mid = "msg_mono_1";
    useWorkbenchStore.getState().switchSessionWorkbench(sid);
    useChatStore.getState().addMessage(sid, {
      id: mid,
      session_id: sid,
      role: "assistant",
      content: "",
      raw_tool_calls: [],
      status: "streaming",
      created_at: new Date().toISOString(),
    });

    streamDispatcher.dispatch(
      {
        seq: 1,
        turn_id: "turn_mono",
        agent_id: "root",
        channel: StreamChannel.CHAT,
        event: "tool_call_start",
        payload: {
          tool_call_id: "tc_fast_1",
          name: "workspace__spawn_agent",
          arguments: { mode: "explore", task: "极速分析" },
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: mid }
    );
    // 快速子代理先于 spawn_agent tool_call_result 到达 completed 帧
    streamDispatcher.dispatch(
      {
        seq: 2,
        turn_id: "turn_mono",
        agent_id: "subagent_fast_99",
        parent_call_id: "tc_fast_1",
        channel: StreamChannel.SUBAGENT,
        event: "subagent_progress",
        payload: {
          agent_id: "subagent_fast_99",
          mode: "explore",
          status: "completed",
          full_summary: "极速分析完整结论",
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: mid }
    );
    streamDispatcher.flush();

    // 随后主工具 spawn_agent result 返回初始 status="RUNNING"
    streamDispatcher.dispatch(
      {
        seq: 3,
        turn_id: "turn_mono",
        agent_id: "root",
        channel: StreamChannel.CHAT,
        event: "tool_call_result",
        payload: {
          tool_call_id: "tc_fast_1",
          name: "workspace__spawn_agent",
          is_error: false,
          result: {
            success: true,
            agent_id: "subagent_fast_99",
            status: "RUNNING",
            mode: "explore",
          },
        },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: mid }
    );

    const panel = useWorkbenchStore
      .getState()
      .workbenchBySession[sid]?.tabs.find(
        (t) => t.kind === "subagent-panel"
      ) as SubagentPanelTabConfig | undefined;
    const fastAgent = panel?.agents.find((a) => a.id === "subagent_fast_99");
    expect(fastAgent?.status).toBe("completed");
    expect(fastAgent?.summary).toBe("极速分析完整结论");
  });

  it("原生 batch_approval 来自子代理时通过 formatSubagentLabel 展示角色与名称而非内部哈希 ID，无 agent_id 回退为主代理", () => {
    // 1. 子代理发起原生 batch_approval
    useConfirmationStore.getState().enqueue({
      request_id: "cfb_sub_native_1",
      session_id: "sess_native_batch_sub",
      agent_id: "subagent_5_cafebabe",
      agent_role: "code_worker",
      display_name: "前端实现工程师",
      kind: "batch_approval",
      dismissible: true,
      allow_chat_override: true,
      items: [
        {
          item_id: "nb1",
          title: "写入 Header.tsx",
          selection_mode: "approval",
          risk_level: "low",
          scope_signature: "edit:Header.tsx",
        },
        {
          item_id: "nb2",
          title: "写入 Sidebar.tsx",
          selection_mode: "approval",
          risk_level: "medium",
          scope_signature: "edit:Sidebar.tsx",
        },
      ],
    });

    const subRender = render(
      <ConfirmationDock sessionId="sess_native_batch_sub" agentName="Genesis" />
    );
    const badge1 = subRender.getByTestId("cf-subagent-badge");
    expect(badge1.textContent).toContain("代码实现");
    expect(badge1.textContent).toContain("前端实现工程师");
    expect(badge1.textContent).not.toContain("cafebabe");

    // 切到批量第 2 项，来源标签保持一致且不裸露哈希 ID
    const tabButtons = subRender.getByTestId("ide-batch-tabs").querySelectorAll("button");
    expect(tabButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(tabButtons[1]);
    const badge2 = subRender.getByTestId("cf-subagent-badge");
    expect(badge2.textContent).toContain("代码实现");
    expect(badge2.textContent).toContain("前端实现工程师");
    expect(badge2.textContent).not.toContain("cafebabe");
    subRender.unmount();

    // 2. 主代理原生 batch_approval（无 agent_id）仍回退展示「主代理」
    useConfirmationStore.getState().enqueue({
      request_id: "cfb_main_native_1",
      session_id: "sess_native_batch_main",
      agent_id: null,
      kind: "batch_approval",
      dismissible: true,
      allow_chat_override: true,
      items: [
        { item_id: "mb1", title: "写入 a.ts", selection_mode: "approval", risk_level: "low" },
        { item_id: "mb2", title: "写入 b.ts", selection_mode: "approval", risk_level: "low" },
      ],
    });
    const mainRender = render(
      <ConfirmationDock sessionId="sess_native_batch_main" agentName="Genesis" />
    );
    expect(mainRender.getByTestId("cf-subagent-badge").textContent).toBe("主代理");
    mainRender.unmount();
  });

  it("formatSubagentLabel 与 streamDispatcher 不将主代理标识 root/main 误渲染为子代理徽章", () => {
    expect(formatSubagentLabel("root")).toBeNull();
    expect(formatSubagentLabel("MAIN")).toBeNull();
    expect(formatSubagentLabel("subagent_1_deadbeef", "verify", "单元测试")).toBe(
      "子代理 · 测试验证 · 单元测试"
    );

    const sid = "sess_root_confirm_norm";
    streamDispatcher.dispatch(
      {
        event: "confirmation_required",
        data: {
          request_id: "cfb_root_flat_1",
          session_id: sid,
          agent_id: "root",
          kind: "batch_approval",
          dismissible: true,
          allow_chat_override: true,
          expires_at: "2099-01-01T00:00:00.000Z",
          items: [
            { item_id: "r1", title: "写入 x.ts", selection_mode: "approval", risk_level: "low" },
            { item_id: "r2", title: "写入 y.ts", selection_mode: "approval", risk_level: "low" },
          ],
        },
      },
      { sessionId: sid, messageId: "msg_root_cf" }
    );

    const entry = useConfirmationStore.getState().bySession[sid]?.[0];
    expect(entry?.request.agent_id).toBeNull();
    expect(entry?.request.expires_at).toBe("2099-01-01T00:00:00.000Z");

    const rendered = render(<ConfirmationDock sessionId={sid} agentName="Genesis" />);
    const badge = rendered.getByTestId("cf-subagent-badge");
    expect(badge.textContent).toBe("主代理");
    expect(badge.textContent).not.toContain("root");
    rendered.unmount();
  });
});
