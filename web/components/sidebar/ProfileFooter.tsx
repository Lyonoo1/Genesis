"use client";

import React, { useState, useRef, useEffect } from "react";
import {
  Gauge,
  Settings,
  LogOut,
  ChevronRight,
  ChevronUp,
  Database,
  ExternalLink,
  Cpu,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { getApiBaseUrl, getAuthToken, getBasePath } from "@/lib/api/client";
import { supabase } from "@/lib/supabase/client";
import { IconButton, Kbd } from "@/components/ui";

const IS_DEV = process.env.NODE_ENV === "development";

export function ProfileFooter() {
  const router = useRouter();
  const { profile, updateProfileSettings } = useSettingsStore(
    useShallow((s) => ({
      profile: s.profile,
      updateProfileSettings: s.updateProfileSettings,
    }))
  );
  const safeProfile = profile || {
    name: "本地用户",
    avatarText: "ME",
    usagePercentage: 0,
    email: "",
  };
  const [isOpen, setIsOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const token = getAuthToken();
    if (token) {
      fetch(`${getApiBaseUrl()}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data?.email) {
            const displayName = data.name || data.email.split("@")[0];
            updateProfileSettings({
              email: data.email,
              name: displayName,
              avatarText: displayName.slice(0, 2).toUpperCase(),
            });
          }
        })
        .catch(() => {});
    } else {
      supabase.auth
        .getUser()
        .then(({ data: { user } }) => {
          if (user?.email) {
            const displayName =
              user.user_metadata?.name || user.email.split("@")[0];
            updateProfileSettings({
              email: user.email,
              name: displayName,
              avatarText: displayName.slice(0, 2).toUpperCase(),
            });
          }
        })
        .catch(() => {});
    }
  }, [updateProfileSettings]);

  const handleLogout = async () => {
    setIsOpen(false);

    try {
      if (typeof window !== "undefined" && window.BroadcastChannel) {
        const bc = new BroadcastChannel("genesis_auth_channel");
        bc.postMessage({ type: "LOGOUT" });
        bc.close();
      }
    } catch {}

    try {
      localStorage.setItem("genesis_logout_timestamp", Date.now().toString());
    } catch {}

    try {
      await supabase.auth.signOut();
    } catch {}

    const { resetAllUserStores } = await import("@/stores/resetAllUserStores");
    resetAllUserStores();

    document.cookie =
      "genesis_auth_token=; path=/; max-age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax";

    window.location.href = `${getBasePath()}/login`;
  };

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isOpen]);

  const handleOpenSettings = (tab = "general") => {
    setIsOpen(false);
    router.push(`/settings?tab=${tab}`);
  };

  const displayName =
    safeProfile.name === "developer"
      ? "本地工作区"
      : safeProfile.name || "本地用户";
  const avatarInitials = (safeProfile.avatarText || displayName.slice(0, 2))
    .slice(0, 2)
    .toUpperCase();

  return (
    <div
      className="relative px-2 py-2 select-none flex-shrink-0 border-t border-hairline"
      ref={popoverRef}
    >
      {isOpen && (
        <div className="absolute bottom-12 left-2 right-2 z-50 py-1 bg-elevated border border-strong rounded-card text-xs space-y-0.5">
          <div className="px-2.5 py-2 flex items-center gap-2">
            <div className="w-6 h-6 rounded-ctrl bg-surface border border-hairline flex items-center justify-center text-2xs font-mono font-semibold text-fg-primary shrink-0">
              {avatarInitials}
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-medium text-fg-primary truncate text-xs">
                {displayName}
              </div>
              {safeProfile.email && (
                <div className="text-2xs text-fg-muted truncate">
                  {safeProfile.email}
                </div>
              )}
            </div>
          </div>

          <div className="h-px bg-hairline mx-1.5" />

          <button
            type="button"
            onClick={() => handleOpenSettings("models")}
            className="w-full px-2.5 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover transition-colors text-left cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <Cpu className="w-3.5 h-3.5 text-fg-muted" />
              <span>模型与 API Key</span>
            </div>
            <ChevronRight className="w-3.5 h-3.5 text-fg-muted" />
          </button>

          <button
            type="button"
            onClick={() => handleOpenSettings("usage")}
            className="w-full px-2.5 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover transition-colors text-left cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <Gauge className="w-3.5 h-3.5 text-fg-muted" />
              <span>用量统计</span>
            </div>
            <ChevronRight className="w-3.5 h-3.5 text-fg-muted" />
          </button>

          <button
            type="button"
            onClick={() => handleOpenSettings("general")}
            className="w-full px-2.5 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover transition-colors text-left cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <Settings className="w-3.5 h-3.5 text-fg-muted" />
              <span>系统设置</span>
            </div>
            <Kbd>⌘,</Kbd>
          </button>

          {IS_DEV && (
            <a
              href={`${getBasePath()}/db`}
              target="_blank"
              rel="noreferrer"
              className="w-full px-2.5 py-1.5 flex items-center justify-between text-fg-primary hover:bg-hover transition-colors text-left"
            >
              <div className="flex items-center gap-2">
                <Database className="w-3.5 h-3.5 text-status-success" />
                <span>数据库看板 (Dev)</span>
              </div>
              <ExternalLink className="w-3.5 h-3.5 text-fg-muted" />
            </a>
          )}

          <div className="h-px bg-hairline mx-1.5" />

          <button
            type="button"
            onClick={handleLogout}
            className="w-full px-2.5 py-1.5 flex items-center gap-2 text-status-danger hover:bg-status-danger/10 transition-colors text-left cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>退出登录</span>
          </button>
        </div>
      )}

      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex-1 min-w-0 flex items-center justify-between px-2 h-8 rounded-ctrl hover:bg-hover transition-colors cursor-pointer group"
        >
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-5 h-5 rounded-ctrl bg-surface border border-hairline flex items-center justify-center text-2xs font-mono font-semibold text-fg-primary shrink-0">
              {avatarInitials}
            </div>
            <span className="text-xs font-medium text-fg-primary truncate">
              {displayName}
            </span>
          </div>
          <ChevronUp
            className={`w-3.5 h-3.5 text-fg-muted group-hover:text-fg-primary transition-transform duration-150 shrink-0 ${
              isOpen ? "rotate-180 text-fg-primary" : ""
            }`}
          />
        </button>

        <IconButton
          size="sm"
          onClick={() => handleOpenSettings("models")}
          aria-label="模型与系统设置"
          title="模型与系统设置 (⌘,)"
        >
          <Settings className="w-3.5 h-3.5" />
        </IconButton>
      </div>
    </div>
  );
}
