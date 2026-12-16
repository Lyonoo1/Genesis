"use client";

import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { useRouter } from "next/navigation";
import { RunningTasksBanner } from "./RunningTasksBanner";
import { SteeringQueueDrawer } from "./SteeringQueueDrawer";
import {
  ContextChipsBar,
  applySelectedMentionOption,
} from "./ContextChipsBar";
import { WorkspaceBindBanner, linkProjectFolder } from "./WorkspaceBindBanner";
import { ComposerToolbar } from "./ComposerToolbar";
import {
  SkillMentionDropdown,
  SkillOption,
  composePromptWithCommands,
  detectMentionTriggerMatch,
  filterMentionOptions,
  parsePromptModeDirective,
} from "./SkillMentionDropdown";
import { ConfirmationDock } from "@/components/agent-confirmation/ConfirmationDock";
import { useConfirmationStore } from "@/components/agent-confirmation/store/useConfirmationStore";
import { useChatStore } from "@/stores/useChatStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useModelConfigStore } from "@/stores/useModelConfigStore";
import { useMarketplaceStore } from "@/stores/useMarketplaceStore";
import { useLocalWorkspace } from "@/hooks/useLocalWorkspace";
import type { AttachedContextItem } from "@/types";

const EMPTY_CONTEXTS: AttachedContextItem[] = [];

interface ChatInputBarProps {
  sessionId?: string | null;
  initialPrompt?: string;
  onSendWithPrompt?: (
    prompt: string,
    mode?: "plan" | "act",
    skillId?: string | null,
    swarmMode?: boolean,
    attachedContexts?: AttachedContextItem[]
  ) => void;
  onHeightChange?: (height: number) => void;
  scrollbarWidth?: number;
}

