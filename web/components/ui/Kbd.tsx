"use client";

import React from "react";
import { cn } from "@/lib/cn";

export interface KbdProps extends React.HTMLAttributes<HTMLElement> {
  subtle?: boolean;
}

export function Kbd({ subtle = false, className, children, ...props }: KbdProps) {
  return (
    <kbd
      className={cn(
        "inline-flex items-center justify-center font-mono text-2xs tabular-nums leading-none px-1.5 py-0.5 rounded-ctrl select-none shrink-0",
        subtle
          ? "bg-transparent text-current opacity-70"
          : "bg-panel border border-hairline text-fg-muted",
        className
      )}
      {...props}
    >
      {children}
    </kbd>
  );
}
