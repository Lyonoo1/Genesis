import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, fireEvent, cleanup, act } from "@testing-library/react";
import { ConfirmationDock } from "../ConfirmationDock";
import { useConfirmationStore } from "../store/useConfirmationStore";
import { useSettingsStore } from "@/stores/useSettingsStore";
import type { ConfirmationRequestEvent } from "../types/protocol";

vi.mock("../engine/transport", () => ({
  submitConfirmation: vi.fn().mockResolvedValue({ success: true }),
  fetchSessionGrants: vi.fn().mockResolvedValue([]),
  clearSessionGrants: vi.fn().mockResolvedValue(undefined),
}));

function makeLongDiffApproval(
  overrides: Partial<ConfirmationRequestEvent> = {}
): ConfirmationRequestEvent {
  const lines = [
    "--- a/src/server.ts",
    "+++ b/src/server.ts",
    "@@ -1,10 +1,12 @@",
    " import express from 'express';",
    "-const PORT = 3000;",
    "+const PORT = Number(process.env.PORT || 8080);",
    " const app = express();",
    "+app.use(express.json());",
    " app.get('/health', (_req, res) => {",
    "   res.json({ ok: true });",
    " });",
    " app.listen(PORT, () => {",
    "   console.log('ready');",
    " });",
  ].join("\n");

  return {
    request_id: "cf_ide_diff",
    session_id: "sess_ide",
    kind: "tool_approval",
    dismissible: true,
    allow_chat_override: true,
    timeout_ms: 300_000,
    items: [
      {
        item_id: "item_diff",
        tool_call_id: "tc_diff",
        title: "允许 Genesis 修改 src/server.ts？",
        review_title: "是否应用以下文件变更？",
        subtitle: "全量审阅模式",
        selection_mode: "approval",
        risk_level: "medium",
        tool_name: "workspace__edit_file",
        diff_stat: "+2 -1",
        scope_signature: "edit:src/server.ts",
        code_preview: {
          language: "diff",
          filename: "src/server.ts",
          content: lines,
        },
        custom_input: { enabled: true, mode: "override" },
      },
    ],
    ...overrides,
  };
}

function makeFormEvent(): ConfirmationRequestEvent {
  return {
    request_id: "cf_ide_form",
    session_id: "sess_ide",
    kind: "parameter_form",
    dismissible: true,
    allow_chat_override: true,
    timeout_ms: 300_000,
    items: [
      {
        item_id: "form_1",
        title: "配置部署参数",
        selection_mode: "form",
        form_fields: [
          {
            key: "env",
            label: "目标环境",
            type: "text",
            required: true,
            placeholder: "staging / prod",
          },
          {
            key: "extra",
            label: "扩展配置 JSON",
            type: "json",
            required: false,
          },
        ],
      },
    ],
  };
}

