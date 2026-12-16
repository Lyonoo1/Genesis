"use client";

import React from "react";
import { ChevronDown } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { PermissionPreferencesPanel } from "@/components/agent-confirmation/PermissionPreferencesPanel";
import { Button } from "@/components/ui";

function Switch({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`w-9 h-5 rounded-full border p-0.5 transition-colors relative flex items-center focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${
        checked
          ? "bg-accent border-transparent"
          : "bg-active border-strong"
      }`}
    >
      <span
        className={`block w-3.5 h-3.5 rounded-full transition-transform duration-150 ${
          checked
            ? "bg-accent-fg translate-x-4"
            : "bg-fg-secondary translate-x-0"
        }`}
      />
    </button>
  );
}

export function GeneralTab() {
  const { general, updateGeneralSettings } = useSettingsStore(
    useShallow((s) => ({
      general: s.general,
      updateGeneralSettings: s.updateGeneralSettings,
    }))
  );

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h2 className="text-title font-semibold text-fg-primary tracking-tight">
          常规
        </h2>
      </div>

      {/* 模块 1：权限与确认交互 */}
      <div className="space-y-2.5">
        <h3 className="text-xs font-medium text-fg-muted uppercase tracking-wider">
          权限与确认交互
        </h3>
        <PermissionPreferencesPanel />
      </div>

      {/* 模块 2：常规 */}
      <div className="space-y-2.5">
        <h3 className="text-xs font-medium text-fg-muted uppercase tracking-wider">
          常规
        </h3>

        <div className="bg-surface border border-hairline rounded-card divide-y divide-hairline">
          <div className="p-4 flex items-center justify-between gap-6">
            <div className="space-y-0.5 pr-4">
              <div className="text-sm font-medium text-fg-primary">
                无项目任务文件夹
              </div>
              <div className="text-xs text-fg-secondary leading-relaxed">
                在项目外启动的任务默认存储数据的位置。
              </div>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <span className="text-xs font-mono text-fg-muted max-w-[200px] sm:max-w-xs truncate">
                /Users/lyon/Desktop/agentProject
              </span>
              <Button variant="secondary" size="sm">
                更改
              </Button>
            </div>
          </div>

          <div className="p-4 flex items-center justify-between gap-6">
            <div className="space-y-0.5 pr-4">
              <div className="text-sm font-medium text-fg-primary">
                默认文件打开位置
              </div>
              <div className="text-xs text-fg-secondary leading-relaxed">
                默认打开文件和文件夹的位置
              </div>
            </div>
            <div className="relative shrink-0">
              <select
                value={general.defaultFileOpener}
                onChange={(e) =>
                  updateGeneralSettings({
                    defaultFileOpener: e.target.value as
                      | "VS Code"
                      | "Cursor"
                      | "System",
                  })
                }
                className="appearance-none h-8 bg-panel border border-hairline text-xs text-fg-primary rounded-ctrl pl-2.5 pr-7 focus:outline-none focus:border-accent transition-colors cursor-pointer"
              >
                <option value="VS Code">VS Code</option>
                <option value="Cursor">Cursor</option>
                <option value="System">系统默认</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-fg-muted absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="p-4 flex items-center justify-between gap-6">
            <div className="space-y-0.5 pr-4">
              <div className="text-sm font-medium text-fg-primary">语言</div>
              <div className="text-xs text-fg-secondary leading-relaxed">
                应用 UI 语言
              </div>
            </div>
            <div className="relative shrink-0">
              <select
                value={general.language}
                onChange={(e) =>
                  updateGeneralSettings({
                    language: e.target.value as "zh-CN" | "en-US",
                  })
                }
                className="appearance-none h-8 bg-panel border border-hairline text-xs text-fg-primary rounded-ctrl pl-2.5 pr-7 focus:outline-none focus:border-accent transition-colors cursor-pointer"
              >
                <option value="zh-CN">简体中文</option>
                <option value="en-US">English</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-fg-muted absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div className="p-4 flex items-center justify-between gap-6">
            <div className="space-y-0.5 pr-4">
              <div className="text-sm font-medium text-fg-primary">
                在菜单栏中显示
              </div>
              <div className="text-xs text-fg-secondary leading-relaxed">
                关闭主窗口后，仍在 macOS 菜单栏中保留 Genesis
              </div>
            </div>
            <Switch
              checked={general.showInMenuBar}
              onChange={(val) => updateGeneralSettings({ showInMenuBar: val })}
            />
          </div>

          <div className="p-4 flex items-center justify-between gap-6">
            <div className="space-y-0.5 pr-4">
              <div className="text-sm font-medium text-fg-primary">底部面板</div>
              <div className="text-xs text-fg-secondary leading-relaxed">
                在应用标题栏中显示底部面板控件
              </div>
            </div>
            <Switch
              checked={general.showBottomPanel}
              onChange={(val) => updateGeneralSettings({ showBottomPanel: val })}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
