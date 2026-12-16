"use client";

import React from "react";
import { cn } from "@/lib/cn";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  dot?: boolean;
  pulse?: boolean;
  mono?: boolean;
}

const DOT_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-fg-muted",
  accent: "bg-accent",
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
};

const BORDER_CLASSES: Record<BadgeTone, string> = {
  neutral: "border-hairline text-fg-secondary",
  accent: "border-accent/35 text-fg-primary",
  success: "border-status-success/35 text-fg-primary",
  warning: "border-status-warning/35 text-fg-primary",
  danger: "border-status-danger/35 text-fg-primary",
};

export function Badge({
  tone = "neutral",
  dot = false,
  pulse = false,
  mono = true,
  className,
  children,
  ...props
}: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-ctrl bg-surface border text-2xs leading-none tabular-nums select-none shrink-0",
        mono ? "font-mono" : "font-sans",
        BORDER_CLASSES[tone],
        className
      )}
      {...props}
    >
      {dot && (
        <span
          className={cn(
            "w-1.5 h-1.5 rounded-full shrink-0",
            DOT_CLASSES[tone],
            pulse && "animate-pulse"
          )}
          aria-hidden="true"
        />
      )}
      {children}
    </span>
  );
}
