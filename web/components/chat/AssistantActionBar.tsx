"use client";

import React, { useState } from "react";
import { Copy, Check, RotateCw, ThumbsUp, ThumbsDown } from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { IconButton } from "@/components/ui";

interface AssistantActionBarProps {
  content: string;
  metrics?: {
    latency_ms?: number;
    tokens?: number;
  };
  timestamp?: string;
  onRegenerate?: () => void;
}

function formatTimestamp(dateStr?: string): string | null {
  if (!dateStr) return null;
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return null;

    const pad = (n: number) => String(n).padStart(2, "0");
    const year = d.getFullYear();
    const month = pad(d.getMonth() + 1);
    const day = pad(d.getDate());
    const hours = pad(d.getHours());
    const minutes = pad(d.getMinutes());
    const seconds = pad(d.getSeconds());

    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
  } catch {
    return null;
  }
}

export function AssistantActionBar({
  content,
  metrics,
  timestamp,
  onRegenerate,
}: AssistantActionBarProps) {
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<"like" | "dislike" | null>(null);

  const handleCopy = async () => {
    const success = await copyToClipboard(content);
    if (success) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  const formattedTime = formatTimestamp(timestamp);
  const formattedLatency =
    metrics?.latency_ms !== undefined
      ? `${(metrics.latency_ms / 1000).toFixed(1)}s`
      : null;
  const formattedTokens =
    metrics?.tokens !== undefined
      ? metrics.tokens >= 1_000_000
        ? `累计 ${(metrics.tokens / 1_000_000).toFixed(2)}M tokens`
        : metrics.tokens >= 1_000
        ? `累计 ${(metrics.tokens / 1_000).toFixed(1)}k tokens`
        : `累计 ${metrics.tokens} tokens`
      : null;

  return (
    <div className="h-6 mt-2.5 flex items-center text-fg-muted select-none">
      <div className="flex items-center gap-0.5 -ml-1">
        <button
          type="button"
          onClick={handleCopy}
          className="h-6 px-1.5 rounded-ctrl hover:bg-hover hover:text-fg-primary transition-colors flex items-center gap-1 cursor-pointer"
          title="复制整篇回复"
          aria-label="复制整篇回复"
        >
          {copied ? (
            <>
              <Check className="w-3.5 h-3.5 text-status-success" />
              <span className="text-2xs font-mono text-fg-primary">已复制</span>
            </>
          ) : (
            <Copy className="w-3.5 h-3.5 stroke-[1.7]" />
          )}
        </button>

        {onRegenerate && (
          <IconButton
            size="xs"
            onClick={onRegenerate}
            title="重新生成"
            aria-label="重新生成"
          >
            <RotateCw className="w-3.5 h-3.5 stroke-[1.7]" />
          </IconButton>
        )}

        <IconButton
          size="xs"
          onClick={() => setFeedback(feedback === "like" ? null : "like")}
          className={feedback === "like" ? "text-fg-primary bg-active" : ""}
          title="好评"
          aria-label="好评"
        >
          <ThumbsUp className="w-3.5 h-3.5 stroke-[1.7]" />
        </IconButton>

        <IconButton
          size="xs"
          onClick={() => setFeedback(feedback === "dislike" ? null : "dislike")}
          className={
            feedback === "dislike" ? "text-status-danger bg-active" : ""
          }
          title="差评"
          aria-label="差评"
        >
          <ThumbsDown className="w-3.5 h-3.5 stroke-[1.7]" />
        </IconButton>

        {(formattedTime || formattedLatency || formattedTokens) && (
          <div className="flex items-center gap-1.5 ml-2 text-2xs font-mono tabular-nums text-fg-muted tracking-tight">
            {formattedTime && <span>{formattedTime}</span>}
            {formattedTime && (formattedLatency || formattedTokens) && (
              <span>·</span>
            )}
            {formattedLatency && <span>{formattedLatency}</span>}
            {formattedLatency && formattedTokens && <span>·</span>}
            {formattedTokens && (
              <span
                title={`本轮多步工具调用累计消耗：${metrics?.tokens?.toLocaleString()} tokens（含各步上下文往返，非单次上下文窗口占用）`}
                className="cursor-help hover:text-fg-secondary transition-colors"
              >
                {formattedTokens}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
