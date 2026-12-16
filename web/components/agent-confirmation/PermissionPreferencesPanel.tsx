"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Check, FolderLock, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { useConfirmationStore } from "./store/useConfirmationStore";
import {
  clearSessionGrants,
  clearWorkspacePermissionRules,
  deleteWorkspacePermissionRule,
  fetchSessionGrants,
  fetchWorkspacePermissionRules,
} from "./engine/transport";
import type { PermissionMode, WorkspacePermissionRule } from "./types/protocol";
import { useSessionStore } from "@/stores/useSessionStore";
import { Badge, Button, IconButton } from "@/components/ui";

const PERMISSION_MODE_OPTIONS: Array<{
  id: PermissionMode;
  label: string;
  badge: string;
  desc: string;
}> = [
  {
    id: "accept_edits",
    label: "编辑放行（低打扰）",
    badge: "默认",
    desc: "常规文件编辑与只读/非破坏命令直接放行；高危破坏命令、删除、敏感与越权路径强制弹窗审批",
  },
  {
    id: "default",
    label: "标准命令审批",
    badge: "均衡",
    desc: "常规文件编辑与只读命令放行；所有非只读终端命令（如安装依赖、提交代码）及高危操作均弹窗审批",
  },
  {
    id: "review_all",
    label: "全量 Diff 审阅",
    badge: "严格",
    desc: "所有常规文件写入/编辑均弹出 Diff 审阅卡，非只读命令与高危操作同样弹窗审批",
  },
];

export interface PermissionPreferencesPanelProps {
  sessionId?: string | null;
}

/**
 * 权限粒度、主动澄清开关与白名单规则管理（清退异构气泡皮肤选择器后的纯权限配置组件）
 */
