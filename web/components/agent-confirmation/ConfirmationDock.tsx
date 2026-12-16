"use client";

import React, { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useConfirmationEngine } from "./engine/useConfirmationEngine";
import { useDockKeyboard } from "./engine/useDockKeyboard";
import { usePlanApprovalBridge } from "./engine/usePlanApprovalBridge";
import { useSessionEventChannel } from "./engine/useSessionEventChannel";
import { IDEConfirmationCard } from "./IDEConfirmationCard";

export interface ConfirmationDockProps {
  sessionId: string | null | undefined;
  composerRef?: RefObject<HTMLTextAreaElement | null>;
  composerValue?: string;
  agentName?: string;
  onFillComposerText?: (text: string) => void;
  onSendRedirectMessage?: (text: string) => void;
  /** Phase 3 子代理冒泡审批自定义头部槽位 */
  subagentBadge?: React.ReactNode;
}

/**
 * Agent 确认交互唯一对外入口：
 * - 挂载在主输入框 ChatInputBar 正上方（Plan 审批、工具审批、澄清表单与并发批量审批统一收敛于此）
 * - 单一原生 Precision Graphite IDE 风格卡片（IDEConfirmationCard）
 * - 键盘监听限定在 Dock 根节点 focus-within 作用域，绝不劫持 Monaco / xterm / 主输入框
 * - 主输入框有焦点且非空时不抢焦点，温和提示「Tab 进入审批」
 */
export function ConfirmationDock({
  sessionId,
  composerRef,
  composerValue = "",
  agentName = "Genesis",
  onFillComposerText,
  onSendRedirectMessage,
  subagentBadge,
}: ConfirmationDockProps) {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const [showTabHint, setShowTabHint] = useState(false);

  useSessionEventChannel(sessionId);
  usePlanApprovalBridge(sessionId, agentName);

  const engine = useConfirmationEngine({
    sessionId,
    composerRef,
    onFillComposerText,
    onSendRedirectMessage,
  });

  const keyboard = useDockKeyboard({
    engine,
    dockRef,
  });

  const requestId = engine.entry?.request.request_id;
  const composerValueRef = useRef(composerValue);
  composerValueRef.current = composerValue;

  // 新请求到达时评估是否自动聚焦（主输入框有焦点且非空时不抢焦点）
  useEffect(() => {
    if (!requestId) {
      setShowTabHint(false);
      return;
    }
    const composerEl = composerRef?.current ?? null;
    const composerBusy =
      composerEl !== null &&
      document.activeElement === composerEl &&
      composerValueRef.current.trim().length > 0;

    if (composerBusy) {
      setShowTabHint(true);
    } else {
      setShowTabHint(false);
      dockRef.current?.focus();
    }
  }, [requestId, composerRef]);

  if (!engine.entry || !engine.currentItem) {
    return null;
  }

  return (
    <div
      key={engine.entry.request.request_id}
      ref={dockRef}
      tabIndex={-1}
      role="region"
      aria-label="智能体确认交互区"
      data-testid="confirmation-dock"
      className="mb-2.5 w-full outline-none"
      onKeyDown={keyboard.onKeyDown}
      onCompositionStart={keyboard.onCompositionStart}
      onCompositionEnd={keyboard.onCompositionEnd}
      onFocus={() => setShowTabHint(false)}
    >
      <IDEConfirmationCard
        engine={engine}
        agentName={agentName}
        showTabHint={showTabHint}
        subagentBadge={subagentBadge}
      />
    </div>
  );
}
