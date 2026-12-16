"use client";

import React, { useCallback, useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore, navigateToSession } from "@/stores/useSessionStore";
import { Button } from "@/components/ui";

export function DeleteConfirmModal() {
  const router = useRouter();
  const pathname = usePathname();
  const {
    isDeleteModalOpen,
    closeDeleteModal,
    confirmDelete,
    deleteModalSessionId,
    sessions,
    activeSessionId,
  } = useSessionStore(
    useShallow((s) => ({
      isDeleteModalOpen: s.isDeleteModalOpen,
      closeDeleteModal: s.closeDeleteModal,
      confirmDelete: s.confirmDelete,
      deleteModalSessionId: s.deleteModalSessionId,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
    }))
  );

  const targetSession = sessions.find((s) => s.id === deleteModalSessionId);

  const handleConfirm = useCallback(async () => {
    if (!deleteModalSessionId) return;
    const isCurrentActive = activeSessionId === deleteModalSessionId;
    const remaining = sessions.filter(
      (s) => s.id !== deleteModalSessionId && !s.is_archived
    );
    const nextActiveId = isCurrentActive
      ? remaining.length > 0
        ? remaining[0].id
        : null
      : null;

    await confirmDelete();

    if (isCurrentActive) {
      navigateToSession(router, nextActiveId, pathname);
    }
  }, [deleteModalSessionId, activeSessionId, sessions, confirmDelete, router, pathname]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isDeleteModalOpen) return;
      if (e.key === "Escape") {
        closeDeleteModal();
      } else if (e.key === "Enter") {
        handleConfirm();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isDeleteModalOpen, closeDeleteModal, handleConfirm]);

  if (!isDeleteModalOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[999] flex items-center justify-center p-4 bg-canvas/75 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={closeDeleteModal}
    >
      <div
        className="w-[320px] bg-elevated border border-strong rounded-modal p-5 space-y-4 animate-in zoom-in-95 duration-150 select-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-ctrl bg-status-danger/10 border border-status-danger/30 text-status-danger flex items-center justify-center shrink-0">
            <AlertTriangle className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-medium text-fg-primary">
              确定删除该会话？
            </h3>
            {targetSession && (
              <p className="text-xs text-fg-secondary mt-1 truncate max-w-[220px]">
                “{targetSession.title}”
              </p>
            )}
          </div>
        </div>

        <p className="text-xs text-fg-muted leading-relaxed">
          此操作将永久抹除该会话下的所有历史记录与生成产物，无法撤销。
        </p>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" onClick={closeDeleteModal}>
            取消
          </Button>
          <Button variant="danger" size="sm" onClick={handleConfirm}>
            <Trash2 className="w-3.5 h-3.5" />
            <span>确认删除</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

