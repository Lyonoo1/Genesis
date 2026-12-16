"use client";

import React from "react";
import { Palette, Check, Sun, Moon, Monitor } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  useSettingsStore,
  type ThemeMode,
  type DensityMode,
} from "@/stores/useSettingsStore";
import { SegmentedControl } from "@/components/ui";

const THEME_OPTIONS: Array<{
  id: ThemeMode;
  name: string;
  icon: React.ElementType;
  desc: string;
}> = [
  {
    id: "dark",
    name: "深色模式",
    icon: Moon,
    desc: "Precision Graphite 暗黑石墨灰（默认）",
  },
  {
    id: "light",
    name: "浅色模式",
    icon: Sun,
    desc: "极简浅灰画布，高对比阅读态",
  },
  {
    id: "system",
    name: "跟随系统",
    icon: Monitor,
    desc: "自动同步操作系统深浅偏好",
  },
];

export function AppearanceTab() {
  const { theme, systemTheme, setTheme, density, setDensity } =
    useSettingsStore(
      useShallow((s) => ({
        theme: s.theme,
        systemTheme: s.systemTheme,
        setTheme: s.setTheme,
        density: s.density,
        setDensity: s.setDensity,
      }))
    );

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h2 className="text-title font-semibold text-fg-primary tracking-tight flex items-center gap-2">
          <Palette className="w-4 h-4 text-accent" />
          <span>外观设置</span>
        </h2>
        <p className="text-xs text-fg-secondary mt-1 leading-relaxed">
          管理 Precision Graphite 双主题配色与工作台信息密度。
        </p>
      </div>

      {/* 1. 主题模式（Dark / Light / System 真双主题切换） */}
      <div className="space-y-2.5">
        <h3 className="text-xs font-medium text-fg-muted uppercase tracking-wider">
          主题风格
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" role="radiogroup" aria-label="主题风格">
          {THEME_OPTIONS.map((opt) => {
            const isActive = theme === opt.id;
            const Icon = opt.icon;
            const systemSuffix =
              opt.id === "system"
                ? `（当前${systemTheme === "dark" ? "深色" : "浅色"}）`
                : "";
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={isActive}
                data-testid={`theme-option-${opt.id}`}
                onClick={() => setTheme(opt.id)}
                className={`p-3.5 rounded-card border text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
                  isActive
                    ? "bg-elevated border-accent text-fg-primary"
                    : "bg-surface border-hairline text-fg-secondary hover:border-strong hover:bg-hover hover:text-fg-primary"
                }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <Icon
                    className={`w-4 h-4 ${
                      isActive ? "text-accent" : "text-fg-muted"
                    }`}
                  />
                  {isActive && <Check className="w-4 h-4 text-accent" />}
                </div>
                <div className="text-xs font-medium text-fg-primary">
                  {opt.name}
                  {systemSuffix && (
                    <span className="text-2xs text-fg-muted font-normal ml-1">
                      {systemSuffix}
                    </span>
                  )}
                </div>
                <div className="text-2xs text-fg-muted mt-1 leading-snug">
                  {opt.desc}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. 界面密度 */}
      <div className="space-y-2.5">
        <h3 className="text-xs font-medium text-fg-muted uppercase tracking-wider">
          界面信息密度
        </h3>
        <div className="bg-surface border border-hairline rounded-card divide-y divide-hairline">
          <div className="p-4 flex items-center justify-between gap-6">
            <div className="space-y-1">
              <div className="text-sm font-medium text-fg-primary">
                排版间隙密度
              </div>
              <div className="text-xs text-fg-secondary leading-relaxed">
                紧凑模式减少卡片与消息间距，单屏展示更多上下文；舒适模式适合长文沉浸阅读。
              </div>
            </div>
            <SegmentedControl<DensityMode>
              ariaLabel="排版间隙密度"
              value={density}
              onChange={setDensity}
              options={[
                { value: "comfortable", label: "舒适" },
                { value: "compact", label: "紧凑" },
              ]}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
