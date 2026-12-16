"use client";

import React from "react";
import { CornerDownRight, HardDrive, X } from "lucide-react";
import { pickFolder } from "@/lib/workspace/pickFolder";
import { saveDirectoryHandle } from "@/lib/workspace/localWorkspaceManager";
import type { Project } from "@/types";

export async function linkProjectFolder(
  projectId: string,
  updateProject: (
    projectId: string,
    updates: Partial<Pick<Project, "folder_name" | "folder_path">>
  ) => Promise<void>
): Promise<void> {
  const res = await pickFolder();
  if (!res) return;
  await updateProject(projectId, {
    folder_name: res.name,
    folder_path: res.path,
  });
  if (res.handle) {
    try {
      await saveDirectoryHandle(projectId, res.handle);
    } catch (err) {
      console.warn("保存本地目录句柄到 IndexedDB 失败:", err);
    }
  }
}

interface WorkspaceBindBannerProps {
  showRedirectBanner: boolean;
  onDismissRedirect: () => void;
  showWorkspacePrompt: boolean;
  isNeedPermission: boolean;
  projectName?: string;
  folderName?: string;
  onRequestAccess: () => void;
  onPickAndLinkFolder: () => void;
}

export function WorkspaceBindBanner({
  showRedirectBanner,
  onDismissRedirect,
  showWorkspacePrompt,
  isNeedPermission,
  projectName,
  folderName,
  onRequestAccess,
  onPickAndLinkFolder,
}: WorkspaceBindBannerProps) {
  if (!showRedirectBanner && !showWorkspacePrompt) {
    return null;
  }

  return (
    <>
      {showRedirectBanner && (
        <div
          data-testid="redirect-steering-banner"
          className="w-full mb-2 px-3 py-2 rounded-card bg-elevated border border-status-warning/40 flex items-center justify-between text-xs text-fg-primary animate-in fade-in slide-in-from-bottom-1 duration-150"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CornerDownRight className="w-3.5 h-3.5 text-status-warning shrink-0" />
            <span className="truncate text-fg-primary">
              纠偏指令将发送给 Genesis，请在下方输入调整方向后回车发送
            </span>
          </div>
          <button
            type="button"
            onClick={onDismissRedirect}
            aria-label="取消纠偏模式"
            className="px-2 py-0.5 rounded-ctrl text-fg-secondary hover:text-fg-primary hover:bg-hover transition-colors flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <X className="w-3 h-3" />
            <span>取消</span>
          </button>
        </div>
      )}

      {showWorkspacePrompt && (
        <div
          data-testid="workspace-bind-banner"
          className="w-full mb-2 px-3 py-2 rounded-card bg-elevated border border-strong flex items-center justify-between text-xs text-fg-primary animate-in fade-in slide-in-from-bottom-2 duration-200"
        >
          <div className="flex items-center gap-2 min-w-0 pr-2">
            <HardDrive className="w-4 h-4 text-status-warning shrink-0" />
            <span className="truncate text-fg-secondary">
              {isNeedPermission
                ? `项目「${projectName || "当前项目"}」已关联文件夹「${folderName || "本地目录"}」，需轻点授权访问本地文件`
                : `项目「${projectName || "当前项目"}」尚未关联本地文件夹，建议关联以同步代码`}
            </span>
          </div>
          <button
            type="button"
            onClick={isNeedPermission ? onRequestAccess : onPickAndLinkFolder}
            className="px-2.5 py-1 rounded-ctrl bg-surface hover:bg-hover border border-strong text-fg-primary font-medium transition-colors cursor-pointer text-xs shrink-0"
          >
            {isNeedPermission ? "点击授权" : "立即关联文件夹"}
          </button>
        </div>
      )}
    </>
  );
}
