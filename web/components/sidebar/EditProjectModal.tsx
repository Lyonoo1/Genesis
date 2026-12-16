"use client";

import React, { useState, useEffect } from "react";
import {
  X,
  Folder,
  Code,
  Terminal,
  Zap,
  Rocket,
  Brain,
  Box,
  Wrench,
  Globe,
  Target,
  Book,
  Bot,
  MessageSquare,
  Trash2,
  Plus,
  HardDrive,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Project } from "@/types";
import { useSessionStore } from "@/stores/useSessionStore";
import {
  saveDirectoryHandle,
  getDirectoryHandle,
} from "@/lib/workspace/localWorkspaceManager";
import { pickFolder } from "@/lib/workspace/pickFolder";
import { Button, IconButton } from "@/components/ui";

const PRESET_ICONS = [
  { id: "folder", label: "文件夹", Icon: Folder },
  { id: "code", label: "代码", Icon: Code },
  { id: "terminal", label: "终端", Icon: Terminal },
  { id: "zap", label: "闪电", Icon: Zap },
  { id: "rocket", label: "火箭", Icon: Rocket },
  { id: "brain", label: "智脑", Icon: Brain },
  { id: "box", label: "模块", Icon: Box },
  { id: "wrench", label: "工具", Icon: Wrench },
  { id: "globe", label: "网络", Icon: Globe },
  { id: "target", label: "目标", Icon: Target },
  { id: "book", label: "文档", Icon: Book },
  { id: "bot", label: "智能体", Icon: Bot },
  { id: "message", label: "会话", Icon: MessageSquare },
];

export function getProjectIconComponent(iconName?: string) {
  const match = PRESET_ICONS.find((item) => item.id === iconName);
  return match ? match.Icon : Folder;
}

interface EditProjectModalProps {
  project?: Project | null;
  isOpen: boolean;
  onClose: () => void;
  mode?: "create" | "edit";
}

