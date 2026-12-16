import { DEFAULT_INITIAL_SESSION } from "./helpers";
import type {
  ChangesTabConfig,
  DiffFileItem,
  MutateSessionFn,
  WorkbenchGetState,
  WorkbenchPatchSlice,
} from "./types";

export function createPatchSlice(
  get: WorkbenchGetState,
  mutateSession: MutateSessionFn
): WorkbenchPatchSlice {
  return {
    openChangesTab: (params, autoSwitchTab = true, targetSessionId?: string) => {
      mutateSession((data) => {
        const existingChanges = data.tabs.find(
          (t) => t.kind === "changes"
        ) as ChangesTabConfig | undefined;

        const diffFiles =
          params?.diffFiles || existingChanges?.diffFiles || [];
        const totalAdditions = diffFiles.reduce(
          (acc, f) => acc + f.additions,
          0
        );
        const totalDeletions = diffFiles.reduce(
          (acc, f) => acc + f.deletions,
          0
        );
        const selectedFilePath =
          params?.selectedFilePath ||
          existingChanges?.selectedFilePath ||
          diffFiles[0]?.path ||
          null;

        const agentFilterId =
          params?.agentFilterId !== undefined
            ? params.agentFilterId
            : existingChanges?.agentFilterId ?? null;

        if (existingChanges) {
          return {
            ...(autoSwitchTab
              ? {
                  activeSection: "changes" as const,
                  activeTabId: existingChanges.id,
                }
              : {}),
            tabs: data.tabs.map((t) =>
              t.id === existingChanges.id
                ? {
                    ...t,
                    activeTurnIndex:
                      params?.turnIndex ?? existingChanges.activeTurnIndex,
                    diffFiles,
                    totalAdditions,
                    totalDeletions,
                    selectedFilePath,
                    agentFilterId,
                  }
                : t
            ),
          };
        } else {
          const newTab: ChangesTabConfig = {
            id: "tab-changes",
            kind: "changes",
            title: "变更",
            activeTurnIndex: params?.turnIndex ?? 1,
            selectedFilePath,
            totalAdditions,
            totalDeletions,
            diffFiles,
            agentFilterId,
            closable: true,
          };
          return {
            ...(autoSwitchTab
              ? {
                  activeSection: "changes" as const,
                  activeTabId: newTab.id,
                }
              : {}),
            tabs: [...data.tabs, newTab],
          };
        }
      }, targetSessionId);
    },

    recordFileDiff: (file, targetSessionId) => {
      mutateSession((data) => {
        const incomingPatchId = file.patchId || file.patch_id;
        const idx = data.allDiffFiles.findIndex((f) => f.path === file.path);
        const existingFile = idx >= 0 ? data.allDiffFiles[idx] : undefined;
        const effectivePatchId =
          incomingPatchId || existingFile?.patchId || existingFile?.patch_id;

        const normalizedFile: DiffFileItem = {
          ...(existingFile || {}),
          ...file,
          patchId: effectivePatchId,
          patch_id: effectivePatchId,
          agentId: file.agentId ?? existingFile?.agentId,
          status: file.status || "pending",
        };

        const nextFiles =
          idx >= 0
            ? data.allDiffFiles.map((f, i) =>
                i === idx ? normalizedFile : f
              )
            : [...data.allDiffFiles, normalizedFile];

        const existingChanges = data.tabs.find(
          (t) => t.kind === "changes"
        ) as ChangesTabConfig | undefined;

        if (existingChanges) {
          const totalAdditions = nextFiles.reduce(
            (acc, f) => acc + f.additions,
            0
          );
          const totalDeletions = nextFiles.reduce(
            (acc, f) => acc + f.deletions,
            0
          );
          return {
            allDiffFiles: nextFiles,
            tabs: data.tabs.map((t) =>
              t.id === existingChanges.id
                ? {
                    ...t,
                    diffFiles: nextFiles,
                    totalAdditions,
                    totalDeletions,
                  }
                : t
            ),
          };
        } else {
          return { allDiffFiles: nextFiles };
        }
      }, targetSessionId);
    },

    removeFileDiff: (paths: string[], targetSessionId?: string) => {
      const pathSet = new Set(paths);
      mutateSession((data) => {
        const nextFiles = data.allDiffFiles.filter((f) => !pathSet.has(f.path));
        const totalAdditions = nextFiles.reduce(
          (acc, f) => acc + f.additions,
          0
        );
        const totalDeletions = nextFiles.reduce(
          (acc, f) => acc + f.deletions,
          0
        );

        return {
          allDiffFiles: nextFiles,
          tabs: data.tabs.map((t) =>
            t.kind === "changes"
              ? {
                  ...t,
                  diffFiles: nextFiles,
                  totalAdditions,
                  totalDeletions,
                  selectedFilePath:
                    t.selectedFilePath && pathSet.has(t.selectedFilePath)
                      ? nextFiles[0]?.path || null
                      : t.selectedFilePath,
                }
              : t
          ),
        };
      }, targetSessionId);
    },

    updateDiffStatus: (
      patchIdOrPath,
      status,
      targetSessionId,
      fallbackFile
    ) => {
      mutateSession((data) => {
        let matchedAny = false;
        const nextFiles = data.allDiffFiles.map((f) => {
          if (
            f.path === patchIdOrPath ||
            f.patchId === patchIdOrPath ||
            f.patch_id === patchIdOrPath ||
            (fallbackFile?.path && f.path === fallbackFile.path)
          ) {
            matchedAny = true;
            const resolvedPatchId =
              f.patchId ||
              f.patch_id ||
              fallbackFile?.patchId ||
              fallbackFile?.patch_id;
            return {
              ...f,
              ...(resolvedPatchId
                ? { patchId: resolvedPatchId, patch_id: resolvedPatchId }
                : {}),
              status,
            };
          }
          return f;
        });

        if (!matchedAny && fallbackFile && fallbackFile.path) {
          const resolvedPatchId = fallbackFile.patchId || fallbackFile.patch_id;
          nextFiles.push({
            ...fallbackFile,
            ...(resolvedPatchId
              ? { patchId: resolvedPatchId, patch_id: resolvedPatchId }
              : {}),
            status,
          });
        }

        const existingChanges = data.tabs.find(
          (t) => t.kind === "changes"
        ) as ChangesTabConfig | undefined;
        if (existingChanges) {
          return {
            allDiffFiles: nextFiles,
            tabs: data.tabs.map((t) =>
              t.id === existingChanges.id ? { ...t, diffFiles: nextFiles } : t
            ),
          };
        }
        return { allDiffFiles: nextFiles };
      }, targetSessionId);
    },

    acceptDiffPatch: async (target, targetSessionId) => {
      try {
        const { acceptPatchApi } = await import("@/lib/api/chat");
        const sid =
          targetSessionId || get().activeSessionId || DEFAULT_INITIAL_SESSION;
        const sessionDiffs =
          get().workbenchBySession[sid]?.allDiffFiles ||
          (sid === get().activeSessionId ? get().allDiffFiles : []) ||
          [];

        const isObj = typeof target === "object" && target !== null;
        const inputPatchId = isObj
          ? target.patch_id || target.file?.patchId || target.file?.patch_id
          : undefined;
        const inputPath = isObj
          ? target.path || target.file?.path
          : undefined;
        const lookupKey = isObj ? inputPatchId || inputPath || "" : target;
        const fallbackFile = isObj ? target.file : undefined;

        const matched = sessionDiffs.find(
          (f) =>
            (inputPatchId &&
              (f.patchId === inputPatchId || f.patch_id === inputPatchId)) ||
            (inputPath && f.path === inputPath) ||
            f.patchId === lookupKey ||
            f.patch_id === lookupKey ||
            f.path === lookupKey
        );

        const explicitPatchId =
          inputPatchId ||
          matched?.patchId ||
          matched?.patch_id ||
          (!isObj && target.startsWith("patch_") ? target : undefined);

        if (explicitPatchId) {
          await acceptPatchApi(explicitPatchId);
        }

        const updateKey = matched?.path || inputPath || lookupKey;
        if (updateKey) {
          get().updateDiffStatus(
            updateKey,
            "accepted",
            targetSessionId,
            fallbackFile
          );
        }
        return true;
      } catch (err) {
        console.error("[useWorkbenchStore] Failed to accept patch:", err);
        return false;
      }
    },

    revertDiffPatch: async (params, targetSessionId) => {
      const sid =
        params.session_id ||
        targetSessionId ||
        get().activeSessionId ||
        DEFAULT_INITIAL_SESSION;
      const key = params.patch_id || params.path || "";

      try {
        const { revertPatchApi, revertFilesApi } = await import(
          "@/lib/api/chat"
        );
        let syncedToMemory = false;
        let resultMsg = "已回滚并同步至 Agent 工作记忆";

        try {
          const res = await revertPatchApi({
            patch_id: params.patch_id,
            path: params.path,
            session_id: sid,
          });
          syncedToMemory = Boolean(res?.success);
          if (res?.message) resultMsg = res.message;
        } catch (patchErr) {
          if (params.path) {
            const fallbackRes = await revertFilesApi(
              [
                {
                  path: params.path,
                  original_content: params.originalContent || "",
                },
              ],
              sid
            );
            if (!fallbackRes?.success) {
              throw patchErr;
            }
            syncedToMemory = true;
            resultMsg = "已回滚磁盘文件";
          } else {
            throw patchErr;
          }
        }

        const fallbackFile =
          params.file ||
          (params.path
            ? {
                path: params.path,
                name: params.path.split("/").pop() || params.path,
                additions: 0,
                deletions: 0,
                originalContent: params.originalContent || "",
                modifiedContent: "",
                patchId: params.patch_id,
                patch_id: params.patch_id,
              }
            : undefined);

        if (key) {
          get().updateDiffStatus(key, "rejected", targetSessionId, fallbackFile);
        }
        if (params.path && params.path !== key) {
          get().updateDiffStatus(
            params.path,
            "rejected",
            targetSessionId,
            fallbackFile
          );
        }
        get().triggerPreviewReload();
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("genesis:workspace-refresh", {
              detail: {
                path: params.path,
                patchId: params.patch_id,
                reverted: true,
              },
            })
          );
        }
        return { success: true, syncedToMemory, message: resultMsg };
      } catch (err) {
        console.error("[useWorkbenchStore] Failed to revert patch:", err);
        return {
          success: false,
          syncedToMemory: false,
          message: err instanceof Error ? err.message : "回滚补丁失败",
        };
      }
    },
  };
}
