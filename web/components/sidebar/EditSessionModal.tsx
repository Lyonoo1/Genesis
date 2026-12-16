"use client";

import React, { useState, useEffect } from "react";
import {
  X,
  MessageSquare,
  Folder,
  Pin,
  Archive,
  Trash2,
  Clock,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Session } from "@/types";
import { useSessionStore } from "@/stores/useSessionStore";
import { Button, IconButton } from "@/components/ui";

interface EditSessionModalProps {
  session: Session | null;
  isOpen: boolean;
  onClose: () => void;
}

function formatToBeijingTime(dateStr?: string): string {
  if (!dateStr) return "-";
  try {
    const d = new Date(dateStr);
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return dateStr;
  }
}

export function EditSessionModal({
  session,
  isOpen,
  onClose,
}: EditSessionModalProps) {
  const { projects, updateSessionDetails, deleteSession } = useSessionStore(
    useShallow((s) => ({
      projects: s.projects,
      updateSessionDetails: s.updateSessionDetails,
      deleteSession: s.deleteSession,
    }))
  );

  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState<string>("");
  const [pinned, setPinned] = useState(false);
  const [isArchived, setIsArchived] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (session) {
      setTitle(session.title || "");
      setProjectId(session.project_id || "");
      setPinned(!!session.pinned);
      setIsArchived(!!session.is_archived);
    }
  }, [session]);

  if (!isOpen || !session) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;

    setLoading(true);
    try {
      await updateSessionDetails(session.id, {
        title: trimmed,
        project_id: projectId || null,
        pinned,
        is_archived: isArchived,
      });
      onClose();
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async () => {
    if (window.confirm(`确认删除会话 "${session.title}" 吗？此操作无法撤销。`)) {
      await deleteSession(session.id);
      onClose();
    }
  };

  // 过滤出未归档的项目供选择
  const availableProjects = (projects || []).filter((p) => p && !p.is_archived);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-canvas/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        className="w-full max-w-md bg-elevated border border-strong rounded-modal overflow-hidden text-fg-primary animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="h-11 px-4 border-b border-hairline flex items-center justify-between bg-panel">
          <div className="flex items-center gap-2">
            <MessageSquare className="w-4 h-4 text-fg-muted" />
            <h3 className="text-sm font-medium text-fg-primary">修改对话信息</h3>
          </div>
          <IconButton
            size="xs"
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        {/* 表单 */}
        <form onSubmit={handleSave} className="p-5 space-y-4 text-xs">
          {/* 1. 对话标题 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-fg-secondary">
              对话标题 <span className="text-status-danger">*</span>
            </label>
            <input
              type="text"
              required
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="请输入对话标题"
              className="w-full h-9 px-3 rounded-ctrl bg-canvas border border-hairline text-fg-primary text-xs outline-none focus:border-accent transition-colors placeholder:text-fg-muted"
            />
          </div>

          {/* 2. 所属项目选择 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-fg-secondary flex items-center gap-1.5">
              <Folder className="w-3.5 h-3.5 text-fg-muted" />
              <span>所属项目</span>
            </label>
            <select
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              className="w-full h-9 px-3 rounded-ctrl bg-canvas border border-hairline text-fg-primary text-xs outline-none focus:border-accent transition-colors cursor-pointer"
            >
              <option value="" className="bg-elevated text-fg-secondary">
                无项目（独立会话）
              </option>
              {availableProjects.map((p) => (
                <option key={p.id} value={p.id} className="bg-elevated text-fg-primary">
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          {/* 3. 置顶与归档切换 */}
          <div className="p-3 rounded-card bg-surface border border-hairline space-y-3">
            <label className="flex items-center justify-between cursor-pointer select-none">
              <div className="flex items-center gap-2">
                <Pin className="w-3.5 h-3.5 text-fg-muted" />
                <span className="text-xs text-fg-primary">置顶此会话</span>
              </div>
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="w-4 h-4 rounded-ctrl bg-canvas border border-strong accent-[var(--accent)] cursor-pointer"
              />
            </label>

            <div className="border-t border-hairline" />

            <label className="flex items-center justify-between cursor-pointer select-none">
              <div className="flex items-center gap-2">
                <Archive className="w-3.5 h-3.5 text-fg-muted" />
                <span className="text-xs text-fg-primary">归档此会话</span>
              </div>
              <input
                type="checkbox"
                checked={isArchived}
                onChange={(e) => setIsArchived(e.target.checked)}
                className="w-4 h-4 rounded-ctrl bg-canvas border border-strong accent-[var(--accent)] cursor-pointer"
              />
            </label>
          </div>

          {/* 4. 时间元信息 (北京时间) */}
          <div className="px-3 py-2 rounded-card bg-panel border border-hairline space-y-1 text-2xs text-fg-muted">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Clock className="w-3 h-3 text-fg-muted" />
                创建时间（北京时间）:
              </span>
              <span className="text-fg-secondary font-mono tabular-nums">
                {formatToBeijingTime(session.created_at)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Clock className="w-3 h-3 text-fg-muted" />
                更新时间（北京时间）:
              </span>
              <span className="text-fg-secondary font-mono tabular-nums">
                {formatToBeijingTime(session.updated_at)}
              </span>
            </div>
          </div>

          {/* 底部按钮组 */}
          <div className="pt-3 border-t border-hairline flex items-center justify-between">
            <Button variant="danger" size="sm" onClick={handleDelete}>
              <Trash2 className="w-3.5 h-3.5" />
              <span>删除会话</span>
            </Button>

            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={onClose}>
                取消
              </Button>
              <Button variant="primary" size="sm" type="submit" loading={loading}>
                {loading ? "保存中..." : "保存修改"}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
