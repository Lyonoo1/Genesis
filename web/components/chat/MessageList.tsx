"use client";

import React, { useCallback, useMemo } from "react";
import { Message } from "@/types";
import { useChatStore } from "@/stores/useChatStore";
import { UserMessageItem } from "./UserMessageItem";
import { AssistantMessageItem } from "./AssistantMessageItem";
import { Terminal, Sparkles } from "lucide-react";

interface MessageListProps {
  sessionId: string;
  bottomSpacerHeight?: number;
}

const EMPTY_MESSAGES: Message[] = [];

export const MessageList = React.memo(function MessageList({
  sessionId,
  bottomSpacerHeight,
}: MessageListProps) {
  const messages = useChatStore(
    (s) => s.messagesBySession[sessionId] || EMPTY_MESSAGES
  );
  const sendStreamMessage = useChatStore((s) => s.sendStreamMessage);

  const handleStarterClick = useCallback(
    (prompt: string) => {
      sendStreamMessage(sessionId, prompt);
    },
    [sendStreamMessage, sessionId]
  );

  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (message) => message.role !== "tool" && message.role !== "system"
      ),
    [messages]
  );

  if (messages.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[50vh] text-center select-none py-12">
        <div className="w-11 h-11 rounded-card bg-surface border border-hairline flex items-center justify-center mb-4">
          <Terminal className="w-5 h-5 text-fg-secondary" />
        </div>
        <h2 className="text-title font-semibold text-fg-primary tracking-tight">
          Genesis 智性对话就绪
        </h2>
        <p className="text-xs text-fg-muted max-w-sm mt-1.5 leading-relaxed">
          极简原生架构 · 深度代码推演 · 智能隔离沙箱
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-6 w-full max-w-md">
          {[
            "梳理当前项目的整体架构与核心模块",
            "帮我排查一段报错日志并定位根因",
            "为指定业务模块补充边界单元测试",
            "使用 @plan 规划一个新功能的实现方案",
          ].map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => handleStarterClick(prompt)}
              className="p-3 rounded-card border border-hairline bg-surface hover:bg-elevated hover:border-strong transition-colors text-left text-xs text-fg-secondary hover:text-fg-primary group flex items-start gap-2 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 text-fg-muted shrink-0 mt-0.5 group-hover:text-accent transition-colors" />
              <span className="leading-snug">{prompt}</span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="message-list"
      className="flex flex-col gap-[var(--message-gap)] py-[calc(var(--message-padding)/2)]"
    >
      {visibleMessages.map((message) => {
        if (message.role === "user") {
          return (
            <div
              key={message.id}
              id={`message-turn-${message.id}`}
              className="scroll-mt-12"
            >
              <UserMessageItem message={message} />
            </div>
          );
        }
        return (
          <div
            key={message.id}
            id={`message-${message.id}`}
            className="scroll-mt-12"
          >
            <AssistantMessageItem message={message} />
          </div>
        );
      })}
      <div
        style={{ height: `${bottomSpacerHeight || 170}px` }}
        className="w-full shrink-0 pointer-events-none transition-[height] duration-150"
        aria-hidden="true"
      />
    </div>
  );
});
