"use client";

import React from "react";
import { cn } from "@/lib/cn";

export type IconButtonVariant = "ghost" | "secondary" | "active";
export type IconButtonSize = "xs" | "sm" | "md";

export interface IconButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: IconButtonVariant;
  size?: IconButtonSize;
  active?: boolean;
}

const VARIANT_CLASSES: Record<IconButtonVariant, string> = {
  ghost:
    "bg-transparent text-fg-secondary border border-transparent hover:bg-hover hover:text-fg-primary",
  secondary:
    "bg-surface text-fg-secondary border border-hairline hover:bg-hover hover:border-strong hover:text-fg-primary",
  active:
    "bg-active text-fg-primary border border-hairline hover:border-strong",
};

const SIZE_CLASSES: Record<IconButtonSize, string> = {
  xs: "w-6 h-6",
  sm: "w-7 h-7",
  md: "w-8 h-8",
};

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    {
      variant = "ghost",
      size = "sm",
      active = false,
      type = "button",
      className,
      children,
      ...props
    },
    ref
  ) {
    const resolvedVariant: IconButtonVariant = active ? "active" : variant;
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "inline-flex items-center justify-center rounded-ctrl shrink-0 select-none transition-colors cursor-pointer",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-canvas",
          "disabled:opacity-40 disabled:pointer-events-none",
          VARIANT_CLASSES[resolvedVariant],
          SIZE_CLASSES[size],
          className
        )}
        {...props}
      >
        {children}
      </button>
    );
  }
);