export function ChatInputBar({
  sessionId,
  initialPrompt = "",
  onSendWithPrompt,
  onHeightChange,
  scrollbarWidth = 0,
}: ChatInputBarProps) {
  const router = useRouter();
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  const projects = useSessionStore((s) => s.projects);
  const activeModel = useModelConfigStore((s) =>
    s.models.length === 0 ? null : s.models.find((m) => m.id === s.activeModelId) || s.models[0] || null
  );
  const marketplacePlugins = useMarketplaceStore((s) => s.plugins || []);
  const installedPluginIds = useMarketplaceStore((s) => s.installedPluginIds || []);

  const effectiveSessionId = sessionId || activeSessionId || null;
  const sessionScopeKey = effectiveSessionId || "draft";
  const isStreaming = useChatStore((s) => s.isStreamingForSession(effectiveSessionId));
  const redirectBanner = useConfirmationStore((s) => s.redirectBanner);
  const hasPendingConfirmation = useConfirmationStore((s) =>
    effectiveSessionId
      ? (s.bySession[effectiveSessionId] || []).some((e) => e.request.kind !== "plan_approval")
      : false
  );
  const currentRunMode = useChatStore(
    (s) => s.runModeBySession[sessionScopeKey] ?? (effectiveSessionId ? "act" : s.runMode || "act")
  );
  const currentSwarmMode = useChatStore((s) => s.swarmModeBySession[sessionScopeKey] ?? false);
  const attachedContexts = useChatStore(
    (s) => s.attachedContextsBySession[sessionScopeKey] ?? EMPTY_CONTEXTS
  );

  const currentSession = (sessions || []).find((s) => s && s.id === effectiveSessionId);
  const targetProjectId = currentSession?.project_id || activeProjectId || null;
  const currentProject = targetProjectId
    ? (projects || []).find((p) => p && p.id === targetProjectId)
    : null;
  const { status: localStatus, directoryName, requestAccess } = useLocalWorkspace(targetProjectId);
  const isProjectFolderMissing = Boolean(
    targetProjectId && !currentProject?.folder_name && !currentProject?.folder_path
  );

  const handleLinkFolder = useCallback(() => {
    if (targetProjectId) {
      return linkProjectFolder(targetProjectId, useSessionStore.getState().updateProject);
    }
  }, [targetProjectId]);

  const [text, setText] = useState(initialPrompt);
  const [mounted, setMounted] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionTriggerChar, setMentionTriggerChar] = useState<"@" | "/">("@");
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionRange, setMentionRange] = useState<{ start: number; end: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [drilldownKind, setDrilldownKind] = useState<"file" | "folder" | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillOption | null>(null);

  const extraMentionOptions: SkillOption[] = useMemo(
    () =>
      marketplacePlugins
        .filter((p) => p && p.name && installedPluginIds.includes(p.id))
        .map((p) => ({
          id: p.id,
          name: p.name.replace(/\s+/g, "-").toLowerCase(),
          label: p.name,
          category: p.type === "mcp" ? "mcp" : "skill",
          description: p.description || "已安装扩展能力",
        })),
    [marketplacePlugins, installedPluginIds]
  );
  const [visibleMentions, setVisibleMentions] = useState<SkillOption[]>(() =>
    filterMentionOptions("", extraMentionOptions)
  );
  const isModelConfigured = Boolean(
    mounted &&
      activeModel &&
      (activeModel.hasApiKey ||
        activeModel.maskedApiKey?.trim() ||
        activeModel.apiKey?.trim())
  );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const barContainerRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    const el = barContainerRef.current;
    if (!el || !onHeightChange) return;
    onHeightChange(el.offsetHeight);
    const observer = new ResizeObserver((entries) => {
      window.requestAnimationFrame(() => {
        for (const entry of entries) {
          const h = entry.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight;
          if (h > 0) onHeightChange(h);
        }
      });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [onHeightChange]);

  const adjustHeight = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 38), 260)}px`;
  };

  const closeMention = () => {
    setMentionOpen(false);
    setMentionTriggerChar("@");
    setDrilldownKind(null);
    setMentionQuery("");
    setMentionRange(null);
  };

  const detectMentionTrigger = (value: string, cursorPos: number) => {
    const matched = detectMentionTriggerMatch(value, cursorPos);
    if (!matched) return closeMention();
    setMentionOpen(true);
    setMentionTriggerChar(matched.triggerChar);
    setDrilldownKind(matched.drilldownKind);
    setMentionQuery(matched.query);
    setMentionRange(matched.range);
    setMentionIndex(0);
  };

  const handleSelectMention = (option: SkillOption) => {
    if (option.category === "context" && (option.contextKind === "file" || option.contextKind === "folder")) {
      const kind = option.contextKind;
      const prefix = `@${kind} `;
      const start = mentionRange ? mentionRange.start : text.length;
      const end = mentionRange ? mentionRange.end : text.length;
      const nextCursor = start + prefix.length;
      setText(text.slice(0, start) + prefix + text.slice(end));
      setMentionOpen(true);
      setDrilldownKind(kind);
      setMentionQuery("");
      setMentionRange({ start, end: nextCursor });
      setMentionIndex(0);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(nextCursor, nextCursor);
        }
        adjustHeight();
      });
      return;
    }

    if (mentionRange) {
      const before = text.slice(0, mentionRange.start);
      const after = text.slice(mentionRange.end).replace(/^\s+/, "");
      setText((before + after).replace(/^\s+/, ""));
    }
    closeMention();

    applySelectedMentionOption({
      option,
      sessionScopeKey,
      effectiveSessionId,
      targetProjectId,
      currentRunMode,
      currentSwarmMode,
      onSelectSkill: setSelectedSkill,
    });
    requestAnimationFrame(() => {
      adjustHeight();
      textareaRef.current?.focus();
    });
  };

  const handleTriggerMentionButton = () => {
    if (mentionOpen) return closeMention();
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? text.length;
    const inserted = pos > 0 && !/\s$/.test(text.slice(0, pos)) ? " @" : "@";
    const nextCursor = pos + inserted.length;
    setText(text.slice(0, pos) + inserted + text.slice(pos));
    setMentionOpen(true);
    setMentionTriggerChar("@");
    setDrilldownKind(null);
    setMentionQuery("");
    setMentionRange({ start: nextCursor - 1, end: nextCursor });
    setMentionIndex(0);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
      adjustHeight();
    });
  };

  const handleSend = async () => {
    if (!isModelConfigured) return router.push("/settings?tab=models");
    const parsed = parsePromptModeDirective(text, currentRunMode, currentSwarmMode);
    const trimmed = parsed.prompt;
    if (!trimmed) return;

    const chat = useChatStore.getState();
    const effectiveMode = parsed.mode;
    const effectiveSwarmMode = parsed.swarmMode;

    const activeSkill = selectedSkill;
    const activeSkillId = activeSkill?.id || null;
    const contextsSnapshot = chat.getAttachedContexts(sessionScopeKey);
    const promptWithCommands = composePromptWithCommands({
      prompt: trimmed,
      mode: effectiveMode,
      explicitModeDirective: parsed.directive,
      swarmMode: effectiveSwarmMode,
      skillName: activeSkill?.name || activeSkillId,
      attachedContexts: contextsSnapshot,
    });

    if (targetProjectId && isProjectFolderMissing) await handleLinkFolder();

    const isRedirectActive = Boolean(effectiveSessionId && redirectBanner?.sessionId === effectiveSessionId);
    const shouldOverrideNow = hasPendingConfirmation || isRedirectActive;
    if (effectiveSessionId && shouldOverrideNow) useConfirmationStore.getState().resolveAllForSession(effectiveSessionId);

    const clearComposerCommands = () => {
      setText("");
      closeMention();
      setSelectedSkill(null);
      chat.setRunMode("act", sessionScopeKey);
      chat.setSwarmMode(false, sessionScopeKey);
      if (contextsSnapshot.length > 0) {
        chat.clearAttachedContexts(sessionScopeKey);
      }
      if (textareaRef.current) textareaRef.current.style.height = "auto";
    };

    if (isStreaming) {
      if (effectiveSessionId) {
        if (shouldOverrideNow) await chat.sendSteerMessage(effectiveSessionId, promptWithCommands);
        else await chat.enqueueSteering(effectiveSessionId, promptWithCommands);
        clearComposerCommands();
      }
      return;
    }

    clearComposerCommands();

    if (onSendWithPrompt) return onSendWithPrompt(promptWithCommands, effectiveMode, activeSkillId, effectiveSwarmMode, contextsSnapshot);
    let targetSessionId = sessionId;
    if (!targetSessionId) {
      const newSession = await useSessionStore.getState().createSession("新对话", activeProjectId || undefined);
      targetSessionId = newSession.id;
    }
    chat.sendStreamMessage(targetSessionId, promptWithCommands, activeSkillId, null, effectiveMode, effectiveSwarmMode, contextsSnapshot);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229) return;
    if (mentionOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (drilldownKind) setDrilldownKind(null);
        else closeMention();
        return;
      }
      if (visibleMentions.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === "Tab")) {
        e.preventDefault();
        if (e.key === "ArrowDown") return setMentionIndex((p) => (p + 1) % visibleMentions.length);
        if (e.key === "ArrowUp") return setMentionIndex((p) => (p - 1 + visibleMentions.length) % visibleMentions.length);
        const chosen = visibleMentions[mentionIndex] || visibleMentions[0];
        if (chosen) handleSelectMention(chosen);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!isModelConfigured) return router.push("/settings?tab=models");
      void handleSend();
    } else if (e.key === "Enter" && e.shiftKey) {
      requestAnimationFrame(() => adjustHeight());
    }
  };

  useEffect(() => {
    if (!initialPrompt) return;
    setText(initialPrompt);
    setTimeout(() => { textareaRef.current?.focus(); adjustHeight(); }, 50);
  }, [initialPrompt]);

  const chatActions = useChatStore.getState();
  return (
    <div ref={barContainerRef} style={scrollbarWidth > 0 ? { paddingRight: `${scrollbarWidth}px` } : undefined} className="absolute bottom-0 left-0 right-0 z-30 pointer-events-none flex flex-col justify-end">
      <div className="relative z-10 w-full pb-5 pt-2 px-4 md:px-6 bg-canvas pointer-events-auto">
        <div className="max-w-3xl mx-auto relative flex flex-col items-start w-full">
          <ConfirmationDock sessionId={effectiveSessionId} composerRef={textareaRef} composerValue={text} agentName="Genesis" onFillComposerText={(val) => { setText(val); requestAnimationFrame(() => adjustHeight()); }} onSendRedirectMessage={(msg) => effectiveSessionId && void chatActions.sendSteerMessage(effectiveSessionId, msg)} />
          <WorkspaceBindBanner
            showRedirectBanner={Boolean(effectiveSessionId && redirectBanner?.sessionId === effectiveSessionId)}
            onDismissRedirect={() => useConfirmationStore.getState().setRedirectBanner(null)}
            showWorkspacePrompt={Boolean(targetProjectId && (isProjectFolderMissing || localStatus === "NEED_PERMISSION"))}
            isNeedPermission={localStatus === "NEED_PERMISSION"}
            projectName={currentProject?.name}
            folderName={currentProject?.folder_name || directoryName}
            onRequestAccess={requestAccess}
            onPickAndLinkFolder={() => void handleLinkFolder()}
          />
          <SteeringQueueDrawer sessionId={sessionId} onFillText={(val) => { setText(val); adjustHeight(); }} />
          <div className={`w-full rounded-modal border bg-surface transition-colors relative ${currentRunMode === "plan" ? "border-accent/60 focus-within:border-accent" : "border-strong focus-within:border-accent/60"}`}>
            {mentionOpen && (
              <SkillMentionDropdown query={mentionQuery} selectedIndex={mentionIndex} onSelect={handleSelectMention} onClose={closeMention} setSelectedIndex={setMentionIndex} extraOptions={extraMentionOptions} sessionId={effectiveSessionId} projectId={targetProjectId} triggerChar={mentionTriggerChar} drilldownKind={drilldownKind} onExitDrilldown={() => setDrilldownKind(null)} onVisibleOptionsChange={setVisibleMentions} />
            )}
            <RunningTasksBanner sessionId={sessionId} />
            <div className="p-3">
              <ContextChipsBar runMode={currentRunMode} swarmMode={currentSwarmMode} selectedSkill={selectedSkill} attachedContexts={attachedContexts} onRemovePlan={() => chatActions.setRunMode("act", sessionScopeKey)} onRemoveSwarm={() => chatActions.setSwarmMode(false, sessionScopeKey)} onRemoveSkill={() => setSelectedSkill(null)} onRemoveContext={(id) => chatActions.removeAttachedContext(id, sessionScopeKey)} />
              <textarea
                ref={textareaRef}
                rows={1}
                value={text}
                onChange={(e) => { setText(e.target.value); adjustHeight(); detectMentionTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length); }}
                onCompositionStart={() => { isComposingRef.current = true; }}
                onCompositionEnd={() => { setTimeout(() => { isComposingRef.current = false; }, 60); }}
                onKeyDown={handleKeyDown}
                placeholder={mounted && !isModelConfigured ? "未配置模型，请点击右下角“未配置模型”完成配置" : targetProjectId && isProjectFolderMissing ? "当前项目未关联本地文件夹，关联后方可开始对话" : targetProjectId && localStatus === "NEED_PERMISSION" ? "请先点击上方授权访问关联文件夹后开始对话" : isStreaming ? "助手正在执行... 可随时输入排队指令，或在上方队列点击“引导”立即转向" : currentRunMode === "plan" ? "已启用 /plan 规划模式：描述需求，将先只读分析并产出待审批方案..." : currentSwarmMode ? "已启用 /swarm 并行协同：描述需求，将自动拆解多智能体并行执行..." : "描述你的需求或任务，输入 / 切换协作模式，@ 召唤文件、终端或技能（Enter 发送）"}
                className="w-full min-h-[38px] max-h-[260px] bg-transparent text-prose text-fg-primary placeholder:text-fg-muted outline-none resize-none leading-relaxed px-2 py-1 font-sans scrollbar-thin"
              />
              <ComposerToolbar sessionScopeKey={sessionScopeKey} mounted={mounted} mentionOpen={mentionOpen} currentRunMode={currentRunMode} hasActiveContext={Boolean(selectedSkill) || attachedContexts.length > 0} onToggleMention={handleTriggerMentionButton} isModelConfigured={isModelConfigured} isStreaming={isStreaming} hasText={text.trim().length > 0} hasPendingConfirmation={hasPendingConfirmation} onStopGeneration={() => effectiveSessionId && void chatActions.stopGeneration(effectiveSessionId)} onSend={() => void handleSend()} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
