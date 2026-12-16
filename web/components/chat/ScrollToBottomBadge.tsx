"use client";

import React from "react";
import { ArrowDown } from "lucide-react";

interface ScrollToBottomBadgeProps {
  visible: boolean;
  onClick: () => void;
  bottomOffset?: number;
  scrollbarWidth?: number;
}

export function ScrollToBottomBadge({
  visible,
  onClick,
  bottomOffset = 150,
  scrollbarWidth = 0,
}: ScrollToBottomBadgeProps) {
  if (!visible) return null;

  return (
    <div
      style={{
        bottom: `${bottomOffset}px`,
        transform:
          scrollbarWidth > 0
            ? `translateX(calc(-50% - ${scrollbarWidth / 2}px))`
            : "translateX(-50%)",
      }}
      className="absolute left-1/2 z-40 pointer-events-auto animate-in fade-in zoom-in-90 duration-200 transition-[bottom] duration-150"
    >
      <button
        type="button"
        onClick={onClick}
        aria-label="滚动到底部"
        className="w-8 h-8 rounded-card bg-elevated/95 hover:bg-hover border border-strong flex items-center justify-center text-fg-secondary hover:text-fg-primary transition-colors group cursor-pointer backdrop-blur-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
        title="滚动到底部"
      >
        <ArrowDown className="w-4 h-4 transition-transform duration-150 group-hover:translate-y-0.5" />
      </button>
    </div>
  );
}

