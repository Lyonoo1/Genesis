import { useCanvasStore } from "../useCanvasStore";
import type {
  FileExplorerTabConfig,
  MutateSessionFn,
  WorkbenchFileExplorerSlice,
  WorkbenchGetState,
} from "./types";

export function createFileExplorerSlice(
  get: WorkbenchGetState,
  mutateSession: MutateSessionFn
): WorkbenchFileExplorerSlice {
  return {
    openNewFileTab: () => {
      const { tabs } = get();
      const emptyFileTab = tabs.find(
        (t) => t.kind === "file-explorer" && !t.selectedFilePath
      );
      if (emptyFileTab) {
        mutateSession(() => ({
          activeSection: "files",
          activeTabId: emptyFileTab.id,
          selectedFilePath: null,
        }));
        return;
      }
      const newTabId = `tab-file-${Date.now()}`;
      const newTab: FileExplorerTabConfig = {
        id: newTabId,
        kind: "file-explorer",
        title: "文件",
        selectedFilePath: null,
        artifactId: null,
        closable: true,
      };
      get().openTab(newTab);
      mutateSession(() => ({ activeSection: "files" }));
    },

    openFileInExplorer: ({
      id,
      filePath,
      title,
      content,
      language,
      createAsNewTab,
    }) => {
      const { tabs, activeTabId } = get();
      const fileName = title || filePath.split("/").pop() || "未知文件";

      const canvas = useCanvasStore.getState();
      const artId = id || filePath || `art-${Date.now()}`;
      const currentSessionId = get().activeSessionId;
      canvas.openArtifact({
        id: artId,
        title: fileName,
        filePath,
        content: content || "",
        language,
        sessionId: currentSessionId || undefined,
      });

      // 1. 如果已存在打开相同文件的 Tab 且未指定强制新建，直接激活
      if (!createAsNewTab) {
        const existing = tabs.find(
          (t) => t.kind === "file-explorer" && t.selectedFilePath === filePath
        );
        if (existing) {
          mutateSession(() => ({
            activeSection: "files",
            activeTabId: existing.id,
            selectedFilePath: filePath,
          }));
          return;
        }
      }

      // 2. 如果未指定强制新建，且当前激活的是文件 Tab 或新标签页，在当前 Tab 原地切换文件
      const currentTab = tabs.find((t) => t.id === activeTabId);
      if (
        !createAsNewTab &&
        currentTab &&
        (currentTab.kind === "file-explorer" || currentTab.kind === "new-tab")
      ) {
        mutateSession((data) => ({
          activeSection: "files",
          selectedFilePath: filePath,
          tabs: data.tabs.map((t) =>
            t.id === currentTab.id
              ? {
                  ...t,
                  kind: "file-explorer" as const,
                  title: fileName,
                  selectedFilePath: filePath,
                  artifactId: artId,
                  closable: true,
                }
              : t
          ),
        }));
        return;
      }

      // 3. 否则创建新文件 Tab
      const newTabId = `tab-file-${Date.now()}`;
      const newTab: FileExplorerTabConfig = {
        id: newTabId,
        kind: "file-explorer",
        title: fileName,
        selectedFilePath: filePath,
        artifactId: artId,
        closable: true,
      };
      get().openTab(newTab);
      mutateSession(() => ({
        activeSection: "files",
        selectedFilePath: filePath,
      }));
    },

    resetFileExplorerTab: () => {
      mutateSession((data) => ({
        selectedFilePath: null,
        tabs: data.tabs.map((t) =>
          t.kind === "file-explorer"
            ? {
                ...t,
                title: "文件",
                selectedFilePath: null,
                artifactId: null,
              }
            : t
        ),
      }));
    },
  };
}
