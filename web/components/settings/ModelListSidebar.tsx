"use client";

import React, { useMemo, useState, useEffect } from "react";
import {
  Search,
  X,
  Trash2,
  Sparkles,
  KeyRound,
  Plus,
  Check,
} from "lucide-react";
import type { CustomModelConfig } from "@/stores/useModelConfigStore";
import type { ModelProvider } from "./modelPresets";

interface ModelListSidebarProps {
  models: CustomModelConfig[];
  selectedId: string;
  activeModelId: string;
  isCreatingNew: boolean;
  onSelectModel: (id: string) => void;
  onStartCreate: () => void;
  onDeleteModel: (id: string) => void;
}

type ProviderFilter = "all" | ModelProvider;

export function ModelListSidebar({
  models,
  selectedId,
  activeModelId,
  isCreatingNew,
  onSelectModel,
  onStartCreate,
  onDeleteModel,
}: ModelListSidebarProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>("all");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // 二次删除确认 3 秒自动复位，防误删
  useEffect(() => {
    if (!confirmDeleteId) return;
    const timer = setTimeout(() => setConfirmDeleteId(null), 3000);
    return () => clearTimeout(timer);
  }, [confirmDeleteId]);

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter !== "all" && m.provider !== providerFilter) {
        return false;
      }
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.baseUrl.toLowerCase().includes(q)
      );
    });
  }, [models, searchQuery, providerFilter]);

  const handleDeleteClick = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (confirmDeleteId === id) {
      setConfirmDeleteId(null);
      onDeleteModel(id);
    } else {
      setConfirmDeleteId(id);
    }
  };

  return (
    <aside className="w-full md:w-[272px] lg:w-[296px] shrink-0 border-b md:border-b-0 md:border-r border-hairline bg-panel/40 flex flex-col min-h-0 max-h-[220px] md:max-h-none">
      {/* 顶部固定搜索与筛选栏 */}
      <div className="p-3 border-b border-hairline space-y-2 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="筛选模型名称或 ID..."
            onKeyDown={(e) => {
              if (e.key === "Escape" && searchQuery) {
                e.stopPropagation();
                setSearchQuery("");
              }
            }}
            className="w-full h-7 pl-8 pr-7 rounded-ctrl bg-surface border border-hairline text-xs text-fg-primary placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-fg-muted hover:text-fg-primary cursor-pointer"
              aria-label="清空筛选"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {models.length > 0 && (
          <div className="flex items-center justify-between gap-1">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: "all", label: `全部 ${models.length}` },
                  { id: "openai", label: "OpenAI" },
                  { id: "anthropic", label: "Anthropic" },
                ] as const
              ).map((tab) => {
                const active = providerFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setProviderFilter(tab.id)}
                    className={`px-2 py-0.5 rounded-ctrl text-2xs font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-active text-fg-primary"
                        : "text-fg-muted hover:text-fg-secondary hover:bg-hover"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 独立滚动的模型列表 */}
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-hover p-2 space-y-1">
        {/* 新建草稿占位项 */}
        {isCreatingNew && (
          <div className="p-2.5 rounded-card border border-accent bg-elevated text-xs flex items-center gap-2">
            <div className="w-5 h-5 rounded-ctrl bg-accent/15 text-accent flex items-center justify-center shrink-0">
              <Plus className="w-3 h-3" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-medium text-fg-primary truncate">
                新建模型配置
              </div>
              <div className="text-2xs text-fg-muted truncate">
                正在右侧编辑草稿...
              </div>
            </div>
          </div>
        )}

        {models.length === 0 && !isCreatingNew ? (
          <div className="py-10 px-4 text-center space-y-2">
            <Sparkles className="w-7 h-7 text-fg-muted mx-auto opacity-50" />
            <p className="text-xs font-medium text-fg-secondary">
              暂无已配置模型
            </p>
            <p className="text-2xs text-fg-muted leading-relaxed">
              点击上方“添加模型”并在右侧填写接口凭证即可启用。
            </p>
          </div>
        ) : filteredModels.length === 0 && models.length > 0 ? (
          <div className="py-8 px-3 text-center space-y-1.5">
            <p className="text-xs text-fg-secondary">未找到匹配的模型</p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setProviderFilter("all");
              }}
              className="text-2xs text-accent hover:underline cursor-pointer"
            >
              清除筛选条件
            </button>
          </div>
        ) : (
          filteredModels.map((m) => {
            const isSelected = !isCreatingNew && m.id === selectedId;
            const isCurrentActive = m.id === activeModelId;
            const isConfirming = confirmDeleteId === m.id;
            const hasKey = Boolean(m.hasApiKey || m.maskedApiKey);

            return (
              <div
                key={m.id}
                role="button"
                tabIndex={0}
                onClick={() => onSelectModel(m.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectModel(m.id);
                  }
                }}
                className={`group relative px-2.5 py-2 rounded-card text-xs cursor-pointer flex items-center justify-between gap-2 transition-colors border ${
                  isSelected
                    ? "bg-elevated text-fg-primary border-accent/60 shadow-sm"
                    : "text-fg-secondary hover:text-fg-primary hover:bg-hover border-transparent"
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        isCurrentActive
                          ? "bg-status-success"
                          : "bg-fg-muted/40"
                      }`}
                      title={isCurrentActive ? "当前激活模型" : "未激活"}
                    />
                    <span className="font-medium truncate text-fg-primary">
                      {m.name}
                    </span>
                    {m.isDefault && (
                      <span className="px-1.5 py-0.5 text-[9px] leading-none bg-accent/15 text-accent rounded font-medium shrink-0">
                        默认
                      </span>
                    )}
                    {isCurrentActive && (
                      <span className="px-1.5 py-0.5 text-[9px] leading-none bg-status-success/15 text-status-success rounded font-medium shrink-0">
                        使用中
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 text-2xs text-fg-muted min-w-0 pl-3">
                    <span className="font-mono truncate">{m.modelId}</span>
                    <span className="shrink-0 opacity-40">·</span>
                    <span className="shrink-0 uppercase tracking-tight">
                      {m.provider === "anthropic" ? "Claude" : "OpenAI"}
                    </span>
                    {hasKey && (
                      <KeyRound
                        className="w-2.5 h-2.5 text-status-success/80 shrink-0"
                        aria-label="已保存密钥"
                      />
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={(e) => handleDeleteClick(m.id, e)}
                  className={`shrink-0 rounded-ctrl transition-all cursor-pointer flex items-center gap-1 ${
                    isConfirming
                      ? "opacity-100 px-1.5 py-1 bg-status-danger/15 text-status-danger text-2xs font-medium"
                      : "opacity-0 group-hover:opacity-100 focus:opacity-100 p-1.5 text-fg-muted hover:text-status-danger hover:bg-status-danger/10"
                  }`}
                  title={isConfirming ? "再次点击确认删除" : "删除模型"}
                  aria-label={isConfirming ? "确认删除模型" : "删除模型"}
                >
                  {isConfirming ? (
                    <>
                      <Check className="w-3 h-3" />
                      <span>确认</span>
                    </>
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* 底部快捷添加入口（仅当列表较长时也很顺手） */}
      {models.length > 0 && !isCreatingNew && (
        <div className="p-2 border-t border-hairline shrink-0 hidden md:block">
          <button
            type="button"
            onClick={onStartCreate}
            className="w-full h-7 px-2.5 rounded-ctrl text-xs text-fg-secondary hover:text-fg-primary hover:bg-hover transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新增模型配置</span>
          </button>
        </div>
      )}
    </aside>
  );
}
