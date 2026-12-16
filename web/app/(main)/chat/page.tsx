"use client";

import React, { useEffect, useRef } from "react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useChatStore } from "@/stores/useChatStore";
import { MessageContainer } from "@/components/chat/MessageContainer";

export default function ChatPage() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const setActiveSessionId = useSessionStore((s) => s.setActiveSessionId);
  const switchSession = useChatStore((s) => s.switchSession);
  const hydratedQueryRef = useRef(false);

  // 桌面端支持通过 /chat?session=<id> 刷新或直达时恢复会话
  useEffect(() => {
    if (hydratedQueryRef.current || typeof window === "undefined") return;
    hydratedQueryRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const querySessionId = params.get("session");
    if (
      querySessionId &&
      useSessionStore.getState().activeSessionId !== querySessionId
    ) {
      setActiveSessionId(querySessionId);
      switchSession(querySessionId);
    }
  }, [setActiveSessionId, switchSession]);

  return <MessageContainer sessionId={activeSessionId} />;
}
