"use client";

import React, { useState } from "react";
import { Check, Copy, AppWindow } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useCanvasStore } from "@/stores/useCanvasStore";
import { useUIStore } from "@/stores/useUIStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { copyToClipboard } from "@/lib/clipboard";
import { Badge, IconButton } from "@/components/ui";

interface CodeBlockProps {
  language?: string;
  code: string;
  filename?: string;
  filePath?: string;
}

export function CodeBlock({
  language = "plaintext",
  code,
  filename,
  filePath,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const cleanLang = language.replace(/^language-/, "");

  const { openArtifact, activeArtifactId, artifacts } = useCanvasStore(
    useShallow((s) => ({
      openArtifact: s.openArtifact,
      activeArtifactId: s.activeArtifactId,
      artifacts: s.artifacts,
    }))
  );
  const { isRightSidebarOpen, openRightSidebar } = useUIStore(
    useShallow((s) => ({
      isRightSidebarOpen: s.isRightSidebarOpen,
      openRightSidebar: s.openRightSidebar,
    }))
  );

  const handleCopy = async () => {
    const success = await copyToClipboard(code);
    if (success) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  const handleOpenInWorkbench = () => {
    const title = filename || filePath?.split("/").pop() || "代码片段";
    const path = filePath || filename || title;

    openArtifact({
      title,
      filePath: path,
      language: cleanLang,
      content: code,
      description: filename
        ? `从对话中导入 ${filename}`
        : `从对话导入代码片段 (${cleanLang})`,
    });

    try {
      useWorkbenchStore.getState().openFileInExplorer({
        filePath: path,
        title,
        content: code,
        language: cleanLang,
      });
    } catch {}

    openRightSidebar();
  };

  const activeArt = activeArtifactId ? artifacts[activeArtifactId] : null;
  const isCurrentlyInWorkbench =
    isRightSidebarOpen &&
    Boolean(
      activeArt &&
        ((filePath && activeArt.filePath === filePath) ||
          (filename &&
            (activeArt.title === filename ||
              activeArt.filePath === filename)) ||
          activeArt.currentContent === code)
    );

  const displayTitle = filename || cleanLang;

  return (
    <div className="my-3.5 rounded-card border border-hairline bg-surface overflow-hidden group select-text">
      {/* 顶部工具栏：Precision Graphite 紧凑 32px 头 */}
      <div className="h-8 px-3 flex items-center justify-between select-none bg-panel border-b border-hairline">
        <div className="flex items-center gap-2 text-xs font-mono min-w-0 pr-2">
          <span className="text-fg-muted text-2xs">&lt;/&gt;</span>
          <span className="font-medium text-fg-primary truncate max-w-[260px]">
            {displayTitle}
          </span>
          {filename && (
            <Badge className="uppercase">{cleanLang}</Badge>
          )}
          {isCurrentlyInWorkbench && (
            <Badge tone="accent" dot pulse mono={false}>
              工作台活跃中
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleOpenInWorkbench}
            className={`h-6 px-2 rounded-ctrl text-2xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer ${
              isCurrentlyInWorkbench
                ? "bg-active text-fg-primary border border-hairline"
                : "text-fg-secondary hover:text-fg-primary hover:bg-hover"
            }`}
            title="在一体化工作台标签页中打开"
          >
            <AppWindow className="w-3 h-3 text-accent shrink-0" />
            <span className="hidden sm:inline">
              {isCurrentlyInWorkbench ? "工作台活跃中" : "在工作台中打开"}
            </span>
          </button>

          <IconButton
            size="xs"
            onClick={handleCopy}
            aria-label="复制代码"
            title="复制代码"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-status-success" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </IconButton>
        </div>
      </div>

      {/* 代码内容 */}
      <div className="px-3.5 py-3 overflow-x-auto font-mono text-code leading-relaxed text-fg-primary tabular-nums scrollbar-thin bg-canvas">
        <pre className="m-0 whitespace-pre">
          <code>{code}</code>
        </pre>
      </div>
    </div>
  );
}
