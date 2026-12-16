"use client";

import React, { useRef, useEffect, useCallback, useState } from "react";
import Editor, { OnMount, BeforeMount, loader } from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import { MessageSquarePlus } from "lucide-react";
import { EditorLoadingSkeleton } from "./EditorLoadingSkeleton";
import { CodeEditorFallback } from "./CodeEditorFallback";
import { EditorErrorBoundary } from "./EditorErrorBoundary";
import { useChatStore } from "@/stores/useChatStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useCanvasStore } from "@/stores/useCanvasStore";

const MONACO_LOAD_TIMEOUT_MS = 6000;

interface MonacoCodeEditorProps {
  value: string;
  language: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  filePath?: string;
  sessionId?: string | null;
  readOnly?: boolean;
  wordWrap?: boolean;
  minimap?: boolean;
}

export function pushEditorSelectionToChat(params: {
  filePath?: string;
  startLine: number;
  endLine: number;
  content: string;
  sessionId?: string | null;
}): void {
  const resolvedPath =
    params.filePath ||
    useWorkbenchStore.getState().selectedFilePath ||
    useCanvasStore.getState().getActiveArtifact()?.filePath ||
    "untitled";
  const resolvedSessionId =
    params.sessionId ?? useSessionStore.getState().activeSessionId ?? "draft";
  const scopeKey = resolvedSessionId || "draft";
  const fileName = resolvedPath.split("/").pop() || resolvedPath;
  const startLine = Math.max(1, params.startLine);
  const endLine = Math.max(startLine, params.endLine);

  useChatStore.getState().addAttachedContext(
    {
      id: `sel:${resolvedPath}:${startLine}-${endLine}`,
      kind: "selection",
      label: `${fileName}:${startLine}-${endLine}`,
      path: resolvedPath,
      start_line: startLine,
      end_line: endLine,
      content: params.content,
    },
    scopeKey
  );
}

