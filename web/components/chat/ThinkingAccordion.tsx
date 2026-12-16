"use client";

import React, { useState, useEffect, useRef } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { MarkdownRenderer } from "./MarkdownRenderer";

interface ThinkingAccordionProps {
  reasoning: string;
  isStreaming?: boolean;
  hasContent?: boolean;
  hasTools?: boolean;
  durationMs?: number;
  createdAt?: string;
}

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) {
    return `${Math.max(0.1, totalSeconds).toFixed(1)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = (totalSeconds % 60).toFixed(1);
  return `${minutes}m ${seconds}s`;
}

export function ThinkingAccordion({
  reasoning,
  isStreaming = false,
  hasContent = false,
  hasTools = false,
  durationMs,
  createdAt,
}: ThinkingAccordionProps) {
  const isThinking = isStreaming && !hasContent && !hasTools;
  const [isOpen, setIsOpen] = useState(isThinking);

  const [seconds, setSeconds] = useState(() => {
    if (durationMs) return durationMs / 1000;
    if (createdAt) {
      const parsed = new Date(createdAt).getTime();
      if (!isNaN(parsed) && Math.abs(Date.now() - parsed) < 600000) {
        return Math.max(0.1, Number(((Date.now() - parsed) / 1000).toFixed(1)));
      }
    }
    return Math.max(0.5, Number((reasoning.length / 40).toFixed(1)));
  });

  const startTimeRef = useRef<number>(Date.now());
  const hasFinishedThinkingRef = useRef(false);

  useEffect(() => {
    if (isThinking) {
      setIsOpen(true);
      hasFinishedThinkingRef.current = false;
    } else if (!hasFinishedThinkingRef.current) {
      setIsOpen(false);
      hasFinishedThinkingRef.current = true;
    }
  }, [isThinking]);

  useEffect(() => {
    if (!isThinking) return;

    const parsed = createdAt ? new Date(createdAt).getTime() : NaN;
    const start =
      !isNaN(parsed) && Math.abs(Date.now() - parsed) < 600000
        ? parsed
        : Date.now();
    startTimeRef.current = start;

    const interval = setInterval(() => {
      const elapsed = (Date.now() - startTimeRef.current) / 1000;
      setSeconds(Math.max(0.1, elapsed));
    }, 100);

    return () => {
      clearInterval(interval);
      const finalElapsed = (Date.now() - startTimeRef.current) / 1000;
      setSeconds(Math.max(0.1, finalElapsed));
    };
  }, [isThinking, createdAt]);

  if (!reasoning) return null;

  const durationText = formatDuration(seconds);

  return (
    <div className="my-1.5">
      {/* 无外框单行折叠触发器 */}
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="inline-flex items-center gap-1.5 py-1 text-xs text-fg-secondary hover:text-fg-primary transition-colors cursor-pointer select-none group"
        title={isOpen ? "收起思考过程" : "展开思考过程"}
      >
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            isThinking ? "bg-accent animate-pulse" : "bg-fg-muted"
          }`}
          aria-hidden="true"
        />
        <span className="font-medium">
          {isThinking ? "深度思考中" : "已深度思考"}
        </span>
        <span className="font-mono text-2xs tabular-nums text-fg-muted">
          {durationText}
        </span>
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-fg-muted group-hover:text-fg-primary transition-colors" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-fg-muted group-hover:text-fg-primary transition-colors" />
        )}
      </button>

      {/* 无外框 + 左侧 1px 垂直引导轨展开态 */}
      {isOpen && (
        <div
          data-testid="thinking-rail"
          className="mt-1 mb-3 ml-1.5 pl-3 border-l border-hairline text-sm leading-relaxed text-fg-secondary select-text"
        >
          <MarkdownRenderer content={reasoning} isStreaming={isThinking} variant="muted" />
        </div>
      )}
    </div>
  );
}
