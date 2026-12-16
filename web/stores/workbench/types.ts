export type WorkbenchTabKind =
  | "new-tab"
  | "file-explorer"
  | "changes"
  | "terminal"
  | "browser"
  | "subagent-panel";

export interface NewTabConfig {
  id: string;
  kind: "new-tab";
  title: string;
  closable?: boolean;
}

export interface FileExplorerTabConfig {
  id: string;
  kind: "file-explorer";
  title: string;
  selectedFilePath: string | null;
  artifactId: string | null;
  closable?: boolean;
}

export interface DiffFileItem {
  path: string;
  name: string;
  additions: number;
  deletions: number;
  originalContent: string;
  modifiedContent: string;
  unifiedDiff?: string;
  patchId?: string;
  patch_id?: string;
  agentId?: string;
  status?: "pending" | "accepted" | "rejected";
}

export interface PlanStateData {
  planId: string;
  plan: string;
  status: "awaiting_approval" | "approved" | "rejected";
  step?: number;
}

export type SubagentMode = "explore" | "verify" | "code_worker";

export type SubagentStatus =
  | "running"
  | "waiting_lock"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "terminated";

export interface LockWaitingEntry {
  agentId: string;
  writeScope: string[];
  waitingOnAgentId: string;
  conflictScope: string;
  since?: number;
}

export interface WorkspaceLockSnapshot {
  writeLocks: Record<string, string[]>;
  readLocks: Record<string, string[]>;
  waitingQueue: LockWaitingEntry[];
  updatedAt?: number;
}

export interface BatchedSubagentUpdate {
  agentId: string;
  parentCallId?: string;
  agentType?: SubagentMode;
  displayName?: string;
  writeScope?: string[];
  heldScopes?: string[];
  waitingOnAgentId?: string | null;
  waitingScope?: string | null;
  taskPrompt?: string;
  thinkingDelta?: string;
  thinking?: string;
  summaryDelta?: string;
  currentStep?: number;
  maxSteps?: number;
  tokensUsed?: number;
  durationMs?: number;
  modifiedFiles?: string[];
  lockSnapshot?: WorkspaceLockSnapshot;
  step?: {
    index: number;
    toolCallId?: string;
    toolName: string;
    status: "running" | "done";
    preview?: string;
    thinking?: string;
  };
  status?: SubagentStatus;
  summary?: string;
  errorMessage?: string;
  errorCode?: string;
}

export interface ChangesTabConfig {
  id: string;
  kind: "changes";
  title: string;
  activeTurnIndex: number;
  selectedFilePath: string | null;
  totalAdditions: number;
  totalDeletions: number;
  diffFiles: DiffFileItem[];
  agentFilterId?: string | null;
  closable?: boolean;
}

export interface TerminalTabConfig {
  id: string;
  kind: "terminal";
  title: string;
  sessionId: string;
  closable?: boolean;
}

export interface BrowserTabConfig {
  id: string;
  kind: "browser";
  title: string;
  url: string;
  closable?: boolean;
}

export interface SubagentStep {
  index: number;
  toolCallId?: string;
  toolName: string;
  toolArgs?: Record<string, unknown>;
  status: "running" | "done";
  preview?: string;
  thinking?: string;
  timestamp: string;
}

export interface SubagentInstance {
  id: string;
  parentCallId?: string;
  agentType: SubagentMode;
  writeScope?: string[];
  heldScopes?: string[];
  waitingOnAgentId?: string | null;
  waitingScope?: string | null;
  displayName: string;
  taskPrompt: string;
  status: SubagentStatus;
  currentStep?: number;
  maxSteps?: number;
  tokensUsed?: number;
  durationMs?: number;
  modifiedFiles?: string[];
  steps: SubagentStep[];
  summary?: string;
  errorMessage?: string;
  errorCode?: string;
  thinkingContent?: string;
  createdAt: string;
  startedAtMs?: number;
  endedAtMs?: number;
}

export interface SubagentPanelTabConfig {
  id: string;
  kind: "subagent-panel";
  title: string;
  agents: SubagentInstance[];
  activeAgentId: string | null;
  closable?: boolean;
}

export type WorkbenchTab =
  | NewTabConfig
  | FileExplorerTabConfig
  | ChangesTabConfig
  | TerminalTabConfig
  | BrowserTabConfig
  | SubagentPanelTabConfig;

export interface SessionWorkbenchData {
  tabs: WorkbenchTab[];
  activeTabId: string;
  activeSection: "files" | "browser" | "terminal" | "changes";
  selectedFilePath: string | null;
  previewUrl: string;
  allDiffFiles: DiffFileItem[];
  cachedSubagents?: SubagentInstance[];
  lockSnapshot?: WorkspaceLockSnapshot | null;
  activePlanState?: PlanStateData | null;
}

export type MutateSessionFn = (
  updater: (data: SessionWorkbenchData) => Partial<SessionWorkbenchData>,
  explicitSid?: string
) => void;

