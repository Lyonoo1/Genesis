"use client";

import React from "react";
import { useRouter, usePathname } from "next/navigation";
import { SquarePen, AtSign, Plus } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore, navigateToSession } from "@/stores/useSessionStore";

export function QuickNavSection() {
  const router = useRouter();
  const pathname = usePathname();
  const { createSession, setActiveProjectId, activeSessionId } = useSessionStore(
    useShallow((s) => ({
      createSession: s.createSession,
      setActiveProjectId: s.setActiveProjectId,
      activeSessionId: s.activeSessionId,
    }))
  );

  const isNewChatActive = pathname === "/chat" && !activeSessionId;

  const handleNewChat = async () => {
    setActiveProjectId(null);
    const newSession = await createSession("新对话");
    if (newSession?.id) {
      navigateToSession(router, newSession.id, pathname);
    }
  };

  return (
    <div className="px-2 pt-2 pb-1 space-y-0.5 select-none flex-shrink-0">
      <button
        type="button"
        onClick={handleNewChat}
        className={`w-full flex items-center justify-between px-2.5 h-7 rounded-ctrl text-xs font-medium transition-colors cursor-pointer ${
          isNewChatActive
            ? "bg-active text-fg-primary"
            : "text-fg-secondary hover:bg-hover hover:text-fg-primary"
        }`}
      >
        <div className="flex items-center gap-2">
          <SquarePen className="w-3.5 h-3.5 text-fg-muted" />
          <span>新对话</span>
        </div>
        <Plus className="w-3.5 h-3.5 text-fg-muted" />
      </button>

      <button
        type="button"
        onClick={() => router.push("/marketplace")}
        className={`w-full flex items-center gap-2 px-2.5 h-7 rounded-ctrl text-xs font-medium transition-colors cursor-pointer ${
          pathname.startsWith("/marketplace")
            ? "bg-active text-fg-primary"
            : "text-fg-secondary hover:bg-hover hover:text-fg-primary"
        }`}
      >
        <AtSign className="w-3.5 h-3.5 text-fg-muted" />
        <span>插件</span>
      </button>
    </div>
  );
}
