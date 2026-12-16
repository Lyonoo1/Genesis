"use client";

import React, { useEffect, useMemo, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { useShallow } from "zustand/react/shallow";
import type { AttachedContextItem, Message } from "@/types";
import { MessageList } from "./MessageList";
import { ChatInputBar } from "./ChatInputBar";
import { ScrollToBottomBadge } from "./ScrollToBottomBadge";
import { EmptyStateView } from "./EmptyStateView";
import { ConversationTimelineRail } from "./ConversationTimelineRail";
import { TodoProgressBar } from "./TodoProgressBar";
import { LiveFocusBar } from "./LiveFocusBar";
import { useStickyScroll } from "@/hooks/useStickyScroll";
import { useChatStore } from "@/stores/useChatStore";
import { useSessionStore } from "@/stores/useSessionStore";

interface MessageContainerProps {
  sessionId?: string | null;
}

const EMPTY_MESSAGES: Message[] = [];

export function MessageContainer({ sessionId }: MessageContainerProps) {
  const router = useRouter();
  const [prefilledPrompt, setPrefilledPrompt] = React.useState("");

  const [localSessionId, setLocalSessionId] = React.useState(sessionId);
  useEffect(() => {
    setLocalSessionId(sessionId);
  }, [sessionId]);

  const activeId = sessionId || localSessionId;

  const sessionMessages = useChatStore((s) =>
    activeId ? s.messagesBySession[activeId] : undefined
  );
  const { sendStreamMessage, fetchMessages } = useChatStore(
    useShallow((s) => ({
      sendStreamMessage: s.sendStreamMessage,
      fetchMessages: s.fetchMessages,
    }))
  );
  const { activeProjectId, createSession, setActiveSessionId } = useSessionStore(
    useShallow((s) => ({
      activeProjectId: s.activeProjectId,
      createSession: s.createSession,
      setActiveSessionId: s.setActiveSessionId,
    }))
  );

  useEffect(() => {
    if (activeId && sessionMessages === undefined) {
      fetchMessages(activeId);
    }
  }, [activeId, sessionMessages, fetchMessages]);

  const messages = useMemo(
    () => sessionMessages || EMPTY_MESSAGES,
    [sessionMessages]
  );

  const { containerRef, showScrollButton, scrollToBottom, onNewContent } =
    useStickyScroll<HTMLDivElement>();

  // 1. 会话切换时，重置到底部 (若正在流式推流，切勿打断用户视口)
  const prevSessionIdRef = useRef(activeId);
  useEffect(() => {
    if (activeId && activeId !== prevSessionIdRef.current) {
      const prev = prevSessionIdRef.current;
      prevSessionIdRef.current = activeId;
      const isTargetStreaming = useChatStore.getState().isStreamingForSession(activeId);
      if (!isTargetStreaming || !prev) {
        scrollToBottom(false);
      }
    }
  }, [activeId, scrollToBottom]);

  // 2. 流式增量时，遵从用户意图吸附底部 (若用户上滑阅读则保持原位)
  useEffect(() => {
    if (messages.length > 0) {
      onNewContent();
    }
  }, [messages, onNewContent]);

  const [inputBarHeight, setInputBarHeight] = React.useState(120);
  const [scrollbarWidth, setScrollbarWidth] = React.useState(5);

  // 动态监听滚动容器滚动条占位宽度，确保居底输入框与上方内容/代码块像素级对齐
  const updateScrollbarWidth = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const sw = el.offsetWidth - el.clientWidth;
    const nextWidth = sw > 0 ? sw : 5;
    setScrollbarWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, [containerRef]);

  const isEmpty = !activeId || messages.length === 0;

  useEffect(() => {
    updateScrollbarWidth();
  }, [updateScrollbarWidth, isEmpty, sessionId, messages.length]);

  // 使用 ResizeObserver 替代全子树 MutationObserver，彻底消除流式 token 逐帧强制回流
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    updateScrollbarWidth();

    let rafId: number | null = null;
    const handleUpdate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateScrollbarWidth();
      });
    };

    window.addEventListener("resize", handleUpdate);

    const ro = new ResizeObserver(handleUpdate);
    ro.observe(el);
    if (el.firstElementChild) {
      ro.observe(el.firstElementChild);
    }

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener("resize", handleUpdate);
      ro.disconnect();
    };
  }, [updateScrollbarWidth, containerRef, isEmpty]);

  // 当输入框随多行输入弹性伸缩时，若当前处于贴底阅读状态，联动微调滚动视口确保不遮挡
  const prevInputHeightRef = useRef(inputBarHeight);
  useEffect(() => {
    if (prevInputHeightRef.current !== inputBarHeight) {
      const delta = inputBarHeight - prevInputHeightRef.current;
      prevInputHeightRef.current = inputBarHeight;
      const el = containerRef.current;
      if (el && delta !== 0) {
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (dist <= delta + 40) {
          el.scrollTop += delta;
        }
      }
    }
  }, [inputBarHeight, containerRef]);

  const handleSelectEmptyAction = useCallback((promptText: string) => {
    setPrefilledPrompt(promptText);
  }, []);

  const handleScrollToBottomClick = useCallback(() => {
    scrollToBottom(true);
  }, [scrollToBottom]);

  const handleSendWithPrompt = useCallback(
    async (
      prompt: string,
      mode?: "plan" | "act",
      skillId?: string | null,
      swarmMode?: boolean,
      attachedContexts?: AttachedContextItem[]
    ) => {
      const chatState = useChatStore.getState();
      const draftContexts = chatState.getAttachedContexts("draft");
      const effectiveContexts =
        attachedContexts && attachedContexts.length > 0
          ? attachedContexts
          : activeId
          ? chatState.getAttachedContexts(activeId)
          : draftContexts;
      const effectiveSwarmMode =
        swarmMode !== undefined
          ? swarmMode
          : activeId
          ? Boolean(chatState.swarmModeBySession[activeId])
          : Boolean(chatState.swarmModeBySession["draft"]);
      const effectiveMode =
        mode ??
        (activeId
          ? chatState.runModeBySession[activeId]
          : chatState.runModeBySession["draft"]);

      let targetId = activeId;
      if (!targetId) {
        const newSession = await createSession(
          "新对话",
          activeProjectId || undefined
        );
        targetId = newSession.id;
        if (effectiveContexts.length > 0) {
          for (const item of effectiveContexts) {
            chatState.addAttachedContext(item, targetId);
          }
          chatState.clearAttachedContexts("draft");
        }
        if (effectiveSwarmMode) {
          chatState.setSwarmMode(true, targetId);
          chatState.setSwarmMode(false, "draft");
        }
        if (effectiveMode === "plan") {
          chatState.setRunMode("plan", targetId);
          chatState.setRunMode("act", "draft");
        }
        setLocalSessionId(targetId);
        setActiveSessionId(targetId);
        router.push(`/chat/${targetId}`);
      }
      scrollToBottom(false);
      sendStreamMessage(
        targetId,
        prompt,
        skillId || null,
        null,
        effectiveMode,
        effectiveSwarmMode,
        effectiveContexts
      );
      setPrefilledPrompt("");
    },
    [
      activeId,
      activeProjectId,
      createSession,
      router,
      scrollToBottom,
      sendStreamMessage,
      setActiveSessionId,
    ]
  );

  return (
    <div data-chat-area="true" className="relative w-full h-full flex flex-col overflow-hidden select-text bg-canvas">
      {/* 0. 流式执行顶部实时单行焦点状态条 */}
      <LiveFocusBar sessionId={activeId} />

      {/* 1. 主纵向滚动区域：恒久挂载，采用 scrollbar-gutter: stable 杜绝滚动条出现引起的版心左右跳动 */}
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto overflow-x-hidden px-4 md:px-6 pt-4 pb-4 scrollbar-hover select-text [scrollbar-gutter:stable]"
      >
        {isEmpty ? (
          <div className="flex-1 min-h-full flex flex-col justify-center items-center pb-32">
            <EmptyStateView onSelectAction={handleSelectEmptyAction} />
          </div>
        ) : (
          <div className="max-w-3xl mx-auto w-full min-h-full flex flex-col justify-start">
            <TodoProgressBar sessionId={activeId || ""} />
            <MessageList sessionId={activeId || ""} bottomSpacerHeight={inputBarHeight + 24} />
          </div>
        )}
      </div>

      {/* 2. 回到底部悬浮 Badge */}
      {!isEmpty && (
        <ScrollToBottomBadge
          visible={showScrollButton}
          onClick={handleScrollToBottomClick}
          bottomOffset={inputBarHeight + 14}
          scrollbarWidth={scrollbarWidth}
        />
      )}

      {/* 3. 对话左侧时间轴刻度线 */}
      {!isEmpty && (
        <ConversationTimelineRail
          messages={messages}
          containerRef={containerRef}
        />
      )}

      {/* 4. 居底悬浮命令输入中枢 */}
      <ChatInputBar
        sessionId={activeId}
        initialPrompt={prefilledPrompt}
        onHeightChange={setInputBarHeight}
        scrollbarWidth={scrollbarWidth}
        onSendWithPrompt={handleSendWithPrompt}
      />
    </div>
  );
}