export function MonacoCodeEditor({
  value,
  language,
  onChange,
  onSave,
  filePath,
  sessionId,
  readOnly = false,
  wordWrap = true,
  minimap = false,
}: MonacoCodeEditorProps) {
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const [hasSelection, setHasSelection] = useState(false);
  const [isMonacoMounted, setIsMonacoMounted] = useState(false);
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  // Monaco CDN 加载防卡死守卫：超时或加载失败时自动降级至轻量行号编辑器，杜绝无限 loading
  useEffect(() => {
    if (fallbackReason || isMonacoMounted) return;
    let cancelled = false;

    const timer = window.setTimeout(() => {
      if (!cancelled && !editorRef.current) {
        setFallbackReason("高级代码编辑器加载超时，已自动切换至轻量编辑器（可正常查看与编辑）");
      }
    }, MONACO_LOAD_TIMEOUT_MS);

    try {
      const initPromise = loader.init();
      initPromise.catch((err) => {
        if (!cancelled && !editorRef.current) {
          const msg = err instanceof Error ? err.message : "";
          setFallbackReason(
            msg
              ? `高级代码编辑器加载受阻（${msg}），已切换至轻量编辑器`
              : "高级代码编辑器资源不可达，已自动切换至轻量编辑器"
          );
        }
      });
    } catch {
      if (!cancelled && !editorRef.current) {
        setFallbackReason("高级代码编辑器初始化异常，已自动切换至轻量编辑器");
      }
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fallbackReason, isMonacoMounted, retryNonce]);

  const handleRetryMonaco = useCallback(() => {
    editorRef.current = null;
    setIsMonacoMounted(false);
    setFallbackReason(null);
    setRetryNonce((n) => n + 1);
  }, []);

  const handleBeforeMount: BeforeMount = (monaco) => {
    monaco.editor.defineTheme("genesis-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6e7681", fontStyle: "italic" },
        { token: "keyword", foreground: "c586c0" },
        { token: "string", foreground: "ce9178" },
        { token: "number", foreground: "b5cea8" },
        { token: "type", foreground: "4ec9b0" },
        { token: "function", foreground: "dcdcaa" },
        { token: "variable", foreground: "9cdcfe" },
        { token: "tag", foreground: "e06c75" },
        { token: "tag.id", foreground: "e06c75" },
        { token: "tag.class", foreground: "e06c75" },
        { token: "attribute.name", foreground: "9cdcfe" },
        { token: "attribute.value", foreground: "ce9178" },
        { token: "delimiter", foreground: "808080" },
        { token: "delimiter.html", foreground: "808080" },
        { token: "metatag", foreground: "e5c07b" },
      ],
      colors: {
        "editor.background": "#161618",
        "editor.foreground": "#ECECED",
        "editorLineNumber.foreground": "#52525B",
        "editorLineNumber.activeForeground": "#ECECED",
        "editor.lineHighlightBackground": "#1E1E22",
        "editor.selectionBackground": "#264f78",
        "editor.inactiveSelectionBackground": "#3a3d41",
        "editorCursor.foreground": "#58A6FF",
        "editorWhitespace.foreground": "#2E2E32",
        "editorIndentGuide.background": "#242428",
        "editorIndentGuide.activeBackground": "#3A3A40",
      },
    });
  };

  const onSaveRef = useRef(onSave);
  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

  const filePathRef = useRef(filePath);
  useEffect(() => {
    filePathRef.current = filePath;
  }, [filePath]);

  const sessionIdRef = useRef(sessionId);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  const sendCurrentSelectionToChat = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const model = editor.getModel();
    const selection = editor.getSelection();
    if (!model || !selection) return;

    const isEmpty = selection.isEmpty();
    const startLine = selection.startLineNumber;
    const endLine = selection.endLineNumber;
    const selectedText = isEmpty
      ? model.getLineContent(selection.positionLineNumber)
      : model.getValueInRange(selection);

    if (!selectedText.trim()) return;

    pushEditorSelectionToChat({
      filePath: filePathRef.current,
      startLine,
      endLine,
      content: selectedText,
      sessionId: sessionIdRef.current,
    });
  }, []);

  const sendSelectionRef = useRef(sendCurrentSelectionToChat);
  useEffect(() => {
    sendSelectionRef.current = sendCurrentSelectionToChat;
  }, [sendCurrentSelectionToChat]);

  const handleOnMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    setIsMonacoMounted(true);
    setFallbackReason(null);
    monaco.editor.setTheme("genesis-dark");

    // 绑定 ⌘S / Ctrl+S 保存快捷键
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      onSaveRef.current?.();
    });

    // 绑定 ⌘L / Ctrl+L 选区加入对话上下文
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL, () => {
      sendSelectionRef.current();
    });

    editor.addAction({
      id: "genesis.addSelectionToChat",
      label: "添加到对话上下文 (Add to Chat)",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.5,
      run: () => {
        sendSelectionRef.current();
      },
    });

    editor.onDidChangeCursorSelection((e) => {
      setHasSelection(!e.selection.isEmpty());
    });

    setTimeout(() => {
      editor.layout();
    }, 50);
  };

  const containerRef = useRef<HTMLDivElement>(null);

  const updateLayout = useCallback(() => {
    if (editorRef.current) {
      editorRef.current.layout();
    }
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const ro = new ResizeObserver(() => {
      window.requestAnimationFrame(() => {
        updateLayout();
      });
    });

    ro.observe(el);

    return () => {
      ro.disconnect();
    };
  }, [updateLayout]);

  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.updateOptions({
        wordWrap: wordWrap ? "on" : "off",
        minimap: { enabled: minimap },
        readOnly,
      });
    }
  }, [wordWrap, minimap, readOnly]);

  useEffect(() => {
    return () => {
      if (editorRef.current) {
        editorRef.current = null;
      }
    };
  }, []);

  if (fallbackReason) {
    return (
      <CodeEditorFallback
        value={value}
        onChange={onChange}
        onSave={onSave}
        readOnly={readOnly}
        reason={fallbackReason}
        onRetryMonaco={handleRetryMonaco}
      />
    );
  }

  return (
    <div ref={containerRef} className="w-full h-full min-h-0 relative bg-canvas">
      {hasSelection && (
        <button
          type="button"
          data-testid="monaco-add-to-chat-btn"
          onClick={sendCurrentSelectionToChat}
          className="absolute top-2.5 right-4 z-20 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-ctrl bg-elevated hover:bg-active border border-strong text-xs text-fg-primary transition-colors cursor-pointer"
          title="将当前选中代码片段添加到对话上下文 (⌘L)"
        >
          <MessageSquarePlus className="w-3.5 h-3.5 text-accent shrink-0" />
          <span>Add to Chat</span>
          <span className="font-mono text-2xs text-fg-muted tabular-nums">⌘L</span>
        </button>
      )}
      <EditorErrorBoundary
        fallback={
          <CodeEditorFallback
            value={value}
            onChange={onChange}
            onSave={onSave}
            readOnly={readOnly}
            reason="高级代码编辑器运行异常，已自动切换至轻量编辑器"
            onRetryMonaco={handleRetryMonaco}
          />
        }
      >
        <Editor
          key={retryNonce}
          height="100%"
          width="100%"
          path={filePath || undefined}
          language={language}
          value={value}
          theme="genesis-dark"
          beforeMount={handleBeforeMount}
          onMount={handleOnMount}
          onChange={(val) => onChange(val ?? "")}
          loading={<EditorLoadingSkeleton />}
          options={{
            readOnly,
            wordWrap: wordWrap ? "on" : "off",
            minimap: { enabled: minimap },
            fontSize: 13,
            lineHeight: 21,
            fontFamily: "'JetBrains Mono', 'Fira Code', Menlo, Monaco, monospace",
            fontLigatures: true,
            cursorBlinking: "smooth",
            cursorSmoothCaretAnimation: "on",
            smoothScrolling: true,
            renderLineHighlight: "all",
            lineNumbers: "on",
            lineNumbersMinChars: 3,
            glyphMargin: false,
            folding: true,
            scrollBeyondLastLine: false,
            automaticLayout: true,
            tabSize: 2,
            padding: { top: 12, bottom: 16 },
          }}
        />
      </EditorErrorBoundary>
    </div>
  );
}
