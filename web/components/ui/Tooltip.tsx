"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Kbd } from "./Kbd";

export type TooltipSide = "top" | "bottom" | "left" | "right";

export interface TooltipProps {
  content: React.ReactNode;
  shortcut?: string;
  side?: TooltipSide;
  align?: "start" | "center" | "end";
  delayMs?: number;
  className?: string;
  children: React.ReactElement<React.HTMLAttributes<HTMLElement>>;
}

const POSITION_CLASSES: Record<TooltipSide, Record<"start" | "center" | "end", string>> = {
  top: {
    start: "bottom-full left-0 mb-1.5",
    center: "bottom-full left-1/2 -translate-x-1/2 mb-1.5",
    end: "bottom-full right-0 mb-1.5",
  },
  bottom: {
    start: "top-full left-0 mt-1.5",
    center: "top-full left-1/2 -translate-x-1/2 mt-1.5",
    end: "top-full right-0 mt-1.5",
  },
  left: {
    start: "right-full top-0 mr-1.5",
    center: "right-full top-1/2 -translate-y-1/2 mr-1.5",
    end: "right-full bottom-0 mr-1.5",
  },
  right: {
    start: "left-full top-0 ml-1.5",
    center: "left-full top-1/2 -translate-y-1/2 ml-1.5",
    end: "left-full bottom-0 ml-1.5",
  },
};

/**
 * WCAG 1.4.13 compliant tooltip:
 * - Dismissible via Escape without moving focus/pointer
 * - Hoverable over tooltip surface
 * - Persistent while hovered or focused
 */
export function Tooltip({
  content,
  shortcut,
  side = "bottom",
  align = "center",
  delayMs = 160,
  className,
  children,
}: TooltipProps) {
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const scheduleOpen = () => {
    clearTimer();
    timerRef.current = setTimeout(() => setOpen(true), delayMs);
  };

  const scheduleClose = () => {
    clearTimer();
    timerRef.current = setTimeout(() => setOpen(false), 80);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        clearTimer();
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useEffect(() => () => clearTimer(), []);

  const child = React.cloneElement(children, {
    "aria-describedby": children.props["aria-describedby"] || tooltipId,
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      children.props.onFocus?.(e);
      clearTimer();
      setOpen(true);
    },
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      children.props.onBlur?.(e);
      scheduleClose();
    },
  });

  return (
    <span
      className={cn("relative inline-flex items-center", className)}
      onMouseEnter={scheduleOpen}
      onMouseLeave={scheduleClose}
    >
      {child}
      <span
        id={tooltipId}
        role="tooltip"
        onMouseEnter={() => {
          clearTimer();
          setOpen(true);
        }}
        onMouseLeave={scheduleClose}
        className={cn(
          "absolute z-50 inline-flex items-center gap-1.5 px-2 py-1 rounded-ctrl bg-elevated border border-strong text-2xs text-fg-primary whitespace-nowrap select-none transition-opacity duration-100",
          POSITION_CLASSES[side][align],
          open
            ? "opacity-100 pointer-events-auto"
            : "opacity-0 pointer-events-none invisible"
        )}
      >
        <span>{content}</span>
        {shortcut && <Kbd>{shortcut}</Kbd>}
      </span>
    </span>
  );
}
