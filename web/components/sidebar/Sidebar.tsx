"use client";

import React, { useEffect, useRef } from "react";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { QuickNavSection } from "./QuickNavSection";
import { ProjectTree } from "./ProjectTree";
import { ProfileFooter } from "./ProfileFooter";
import { DeleteConfirmModal } from "./DeleteConfirmModal";
import { CommandPaletteModal } from "@/components/command/CommandPaletteModal";
import { StopAndArchiveModal } from "./StopAndArchiveModal";
import { ArchiveToast } from "./ArchiveToast";
import { DeleteProjectModal } from "./DeleteProjectModal";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore } from "@/stores/useSessionStore";
import { useModelConfigStore } from "@/stores/useModelConfigStore";
import { useUIStore } from "@/stores/useUIStore";

interface SidebarProps {
  onSidebarMouseEnter?: () => void;
  onSidebarMouseLeave?: () => void;
}

export function Sidebar({
  onSidebarMouseEnter,
  onSidebarMouseLeave,
}: SidebarProps) {
  const fetchSessions = useSessionStore((s) => s.fetchSessions);
  const fetchModels = useModelConfigStore((s) => s.fetchModels);
  const {
    isLeftSidebarOpen,
    isLeftSidebarHovered,
    setLeftSidebarHovered,
  } = useUIStore(
    useShallow((s) => ({
      isLeftSidebarOpen: s.isLeftSidebarOpen,
      isLeftSidebarHovered: s.isLeftSidebarHovered,
      setLeftSidebarHovered: s.setLeftSidebarHovered,
    }))
  );

  const localHoverTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    fetchSessions();
    fetchModels();
  }, [fetchSessions, fetchModels]);

  const handleMouseEnter = () => {
    if (onSidebarMouseEnter) {
      onSidebarMouseEnter();
      return;
    }
    if (localHoverTimerRef.current) {
      clearTimeout(localHoverTimerRef.current);
      localHoverTimerRef.current = null;
    }
    if (!isLeftSidebarOpen) {
      setLeftSidebarHovered(true);
    }
  };

  const handleMouseLeave = () => {
    if (onSidebarMouseLeave) {
      onSidebarMouseLeave();
      return;
    }
    if (!isLeftSidebarOpen) {
      if (localHoverTimerRef.current) clearTimeout(localHoverTimerRef.current);
      localHoverTimerRef.current = setTimeout(() => {
        setLeftSidebarHovered(false);
      }, 200);
    }
  };

  const isHoverFloating = !isLeftSidebarOpen && isLeftSidebarHovered;

  return (
    <>
      {/* 1. 文档流占位容器：左侧栏宽收敛至 240px */}
      <div
        className={`h-full flex-shrink-0 overflow-hidden transition-[width] duration-300 ease-out select-none ${
          isLeftSidebarOpen ? "w-[240px]" : "w-0"
        }`}
      />

      {/* 2. Precision Graphite 侧边栏实体 (240px, bg-panel + 1px border-hairline) */}
      <aside
        data-sidebar="true"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        className={`fixed left-0 top-0 bottom-0 w-[240px] flex flex-col select-none h-full overflow-hidden transition-transform duration-300 ease-out bg-panel border-r border-hairline ${
          isHoverFloating
            ? "z-40 translate-x-0 border-strong"
            : isLeftSidebarOpen
            ? "z-30 translate-x-0"
            : "z-30 -translate-x-full pointer-events-none"
        }`}
      >
        <div className="relative z-10 flex flex-col h-full overflow-hidden">
          <WorkspaceHeader />
          <QuickNavSection />
          <ProjectTree />
          <ProfileFooter />
        </div>
      </aside>

      <CommandPaletteModal />
      <StopAndArchiveModal />
      <DeleteProjectModal />
      <DeleteConfirmModal />
      <ArchiveToast />
    </>
  );
}