describe("统一原生 IDEConfirmationCard：双主题、审阅折叠、表单校验、最小化与子代理槽位", () => {
  beforeEach(() => {
    useConfirmationStore.getState().resetStore();
    useConfirmationStore.setState({ style: "codex_desktop", hydrated: true });
    useSettingsStore.getState().setTheme("dark");
  });

  afterEach(() => {
    cleanup();
  });

  it("默认 8 行折叠可展开/收起，切深浅主题完整保留展开态、写回草稿与输入框焦点，且不再渲染异构皮肤切换钮", () => {
    useConfirmationStore.getState().enqueue(makeLongDiffApproval());
    const { getByTestId, getByText, queryByLabelText } = render(
      <ConfirmationDock sessionId="sess_ide" agentName="Genesis" />
    );

    expect(queryByLabelText("切换气泡风格")).toBeNull();
    expect(getByText("等待审批")).toBeTruthy();

    fireEvent.click(getByText("展开审阅"));
    expect(getByText("收起审阅")).toBeTruthy();

    const input = getByTestId("confirmation-dock").querySelector<HTMLInputElement>(
      '[data-cf-field="writein"]'
    )!;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: "保留默认端口 3000" } });
    expect(document.activeElement).toBe(input);

    // 切换深浅双主题不卸载组件，草稿、展开态与焦点 100% 保留
    act(() => {
      useSettingsStore.getState().setTheme("light");
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(getByText("收起审阅")).toBeTruthy();
    expect(input.value).toBe("保留默认端口 3000");
    expect(document.activeElement).toBe(input);

    act(() => {
      useSettingsStore.getState().setTheme("dark");
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(input.value).toBe("保留默认端口 3000");
  });

  it("头部预留 [Subagent Badge] 槽位：自动识别 request.agent_id 并支持外部注入自定义槽位", () => {
    useConfirmationStore
      .getState()
      .enqueue(makeLongDiffApproval({ agent_id: "agent-worker42" }));
    const { getByTestId, getByText, rerender } = render(
      <ConfirmationDock sessionId="sess_ide" agentName="Genesis" />
    );

    const badge = getByTestId("cf-subagent-badge");
    expect(badge.textContent).toContain("子代理 · worker42");

    rerender(
      <ConfirmationDock
        sessionId="sess_ide"
        agentName="Genesis"
        subagentBadge={<span>CodeWorker · 自定义槽位</span>}
      />
    );
    expect(getByText("CodeWorker · 自定义槽位")).toBeTruthy();
  });

  it("表单场景实时校验 JSON 语法错误并在切主题后完整保留字段值与焦点", () => {
    useConfirmationStore.getState().enqueue(makeFormEvent());
    const { getByTestId, getByText } = render(
      <ConfirmationDock sessionId="sess_ide" agentName="Genesis" />
    );

    const envInput = getByTestId("confirmation-dock").querySelector<HTMLInputElement>(
      '[data-cf-field="field:env"]'
    )!;
    const jsonInput = getByTestId("confirmation-dock").querySelector<HTMLTextAreaElement>(
      '[data-cf-field="field:extra"]'
    )!;

    fireEvent.change(envInput, { target: { value: "production" } });
    act(() => {
      jsonInput.focus();
    });
    fireEvent.change(jsonInput, { target: { value: "{\n  bad_json\n}" } });

    expect(getByText(/JSON 语法错误/)).toBeTruthy();

    act(() => {
      useSettingsStore.getState().setTheme("light");
    });
    expect(envInput.value).toBe("production");
    expect(jsonInput.value).toBe("{\n  bad_json\n}");
    expect(document.activeElement).toBe(jsonInput);
    expect(getByText(/JSON 语法错误/)).toBeTruthy();
  });

  it("点击右上角最小化按钮可折叠为紧凑条且不关闭请求，点击展开后完整保留草稿", () => {
    useConfirmationStore.getState().enqueue(makeLongDiffApproval());
    const { getByLabelText, getByTestId, queryByTestId } = render(
      <ConfirmationDock sessionId="sess_ide" agentName="Genesis" />
    );

    const writeIn = getByTestId("confirmation-dock").querySelector<HTMLInputElement>(
      '[data-cf-field="writein"]'
    )!;
    fireEvent.change(writeIn, { target: { value: "稍后再确认" } });

    fireEvent.click(getByLabelText("最小化确认卡片"));
    expect(getByTestId("cf-minimized-bar")).toBeTruthy();
    expect(useConfirmationStore.getState().bySession.sess_ide?.length).toBe(1);

    fireEvent.click(getByLabelText("展开确认卡片"));
    expect(queryByTestId("cf-minimized-bar")).toBeNull();
    const restoredWriteIn = getByTestId(
      "confirmation-dock"
    ).querySelector<HTMLInputElement>('[data-cf-field="writein"]')!;
    expect(restoredWriteIn.value).toBe("稍后再确认");
  });

  it("短预览不渲染无意义的「展开审阅」按钮；「更多允许范围」菜单按 Esc 仅关菜单不关闭审批卡", () => {
    useConfirmationStore.getState().enqueue(
      makeLongDiffApproval({
        request_id: "cf_short_bash",
        items: [
          {
            item_id: "item_short",
            tool_call_id: "tc_short",
            title: "运行测试",
            selection_mode: "approval",
            risk_level: "medium",
            tool_name: "workspace__execute_command",
            scope_signature: "bash:pnpm test",
            code_preview: { language: "bash", content: "pnpm test" },
            custom_input: { enabled: true, mode: "override" },
          },
        ],
      })
    );

    const { getByLabelText, queryByText, queryByRole } = render(
      <ConfirmationDock sessionId="sess_ide" agentName="Genesis" />
    );

    expect(queryByText("展开审阅")).toBeNull();

    const menuTrigger = getByLabelText("更多允许范围");
    fireEvent.click(menuTrigger);
    expect(queryByRole("menu")).toBeTruthy();

    // 按 Escape 仅关闭范围菜单，不触发整个审批卡 dismiss
    fireEvent.keyDown(document, { key: "Escape" });
    expect(queryByRole("menu")).toBeNull();
    expect(useConfirmationStore.getState().bySession.sess_ide?.length).toBe(1);

    // 重新打开后点击卡片外区域关闭菜单
    fireEvent.click(menuTrigger);
    expect(queryByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(queryByRole("menu")).toBeNull();
  });
});
