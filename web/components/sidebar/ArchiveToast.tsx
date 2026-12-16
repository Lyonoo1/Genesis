"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useShallow } from "zustand/react/shallow";
import { Archive, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { Button, IconButton } from "@/components/ui";

export function ArchiveToast() {
  const router = useRouter();
  const { archiveToast, hideArchiveToast, undoArchive } = useSessionStore(
    useShallow((s) => ({
      archiveToast: s.archiveToast,
      hideArchiveToast: s.hideArchiveToast,
      undoArchive: s.undoArchive,
    }))
  );

  useEffect(() => {
    if (archiveToast?.visible) {
      const timer = setTimeout(() => {
        hideArchiveToast();
      }, 6000);
      return () => clearTimeout(timer);
    }
  }, [archiveToast, hideArchiveToast]);

  if (!archiveToast?.visible) return null;

  const isSession = archiveToast.type === "session";
  const label = isSession ? "已归档的聊天" : "已归档的项目";

  const handleView = () => {
    hideArchiveToast();
    router.push("/settings?tab=history");
  };

  const handleUndo = async () => {
    await undoArchive();
  };

  return (
    <div className="fixed top-6 left-1/2 -translate-x-1/2 z-[1100] animate-in fade-in slide-in-from-top-4 duration-200 select-none">
      <div className="flex items-center gap-2.5 px-3 py-2 rounded-card bg-elevated border border-strong text-fg-primary">
        {/* 左侧抽屉图标 */}
        <div className="w-6 h-6 rounded-ctrl bg-panel border border-hairline flex items-center justify-center shrink-0 text-fg-secondary">
          <Archive className="w-3.5 h-3.5 stroke-[1.8]" />
        </div>

        {/* 提示文案 */}
        <span className="text-xs font-medium text-fg-primary tracking-tight">
          {label}
        </span>

        {/* 右侧操作按钮组 */}
        <div className="flex items-center gap-1.5 ml-1">
          <Button variant="secondary" size="sm" onClick={handleView}>
            查看
          </Button>
          <Button variant="primary" size="sm" onClick={handleUndo}>
            撤销
          </Button>
          <IconButton
            size="xs"
            onClick={hideArchiveToast}
            aria-label="关闭提示"
            title="关闭提示"
          >
            <X className="w-3.5 h-3.5" />
          </IconButton>
        </div>
      </div>
    </div>
  );
}
