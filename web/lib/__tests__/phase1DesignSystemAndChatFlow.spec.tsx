import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, fireEvent, cleanup, act } from "@testing-library/react";
import {
  THEME_STORAGE_KEY,
  DENSITY_STORAGE_KEY,
  useSettingsStore,
} from "@/stores/useSettingsStore";
import { ThemeSynchronizer } from "@/components/theme/ThemeSynchronizer";
import { AppearanceTab } from "@/app/(main)/settings/components/AppearanceTab";
import {
  Badge,
  Button,
  IconButton,
  Kbd,
  PanelHeader,
  SegmentedControl,
  Tooltip,
} from "@/components/ui";
import { UserMessageItem } from "@/components/chat/UserMessageItem";
import { MessageList } from "@/components/chat/MessageList";
import {
  LiveFocusBar,
  deriveLiveFocusSummary,
} from "@/components/chat/LiveFocusBar";
import { ActionTimeline } from "@/components/chat/ActionTimeline";
import { ThinkingAccordion } from "@/components/chat/ThinkingAccordion";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { InMessageTodoPill } from "@/components/chat/InMessageTodoPill";
import { ScrollToBottomBadge } from "@/components/chat/ScrollToBottomBadge";
import { WebPreviewCard } from "@/components/chat/WebPreviewCard";
import { EditSessionModal } from "@/components/sidebar/EditSessionModal";
import { EmptyStateView } from "@/components/chat/EmptyStateView";
import { cn } from "@/lib/cn";
import { ZERO_FOUC_THEME_SCRIPT } from "@/lib/themeScript";
import { useChatStore } from "@/stores/useChatStore";
import { useSessionStore } from "@/stores/useSessionStore";
import type { Message, Session } from "@/types";

function createMatchMediaMock(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<(e: MediaQueryListEvent) => void>();
  const mql = {
    get matches() {
      return dark;
    },
    media: "(prefers-color-scheme: dark)",
    onchange: null,
    addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    },
    removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    },
    addListener: (cb: (e: MediaQueryListEvent) => void) => listeners.add(cb),
    removeListener: (cb: (e: MediaQueryListEvent) => void) =>
      listeners.delete(cb),
    dispatchEvent: () => true,
  };
  return {
    mql,
    setDark(next: boolean) {
      dark = next;
      const ev = { matches: next, media: mql.media } as MediaQueryListEvent;
      listeners.forEach((cb) => cb(ev));
    },
  };
}

