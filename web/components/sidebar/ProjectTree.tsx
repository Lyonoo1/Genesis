"use client";

import React, { useState, useEffect, useMemo } from "react";
import { useRouter, usePathname } from "next/navigation";
import {
  Folder,
  ChevronRight,
  ChevronDown,
  MoreHorizontal,
  Plus,
  Trash2,
  Archive,
  Check,
  X,
  SquarePen,
  Edit3,
  HardDrive,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore, navigateToSession } from "@/stores/useSessionStore";
import { useChatStore } from "@/stores/useChatStore";
import { Session, Project } from "@/types";
import { EditProjectModal, getProjectIconComponent } from "./EditProjectModal";
import { EditSessionModal } from "./EditSessionModal";
import { SidebarSessionItem } from "./SidebarSessionItem";
import { saveDirectoryHandle } from "@/lib/workspace/localWorkspaceManager";
import { pickFolder } from "@/lib/workspace/pickFolder";

export function ProjectTree() {
  const router = useRouter();
  const pathname = usePathname();
  const {
    projects,
    sessions,
    activeSessionId,
    toggleProjectExpand,
    setActiveProjectId,
    togglePinSession,
    archiveSession,
    addProject,
    updateProjectName,
    archiveProject,
    createSession,
    editingSessionId,
    setEditingSessionId,
    updateSessionTitle,
    openStopAndArchiveModal,
    showArchiveToast,
    openDeleteProjectModal,
  } = useSessionStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      toggleProjectExpand: s.toggleProjectExpand,
      setActiveProjectId: s.setActiveProjectId,
      togglePinSession: s.togglePinSession,
      archiveSession: s.archiveSession,
      addProject: s.addProject,
      updateProjectName: s.updateProjectName,
      archiveProject: s.archiveProject,
      createSession: s.createSession,
      editingSessionId: s.editingSessionId,
      setEditingSessionId: s.setEditingSessionId,
      updateSessionTitle: s.updateSessionTitle,
      openStopAndArchiveModal: s.openStopAndArchiveModal,
      showArchiveToast: s.showArchiveToast,
      openDeleteProjectModal: s.openDeleteProjectModal,
    }))
  );

  const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
  const [activeProjectMenuId, setActiveProjectMenuId] = useState<string | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState("");
  const [editingSessionTitle, setEditingSessionTitle] = useState("");
  const [isProjectsOpen, setIsProjectsOpen] = useState(true);
  const [isRecentOpen, setIsRecentOpen] = useState(true);
  const [showAllStandalone, setShowAllStandalone] = useState(false);
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [isGlobalProjectMenuOpen, setIsGlobalProjectMenuOpen] = useState(false);

  // 弹窗状态：新建项目、修改项目信息、修改对话信息
  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] = useState(false);
  const [editingProjectModalTarget, setEditingProjectModalTarget] = useState<Project | null>(null);
  const [editingSessionModalTarget, setEditingSessionModalTarget] = useState<Session | null>(null);

  // 点击空白处或按 Escape 键关闭会话更多操作浮层
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (target && target.closest("[data-menu-container]")) {
        return;
      }
      if (activeMenuId) setActiveMenuId(null);
      if (activeProjectMenuId) setActiveProjectMenuId(null);
      if (isGlobalProjectMenuOpen) setIsGlobalProjectMenuOpen(false);
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (activeMenuId) setActiveMenuId(null);
        if (activeProjectMenuId) setActiveProjectMenuId(null);
        if (isGlobalProjectMenuOpen) setIsGlobalProjectMenuOpen(false);
        if (isCreatingProject) {
          setIsCreatingProject(false);
          setNewProjectName("");
        }
        if (editingProjectId) {
          setEditingProjectId(null);
          setEditingProjectName("");
        }
        if (editingSessionId) {
          setEditingSessionId(null);
          setEditingSessionTitle("");
        }
      }
    }
    if (
      activeMenuId ||
      activeProjectMenuId ||
      isGlobalProjectMenuOpen ||
      isCreatingProject ||
      editingProjectId ||
      editingSessionId
    ) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    activeMenuId,
    activeProjectMenuId,
    isGlobalProjectMenuOpen,
    isCreatingProject,
    editingProjectId,
    editingSessionId,
    setEditingSessionId,
  ]);

  const handleSaveProjectName = (projectId: string) => {
    const trimmed = editingProjectName.trim();
    if (trimmed) {
      updateProjectName(projectId, trimmed);
    }
    setEditingProjectId(null);
    setEditingProjectName("");
  };

  const handleConfirmCreateProject = () => {
    const trimmed = newProjectName.trim();
    if (trimmed) {
      addProject(trimmed);
    }
    setIsCreatingProject(false);
    setNewProjectName("");
  };

  // 核心：Codex 同款模式 —— 选择本地代码文件夹创建并绑定项目
  const handleCreateProjectFromFolder = async () => {
    setIsGlobalProjectMenuOpen(false);
    setIsProjectsOpen(true);

    const res = await pickFolder();
    if (!res) {
      return;
    }

    const folderName = res.name || "本地项目";
    const folderPath = res.path;

    // 若已经存在相同本地目录的项目，直接定位并聚焦，不重复创建
    if (folderPath) {
      const existing = projects.find(
        (p) => !p.is_archived && p.folder_path && p.folder_path === folderPath
      );
      if (existing) {
        setActiveProjectId(existing.id);
        if (!existing.isExpanded) {
          toggleProjectExpand(existing.id);
        }
        const projSessions = (sessions || []).filter(
          (s) => s && s.project_id === existing.id && !s.is_archived
        );
        if (projSessions.length > 0) {
          navigateToSession(router, projSessions[0].id, pathname);
        } else {
          const newSession = await createSession("新对话", existing.id);
          if (newSession?.id) {
            navigateToSession(router, newSession.id, pathname);
          }
        }
        return;
      }
    }

    const newProj = addProject(folderName, undefined, "folder", folderName, folderPath);
    if (newProj && newProj.id) {
      if (res.handle) {
        try {
          await saveDirectoryHandle(newProj.id, res.handle);
        } catch (dbErr) {
          console.warn("保存本地目录句柄到 IndexedDB 失败:", dbErr);
        }
      }
      setActiveProjectId(newProj.id);
      if (!newProj.isExpanded) {
        toggleProjectExpand(newProj.id);
      }

      const newSession = await createSession("新对话", newProj.id);
      if (newSession && newSession.id) {
        navigateToSession(router, newSession.id, pathname);
      }
    }
  };

  const handleSaveSessionTitle = (sessionId: string) => {
    const trimmed = editingSessionTitle.trim();
    if (trimmed) {
      updateSessionTitle(sessionId, trimmed);
    }
    setEditingSessionId(null);
    setEditingSessionTitle("");
  };

  const handleSelectSession = (session: Session, projectId?: string) => {
    setActiveProjectId(projectId || null);
    navigateToSession(router, session.id, pathname);
  };

  const handleToggleProject = (project: Project) => {
    setActiveProjectId(project.id);
    toggleProjectExpand(project.id);
  };

  // 统一的归档会话处理函数（按需从 useChatStore.getState() 获取状态，解耦打字流式 Re-render）
  const handleArchiveSession = (session: Session) => {
    const isExecuting = useChatStore.getState().isStreamingForSession(session.id);
    if (isExecuting) {
      openStopAndArchiveModal(session.id);
    } else {
      archiveSession(session.id);
      if (activeSessionId === session.id) {
        const remaining = sessions.filter(
          (s) => s.id !== session.id && !s.is_archived
        );
        navigateToSession(
          router,
          remaining.length > 0 ? remaining[0].id : null,
          pathname
        );
      }
      showArchiveToast("session", session.id, session.title);
    }
  };

  // 过滤未归档的会话与分组（加 useMemo 避免每次 render 重复 O(N) 遍历）
  const { standaloneSessions, sessionsByProjectId } = useMemo(() => {
    const active = (sessions || []).filter((s) => s && !s.is_archived);
    const standalone = active.filter((s) => s && !s.project_id);
    const byProject: Record<string, Session[]> = {};
    active.forEach((s) => {
      if (s.project_id) {
        if (!byProject[s.project_id]) byProject[s.project_id] = [];
        byProject[s.project_id].push(s);
      }
    });
    return { standaloneSessions: standalone, sessionsByProjectId: byProject };
  }, [sessions]);

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-3 select-none scrollbar-hover space-y-4">
      {/* 1. 项目分区 (Projects) */}
      <div className="space-y-1">
        <div className="sticky top-0 z-10 bg-panel/95 backdrop-blur-sm group/project-header flex items-center justify-between px-2 pb-1 text-2xs font-medium text-fg-muted h-7">
          <button
            type="button"
            onClick={() => setIsProjectsOpen(!isProjectsOpen)}
            className="flex items-center gap-1 hover:text-fg-primary transition-colors cursor-pointer"
          >
            <span>项目</span>
            <ChevronRight
              className={`w-3.5 h-3.5 text-fg-muted transition-all duration-150 ${
                !isProjectsOpen
                  ? "opacity-100"
                  : "opacity-0 group-hover/project-header:opacity-100"
              } ${isProjectsOpen ? "rotate-90" : ""}`}
            />
          </button>

          {/* 右侧更多与新建图标组 (平时隐藏，hover 展现) */}
          <div className="flex items-center gap-1 text-fg-muted opacity-0 group-hover/project-header:opacity-100 transition-opacity">
            <button
              type="button"
              data-menu-container
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setIsGlobalProjectMenuOpen(!isGlobalProjectMenuOpen);
              }}
              className="p-0.5 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
              title="项目选项"
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleCreateProjectFromFolder();
              }}
              className="p-0.5 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
              title="选择本地文件夹新建项目"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* 下拉浮层：项目全局选项 */}
          {isGlobalProjectMenuOpen && (
            <div
              data-menu-container
              onMouseDown={(e) => e.stopPropagation()}
              className="absolute right-2 top-7 z-50 w-44 py-1 bg-elevated border border-strong rounded-card text-xs space-y-0.5"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={handleCreateProjectFromFolder}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <HardDrive className="w-3.5 h-3.5 text-status-success" />
                <span>选择本地文件夹新建</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsGlobalProjectMenuOpen(false);
                  setIsProjectsOpen(true);
                  setIsCreateProjectModalOpen(true);
                }}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-secondary hover:text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-fg-muted" />
                <span>新建空白项目...</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsGlobalProjectMenuOpen(false);
                  setIsProjectsOpen(true);
                  projects.forEach((p) => {
                    if (!p.isExpanded) toggleProjectExpand(p.id);
                  });
                }}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <ChevronDown className="w-3.5 h-3.5 text-fg-muted" />
                <span>展开所有项目</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsGlobalProjectMenuOpen(false);
                  projects.forEach((p) => {
                    if (p.isExpanded) toggleProjectExpand(p.id);
                  });
                }}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5 text-fg-muted" />
                <span>折叠所有项目</span>
              </button>
            </div>
          )}
        </div>

        {/* 新建项目输入行 (展开态) */}
        {isCreatingProject && (
          <div
            className="px-1 py-1"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-2 h-7 rounded-ctrl bg-surface border border-accent">
              <Folder className="w-3.5 h-3.5 text-fg-secondary stroke-[1.6] shrink-0" />
              <input
                type="text"
                autoFocus
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    handleConfirmCreateProject();
                  } else if (e.key === "Escape") {
                    setIsCreatingProject(false);
                    setNewProjectName("");
                  }
                }}
                placeholder="项目名称..."
                className="w-full bg-transparent text-xs text-fg-primary placeholder:text-fg-muted outline-none border-none p-0"
              />
              <div className="flex items-center gap-0.5 shrink-0 text-fg-muted">
                <button
                  type="button"
                  onClick={handleConfirmCreateProject}
                  className="p-0.5 rounded-ctrl hover:text-status-success hover:bg-hover transition-colors cursor-pointer"
                  title="确认创建 (Enter)"
                >
                  <Check className="w-3.5 h-3.5 text-status-success" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsCreatingProject(false);
                    setNewProjectName("");
                  }}
                  className="p-0.5 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
                  title="取消 (Esc)"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {isProjectsOpen &&
          (projects || [])
            .filter((p) => p && !p.is_archived)
            .map((project) => {
              const projectSessions = sessionsByProjectId[project.id] || [];
              const isExpanded = !!project.isExpanded;
              const isProjectMenuOpen = activeProjectMenuId === project.id;
              const isEditing = editingProjectId === project.id;

              return (
                <div key={project.id} className="space-y-0.5">
                  {/* 项目文件夹头部行 */}
                  {isEditing ? (
                    <div
                      className="flex items-center gap-2 px-2 h-7 rounded-ctrl bg-surface border border-accent w-full"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Folder className="w-3.5 h-3.5 text-fg-secondary stroke-[1.6] shrink-0" />
                      <input
                        type="text"
                        autoFocus
                        value={editingProjectName}
                        onChange={(e) => setEditingProjectName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            handleSaveProjectName(project.id);
                          } else if (e.key === "Escape") {
                            setEditingProjectId(null);
                          }
                        }}
                        className="w-full bg-transparent text-xs text-fg-primary outline-none border-none p-0"
                      />
                      <div className="flex items-center gap-0.5 shrink-0 text-fg-muted">
                        <button
                          type="button"
                          onClick={() => handleSaveProjectName(project.id)}
                          className="p-0.5 rounded-ctrl hover:text-status-success hover:bg-hover transition-colors cursor-pointer"
                          title="确认 (Enter)"
                        >
                          <Check className="w-3.5 h-3.5 text-status-success" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingProjectId(null)}
                          className="p-0.5 rounded-ctrl hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
                          title="取消 (Esc)"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      onClick={() => handleToggleProject(project)}
                      className="group/project relative flex items-center justify-between px-2 h-7 rounded-ctrl text-sm font-normal text-fg-primary hover:bg-hover transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2 min-w-0 pr-1.5">
                        {React.createElement(getProjectIconComponent(project.icon), {
                          className: "w-3.5 h-3.5 text-fg-muted stroke-[1.6] shrink-0",
                        })}
                        <span className="truncate text-xs">{project.name}</span>
                      </div>

                      {/* 右侧悬浮操作按钮组 */}
                      <div
                        className={`flex items-center gap-0.5 shrink-0 ${
                          isProjectMenuOpen
                            ? "opacity-100"
                            : "opacity-0 group-hover/project:opacity-100"
                        } transition-opacity`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {/* 1. 更多操作按钮 (...) */}
                        <div className="relative" data-menu-container>
                          <button
                            type="button"
                            data-menu-container
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveProjectMenuId(
                                isProjectMenuOpen ? null : project.id
                              );
                            }}
                            className="p-1 rounded-ctrl text-fg-muted hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
                            title="项目选项"
                          >
                            <MoreHorizontal className="w-3.5 h-3.5" />
                          </button>

                          {/* 下拉浮层 */}
                          {isProjectMenuOpen && (
                            <div
                              data-menu-container
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => e.stopPropagation()}
                              className="absolute right-0 top-7 z-50 w-36 py-1 bg-elevated border border-strong rounded-card text-xs space-y-0.5"
                            >
                              <button
                                type="button"
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  setActiveProjectMenuId(null);
                                  if (!project.isExpanded) {
                                    toggleProjectExpand(project.id);
                                  }
                                  setActiveProjectId(project.id);
                                  const newSess = await createSession("新对话", project.id);
                                  if (newSess?.id) {
                                    navigateToSession(router, newSess.id, pathname);
                                  }
                                }}
                                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
                              >
                                <Plus className="w-3.5 h-3.5 text-fg-muted" />
                                <span>添加新对话</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingProjectModalTarget(project);
                                  setActiveProjectMenuId(null);
                                }}
                                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5 text-fg-muted" />
                                <span>修改项目信息</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setActiveProjectMenuId(null);
                                  archiveProject(project.id);
                                  const currentSess = sessions.find((s) => s.id === activeSessionId);
                                  if (currentSess?.project_id === project.id) {
                                    const remaining = sessions.filter(
                                      (s) => s.id !== activeSessionId && s.project_id !== project.id && !s.is_archived
                                    );
                                    navigateToSession(
                                      router,
                                      remaining.length > 0 ? remaining[0].id : null,
                                      pathname
                                    );
                                  }
                                  showArchiveToast("project", project.id, project.name);
                                }}
                                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-fg-primary hover:bg-hover text-left cursor-pointer"
                              >
                                <Archive className="w-3.5 h-3.5 text-fg-muted" />
                                <span>归档项目</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setActiveProjectMenuId(null);
                                  openDeleteProjectModal(project.id);
                                }}
                                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-status-danger hover:bg-status-danger/10 text-left cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>删除项目</span>
                              </button>
                            </div>
                          )}
                        </div>

                        {/* 2. 添加新对话按钮 */}
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (!project.isExpanded) {
                              toggleProjectExpand(project.id);
                            }
                            setActiveProjectId(project.id);
                            const newSess = await createSession("新对话", project.id);
                            if (newSess?.id) {
                              navigateToSession(router, newSess.id, pathname);
                            }
                          }}
                          className="p-1 rounded-ctrl text-fg-muted hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer"
                          title="在当前项目下添加新对话"
                        >
                          <SquarePen className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* 展开的会话列表 */}
                  {isExpanded && (
                    <div className="space-y-0.5 my-0.5">
                      {projectSessions.length === 0 ? (
                        <div className="pl-6 py-1 text-2xs text-fg-muted">
                          暂无会话
                        </div>
                      ) : (
                        projectSessions.map((session) => (
                          <SidebarSessionItem
                            key={session.id}
                            session={session}
                            isActive={activeSessionId === session.id}
                            isMenuOpen={activeMenuId === session.id}
                            isEditing={editingSessionId === session.id}
                            editingTitle={editingSessionTitle}
                            indent={true}
                            onSelect={() => handleSelectSession(session, project.id)}
                            onToggleMenu={() =>
                              setActiveMenuId(activeMenuId === session.id ? null : session.id)
                            }
                            onOpenEditModal={() => {
                              setEditingSessionModalTarget(session);
                              setActiveMenuId(null);
                            }}
                            onTogglePin={() => {
                              togglePinSession(session.id);
                              setActiveMenuId(null);
                            }}
                            onArchive={() => handleArchiveSession(session)}
                            onChangeEditingTitle={setEditingSessionTitle}
                            onSaveTitle={() => handleSaveSessionTitle(session.id)}
                            onCancelEditing={() => {
                              setEditingSessionId(null);
                              setEditingSessionTitle("");
                            }}
                          />
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
      </div>

      {/* 2. 对话分区（sticky 分组头 + 按时间自动分组 + 历史折叠） */}
      <div className="pt-2 group/dialog-header">
        <div className="sticky top-0 z-10 bg-panel/95 backdrop-blur-sm flex items-center justify-between px-2 h-7 text-2xs font-medium text-fg-muted">
          <button
            type="button"
            onClick={() => setIsRecentOpen(!isRecentOpen)}
            className="flex items-center gap-1 hover:text-fg-primary transition-colors cursor-pointer"
          >
            <span>对话</span>
            <ChevronRight
              className={`w-3.5 h-3.5 text-fg-muted transition-all duration-150 ${
                isRecentOpen
                  ? "rotate-90 opacity-100 text-fg-secondary"
                  : "opacity-0 group-hover/dialog-header:opacity-100"
              }`}
            />
          </button>

          {/* 右侧新增独立对话按钮 */}
          <button
            type="button"
            onClick={async (e) => {
              e.stopPropagation();
              if (!isRecentOpen) {
                setIsRecentOpen(true);
              }
              setActiveProjectId(null);
              const newSess = await createSession("新对话");
              if (newSess?.id) {
                navigateToSession(router, newSess.id, pathname);
              }
            }}
            className="p-1 rounded-ctrl text-fg-muted hover:text-fg-primary hover:bg-hover transition-colors cursor-pointer opacity-0 group-hover/dialog-header:opacity-100"
            title="添加新对话"
          >
            <SquarePen className="w-3.5 h-3.5" />
          </button>
        </div>

        {isRecentOpen && (
          <div className="space-y-2.5 mt-1">
            {standaloneSessions.length === 0 ? (
              <div className="pl-2.5 py-1 text-2xs text-fg-muted">
                暂无对话
              </div>
            ) : (
              (() => {
                const now = new Date();
                const startOfToday = new Date(
                  now.getFullYear(),
                  now.getMonth(),
                  now.getDate()
                ).getTime();
                const startOfYesterday = startOfToday - 86_400_000;
                const startOf7Days = startOfToday - 7 * 86_400_000;

                const visibleList = showAllStandalone
                  ? standaloneSessions
                  : standaloneSessions.slice(0, 20);

                const buckets: Record<string, Session[]> = {
                  置顶: [],
                  今天: [],
                  昨天: [],
                  过去7天: [],
                  更早: [],
                };

                for (const s of visibleList) {
                  if (s.pinned) {
                    buckets["置顶"].push(s);
                    continue;
                  }
                  const ts = new Date(s.updated_at || s.created_at || 0).getTime();
                  if (!isNaN(ts) && ts >= startOfToday) {
                    buckets["今天"].push(s);
                  } else if (!isNaN(ts) && ts >= startOfYesterday) {
                    buckets["昨天"].push(s);
                  } else if (!isNaN(ts) && ts >= startOf7Days) {
                    buckets["过去7天"].push(s);
                  } else {
                    buckets["更早"].push(s);
                  }
                }

                const orderedKeys = ["置顶", "今天", "昨天", "过去7天", "更早"];

                return (
                  <>
                    {orderedKeys.map((label) => {
                      const items = buckets[label];
                      if (!items || items.length === 0) return null;
                      return (
                        <div key={label} className="space-y-0.5">
                          <div className="px-2.5 pt-1 pb-0.5 text-2xs font-medium text-fg-muted tracking-wide">
                            {label}
                          </div>
                          {items.map((session) => (
                            <SidebarSessionItem
                              key={session.id}
                              session={session}
                              isActive={activeSessionId === session.id}
                              isMenuOpen={activeMenuId === session.id}
                              isEditing={editingSessionId === session.id}
                              editingTitle={editingSessionTitle}
                              indent={false}
                              onSelect={() => handleSelectSession(session, session.project_id)}
                              onToggleMenu={() =>
                                setActiveMenuId(activeMenuId === session.id ? null : session.id)
                              }
                              onOpenEditModal={() => {
                                setEditingSessionModalTarget(session);
                                setActiveMenuId(null);
                              }}
                              onTogglePin={() => {
                                togglePinSession(session.id);
                                setActiveMenuId(null);
                              }}
                              onArchive={() => handleArchiveSession(session)}
                              onChangeEditingTitle={setEditingSessionTitle}
                              onSaveTitle={() => handleSaveSessionTitle(session.id)}
                              onCancelEditing={() => {
                                setEditingSessionId(null);
                                setEditingSessionTitle("");
                              }}
                            />
                          ))}
                        </div>
                      );
                    })}

                    {standaloneSessions.length > 20 && (
                      <button
                        type="button"
                        onClick={() => setShowAllStandalone((prev) => !prev)}
                        className="w-full px-2.5 py-1.5 text-2xs text-fg-muted hover:text-fg-primary hover:bg-hover rounded-ctrl transition-colors text-left cursor-pointer"
                      >
                        {showAllStandalone
                          ? "收起更早历史"
                          : `展开其余 ${standaloneSessions.length - 20} 条历史对话`}
                      </button>
                    )}
                  </>
                );
              })()
            )}
          </div>
        )}
      </div>

      {/* 新建项目弹窗 */}
      <EditProjectModal
        isOpen={isCreateProjectModalOpen}
        mode="create"
        onClose={() => setIsCreateProjectModalOpen(false)}
      />

      {/* 修改项目信息弹窗 */}
      <EditProjectModal
        project={editingProjectModalTarget}
        mode="edit"
        isOpen={!!editingProjectModalTarget}
        onClose={() => setEditingProjectModalTarget(null)}
      />

      {/* 修改对话信息弹窗 */}
      <EditSessionModal
        session={editingSessionModalTarget}
        isOpen={!!editingSessionModalTarget}
        onClose={() => setEditingSessionModalTarget(null)}
      />
    </div>
  );
}
