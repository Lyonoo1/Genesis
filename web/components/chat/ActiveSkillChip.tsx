"use client";

import React from "react";
import { X, Sparkles, Compass, Layers } from "lucide-react";

interface ActiveSkillChipProps {
  skillName: string;
  label?: string;
  variant?: "mode" | "swarm" | "skill";
  onRemove: () => void;
}

export function ActiveSkillChip({
  skillName,
  label,
  variant = "skill",
  onRemove,
}: ActiveSkillChipProps) {
  const isAccentChip = variant === "mode" || variant === "swarm";
  return (
    <div
      data-testid={`active-chip-${skillName}`}
      className={`inline-flex items-center gap-1.5 h-6 px-2.5 rounded-ctrl text-xs select-none border ${
        isAccentChip
          ? "bg-elevated border-strong text-fg-primary"
          : "bg-surface border-hairline text-fg-primary"
      }`}
    >
      {variant === "swarm" ? (
        <Layers className="w-3 h-3 shrink-0 text-accent" />
      ) : variant === "mode" ? (
        <Compass className="w-3 h-3 shrink-0 text-accent" />
      ) : (
        <Sparkles className="w-3 h-3 shrink-0 text-fg-secondary" />
      )}
      <span className="font-mono text-2xs font-medium tracking-tight">
        {isAccentChip ? `/${skillName}` : `@${skillName}`}
      </span>
      {label && (
        <span className="font-sans text-2xs text-fg-secondary">{label}</span>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
        className="p-0.5 rounded-ctrl hover:bg-active text-fg-muted hover:text-fg-primary transition-colors ml-0.5 cursor-pointer"
        title={
          variant === "swarm"
            ? "关闭多智能体并行协同"
            : variant === "mode"
            ? "退出规划模式"
            : "移除指定技能"
        }
      >
        <X className="w-2.5 h-2.5" />
      </button>
    </div>
  );
}
