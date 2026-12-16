"use client";

import React from "react";
import { Check, LayoutGrid, Moon, Monitor, Rows, Sun } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore, type ThemeMode } from "@/stores/useSettingsStore";

export function AppearancePanel() {
  const { theme, systemTheme, setTheme, density, setDensity } = useSettingsStore(
    useShallow((s) => ({
      theme: s.theme,
      systemTheme: s.systemTheme,
      setTheme: s.setTheme,
      density: s.density,
      setDensity: s.setDensity,
    }))
  );

  const themeOptions: Array<{
    id: ThemeMode;
    label: string;
    desc: string;
    icon: React.ElementType;
  }> = [
    { id: "dark", label: "深色模式", desc: "默认 Graphite 深色画布", icon: Moon },
    { id: "light", label: "浅色模式", desc: "极简高对比浅色画布", icon: Sun },
    { id: "system", label: "跟随系统", desc: "自动同步系统外观设置", icon: Monitor },
  ];

  return (
    <div className="space-y-6 text-fg-primary select-none">
      {/* 1. 双主题切换 */}
      <div className="p-4 rounded-card border border-hairline bg-surface space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-fg-primary">主题配色</h3>
          <p className="text-xs text-fg-secondary mt-0.5">
            在 Precision Graphite 深色与浅色双主题之间实时切换，零闪烁持久化。
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          {themeOptions.map((opt) => {
            const active = theme === opt.id;
            const Icon = opt.icon;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTheme(opt.id)}
                className={`p-3 rounded-card border text-left cursor-pointer transition-colors ${
                  active
                    ? "bg-elevated border-accent"
                    : "bg-panel border-hairline hover:border-strong hover:bg-hover"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-fg-primary flex items-center gap-1.5">
                    <Icon className="w-3.5 h-3.5 text-fg-muted" />
                    <span>
                      {opt.label}
                      {opt.id === "system" && (
                        <span className="text-2xs text-fg-muted font-normal ml-1">
                          （当前{systemTheme === "dark" ? "深色" : "浅色"}）
                        </span>
                      )}
                    </span>
                  </span>
                  {active && <Check className="w-3.5 h-3.5 text-accent" />}
                </div>
                <p className="mt-1.5 text-2xs leading-snug text-fg-muted">
                  {opt.desc}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. 动态密度系统 */}
      <div className="p-4 rounded-card border border-hairline bg-surface space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-fg-primary flex items-center gap-2">
            <LayoutGrid className="w-4 h-4 text-fg-muted" />
            <span>动态空间密度</span>
          </h3>
          <p className="text-xs text-fg-secondary mt-0.5">
            调节全局消息间隔与内边距阶梯。
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => setDensity("comfortable")}
            className={`p-3 rounded-card border text-left cursor-pointer transition-colors ${
              density === "comfortable"
                ? "bg-elevated border-accent"
                : "bg-panel border-hairline hover:border-strong hover:bg-hover"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-fg-primary flex items-center gap-1.5">
                <Rows className="w-3.5 h-3.5 text-fg-muted" />
                <span>舒适档 (24px 间距)</span>
              </span>
              {density === "comfortable" && (
                <Check className="w-3.5 h-3.5 text-accent" />
              )}
            </div>
            <p className="text-2xs text-fg-muted mt-1.5 leading-snug">
              呼吸感强，适合长时间深入阅读方案与架构设计。
            </p>
          </button>

          <button
            type="button"
            onClick={() => setDensity("compact")}
            className={`p-3 rounded-card border text-left cursor-pointer transition-colors ${
              density === "compact"
                ? "bg-elevated border-accent"
                : "bg-panel border-hairline hover:border-strong hover:bg-hover"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-fg-primary flex items-center gap-1.5">
                <Rows className="w-3.5 h-3.5 text-fg-muted" />
                <span>紧凑档 (12px 间距)</span>
              </span>
              {density === "compact" && (
                <Check className="w-3.5 h-3.5 text-accent" />
              )}
            </div>
            <p className="text-2xs text-fg-muted mt-1.5 leading-snug">
              高密度排布，适合高频联调与多文件对比。
            </p>
          </button>
        </div>
      </div>
    </div>
  );
}