export interface WorkbenchTabsSlice {
  activeSessionId: string;
  workbenchBySession: Record<string, SessionWorkbenchData>;
  activeSection: "files" | "browser" | "terminal" | "changes";
  selectedFilePath: string | null;
  tabs: WorkbenchTab[];
  activeTabId: string;
  previewUrl: string;
  allDiffFiles: DiffFileItem[];
  activePlanState: PlanStateData | null;
  terminalPtyBufferBySession: Record<string, string[]>;
  isFileTreeVisible: boolean;
  isFullscreen: boolean;
  isMaximized: boolean;
  savedWidthBeforeMaximize: number;
  reloadTrigger: number;

  switchSessionWorkbench: (sessionId: string | null) => void;
  deleteSessionWorkbench: (sessionId: string) => void;
  migrateDraftWorkbench: (newSessionId: string) => void;
  setPreviewUrl: (
    url: string,
    autoSwitchTab?: boolean,
    targetSessionId?: string
  ) => void;
  triggerPreviewReload: () => void;
  setActiveSection: (section: "files" | "browser" | "terminal" | "changes") => void;
  setActiveTabId: (id: string, sessionId?: string) => void;
  openTab: (tab: WorkbenchTab) => void;
  closeTab: (id: string) => void;
  updateTab: (id: string, updates: Partial<WorkbenchTab>) => void;
  toggleFileTree: () => void;
  toggleFullscreen: () => void;
  toggleMaximize: () => void;
  setIsMaximized: (val: boolean) => void;
  setSavedWidthBeforeMaximize: (w: number) => void;
  reorderTabs: (sourceIndex: number, targetIndex: number) => void;
  openNewTab: () => void;
  switchNewTabToTool: (
    tabId: string,
    tool: "file-explorer" | "terminal" | "browser" | "subagent-panel"
  ) => void;
  openNewBrowserTab: (url?: string, title?: string) => void;
  openTerminalTab: (sessionId?: string, title?: string) => void;
  setActivePlanState: (
    planState: PlanStateData | null,
    targetSessionId?: string
  ) => void;
  appendPtyBuffer: (ptySessionId: string, chunk: string) => void;
  resetWorkbenchStore: () => void;
}

export interface WorkbenchFileExplorerSlice {
  openNewFileTab: () => void;
  openFileInExplorer: (params: {
    id?: string;
    filePath: string;
    title?: string;
    content?: string;
    language?: string;
    createAsNewTab?: boolean;
  }) => void;
  resetFileExplorerTab: () => void;
}

export interface WorkbenchPatchSlice {
  openChangesTab: (
    params?: {
      turnIndex?: number;
      diffFiles?: DiffFileItem[];
      selectedFilePath?: string;
      agentFilterId?: string | null;
    },
    autoSwitchTab?: boolean,
    targetSessionId?: string
  ) => void;
  recordFileDiff: (file: DiffFileItem, targetSessionId?: string) => void;
  removeFileDiff: (paths: string[], targetSessionId?: string) => void;
  updateDiffStatus: (
    patchIdOrPath: string,
    status: "pending" | "accepted" | "rejected",
    targetSessionId?: string,
    fallbackFile?: DiffFileItem
  ) => void;
  acceptDiffPatch: (
    target:
      | string
      | {
          patch_id?: string;
          path?: string;
          file?: DiffFileItem;
        },
    targetSessionId?: string
  ) => Promise<boolean>;
  revertDiffPatch: (
    params: {
      patch_id?: string;
      path?: string;
      session_id?: string;
      originalContent?: string;
      file?: DiffFileItem;
    },
    targetSessionId?: string
  ) => Promise<{ success: boolean; syncedToMemory: boolean; message?: string }>;
}

export interface WorkbenchSubagentSlice {
  openSubagentPanel: (sessionId?: string, autoFocus?: boolean) => string;
  addAgentInstance: (
    agentId: string,
    agentType: SubagentMode,
    taskPrompt: string,
    sessionId?: string,
    meta?: {
      parentCallId?: string;
      writeScope?: string[];
      maxSteps?: number;
    }
  ) => void;
  bindSubagentId: (
    parentCallId: string,
    realAgentId: string,
    meta?: {
      agentType?: SubagentMode;
      displayName?: string;
      writeScope?: string[];
      taskPrompt?: string;
      status?: SubagentStatus;
      waitingOnAgentId?: string | null;
      waitingScope?: string | null;
    },
    sessionId?: string
  ) => void;
  markSubagentStopped: (agentId: string, sessionId?: string) => void;
  updateAgentInstance: (
    agentId: string,
    updates: Partial<SubagentInstance>,
    sessionId?: string
  ) => void;
  addAgentStep: (agentId: string, step: SubagentStep, sessionId?: string) => void;
  setActiveAgent: (agentId: string | null, sessionId?: string) => void;
  applyBatchedSubagentFrame: (
    sessionId: string,
    updates: BatchedSubagentUpdate[]
  ) => void;
  setLockSnapshot: (
    snapshot: WorkspaceLockSnapshot | null,
    sessionId?: string
  ) => void;
}

export type WorkbenchState = WorkbenchTabsSlice &
  WorkbenchFileExplorerSlice &
  WorkbenchPatchSlice &
  WorkbenchSubagentSlice;

export type WorkbenchSetState = (
  partial:
    | WorkbenchState
    | Partial<WorkbenchState>
    | ((state: WorkbenchState) => WorkbenchState | Partial<WorkbenchState>),
  replace?: false
) => void;

export type WorkbenchGetState = () => WorkbenchState;
