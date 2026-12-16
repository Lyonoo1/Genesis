"use client";

import React from "react";
import { Compass, Hammer, RefreshCw, Bug } from "lucide-react";

interface EmptyStateViewProps {
  onSelectAction: (prompt: string) => void;
}

const ACTION_CARDS = [
  {
    id: "explore",
    title: "探索并理解代码",
    prompt: "帮我全面分析当前项目的架构设计、核心流程与关键逻辑：",
    icon: Compass,
  },
  {
    id: "build",
    title: "构建新功能、应用或工具",
    prompt: "我想为当前项目新增一个核心功能，需求如下：",
    icon: Hammer,
  },
  {
    id: "review",
    title: "审查代码并提出修改建议",
    prompt: "审查当前项目中的代码质量、潜在风险与可优化项，并给出具体修改建议：",
    icon: RefreshCw,
  },
  {
    id: "fix",
    title: "修复问题和失败",
    prompt: "排查并修复当前运行中的异常报错与失败用例：",
    icon: Bug,
  },
];

export function EmptyStateView({ onSelectAction }: EmptyStateViewProps) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center px-4 -mt-12 select-none">
      {/* 1. 单色终端标识 */}
      <div className="mb-5 flex items-center justify-center">
        <div className="w-12 h-12 rounded-card bg-surface border border-hairline flex items-center justify-center">
          <span className="font-mono text-title font-semibold tracking-tight text-fg-secondary">
            {">_"}
          </span>
        </div>
      </div>

      {/* 2. 主标语 */}
      <h2 className="text-title font-semibold text-fg-primary tracking-tight mb-1.5">
        我们该构建什么？
      </h2>
      <p className="text-xs text-fg-muted mb-7">
        输入需求、引用文件或直接从下方常见工程任务开始
      </p>

      {/* 3. Precision Graphite 单色快捷操作卡片网格 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 max-w-3xl w-full">
        {ACTION_CARDS.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.id}
              type="button"
              onClick={() => onSelectAction(card.prompt)}
              className="p-3.5 rounded-card bg-surface hover:bg-elevated border border-hairline hover:border-strong text-left transition-colors group flex flex-col justify-between h-24 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            >
              <Icon className="w-4 h-4 text-fg-muted group-hover:text-accent transition-colors" />
              <div className="text-xs font-medium text-fg-secondary group-hover:text-fg-primary leading-snug">
                {card.title}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
