"use client";

import React, { useRef } from "react";
import { cn } from "@/lib/cn";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
  ariaLabel?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  size?: "sm" | "md";
  ariaLabel?: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  size = "sm",
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const firstEnabledIdx = options.findIndex((o) => !o.disabled);
  const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
  const tabTargetIdx = activeIdx >= 0 ? activeIdx : firstEnabledIdx;

  const moveSelection = (startIdx: number, step: 1 | -1) => {
    const len = options.length;
    for (let offset = 1; offset <= len; offset += 1) {
      const nextIdx = (startIdx + step * offset + len) % len;
      const opt = options[nextIdx];
      if (opt && !opt.disabled) {
        onChange(opt.value);
        buttonRefs.current[nextIdx]?.focus();
        return;
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(idx, 1);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(idx, -1);
    } else if (e.key === "Home") {
      e.preventDefault();
      if (firstEnabledIdx >= 0) {
        onChange(options[firstEnabledIdx].value);
        buttonRefs.current[firstEnabledIdx]?.focus();
      }
    } else if (e.key === "End") {
      e.preventDefault();
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (!options[i].disabled) {
          onChange(options[i].value);
          buttonRefs.current[i]?.focus();
          break;
        }
      }
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center gap-0.5 p-0.5 bg-panel border border-hairline rounded-ctrl select-none",
        size === "sm" ? "h-7" : "h-8",
        className
      )}
    >
      {options.map((opt, idx) => {
        const isActive = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={isActive}
            aria-label={opt.ariaLabel}
            tabIndex={idx === tabTargetIdx ? 0 : -1}
            disabled={opt.disabled}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={cn(
              "h-full px-2.5 rounded-ctrl text-xs transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 whitespace-nowrap",
              "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
              "disabled:opacity-40 disabled:pointer-events-none",
              isActive
                ? "bg-elevated text-fg-primary font-medium border border-hairline"
                : "text-fg-secondary hover:text-fg-primary border border-transparent"
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
