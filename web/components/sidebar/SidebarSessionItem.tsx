"use client";

import React from "react";
import {
  Pin,
  MoreHorizontal,
  Archive,
  Check,
  X,
  Edit3,
} from "lucide-react";
import { Session } from "@/types";

interface SidebarSessionItemProps {
  session: Session;
  isActive: boolean;
  isMenuOpen: boolean;
  isEditing: boolean;
  editingTitle: string;
  indent?: boolean;
  onSelect: () => void;
  onToggleMenu: () => void;
  onOpenEditModal: () => void;
  onTogglePin: () => void;
  onArchive: () => void;
  onChangeEditingTitle: (val: string) => void;
  onSaveTitle: () => void;
  onCancelEditing: () => void;
}

export const SidebarSessionItem = React.memo(function SidebarSessionItem({
  session,
  isActive,
  isMenuOpen,
  isEditing,
  editingTitle,
  indent = false,
  onSelect,
  onToggleMenu,
  onOpenEditModal,
  onTogglePin,
  onArchive,
  onChangeEditingTitle,
  onSaveTitle,
  onCancelEditing,
}: SidebarSessionItemProps) {
  if (isEditing) {
    return (
      <div
        className={`flex items-center gap-1.5 ${
          indent ? "pl-6" : "px-2"
        } pr-2 h-7 rounded-ctrl bg-surface border border-accent w-full`}
        onClick={(e) => e.stopPropagation()}
      >
        <input
          type="text"
          autoFocus
          value={editingTitle}
          onChange={(e) => onChangeEditingTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              onSaveTitle();
            } else if (e.key === "Escape") {
              onCancelEditing();
            }
          }}
          className="w-full bg-transparent text-xs text-fg-primary outline-none border-none p-0"
        />
        <div className="flex items-center gap-0.5 shrink-0 text-fg-muted">
          <button
            type="button"
            onClick={onSaveTitle}
            className="p-0.5 rounded-ctrl hover:text-status-success hover:bg-hover transition-colors cursor-pointer"
            title="确认 (Enter)"
          >
            <Check className="w-3.5 h-3.5 text-status-success" />
          </button>
          <button
            type="button"
            onClick={onCancelEditing}
            className="p-0.5 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
            title="取消 (Esc)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      onClick={onSelect}
      className={`group/session relative flex items-center justify-between ${
        indent ? "pl-6" : "px-2.5"
      } pr-1.5 h-7 rounded-ctrl text-xs cursor-pointer transition-colors ${
        isActive
          ? "bg-active text-fg-primary font-medium"
          : "text-fg-secondary hover:bg-hover hover:text-fg-primary font-normal"
      }`}
    >
      {isActive && (
        <span
          className="absolute left-0.5 top-1.5 bottom-1.5 w-[2px] rounded-full bg-accent"
          aria-hidden="true"
        />
      )}
      <div className="flex items-center gap-1.5 min-w-0 pr-1.5">
        {session.pinned && (
          <Pin className="w-3 h-3 text-accent shrink-0 rotate-45" />
        )}
        <span className="truncate">{session.title}</span>
      </div>

      {/* 悬浮操作菜单与独立归档按钮组 */}
      <div
        data-menu-container
        className={`flex items-center gap-0.5 ${
          isActive || isMenuOpen
            ? "opacity-100"
            : "opacity-0 group-hover/session:opacity-100"
        } transition-opacity`}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="relative" data-menu-container>
          <button
            type="button"
            data-menu-container
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMenu();
            }}
            className="p-1 rounded-ctrl text-fg-muted hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
            title="更多操作"
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>

          {isMenuOpen && (
            <div
              data-menu-container
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className="absolute right-0 top-7 z-50 w-36 py-1 bg-elevated border border-strong rounded-card text-xs space-y-0.5"
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenEditModal();
                }}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5 text-fg-muted" />
                <span>修改对话信息</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePin();
                }}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <Pin className="w-3.5 h-3.5 text-fg-muted" />
                <span>{session.pinned ? "取消置顶" : "置顶会话"}</span>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onArchive();
          }}
          className="p-1 rounded-ctrl text-fg-muted hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
          title="直接归档对话"
        >
          <Archive className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
});
