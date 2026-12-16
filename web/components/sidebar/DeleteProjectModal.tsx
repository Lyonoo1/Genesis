"use client";

import React, { useCallback, useEffect } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore } from "@/stores/useSessionStore";
import { Button } from "@/components/ui";

export function DeleteProjectModal() {
  const router = useRouter();
  const {
    deleteModalProjectId,
    closeDeleteProjectModal,
    confirmDeleteProject,
    projects,
    sessions,
    activeSessionId,
  } = useSessionStore(
    useShallow((s) => ({
      deleteModalProjectId: s.deleteModalProjectId,
      closeDeleteProjectModal: s.closeDeleteProjectModal,
      confirmDeleteProject: s.confirmDeleteProject,
      projects: s.projects,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
    }))
  );

  const isOpen = !!deleteModalProjectId;
  const targetProject = projects.find((p) => p.id === deleteModalProjectId);

  const handleConfirm = useCallback(async () => {
    if (!deleteModalProjectId) return;
    const targetId = deleteModalProjectId;

    // 检查当前活跃会话是否归属于被删除的项目
    const currentSess = sessions.find((s) => s.id === activeSessionId);
    const isCurrentInProject = currentSess?.project_id === targetId;

    await confirmDeleteProject();

    if (isCurrentInProject) {
      const remaining = sessions.filter(
        (s) => s.project_id !== targetId && !s.is_archived
      );
      router.push(remaining.length > 0 ? `/chat/${remaining[0].id}` : "/chat");
    }
  }, [deleteModalProjectId, sessions, activeSessionId, confirmDeleteProject, router]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.key === "Escape") {
        closeDeleteProjectModal();
      } else if (e.key === "Enter") {
        handleConfirm();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, closeDeleteProjectModal, handleConfirm]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[999] flex items-center justify-center p-4 bg-canvas/75 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={closeDeleteProjectModal}
    >
      <div
        className="w-[340px] bg-elevated border border-strong rounded-modal p-5 space-y-4 animate-in zoom-in-95 duration-150 select-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-ctrl bg-status-danger/10 border border-status-danger/30 text-status-danger flex items-center justify-center shrink-0">
            <AlertTriangle className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-fg-primary">
              确定删除该项目？
            </h3>
            {targetProject && (
              <p className="text-xs text-fg-secondary mt-1 truncate max-w-[240px]">
                “{targetProject.name}”
              </p>
            )}
          </div>
        </div>

        <p className="text-xs text-fg-muted leading-relaxed">
          此操作将永久抹除该项目及其数据库记录，无法撤销。
        </p>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" onClick={closeDeleteProjectModal}>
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
