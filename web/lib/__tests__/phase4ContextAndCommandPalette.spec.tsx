import React from "react";
import fs from "fs";
import path from "path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import {
  SkillMentionDropdown,
  filterMentionOptions,
} from "@/components/chat/SkillMentionDropdown";
import { ChatInputBar } from "@/components/chat/ChatInputBar";
import {
  ContextChipsBar,
  applySelectedMentionOption,
} from "@/components/chat/ContextChipsBar";
import { MessageContainer } from "@/components/chat/MessageContainer";
import { pushEditorSelectionToChat } from "@/components/canvas/MonacoCodeEditor";
import { CommandPaletteModal } from "@/components/command/CommandPaletteModal";
import { NewTabView } from "@/components/workbench/tabs/NewTabView";
import { useChatStore } from "@/stores/useChatStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useUIStore } from "@/stores/useUIStore";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { useProcessStore } from "@/stores/useProcessStore";
import { useModelConfigStore } from "@/stores/useModelConfigStore";
import { setCachedLocalFileTree } from "@/hooks/useLocalWorkspace";
import { streamDispatcher } from "@/services/streamDispatcher";
import { StreamChannel } from "@/types/stream";

const routerPushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPushMock }),
  usePathname: () => "/chat",
}));

const searchWorkspacePathsMock = vi.fn();
const fetchWorkspaceGitDiffMock = vi.fn();
const fetchWorkspaceFileMock = vi.fn();
const fetchTerminalHistoryMock = vi.fn();
const stopSubagentMock = vi.fn().mockResolvedValue({ success: true });
const stopProcessMock = vi.fn().mockResolvedValue({ success: true, pid: 101, message: "stopped" });
const sendMessageStreamMock = vi.fn();

vi.mock("@/lib/api/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/workspace")>();
  return {
    ...actual,
    searchWorkspacePathsApi: (...args: Parameters<typeof actual.searchWorkspacePathsApi>) =>
      searchWorkspacePathsMock(...args),
    fetchWorkspaceGitDiffApi: (...args: Parameters<typeof actual.fetchWorkspaceGitDiffApi>) =>
      fetchWorkspaceGitDiffMock(...args),
    fetchWorkspaceFileApi: (...args: Parameters<typeof actual.fetchWorkspaceFileApi>) =>
      fetchWorkspaceFileMock(...args),
  };
});

vi.mock("@/lib/api/terminal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/terminal")>();
  return {
    ...actual,
    fetchTerminalHistoryApi: (...args: Parameters<typeof actual.fetchTerminalHistoryApi>) =>
      fetchTerminalHistoryMock(...args),
  };
});

const getDirectoryHandleMock = vi.fn();
const readLocalFileMock = vi.fn();

vi.mock("@/lib/workspace/localWorkspaceManager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace/localWorkspaceManager")>();
  return {
    ...actual,
    getDirectoryHandle: (...args: unknown[]) => getDirectoryHandleMock(...args),
    readLocalFile: (...args: unknown[]) => readLocalFileMock(...args),
  };
});

vi.mock("@/lib/api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/chat")>();
  return {
    ...actual,
    stopSubagentApi: (...args: unknown[]) => stopSubagentMock(...args),
    stopProcessApi: (...args: unknown[]) => stopProcessMock(...args),
    sendMessageStream: (...args: unknown[]) => sendMessageStreamMock(...args),
  };
});