export function EditProjectModal({
  project,
  isOpen,
  onClose,
  mode = project ? "edit" : "create",
}: EditProjectModalProps) {
  const { addProject, updateProject, deleteProject, sessions } = useSessionStore(
    useShallow((s) => ({
      addProject: s.addProject,
      updateProject: s.updateProject,
      deleteProject: s.deleteProject,
      sessions: s.sessions,
    }))
  );

  const [name, setName] = useState("");
  const [icon, setIcon] = useState("folder");
  const [description, setDescription] = useState("");
  const [isArchived, setIsArchived] = useState(false);
  const [loading, setLoading] = useState(false);

  const [selectedFolderHandle, setSelectedFolderHandle] =
    useState<FileSystemDirectoryHandle | null>(null);
  const [selectedFolderName, setSelectedFolderName] = useState<string>("");
  const [selectedFolderPath, setSelectedFolderPath] = useState<string>("");

  const isCreate = mode === "create" || !project;

  useEffect(() => {
    if (isOpen) {
      if (project && !isCreate) {
        setName(project.name || "");
        setIcon(project.icon || "folder");
        setDescription(project.description || "");
        setIsArchived(!!project.is_archived);
        if (project.folder_name) {
          setSelectedFolderName(project.folder_name);
        }
        if (project.folder_path) {
          setSelectedFolderPath(project.folder_path);
        } else {
          setSelectedFolderPath("");
        }
        getDirectoryHandle(project.id).then((handle) => {
          if (handle) {
            setSelectedFolderHandle(handle);
            setSelectedFolderName(handle.name);
          } else if (project.folder_name) {
            setSelectedFolderName(project.folder_name);
          } else {
            setSelectedFolderHandle(null);
          }
        });
      } else {
        setName("");
        setIcon("folder");
        setDescription("");
        setIsArchived(false);
        setSelectedFolderHandle(null);
        setSelectedFolderName("");
        setSelectedFolderPath("");
      }
    }
  }, [isOpen, project, isCreate]);

  if (!isOpen) return null;

  const projectSessions = project
    ? (sessions || []).filter((s) => s && s.project_id === project.id)
    : [];

  const handlePickFolder = async () => {
    const res = await pickFolder();
    if (!res) return;
    setSelectedFolderName(res.name);
    if (res.path) {
      setSelectedFolderPath(res.path);
    }
    if (res.handle) {
      setSelectedFolderHandle(res.handle);
    }
    if (!name.trim()) {
      setName(res.name);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;

    setLoading(true);
    try {
      const folderName = selectedFolderName || selectedFolderHandle?.name || undefined;
      const folderPath = selectedFolderPath || undefined;
      if (isCreate) {
        const newProj = addProject(trimmed, description.trim() || undefined, icon, folderName, folderPath);
        if (selectedFolderHandle && newProj?.id) {
          try {
            await saveDirectoryHandle(newProj.id, selectedFolderHandle);
          } catch (handleErr) {
            console.warn("保存本地目录句柄失败:", handleErr);
          }
        }
      } else if (project) {
        await updateProject(project.id, {
          name: trimmed,
          icon,
          description: description.trim() || undefined,
          folder_name: folderName,
          folder_path: folderPath,
          is_archived: isArchived,
        });
        if (selectedFolderHandle) {
          try {
            await saveDirectoryHandle(project.id, selectedFolderHandle);
          } catch (handleErr) {
            console.warn("保存本地目录句柄失败:", handleErr);
          }
        }
      }
      onClose();
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = () => {
    if (!project) return;
    if (window.confirm(`确认删除项目 "${project.name}" 吗？该操作不会删除项目下的会话。`)) {
      deleteProject(project.id);
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-canvas/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        className="w-full max-w-md bg-elevated border border-strong rounded-modal overflow-hidden text-fg-primary animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="h-11 px-4 border-b border-hairline flex items-center justify-between bg-panel">
          <div className="flex items-center gap-2">
            {isCreate ? (
              <Plus className="w-4 h-4 text-accent" />
            ) : (
              <Folder className="w-4 h-4 text-fg-muted" />
            )}
            <h3 className="text-sm font-medium text-fg-primary">
              {isCreate ? "新建项目" : "修改项目信息"}
            </h3>
          </div>
          <IconButton size="xs" onClick={onClose} aria-label="关闭弹窗">
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        {/* 表单 */}
        <form onSubmit={handleSave} className="p-5 space-y-4 text-xs">
          {/* 本地代码文件夹关联 */}
          <div className="p-3 rounded-card bg-surface border border-hairline flex items-center justify-between">
            <div className="flex items-center gap-2.5 min-w-0 pr-2">
              <div className="w-8 h-8 rounded-ctrl bg-panel border border-hairline text-accent flex items-center justify-center shrink-0">
                <HardDrive className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div
                  className="text-xs font-medium text-fg-primary truncate"
                  title={selectedFolderPath || selectedFolderName}
                >
                  {selectedFolderName || "未关联本地代码目录"}
                </div>
                <div
                  className="text-2xs text-fg-muted truncate font-mono"
                  title={selectedFolderPath}
                >
                  {selectedFolderPath
                    ? selectedFolderPath
                    : selectedFolderName
                    ? "代码将以此本地目录作为真实工作区"
                    : "选择电脑上的项目代码文件夹"}
                </div>
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={handlePickFolder}
              className="shrink-0"
            >
              {selectedFolderName ? "更换文件夹" : "选择本地文件夹"}
            </Button>
          </div>

          {/* 1. 项目名称 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-fg-secondary">
              项目名称 <span className="text-status-danger">*</span>
            </label>
            <input
              type="text"
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="请输入项目名称"
              className="w-full h-9 px-3 rounded-ctrl bg-canvas border border-hairline text-fg-primary text-xs outline-none focus:border-accent transition-colors placeholder:text-fg-muted"
            />
          </div>

          {/* 2. 项目图标选择 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-fg-secondary">
              项目图标
            </label>
            <div className="grid grid-cols-7 gap-1.5 p-2 rounded-card bg-surface border border-hairline">
              {PRESET_ICONS.map((item) => {
                const isSelected = icon === item.id;
                const IconComp = item.Icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setIcon(item.id)}
                    className={`h-8 rounded-ctrl flex items-center justify-center transition-colors cursor-pointer ${
                      isSelected
                        ? "bg-active text-fg-primary border border-strong"
                        : "text-fg-muted hover:text-fg-primary hover:bg-hover border border-transparent"
                    }`}
                    title={item.label}
                  >
                    <IconComp className="w-4 h-4" />
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. 项目说明 / 描述 */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-fg-secondary">
              项目描述与备注
            </label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简要记录项目背景、目标或提示词规范（选填）"
              className="w-full p-2.5 rounded-ctrl bg-canvas border border-hairline text-fg-primary text-xs outline-none focus:border-accent transition-colors placeholder:text-fg-muted resize-none leading-relaxed"
            />
          </div>

          {/* 4. 归档切换与元信息 (仅编辑模式显示) */}
          {!isCreate && project && (
            <div className="pt-2 border-t border-hairline flex items-center justify-between">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={isArchived}
                  onChange={(e) => setIsArchived(e.target.checked)}
                  className="w-3.5 h-3.5 rounded-ctrl bg-canvas border border-strong accent-[var(--accent)] cursor-pointer"
                />
                <span className="text-xs text-fg-secondary">归档此项目</span>
              </label>

              <div className="flex items-center gap-2 text-2xs font-mono tabular-nums text-fg-muted">
                <span>共 {projectSessions.length} 个会话</span>
              </div>
            </div>
          )}

          {/* 底部按钮组 */}
          <div className="pt-3 border-t border-hairline flex items-center justify-between">
            {!isCreate && project ? (
              <Button variant="danger" size="sm" onClick={handleDelete}>
                <Trash2 className="w-3.5 h-3.5" />
                <span>删除项目</span>
              </Button>
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={onClose}>
                取消
              </Button>
              <Button variant="primary" size="sm" type="submit" loading={loading}>
                {loading
                  ? isCreate
                    ? "创建中..."
                    : "保存中..."
                  : isCreate
                  ? "创建项目"
                  : "保存修改"}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
