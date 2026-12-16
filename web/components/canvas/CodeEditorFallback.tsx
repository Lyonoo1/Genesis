"use client";

import React from "react";
import { RotateCcw } from "lucide-react";

interface CodeEditorFallbackProps {
  value: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  reason?: string;
  onRetryMonaco?: () => void;
}

export function CodeEditorFallback({
  value,
  onChange,
  onSave,
  readOnly = false,
  reason,
  onRetryMonaco,
}: CodeEditorFallbackProps) {
  const lines = value.split("\n");
  const lineNumbersRef = React.useRef<HTMLDivElement>(null);

  const handleScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    if (lineNumbersRef.current) {
      lineNumbersRef.current.scrollTop = e.currentTarget.scrollTop;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      onSave?.();
    }
  };

  return (
    <div className="flex-1 w-full h-full flex flex-col bg-[#161618] text-[#ECECED] font-mono text-[13px] overflow-hidden select-text">
      <div className="px-3 py-1 bg-amber-500/10 border-b border-amber-500/20 text-amber-400 text-[11px] flex items-center justify-between gap-2 select-none font-sans">
        <span className="truncate">
          {reason || "当前运行于轻量行号编辑器容错模式"}
        </span>
        {onRetryMonaco && (
          <button
            type="button"
            onClick={onRetryMonaco}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 text-[10px] font-medium transition-colors cursor-pointer shrink-0"
          >
            <RotateCcw className="w-3 h-3" />
            <span>重试高级编辑器</span>
          </button>
        )}
      </div>
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* 行号侧栏 */}
        <div
          ref={lineNumbersRef}
          className="w-12 py-3 bg-[#131315] border-r border-[#262629] text-right pr-3 select-none text-[#52525B] shrink-0 overflow-hidden font-mono text-[11px]"
        >
          {lines.map((_, i) => (
            <div key={i} className="leading-5">
              {i + 1}
            </div>
          ))}
        </div>

        {/* 文本输入区 */}
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          readOnly={readOnly}
          spellCheck={false}
          className="flex-1 p-3 bg-transparent text-[#ECECED] resize-none outline-none font-mono text-[13px] leading-5 whitespace-pre overflow-auto scrollbar-thin select-text"
        />
      </div>
    </div>
  );
}
