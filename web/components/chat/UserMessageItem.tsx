"use client";

import React, { useState, useCallback, useRef, useEffect } from "react";
import { Copy, Edit3, Check, X, CornerDownLeft } from "lucide-react";
import { Message } from "@/types";
import { useChatStore } from "@/stores/useChatStore";
import { Button, IconButton } from "@/components/ui";

interface UserMessageItemProps {
  message: Message;
}

export const UserMessageItem = React.memo(function UserMessageItem({
  message,
}: UserMessageItemProps) {
  const editAndResendMessage = useChatStore((s) => s.editAndResendMessage);
  const [copied, setCopied] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState(message.content || "");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(message.content || "");
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // fallback
    }
  }, [message.content]);

  const handleSaveEdit = useCallback(() => {
    const trimmed = editText.trim();
    if (trimmed && trimmed !== message.content) {
      editAndResendMessage(message.session_id, message.id, trimmed);
    }
    setIsEditing(false);
  }, [
    editAndResendMessage,
    editText,
    message.content,
    message.id,
    message.session_id,
  ]);

  return (
    <div
      data-testid="user-message-item"
      className="flex flex-col items-stretch group relative select-text"
    >
      {/* 同轴左对齐通栏微凸指令面板 */}
      <div className="w-full bg-surface border border-hairline rounded-card px-3.5 py-2.5 select-text transition-colors">
        {isEditing ? (
          <div className="space-y-2.5">
            <textarea
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              rows={3}
              className="w-full bg-canvas border border-strong rounded-ctrl p-2.5 text-prose text-fg-primary focus:outline-none focus:border-accent resize-none font-sans"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSaveEdit();
                } else if (e.key === "Escape") {
                  setIsEditing(false);
                }
              }}
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setIsEditing(false)}
              >
                <X className="w-3 h-3" />
                <span>取消</span>
              </Button>
              <Button variant="primary" size="sm" onClick={handleSaveEdit}>
                <CornerDownLeft className="w-3 h-3" />
                <span>保存并重发</span>
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-prose font-sans text-fg-primary whitespace-pre-wrap break-words">
            {message.content}
          </p>
        )}
      </div>

      {/* 悬停操作：复制与编辑重发 */}
      {!isEditing && (
        <div className="flex items-center gap-0.5 mt-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150 select-none">
          <IconButton
            size="xs"
            onClick={handleCopy}
            aria-label="复制正文"
            title="复制正文"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-status-success" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </IconButton>
          <IconButton
            size="xs"
            onClick={() => {
              setEditText(message.content || "");
              setIsEditing(true);
            }}
            aria-label="编辑重发"
            title="编辑重发"
          >
            <Edit3 className="w-3.5 h-3.5" />
          </IconButton>
        </div>
      )}
    </div>
  );
});