describe("Phase 4: @ 多源上下文胶囊、⌘K 全局命令面板、⌘L 选区与模块化校验", () => {
  beforeEach(() => {
    localStorage.clear();
    routerPushMock.mockReset();
    searchWorkspacePathsMock.mockReset();
    fetchWorkspaceGitDiffMock.mockReset();
    fetchWorkspaceFileMock.mockReset();
    fetchTerminalHistoryMock.mockReset();
    stopSubagentMock.mockClear();
    stopProcessMock.mockClear();
    sendMessageStreamMock.mockReset();
    getDirectoryHandleMock.mockReset();
    readLocalFileMock.mockReset();

    setCachedLocalFileTree([]);
    streamDispatcher.reset();
    useChatStore.getState().resetChatStore();
    useWorkbenchStore.getState().resetWorkbenchStore();
    useSessionStore.getState().resetSessionStore();
    useUIStore.setState({
      isRightSidebarOpen: false,
      isTerminalOpen: false,
      activeInspectorTab: "preview",
    });
    useProcessStore.setState({ runningProcesses: [], stoppingPids: [] });
    useSettingsStore.setState({ theme: "dark", resolvedTheme: "dark" });
    useModelConfigStore.setState({
      models: [
        {
          id: "m1",
          name: "DeepSeek",
          modelId: "deepseek-chat",
          provider: "openai",
          baseUrl: "https://api.deepseek.com",
          apiKey: "sk-test-1234",
        },
      ],
      activeModelId: "m1",
    });

    if (typeof ResizeObserver === "undefined") {
      global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
      Element.prototype.scrollTo = vi.fn();
    }
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("filterMentionOptions 注册 @plan/@act/@swarm/@file/@folder/@git-diff/@terminal 与扩展技能", () => {
    const all = filterMentionOptions("");
    const names = all.map((o) => o.name);
    expect(names).toEqual(
      expect.arrayContaining(["plan", "act", "swarm", "file", "folder", "git-diff", "terminal"])
    );

    const withMcp = filterMentionOptions("github", [
      {
        id: "mcp-gh",
        name: "github-mcp",
        label: "GitHub MCP",
        category: "mcp",
        description: "GitHub tools",
      },
    ]);
    expect(withMcp.some((o) => o.id === "mcp-gh" && o.category === "mcp")).toBe(true);

    // 独立渲染 SkillMentionDropdown 与 ContextChipsBar
    const onSelect = vi.fn();
    const standalone = render(
      <div>
        <ContextChipsBar
          runMode="plan"
          swarmMode={false}
          selectedSkill={null}
          attachedContexts={[
            { id: "c1", kind: "file", label: "index.ts", path: "src/index.ts" },
          ]}
          onRemovePlan={vi.fn()}
          onRemoveSwarm={vi.fn()}
          onRemoveSkill={vi.fn()}
          onRemoveContext={vi.fn()}
        />
        <SkillMentionDropdown
          query=""
          selectedIndex={0}
          onSelect={onSelect}
          onClose={vi.fn()}
          setSelectedIndex={vi.fn()}
        />
      </div>
    );
    expect(standalone.getByTestId("context-chip-file").textContent).toContain("index.ts");
    expect(standalone.getByTestId("mention-option-ctx-file")).toBeTruthy();
    standalone.unmount();
  });

  it("@file / @folder 二级钻取状态机支持本地目录树缓存降级、Esc 退回与挂载胶囊", async () => {
    const sid = "sess_p4_drill";
    searchWorkspacePathsMock.mockResolvedValue({
      success: true,
      bound: false,
      items: [],
      total: 0,
      truncated: false,
    });
    const { container, getByTestId, queryByTestId } = render(
      <ChatInputBar sessionId={sid} />
    );
    setCachedLocalFileTree([
      {
        name: "src",
        path: "src",
        kind: "directory",
        children: [
          { name: "app.tsx", path: "src/app.tsx", kind: "file" },
          { name: "utils.ts", path: "src/utils.ts", kind: "file" },
        ],
      },
    ]);
    const textarea = container.querySelector("textarea")!;

    // 1. 输入 @ 弹出菜单
    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    expect(getByTestId("skill-mention-dropdown")).toBeTruthy();

    // 2. 点击 @file -> 不关闭弹窗，进入 drilldownKind = "file"
    fireEvent.mouseDown(getByTestId("mention-option-ctx-file"));
    await waitFor(() => {
      expect(getByTestId("mention-drilldown-panel")).toBeTruthy();
    });
    expect(textarea.value).toBe("@file ");

    // 3. 输入文件名并命中本地缓存 fallback，选择 src/app.tsx 后插入 file 胶囊并关闭弹窗
    fireEvent.change(textarea, {
      target: { value: "@file app", selectionStart: 9 },
    });
    await waitFor(() => {
      expect(getByTestId("mention-option-path:file:src/app.tsx")).toBeTruthy();
    });
    fireEvent.mouseDown(getByTestId("mention-option-path:file:src/app.tsx"));
    expect(queryByTestId("mention-drilldown-panel")).toBeNull();
    expect(getByTestId("context-chip-file").textContent).toContain("app.tsx");

    // 4. 再次进入 @folder 钻取，按 Esc 应先退出 drilldown 回到一级菜单，再按 Esc 关闭菜单
    fireEvent.change(textarea, { target: { value: "@folder ", selectionStart: 8 } });
    await waitFor(() => {
      expect(getByTestId("mention-drilldown-panel")).toBeTruthy();
    });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(queryByTestId("mention-drilldown-panel")).toBeNull();
    expect(getByTestId("skill-mention-dropdown")).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(queryByTestId("skill-mention-dropdown")).toBeNull();

    // 5. 选中 @folder 具体目录后挂载 folder 胶囊
    fireEvent.change(textarea, { target: { value: "@folder src", selectionStart: 11 } });
    await waitFor(() => {
      expect(getByTestId("mention-option-path:folder:src")).toBeTruthy();
    });
    fireEvent.mouseDown(getByTestId("mention-option-path:folder:src"));
    expect(getByTestId("context-chip-folder").textContent).toContain("src");
  });

  it("@git-diff 与 @terminal 分别拉取工作区 Diff 与 80 行 ANSI 清洗终端日志，与 @plan/@swarm/⌘L 共用顶栏", async () => {
    const sid = "sess_p4_sources";
    useWorkbenchStore.getState().switchSessionWorkbench(sid);
    fetchWorkspaceGitDiffMock.mockResolvedValue({
      success: true,
      is_git_repo: true,
      branch: "main",
      diff: "diff --git a/x.ts b/x.ts\n+const ok = 1;",
      files_changed: 1,
      truncated: false,
    });

    const ptyId = `pty_${sid}`;
    const noisyLines = Array.from(
      { length: 95 },
      (_, idx) => `\x1b[32mline-${idx + 1}\x1b[0m`
    );
    useWorkbenchStore.getState().appendPtyBuffer(ptyId, noisyLines.join("\n"));

    const { container, getByTestId } = render(<ChatInputBar sessionId={sid} />);
    const textarea = container.querySelector("textarea")!;

    // 1. 选择 @git-diff
    fireEvent.change(textarea, { target: { value: "@git", selectionStart: 4 } });
    fireEvent.mouseDown(getByTestId("mention-option-ctx-git-diff"));
    await waitFor(() => {
      expect(getByTestId("context-chip-git-diff")).toBeTruthy();
    });

    // 2. 选择 @terminal（校验 ANSI 清洗与最后 80 行截断）
    fireEvent.change(textarea, { target: { value: "@term", selectionStart: 5 } });
    fireEvent.mouseDown(getByTestId("mention-option-ctx-terminal"));
    await waitFor(() => {
      expect(getByTestId("context-chip-terminal")).toBeTruthy();
    });
    const termCtx = useChatStore
      .getState()
      .getAttachedContexts(sid)
      .find((c) => c.kind === "terminal");
    expect(termCtx?.content).not.toContain("\x1b[");
    expect(termCtx?.content).toContain("line-95");
    expect(termCtx?.content).not.toContain("line-10\n");

    // 3. 触发 ⌘L 编辑器选区挂载与 @plan/@swarm 共用 ContextChipsBar
    act(() => {
      pushEditorSelectionToChat({
        filePath: "Genesis/web/components/canvas/MonacoCodeEditor.tsx",
        startLine: 72,
        endLine: 85,
        content: "editor.addCommand(...);",
        sessionId: sid,
      });
      useChatStore.getState().setRunMode("plan", sid);
      useChatStore.getState().setSwarmMode(true, sid);
    });

    const bar = getByTestId("context-chips-bar");
    expect(bar.textContent).toContain("/plan");
    expect(bar.textContent).toContain("/swarm");
    expect(getByTestId("context-chip-selection").textContent).toContain("L72-85");
    expect(container.innerHTML).not.toContain("#161618");
    expect(container.innerHTML).not.toContain("#2A2A2A");
  });

  it("sendStreamMessage 透传 attached_contexts，首条新建会话自动迁移 draft 上下文且失败保留、成功清空", async () => {
    useChatStore.getState().addAttachedContext(
      {
        id: "ctx:file:README.md",
        kind: "file",
        label: "README.md",
        path: "README.md",
      },
      "draft"
    );

    // 1. 首次发送失败时，保留胶囊
    sendMessageStreamMock.mockImplementationOnce(
      async (params: { onDispatchFailure?: () => void }) => {
        params.onDispatchFailure?.();
      }
    );
    await useChatStore
      .getState()
      .sendStreamMessage("sess_new_1", "总结 README", null, null, "act", false);

    expect(sendMessageStreamMock).toHaveBeenCalledTimes(1);
    expect(sendMessageStreamMock.mock.calls[0][0].attached_contexts).toHaveLength(1);
    expect(useChatStore.getState().getAttachedContexts("sess_new_1")).toHaveLength(1);
    expect(useChatStore.getState().getAttachedContexts("draft")).toHaveLength(0);

    // 2. 再次发送成功时，清空胶囊
    sendMessageStreamMock.mockImplementationOnce(
      async (params: { onDispatchSuccess?: () => void }) => {
        params.onDispatchSuccess?.();
      }
    );
    await useChatStore
      .getState()
      .sendStreamMessage("sess_new_1", "重试总结", null, null, "act", false);
    expect(useChatStore.getState().getAttachedContexts("sess_new_1")).toHaveLength(0);
  });

  it("CommandPaletteModal (⌘K / ⌘P) 完整覆盖 6 大命令分组、一键终止、归档会话搜索且 NewTabView 无冲突 ⌘P 监听", async () => {
    const sid = "sess_p4_palette";
    useWorkbenchStore.getState().switchSessionWorkbench(sid);
    useWorkbenchStore.getState().addAgentInstance("subagent_1_aa11", "code_worker", "修改接口", sid);
    useProcessStore.setState({
      runningProcesses: [{ pid: 4040, command: "uvicorn main:app", session_id: sid }],
    });
    useSessionStore.setState({
      activeSessionId: sid,
      projects: [{ id: "proj_1", name: "Genesis", is_archived: false }],
      sessions: [
        {
          id: sid,
          project_id: "proj_1",
          title: "活跃重构任务",
          pinned: false,
          is_archived: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        {
          id: "sess_arch_1",
          project_id: "proj_1",
          title: "已归档历史调研",
          pinned: false,
          is_archived: true,
          created_at: new Date(Date.now() - 10000).toISOString(),
          updated_at: new Date(Date.now() - 10000).toISOString(),
        },
      ],
    });

    searchWorkspacePathsMock.mockResolvedValue({
      success: true,
      bound: true,
      items: [
        {
          path: "web/components/command/CommandPaletteModal.tsx",
          name: "CommandPaletteModal.tsx",
          kind: "file",
          score: 98,
        },
      ],
      total: 1,
      truncated: false,
    });
    fetchWorkspaceFileMock.mockResolvedValue({
      success: true,
      path: "web/components/command/CommandPaletteModal.tsx",
      name: "CommandPaletteModal.tsx",
      content: "export function CommandPaletteModal() {}",
      size: 40,
    });

    const { getByTestId, queryByTestId } = render(
      <>
        <NewTabView tabId="tab-new-1" />
        <CommandPaletteModal />
      </>
    );

    // 1. 按 ⌘P 应由 CommandPaletteModal 接管（NewTabView 不得拦截跳转）
    fireEvent.keyDown(window, { key: "p", metaKey: true });
    await waitFor(() => {
      expect(getByTestId("command-palette-modal")).toBeTruthy();
      expect(getByTestId("palette-item-file:web/components/command/CommandPaletteModal.tsx")).toBeTruthy();
    });

    // 点击文件项 -> 预取内容并在右侧编辑器打开
    fireEvent.click(
      getByTestId("palette-item-file:web/components/command/CommandPaletteModal.tsx")
    );
    await waitFor(() => {
      expect(useWorkbenchStore.getState().selectedFilePath).toBe(
        "web/components/command/CommandPaletteModal.tsx"
      );
      expect(useUIStore.getState().isRightSidebarOpen).toBe(true);
    });
    expect(queryByTestId("command-palette-modal")).toBeNull();

    // 2. 按 ⌘K 打开全量命令面板，验证主题、Agent 模式、工作台视图与终端、归档会话
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => {
      expect(getByTestId("command-palette-modal")).toBeTruthy();
    });

    // 归档会话展示
    const archivedBtn = getByTestId("palette-item-session:sess_arch_1");
    expect(archivedBtn.textContent).toContain("已归档历史调研");
    expect(archivedBtn.textContent).toContain("已归档");

    // 切换主题为浅色
    fireEvent.click(getByTestId("palette-item-theme-light"));
    expect(useSettingsStore.getState().theme).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

    // 切换 @swarm 模式
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(getByTestId("palette-item-mode-swarm"));
    expect(useChatStore.getState().swarmModeBySession[sid]).toBe(true);

    // 开关底部终端
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(getByTestId("palette-item-wb-terminal"));
    expect(useUIStore.getState().isTerminalOpen).toBe(true);
    expect(
      useWorkbenchStore.getState().tabs.some((t) => t.kind === "terminal")
    ).toBe(true);

    // 一键终止所有活跃子代理与后台进程
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await act(async () => {
      fireEvent.click(getByTestId("palette-item-kill-all-active"));
      await Promise.resolve();
    });
    expect(stopSubagentMock).toHaveBeenCalledWith(sid, "subagent_1_aa11");
    expect(stopProcessMock).toHaveBeenCalledWith(4040);

    // 复制当前会话 ID：写入剪贴板并关闭面板
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "isSecureContext", {
      value: true,
      configurable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => {
      expect(getByTestId("command-palette-modal")).toBeTruthy();
    });
    const copySessionIdBtn = getByTestId("palette-item-quick-copy-session-id");
    expect(copySessionIdBtn.textContent).toContain("复制当前会话 ID");
    expect(copySessionIdBtn.textContent).toContain(sid);
    await act(async () => {
      fireEvent.click(copySessionIdBtn);
      await Promise.resolve();
    });
    expect(writeTextMock).toHaveBeenCalledWith(sid);
    expect(queryByTestId("command-palette-modal")).toBeNull();

    // 点击归档会话跳转
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(getByTestId("palette-item-session:sess_arch_1"));
    expect(routerPushMock).toHaveBeenCalledWith("/chat/sess_arch_1");
  });

  it("模块化行数守卫与仓库清理校验：services/stream/*.ts 与 ChatInputBar.tsx 均 <= 380 行，死代码已删除", () => {
    const webRoot = path.resolve(__dirname, "../..");
    const streamDir = path.join(webRoot, "services/stream");
    const streamFiles = fs.readdirSync(streamDir).filter((f) => f.endsWith(".ts"));
    expect(streamFiles.length).toBe(5);
    for (const file of streamFiles) {
      const lineCount = fs.readFileSync(path.join(streamDir, file), "utf-8").split("\n").length;
      expect(lineCount, `${file} exceeds 380 lines`).toBeLessThanOrEqual(380);
    }

    const chatInputLines = fs
      .readFileSync(path.join(webRoot, "components/chat/ChatInputBar.tsx"), "utf-8")
      .split("\n").length;
    expect(chatInputLines).toBeLessThanOrEqual(380);

    expect(fs.existsSync(path.join(webRoot, "stores/examples"))).toBe(false);
    expect(
      fs.existsSync(path.join(webRoot, "components/sidebar/HistorySearchModal.tsx"))
    ).toBe(false);

    // 确认 StreamDispatcher 向后兼容分发行为正常
    const sid = "sess_compat_p4";
    useChatStore.getState().addMessage(sid, {
      id: "msg_compat",
      session_id: sid,
      role: "assistant",
      content: "",
      status: "streaming",
      created_at: new Date().toISOString(),
    });
    streamDispatcher.dispatch(
      {
        seq: 1,
        turn_id: "t_compat",
        channel: StreamChannel.CHAT,
        event: "text_delta",
        payload: { delta: "ok" },
        timestamp: Date.now(),
      },
      { sessionId: sid, messageId: "msg_compat" }
    );
    streamDispatcher.flush();
    expect(useChatStore.getState().getMessages(sid)[0].content).toBe("ok");
  });

  it("Web 纯本地句柄模式下选择 @file / @folder 自动注入 content（含 400 行/24KB 截断与目录子项提取）", async () => {
    const sid = "sess_local_inject";
    const projId = "proj_local_1";
    const fakeHandle = { name: "local-repo", kind: "directory" } as unknown as FileSystemDirectoryHandle;
    getDirectoryHandleMock.mockResolvedValue(fakeHandle);

    const longContent = Array.from({ length: 450 }, (_, i) => `line-${i + 1}`).join("\n");
    readLocalFileMock.mockResolvedValue({
      name: "big.ts",
      path: "src/big.ts",
      content: longContent,
      size: "10 KB",
    });

    setCachedLocalFileTree([
      {
        name: "src",
        path: "src",
        kind: "directory",
        children: [
          { name: "big.ts", path: "src/big.ts", kind: "file" },
          {
            name: "nested",
            path: "src/nested",
            kind: "directory",
            children: [{ name: "helper.ts", path: "src/nested/helper.ts", kind: "file" }],
          },
        ],
      },
    ]);

    applySelectedMentionOption({
      option: {
        id: "path:file:src/big.ts",
        name: "big.ts",
        category: "path",
        contextKind: "file",
        path: "src/big.ts",
        description: "src/big.ts",
      },
      sessionScopeKey: sid,
      effectiveSessionId: sid,
      targetProjectId: projId,
      currentRunMode: "act",
      currentSwarmMode: false,
      onSelectSkill: vi.fn(),
    });

    applySelectedMentionOption({
      option: {
        id: "path:folder:src",
        name: "src",
        category: "path",
        contextKind: "folder",
        path: "src",
        description: "src",
      },
      sessionScopeKey: sid,
      effectiveSessionId: sid,
      targetProjectId: projId,
      currentRunMode: "act",
      currentSwarmMode: false,
      onSelectSkill: vi.fn(),
    });

    await waitFor(() => {
      const items = useChatStore.getState().getAttachedContexts(sid);
      const fileItem = items.find((i) => i.kind === "file");
      const folderItem = items.find((i) => i.kind === "folder");
      expect(fileItem?.content).toBeDefined();
      expect(fileItem?.content?.split("\n").length).toBeLessThanOrEqual(400);
      expect(fileItem?.content).toContain("line-400");
      expect(fileItem?.content).not.toContain("line-401");
      expect(folderItem?.content).toContain("big.ts");
      expect(folderItem?.content).toContain("nested/");
      expect(folderItem?.content).toContain("nested/helper.ts");
    });
  });

  it("draft 会话开启 @swarm 与挂载上下文后首次发送新建会话时完整迁移 swarmMode 与 attachedContexts", async () => {
    const createSessionSpy = vi
      .spyOn(useSessionStore.getState(), "createSession")
      .mockResolvedValue({
        id: "sess_migrated_swarm",
        title: "新对话",
        pinned: false,
        is_archived: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    sendMessageStreamMock.mockImplementation(
      async (params: { onDispatchSuccess?: () => void }) => {
        params.onDispatchSuccess?.();
      }
    );

    useChatStore.getState().setSwarmMode(true, "draft");
    useChatStore.getState().addAttachedContext(
      {
        id: "ctx:file:src/main.ts",
        kind: "file",
        label: "main.ts",
        path: "src/main.ts",
        content: "export const main = true;",
      },
      "draft"
    );

    const { container, getByTestId } = render(<MessageContainer sessionId={null} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "并行分析代码" } });

    await act(async () => {
      fireEvent.click(getByTestId("composer-send-btn"));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(createSessionSpy).toHaveBeenCalled();
      expect(sendMessageStreamMock).toHaveBeenCalledTimes(1);
    });

    const callArg = sendMessageStreamMock.mock.calls[0][0];
    expect(callArg.sessionId).toBe("sess_migrated_swarm");
    expect(callArg.swarm_mode).toBe(true);
    expect(callArg.content).toContain("/swarm");
    expect(callArg.content).toContain("@file:src/main.ts");
    expect(callArg.attached_contexts).toHaveLength(1);
    expect(useChatStore.getState().swarmModeBySession["sess_migrated_swarm"]).toBe(false);
    expect(useChatStore.getState().swarmModeBySession["draft"]).toBe(false);
    expect(useChatStore.getState().getAttachedContexts("draft")).toHaveLength(0);
    createSessionSpy.mockRestore();
  });
});