export function PermissionPreferencesPanel({
  sessionId,
}: PermissionPreferencesPanelProps) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const targetSessionId = sessionId ?? activeSessionId ?? null;

  const permissionMode = useConfirmationStore((s) => s.permissionMode);
  const allowAskUser = useConfirmationStore((s) => s.allowAskUser);
  const hydrated = useConfirmationStore((s) => s.hydrated);
  const hydratePreferences = useConfirmationStore((s) => s.hydratePreferences);
  const setPermissionMode = useConfirmationStore((s) => s.setPermissionMode);
  const setAllowAskUser = useConfirmationStore((s) => s.setAllowAskUser);

  const syncedGrants = useConfirmationStore((s) =>
    targetSessionId ? s.grantsBySession[targetSessionId] : undefined
  );

  const [grants, setGrants] = useState<string[]>([]);
  const [loadingGrants, setLoadingGrants] = useState(false);
  const [clearing, setClearing] = useState(false);

  const [wsRules, setWsRules] = useState<WorkspacePermissionRule[]>([]);
  const [loadingWsRules, setLoadingWsRules] = useState(false);
  const [clearingWsRules, setClearingWsRules] = useState(false);

  useEffect(() => {
    if (!hydrated) hydratePreferences();
  }, [hydrated, hydratePreferences]);

  useEffect(() => {
    if (syncedGrants) setGrants(syncedGrants);
  }, [syncedGrants]);

  const loadGrants = useCallback(async () => {
    if (!targetSessionId) {
      setGrants([]);
      return;
    }
    setLoadingGrants(true);
    try {
      setGrants(await fetchSessionGrants(targetSessionId));
    } catch {
      setGrants([]);
    } finally {
      setLoadingGrants(false);
    }
  }, [targetSessionId]);

  const loadWsRules = useCallback(async () => {
    setLoadingWsRules(true);
    try {
      setWsRules(await fetchWorkspacePermissionRules());
    } catch {
      setWsRules([]);
    } finally {
      setLoadingWsRules(false);
    }
  }, []);

  useEffect(() => {
    void loadGrants();
    void loadWsRules();
  }, [loadGrants, loadWsRules]);

  const handleClearGrants = async () => {
    if (!targetSessionId || clearing) return;
    setClearing(true);
    try {
      await clearSessionGrants(targetSessionId);
      setGrants([]);
    } finally {
      setClearing(false);
    }
  };

  const handleDeleteWsRule = async (ruleId: string) => {
    try {
      await deleteWorkspacePermissionRule(ruleId);
      setWsRules((prev) => prev.filter((r) => r.id !== ruleId));
    } catch {}
  };

  const handleClearWsRules = async (workspaceKey?: string) => {
    if (clearingWsRules) return;
    setClearingWsRules(true);
    try {
      await clearWorkspacePermissionRules(workspaceKey);
      setWsRules((prev) =>
        workspaceKey
          ? prev.filter((r) => r.workspace_key !== workspaceKey)
          : []
      );
    } finally {
      setClearingWsRules(false);
    }
  };

  const groupedWsRules = useMemo(() => {
    const map = new Map<
      string,
      { workspaceKey: string; label: string; rules: WorkspacePermissionRule[] }
    >();
    for (const rule of wsRules) {
      const existing = map.get(rule.workspace_key);
      if (existing) {
        existing.rules.push(rule);
      } else {
        map.set(rule.workspace_key, {
          workspaceKey: rule.workspace_key,
          label: rule.workspace_label || rule.workspace_key.slice(0, 10),
          rules: [rule],
        });
      }
    }
    return Array.from(map.values());
  }, [wsRules]);

  return (
    <div className="space-y-4">
      {/* 1. 权限审批触发粒度 */}
      <div className="p-4 rounded-card bg-surface border border-hairline space-y-3">
        <div>
          <div className="font-medium text-fg-primary text-sm">权限审批粒度</div>
          <div className="text-fg-secondary text-xs mt-0.5">
            系统危险命令黑名单在任何模式下永远物理拦截；删除、敏感路径与越权路径禁止会话级白名单放行
          </div>
        </div>
        <div className="space-y-1.5">
          {PERMISSION_MODE_OPTIONS.map((opt) => {
            const active = permissionMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPermissionMode(opt.id)}
                className={`w-full px-3 py-2.5 rounded-card border text-left transition-colors flex items-start justify-between gap-3 cursor-pointer ${
                  active
                    ? "bg-active border-accent text-fg-primary"
                    : "bg-panel border-hairline text-fg-secondary hover:bg-hover hover:text-fg-primary"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-xs text-fg-primary">
                      {opt.label}
                    </span>
                    <Badge mono={false}>{opt.badge}</Badge>
                  </div>
                  <div className="text-2xs text-fg-muted mt-1 leading-relaxed">
                    {opt.desc}
                  </div>
                </div>
                {active && (
                  <Check className="w-4 h-4 text-accent shrink-0 mt-0.5" />
                )}
              </button>
            );
          })}
        </div>

        <div className="h-px bg-hairline my-2" />

        <div className="flex items-center justify-between gap-4 pt-1">
          <div>
            <div className="font-medium text-fg-primary text-sm">
              允许 Agent 主动发起澄清提问
            </div>
            <div className="text-fg-secondary text-xs mt-0.5">
              普通与 Plan 模式均受双层防过度提问约束（单轮最多 1 次、单次上限 3 题、连续 2 次跳过自动冷却）
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={allowAskUser}
            onClick={() => setAllowAskUser(!allowAskUser)}
            className={`w-9 h-5 rounded-full border p-0.5 transition-colors relative flex items-center shrink-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${
              allowAskUser
                ? "bg-accent border-transparent"
                : "bg-active border-strong"
            }`}
          >
            <span
              className={`block w-3.5 h-3.5 rounded-full transition-transform duration-150 ${
                allowAskUser
                  ? "bg-accent-fg translate-x-4"
                  : "bg-fg-secondary translate-x-0"
              }`}
            />
          </button>
        </div>
      </div>

      {/* 2. 当前会话权限白名单 */}
      <div className="p-4 rounded-card bg-surface border border-hairline space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="font-medium text-fg-primary text-sm flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-status-success" />
              <span>当前会话权限白名单</span>
            </div>
            <div className="text-fg-secondary text-xs mt-0.5">
              点击「本会话始终允许」后记录的精确签名，仅在当前会话有效
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadGrants()}
              disabled={!targetSessionId || loadingGrants}
            >
              <RefreshCw
                className={`w-3 h-3 ${loadingGrants ? "animate-spin" : ""}`}
              />
              <span>刷新</span>
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => void handleClearGrants()}
              disabled={!targetSessionId || grants.length === 0 || clearing}
            >
              <Trash2 className="w-3 h-3" />
              <span>一键清空</span>
            </Button>
          </div>
        </div>

        {!targetSessionId ? (
          <div className="text-xs text-fg-muted py-1">当前尚未进入具体会话</div>
        ) : grants.length === 0 ? (
          <div className="text-xs text-fg-muted py-1">
            当前会话暂无已授权白名单签名
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {grants.map((sig) => (
              <Badge key={sig}>{sig}</Badge>
            ))}
          </div>
        )}
      </div>

      {/* 3. 工作区级永久允许规则 */}
      <div className="p-4 rounded-card bg-surface border border-hairline space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="font-medium text-fg-primary text-sm flex items-center gap-1.5">
              <FolderLock className="w-4 h-4 text-status-warning" />
              <span>工作区级永久允许规则</span>
            </div>
            <div className="text-fg-secondary text-xs mt-0.5">
              跨会话、跨重启持久生效；仅作用于对应工作区，高危操作与危险命令永远不受此规则影响
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadWsRules()}
              disabled={loadingWsRules}
            >
              <RefreshCw
                className={`w-3 h-3 ${loadingWsRules ? "animate-spin" : ""}`}
              />
              <span>刷新</span>
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => void handleClearWsRules()}
              disabled={wsRules.length === 0 || clearingWsRules}
            >
              <Trash2 className="w-3 h-3" />
              <span>全部清空</span>
            </Button>
          </div>
        </div>

        {groupedWsRules.length === 0 ? (
          <div className="text-xs text-fg-muted py-1">
            暂无工作区级永久允许规则
          </div>
        ) : (
          <div className="space-y-2.5 pt-1">
            {groupedWsRules.map((group) => (
              <div
                key={group.workspaceKey}
                className="rounded-card bg-panel border border-hairline p-2.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg-primary truncate">
                    {group.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleClearWsRules(group.workspaceKey)}
                    className="text-2xs text-status-danger hover:underline cursor-pointer"
                  >
                    清空此工作区
                  </button>
                </div>
                <div className="space-y-1">
                  {group.rules.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded-ctrl bg-surface border border-hairline"
                    >
                      <div className="min-w-0">
                        <div className="text-2xs font-mono text-fg-primary truncate">
                          {rule.scope_signature}
                        </div>
                        <div className="text-2xs font-mono tabular-nums text-fg-muted">
                          创建：{(rule.created_at || "").slice(0, 16).replace("T", " ") || "-"}
                          {rule.last_used_at
                            ? ` · 最近使用：${rule.last_used_at.slice(0, 16).replace("T", " ")}`
                            : ""}
                        </div>
                      </div>
                      <IconButton
                        size="xs"
                        onClick={() => void handleDeleteWsRule(rule.id)}
                        aria-label="删除此规则"
                        title="删除此规则"
                      >
                        <X className="w-3.5 h-3.5" />
                      </IconButton>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
