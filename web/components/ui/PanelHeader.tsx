"use client";

import React from "react";
import { cn } from "@/lib/cn";

export interface PanelHeaderProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

export function PanelHeader({
  title,
  subtitle,
  icon,
  badge,
  actions,
  compact = false,
  className,
}: PanelHeaderProps) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 px-3 bg-panel border-b border-hairline shrink-0 select-none",
        compact ? "h-8" : "h-9",
        className
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        {icon && (
          <span className="text-fg-muted shrink-0 flex items-center">
            {icon}
          </span>
        )}
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs font-medium text-fg-primary truncate">
            {title}
          </span>
          {subtitle && (
            <span className="text-2xs text-fg-muted truncate">{subtitle}</span>
          )}
        </div>
        {badge}
      </div>
      {actions && (
        <div className="flex items-center gap-1 shrink-0">{actions}</div>
      )}
    </div>
  );
}
