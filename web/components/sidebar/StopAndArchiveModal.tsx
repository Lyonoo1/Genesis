"use client";

import React, { useCallback, useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import { X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore, navigateToSession } from "@/stores/useSessionStore";
import { useChatStore } from "@/stores/useChatStore";
import { Button, IconButton } from "@/components/ui";

export function StopAndArchiveModal() {
  const router = useRouter();
  const pathname = usePathname();
  const {
    stopAndArchiveModalSessionId,
    closeStopAndArchiveModal,
    archiveSession,
    sessions,
    activeSessionId,
    showArchiveToast,
  } = useSessionStore(
    useShallow((s) => ({
      stopAndArchiveModalSessionId: s.stopAndArchiveModalSessionId,
      closeStopAndArchiveModal: s.closeStopAndArchiveModal,
      archiveSession: s.archiveSession,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      showArchiveToast: s.showArchiveToast,
    }))
  );

  const isOpen = !!stopAndArchiveModalSessionId;
  const targetSession = sessions.find((s) => s.id === stopAndArchiveModalSessionId);

  const handleConfirm = useCallback(async () => {
    if (!stopAndArchiveModalSessionId) return;
    const targetId = stopAndArchiveModalSessionId;
    const targetTitle = targetSession?.title || "会话";

    // 1. 如果正在流式响应，强力优先停止生成并中止子代理
    try {
      const chatState = useChatStore.getState();
      if (chatState.isStreamingForSession(targetId)) {
        await chatState.stopGeneration(targetId);
      }
    } catch (e) {
      console.warn("Failed to stop generation in modal:", e);
    }

    // 2. 归档会话
    const isCurrentActive = activeSessionId === targetId;
    const remaining = sessions.filter(
      (s) => s.id !== targetId && !s.is_archived
    );
    const nextActiveId = isCurrentActive
      ? remaining.length > 0
        ? remaining[0].id
        : null
      : null;

    await archiveSession(targetId);
    closeStopAndArchiveModal();

    // 3. 路由重定向
    if (isCurrentActive) {
      navigateToSession(router, nextActiveId, pathname);
    }

    // 4. 展示顶部撤销 Toast
    showArchiveToast("session", targetId, targetTitle);
  }, [
    stopAndArchiveModalSessionId,
    targetSession?.title,
    activeSessionId,
    sessions,
    archiveSession,
    closeStopAndArchiveModal,
    router,
    pathname,
    showArchiveToast,
  ]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.key === "Escape") {
        closeStopAndArchiveModal();
      } else if (e.key === "Enter") {
        handleConfirm();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, closeStopAndArchiveModal, handleConfirm]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center p-4 bg-canvas/75 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={closeStopAndArchiveModal}
    >
      <div
        className="w-[420px] max-w-[95vw] bg-elevated border border-strong rounded-modal p-5 space-y-4 animate-in zoom-in-95 duration-150 select-none relative"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 右上角关闭 X 图标 */}
        <IconButton
          size="xs"
          onClick={closeStopAndArchiveModal}
          aria-label="关闭"
          className="absolute top-4 right-4"
        >
          <X className="w-4 h-4" />
        </IconButton>

        {/* 标题 */}
        <h3 className="text-title font-semibold text-fg-primary tracking-tight">
          停止并归档此聊天？
        </h3>

        {/* 描述内容 */}
        <p className="text-sm text-fg-secondary leading-relaxed pr-6">
          归档会停止所有正在进行的工作。你可以稍后在设置中恢复该聊天。
        </p>

        {/* 底部按钮操作组 */}
        <div className="flex items-center justify-end gap-2 pt-2">
          <Button variant="secondary" size="sm" onClick={closeStopAndArchiveModal}>
            取消
          </Button>
          <Button variant="danger" size="sm" onClick={handleConfirm}>
            停止并归档
          </Button>
        </div>
      </div>
    </div>
  );
}