describe("Phase 1: Precision Graphite 双主题、UI 原子组件与同轴对话流", () => {
  let metaEl: HTMLMetaElement;

  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.classList.remove("dark");
    metaEl = document.createElement("meta");
    metaEl.name = "color-scheme";
    metaEl.content = "light dark";
    document.head.appendChild(metaEl);
    useSettingsStore.setState({
      theme: "dark",
      resolvedTheme: "dark",
      systemTheme: "dark",
      density: "comfortable",
    });
  });

  afterEach(() => {
    cleanup();
    metaEl.remove();
    vi.restoreAllMocks();
  });

  it("真双主题切换 (dark / light / system) 同步 DOM、meta color-scheme、localStorage 且实时监听系统主题变化", () => {
    const mm = createMatchMediaMock(true);
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockReturnValue(mm.mql as unknown as MediaQueryList),
    });

    try {
      const { getByTestId, queryByText } = render(
        <>
          <ThemeSynchronizer />
          <AppearanceTab />
        </>
      );

      // 确认已彻底删除衬线阅读模式与异构气泡皮肤选择器
      expect(queryByText(/衬线排版模式/)).toBeNull();
      expect(queryByText(/确认气泡/)).toBeNull();
      expect(queryByText(/Newsreader/)).toBeNull();

      // 1. 切换到浅色模式（此时 OS 仍为深色，“跟随系统”卡必须诚实显示当前深色而非误显浅色）
      fireEvent.click(getByTestId("theme-option-light"));
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(metaEl.content).toBe("light");
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      expect(getByTestId("theme-option-system").textContent).toContain("当前深色");

      // 固定浅色模式下，系统切换不覆盖用户固定偏好，但“跟随系统”提示实时同步 OS 状态
      act(() => {
        mm.setDark(false);
      });
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(getByTestId("theme-option-system").textContent).toContain("当前浅色");

      act(() => {
        mm.setDark(true);
      });
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      expect(getByTestId("theme-option-system").textContent).toContain("当前深色");

      // 2. 切换到跟随系统，实时响应 OS 深浅切换
      fireEvent.click(getByTestId("theme-option-system"));
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(metaEl.content).toBe("light dark");

      act(() => {
        mm.setDark(false);
      });
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(useSettingsStore.getState().resolvedTheme).toBe("light");

      // 3. 密度切换同步 DOM 与 localStorage
      fireEvent.click(getByTestId("theme-option-dark"));
      act(() => {
        useSettingsStore.getState().setDensity("compact");
      });
      expect(document.documentElement.getAttribute("data-density")).toBe("compact");
      expect(window.localStorage.getItem(DENSITY_STORAGE_KEY)).toBe("compact");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("localStorage 被禁用抛错时，setTheme 仍正常应用主题至 DOM 与内存状态", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    expect(() => useSettingsStore.getState().setTheme("light")).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(useSettingsStore.getState().theme).toBe("light");
  });

  it("components/ui 基础原子组件行为、状态与 WCAG Tooltip Escape 关闭", () => {
    const onSeg = vi.fn();
    const { getByRole, getByText } = render(
      <div>
        <PanelHeader
          title="测试面板"
          badge={<Badge tone="success" dot>正常</Badge>}
          actions={<Kbd>⌘K</Kbd>}
        />
        <Button variant="primary" loading>
          提交中
        </Button>
        <IconButton aria-label="刷新" active>
          R
        </IconButton>
        <SegmentedControl
          ariaLabel="密度"
          value="a"
          onChange={onSeg}
          options={[
            { value: "a", label: "选项A" },
            { value: "b", label: "选项B" },
          ]}
        />
        <Tooltip content="快捷键提示" shortcut="⌘B" delayMs={0}>
          <button type="button">触发按钮</button>
        </Tooltip>
      </div>
    );

    const loadingBtn = getByText("提交中").closest("button")!;
    expect(loadingBtn.disabled).toBe(true);

    fireEvent.click(getByText("选项B"));
    expect(onSeg).toHaveBeenCalledWith("b");

    // WAI-ARIA RadioGroup 键盘方向键导航
    const radioA = getByText("选项A").closest("button")!;
    expect(radioA.tabIndex).toBe(0);
    fireEvent.keyDown(radioA, { key: "ArrowRight" });
    expect(onSeg).toHaveBeenLastCalledWith("b");
    fireEvent.keyDown(radioA, { key: "ArrowLeft" });
    expect(onSeg).toHaveBeenLastCalledWith("b");

    const trigger = getByText("触发按钮");
    fireEvent.focus(trigger);
    const tip = getByRole("tooltip");
    expect(tip.className).toContain("opacity-100");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(tip.className).toContain("opacity-0");
  });

  it("同轴左对齐 UserMessageItem 废除深蓝右对齐圆泡，支持编辑与 Esc 取消", () => {
    const msg: Message = {
      id: "u1",
      session_id: "s1",
      role: "user",
      content: "重构前端设计系统",
      status: "success",
      created_at: new Date().toISOString(),
    };
    const { getByTestId, getByLabelText, container } = render(
      <UserMessageItem message={msg} />
    );

    const root = getByTestId("user-message-item");
    expect(root.className).toContain("items-stretch");
    expect(root.className).not.toContain("items-end");
    expect(container.innerHTML).not.toContain("#183E76");
    expect(container.innerHTML).toContain("bg-surface");
    expect(container.innerHTML).toContain("border-hairline");

    fireEvent.click(getByLabelText("编辑重发"));
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toBe("重构前端设计系统");
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(container.querySelector("textarea")).toBeNull();
  });

  it("LiveFocusBar 流式态动态汇总工具/思考/正文焦点，空闲态自动隐藏", () => {
    const toolMsg: Message = {
      id: "a1",
      session_id: "s_focus",
      role: "assistant",
      content: "",
      status: "streaming",
      created_at: new Date().toISOString(),
      raw_tool_calls: [
        {
          id: "tc1",
          name: "workspace__edit_file",
          args: { path: "app/globals.css" },
          status: "running",
        },
      ],
    };

    expect(deriveLiveFocusSummary(toolMsg)).toEqual({
      verb: "正在编辑",
      target: "app/globals.css",
      stepCount: 1,
    });

    useChatStore.setState({
      messagesBySession: { s_focus: [toolMsg] },
    });

    const { getByTestId, queryByTestId, rerender } = render(
      <LiveFocusBar sessionId="s_focus" />
    );
    const bar = getByTestId("live-focus-bar");
    expect(bar.textContent).toContain("正在编辑");
    expect(bar.textContent).toContain("app/globals.css");

    act(() => {
      useChatStore.setState({
        messagesBySession: {
          s_focus: [{ ...toolMsg, status: "success", content: "完成" }],
        },
      });
    });
    rerender(<LiveFocusBar sessionId="s_focus" />);
    expect(queryByTestId("live-focus-bar")).toBeNull();
  });

  it("ThinkingAccordion / ActionTimeline 采用无外框 + 1px 左侧引导轨，MarkdownRenderer 使用克制路径芯片", () => {
    const { getByTestId, getByText, container } = render(
      <div>
        <ThinkingAccordion
          reasoning="分析双主题变量"
          isStreaming={true}
          hasContent={false}
          hasTools={false}
        />
        <ActionTimeline
          toolCalls={[
            {
              id: "t1",
              name: "workspace__read_file",
              args: { path: "tailwind.config.ts" },
              status: "success",
              output: "ok",
            },
          ]}
        />
        <MarkdownRenderer content={"检查 `app/globals.css` 中的变量定义"} />
      </div>
    );

    expect(getByTestId("thinking-rail").className).toContain("border-l");
    expect(getByTestId("action-timeline-rail").className).toContain("border-l");

    const fileChip = getByText("app/globals.css").closest("button")!;
    expect(fileChip.className).toContain("bg-elevated");
    expect(fileChip.className).toContain("border-hairline");
    expect(fileChip.className).toContain("font-mono");
    expect(fileChip.className).toContain("text-code");
    expect(container.innerHTML).not.toContain("prose-invert");
    expect(container.innerHTML).not.toContain("font-serif");
  });

  it("EmptyStateView 使用单色 Graphite 卡片并触发快捷提示回调", () => {
    const onSelect = vi.fn();
    const { getByText, container } = render(
      <EmptyStateView onSelectAction={onSelect} />
    );

    expect(container.innerHTML).not.toContain("#A855F7");
    expect(container.innerHTML).not.toContain("#F97316");
    fireEvent.click(getByText("探索并理解代码"));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("cn() 正确识别自定义字阶与圆角，不误删 text-prose/code/title 并正确合并 rounded-ctrl/card/modal", () => {
    expect(cn("text-prose text-fg-primary")).toBe("text-prose text-fg-primary");
    expect(cn("text-code text-fg-secondary")).toBe("text-code text-fg-secondary");
    expect(cn("text-title text-fg-primary")).toBe("text-title text-fg-primary");
    expect(cn("text-xs", "text-prose")).toBe("text-prose");
    expect(cn("rounded-ctrl", "rounded-card")).toBe("rounded-card");
    expect(cn("rounded-ctrl", "rounded-r-none")).toBe("rounded-ctrl rounded-r-none");
  });

  it("Zero-FOUC 首屏脚本处理脏值、system+浅色 OS、存储异常，且跨 Tab storage/clear 事件正确同步", () => {
    const mm = createMatchMediaMock(false);
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockReturnValue(mm.mql as unknown as MediaQueryList),
    });

    try {
      // 1. 脏 localStorage 值回退至 dark
      window.localStorage.setItem(THEME_STORAGE_KEY, "invalid-theme");
      window.eval(ZERO_FOUC_THEME_SCRIPT);
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(metaEl.content).toBe("dark");

      // 2. system + 浅色 OS 同步应用 light 且 meta 维持 light dark
      window.localStorage.setItem(THEME_STORAGE_KEY, "system");
      window.localStorage.setItem(DENSITY_STORAGE_KEY, "compact");
      window.eval(ZERO_FOUC_THEME_SCRIPT);
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(metaEl.content).toBe("light dark");
      expect(document.documentElement.getAttribute("data-density")).toBe("compact");

      // 3. 跨 Tab 修改主题与清空 localStorage (key=null) 同步
      render(<ThemeSynchronizer />);
      window.localStorage.setItem(THEME_STORAGE_KEY, "light");
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "light" })
        );
      });
      expect(useSettingsStore.getState().theme).toBe("light");

      window.localStorage.clear();
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: null }));
      });
      expect(useSettingsStore.getState().theme).toBe("dark");
      expect(useSettingsStore.getState().density).toBe("comfortable");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("LiveFocusBar 已完成工具不误报进行中，MessageList 接入密度 CSS 变量，MarkdownRenderer 无非法嵌套 pre", () => {
    const settledToolMsg: Message = {
      id: "a2",
      session_id: "s_done_tool",
      role: "assistant",
      content: "",
      status: "streaming",
      created_at: new Date().toISOString(),
      raw_tool_calls: [
        {
          id: "tc_done",
          name: "workspace__read_file",
          args: { path: "app/layout.tsx" },
          status: "success",
          output: "ok",
        },
      ],
    };
    expect(deriveLiveFocusSummary(settledToolMsg)).toEqual({
      verb: "正在汇总结果并规划下一步",
      stepCount: 1,
    });

    const delToolMsg: Message = {
      ...settledToolMsg,
      raw_tool_calls: [
        {
          id: "tc_del",
          name: "workspace__delete_file",
          args: { path: "tmp.txt" },
          status: "running",
        },
      ],
    };
    expect(deriveLiveFocusSummary(delToolMsg)).toEqual({
      verb: "正在删除",
      target: "tmp.txt",
      stepCount: 1,
    });

    useChatStore.setState({
      messagesBySession: {
        s_density: [
          {
            id: "u_d",
            session_id: "s_density",
            role: "user",
            content: "测试密度",
            status: "success",
            created_at: new Date().toISOString(),
          },
        ],
      },
    });
    const { getByTestId, container } = render(
      <div>
        <MessageList sessionId="s_density" />
        <MarkdownRenderer content={"## 二级标题\n\n```ts\nconst x = 1;\n```"} />
      </div>
    );
    expect(getByTestId("message-list").className).toContain("gap-[var(--message-gap)]");
    // 不允许 <pre> 内再嵌套 <pre> 或出现散装 text-[15px]
    expect(container.querySelector("pre pre")).toBeNull();
    expect(container.innerHTML).not.toContain("text-[15px]");
  });

  it("ThinkingAccordion 使用 muted 降权排版、伴生组件遵守双主题单色规范且 EditSessionModal 无 Emoji", () => {
    useSessionStore.setState({
      projects: [
        {
          id: "proj_1",
          name: "Genesis Core",
          is_archived: false,
        },
      ],
    });

    const sampleSession: Session = {
      id: "sess_modal_1",
      title: "Phase 1 收口",
      pinned: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { getByTestId, container } = render(
      <div>
        <ThinkingAccordion
          reasoning="内部推理段落"
          isStreaming={true}
          hasContent={false}
          hasTools={false}
        />
        <div data-testid="prose-markdown">
          <MarkdownRenderer content="主回复正文段落" />
        </div>
        <InMessageTodoPill
          toolCall={{
            id: "todo_1",
            name: "todo_write",
            status: "running",
            args: {
              todos: [
                { id: "1", content: "检查主题变量", status: "completed" },
                { id: "2", content: "收口伴生组件", status: "in_progress" },
              ],
            },
          }}
        />
        <ScrollToBottomBadge visible={true} onClick={vi.fn()} />
        <WebPreviewCard url="http://localhost:3000" title="本地预览" />
        <EditSessionModal
          session={sampleSession}
          isOpen={true}
          onClose={vi.fn()}
        />
      </div>
    );

    const thinkingParagraph = getByTestId("thinking-rail").querySelector("p")!;
    expect(thinkingParagraph.className).toContain("text-sm");
    expect(thinkingParagraph.className).toContain("text-fg-secondary");
    expect(thinkingParagraph.className).not.toContain("text-prose");
    expect(thinkingParagraph.className).not.toContain("text-fg-primary");

    const proseParagraph = getByTestId("prose-markdown").querySelector("p")!;
    expect(proseParagraph.className).toContain("text-prose");
    expect(proseParagraph.className).toContain("text-fg-primary");

    const html = container.innerHTML;
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,6}/);
    expect(html).not.toContain("shadow-2xl");
    expect(html).not.toContain("text-white");
    expect(html).not.toContain("text-emerald-");
    expect(html).not.toContain("text-blue-");
    expect(html).not.toContain("text-sky-");

    const optionTexts = Array.from(container.querySelectorAll("option")).map(
      (opt) => opt.textContent || ""
    );
    expect(optionTexts).toContain("Genesis Core");
    expect(optionTexts.join(" ")).not.toContain("📁");
  });
});
