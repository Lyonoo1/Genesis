"use client";

import React, { useState, useEffect, Suspense, useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Search,
  Settings,
  Cpu,
  History,
  Palette,
  User,
  Keyboard,
  Gauge,
  Database,
  Puzzle,
  Radio,
  ChevronLeft,
  ChevronRight,
  Sidebar as SidebarIcon,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore, SettingsTab } from "@/stores/useSettingsStore";
import { GeneralTab } from "./components/GeneralTab";
import { ModelsTab } from "./components/ModelsTab";
import { HistoryTab } from "./components/HistoryTab";
import { AppearanceTab } from "./components/AppearanceTab";
import { ShortcutsTab } from "./components/ShortcutsTab";
import { UsageTab } from "./components/UsageTab";
import { DatabaseTab } from "./components/DatabaseTab";
import { ProfileTab } from "./components/ProfileTab";
import { PluginsTab } from "./components/PluginsTab";
import { BridgeTab } from "./components/BridgeTab";

interface NavItem {
  id: SettingsTab;
  name: string;
  icon: React.ElementType;
  section: "personal" | "integration";
}

const NAV_ITEMS: NavItem[] = [
  // 个人分组
  { id: "general", name: "常规", icon: Settings, section: "personal" },
  { id: "models", name: "模型配置", icon: Cpu, section: "personal" },
  { id: "history", name: "历史与已归档", icon: History, section: "personal" },
  { id: "appearance", name: "外观", icon: Palette, section: "personal" },
  { id: "profile", name: "个人资料", icon: User, section: "personal" },
  { id: "shortcuts", name: "键盘快捷键", icon: Keyboard, section: "personal" },
  { id: "usage", name: "使用情况和计费", icon: Gauge, section: "personal" },
  { id: "database", name: "数据库看板", icon: Database, section: "personal" },

  // 集成分组
  { id: "bridge", name: "本地 Bridge", icon: Radio, section: "integration" },
  { id: "plugins", name: "插件", icon: Puzzle, section: "integration" },
];

function SettingsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tabFromQuery = (searchParams.get("tab") as SettingsTab) || "general";

  const { activeSettingsTab, setActiveSettingsTab } = useSettingsStore(
    useShallow((s) => ({
      activeSettingsTab: s.activeSettingsTab,
      setActiveSettingsTab: s.setActiveSettingsTab,
    }))
  );
  const [searchFilter, setSearchFilter] = useState("");

  // 同步 URL 参数和 store
  useEffect(() => {
    if (tabFromQuery && tabFromQuery !== activeSettingsTab) {
      setActiveSettingsTab(tabFromQuery);
    }
  }, [tabFromQuery, activeSettingsTab, setActiveSettingsTab]);

  // 快捷键监听：Esc 或 ⌘, 返回主工作台
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        router.push("/chat");
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [router]);

  const handleSelectTab = (tabId: SettingsTab) => {
    setActiveSettingsTab(tabId);
    router.replace(`/settings?tab=${tabId}`, { scroll: false });
  };

  const handleBackToApp = () => {
    router.push("/chat");
  };

  // 过滤导航项
  const filteredNavItems = useMemo(() => {
    if (!searchFilter.trim()) return NAV_ITEMS;
    return NAV_ITEMS.filter((item) =>
      item.name.toLowerCase().includes(searchFilter.toLowerCase())
    );
  }, [searchFilter]);

  const personalItems = filteredNavItems.filter((i) => i.section === "personal");
  const integrationItems = filteredNavItems.filter(
    (i) => i.section === "integration"
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-canvas text-fg-primary select-none font-sans antialiased">
      {/* 1. 左侧设置侧边栏 (240px) */}
      <aside className="w-[240px] bg-panel border-r border-hairline flex flex-col shrink-0">
        {/* 控制栏 */}
        <div className="h-11 px-3 flex items-center justify-end shrink-0 app-drag">
          <div className="flex items-center gap-1 text-fg-muted app-no-drag">
            <button
              type="button"
              onClick={handleBackToApp}
              className="p-1 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors"
              title="返回应用"
            >
              <SidebarIcon className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleBackToApp}
              className="p-1 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors"
              title="返回"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              className="p-1 rounded-ctrl text-fg-muted opacity-40 cursor-not-allowed"
              disabled
              title="前进"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* 关键返回按钮：← 返回应用 */}
        <div className="px-2.5 pt-1 pb-2">
          <button
            type="button"
            onClick={handleBackToApp}
            className="w-full flex items-center gap-2 px-2.5 h-8 rounded-ctrl text-xs font-medium text-fg-primary hover:bg-hover transition-colors group cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-fg-secondary group-hover:text-fg-primary group-hover:-translate-x-0.5 transition-transform" />
            <span>返回应用</span>
          </button>
        </div>

        {/* 搜索框 */}
        <div className="px-2.5 pb-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              placeholder="搜索设置..."
              className="w-full h-8 pl-8 pr-2.5 rounded-ctrl bg-surface border border-hairline text-xs text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
            />
          </div>
        </div>

        {/* 导航菜单区 */}
        <div className="flex-1 overflow-y-auto px-2 space-y-4 pb-4 scrollbar-hover">
          {/* 个人分组 */}
          {personalItems.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-2.5 py-1 text-2xs font-medium text-fg-muted uppercase tracking-wider">
                个人
              </div>
              {personalItems.map((item) => {
                const isActive = activeSettingsTab === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectTab(item.id)}
                    className={`w-full h-8 px-2.5 rounded-ctrl text-xs flex items-center gap-2 transition-colors cursor-pointer text-left ${
                      isActive
                        ? "bg-active text-fg-primary font-medium"
                        : "text-fg-secondary hover:text-fg-primary hover:bg-hover"
                    }`}
                  >
                    <Icon
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isActive ? "text-accent" : "text-fg-muted"
                      }`}
                    />
                    <span className="truncate">{item.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* 集成分组 */}
          {integrationItems.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-2.5 py-1 text-2xs font-medium text-fg-muted uppercase tracking-wider">
                集成
              </div>
              {integrationItems.map((item) => {
                const isActive = activeSettingsTab === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectTab(item.id)}
                    className={`w-full h-8 px-2.5 rounded-ctrl text-xs flex items-center gap-2 transition-colors cursor-pointer text-left ${
                      isActive
                        ? "bg-active text-fg-primary font-medium"
                        : "text-fg-secondary hover:text-fg-primary hover:bg-hover"
                    }`}
                  >
                    <Icon
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isActive ? "text-accent" : "text-fg-muted"
                      }`}
                    />
                    <span className="truncate">{item.name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* 2. 右侧主内容舞台 */}
      {activeSettingsTab === "models" ? (
        <main className="flex-1 h-full overflow-hidden bg-canvas select-text relative flex flex-col min-w-0">
          <ModelsTab />
        </main>
      ) : (
        <main className="flex-1 h-full overflow-y-auto bg-canvas p-8 lg:p-12 select-text relative scrollbar-thin">
          <div className="absolute top-0 left-0 right-0 h-11 app-drag pointer-events-auto" />
          {activeSettingsTab === "general" && <GeneralTab />}
          {activeSettingsTab === "history" && <HistoryTab />}
          {activeSettingsTab === "appearance" && <AppearanceTab />}
          {activeSettingsTab === "shortcuts" && <ShortcutsTab />}
          {activeSettingsTab === "usage" && <UsageTab />}
          {activeSettingsTab === "database" && <DatabaseTab />}
          {activeSettingsTab === "profile" && <ProfileTab />}
          {activeSettingsTab === "bridge" && <BridgeTab />}
          {activeSettingsTab === "plugins" && <PluginsTab />}
        </main>
      )}
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<div className="h-screen w-screen bg-canvas" />}>
      <SettingsContent />
    </Suspense>
  );
}
