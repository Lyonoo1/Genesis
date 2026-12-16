"use client";

import React, { useEffect, useState, useRef, useMemo } from "react";
import ReactMarkdown, { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileCode, FileText, ExternalLink } from "lucide-react";
import { CodeBlock } from "./CodeBlock";
import { useUIStore } from "@/stores/useUIStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useSessionStore } from "@/stores/useSessionStore";

interface MarkdownRendererProps {
  content: string;
  isStreaming?: boolean;
  variant?: "prose" | "muted";
}

function isFilePathOrReference(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  if (trimmed.startsWith("file://")) return true;
  if (/^\.env(\.[a-z0-9_-]+)?$/i.test(trimmed)) return true;
  if (/^Makefile$/i.test(trimmed)) return true;
  return (
    /\.(ts|tsx|js|jsx|py|java|json|env|md|css|html|sql|go|rs|sh|yaml|yml|toml|xml|txt)(\b|:|\s|$)/i.test(
      trimmed
    ) || /\bline\s+\d+\b/i.test(trimmed)
  );
}

function extractCodeMetadata(
  className?: string,
  rawCode: string = "",
  meta?: string
): { language: string; filename?: string; filePath?: string } {
  let language = "plaintext";
  let filename: string | undefined;
  let filePath: string | undefined;

  const match = /language-([^\s]+)/.exec(className || "");
  if (match) {
    const raw = match[1];
    if (raw.includes(":")) {
      const [lang, path] = raw.split(":", 2);
      language = lang;
      filePath = path;
      filename = path.split("/").pop();
    } else {
      language = raw;
    }
  }

  if (meta) {
    const titleMatch =
      /(?:title|filename|file|path)=["']?([^"'\s]+)["']?/i.exec(meta);
    if (titleMatch) {
      filePath = titleMatch[1];
      filename = filePath.split("/").pop();
    } else if (!filePath && /^[^\s=]+\.[a-zA-Z0-9]+$/.test(meta.trim())) {
      filePath = meta.trim();
      filename = filePath.split("/").pop();
    }
  }

  if (!filePath) {
    const firstLine = rawCode.trim().split("\n")[0] || "";
    const commentMatch =
      /^(?:\/\/|#|\/\*|--)\s*(?:filepath|file|path|filename):\s*([^\s*]+)/i.exec(
        firstLine
      );
    if (commentMatch) {
      filePath = commentMatch[1];
      filename = filePath.split("/").pop();
    }
  }

  if (filePath) {
    filePath = filePath.replace(/["']/g, "").trim();
    filename = filePath.split("/").pop() || filename;
  }
  if (filename) {
    filename = filename.replace(/["']/g, "").trim();
  }

  return { language, filename, filePath };
}

export function MarkdownRenderer({
  content,
  isStreaming = false,
  variant = "prose",
}: MarkdownRendererProps) {
  const isMuted = variant === "muted";
  const bodySizeClass = isMuted ? "text-sm leading-relaxed" : "text-prose";
  const bodyColorClass = isMuted ? "text-fg-secondary" : "text-fg-primary";
  const headingColorClass = isMuted ? "text-fg-secondary" : "text-fg-primary";
  const [renderedContent, setRenderedContent] = useState(content);
  const lastUpdateTimeRef = useRef(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (!isStreaming) {
      setRenderedContent(content);
      return;
    }

    const now = Date.now();
    const elapsed = now - lastUpdateTimeRef.current;

    if (elapsed > 50) {
      lastUpdateTimeRef.current = now;
      setRenderedContent(content);
    } else {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        lastUpdateTimeRef.current = Date.now();
        setRenderedContent(content);
      }, 50 - elapsed);
    }

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [content, isStreaming]);

  const handleOpenFile = React.useCallback(async (rawPath: string) => {
    if (!rawPath) return;

    const uiStore = useUIStore.getState();
    if (!uiStore.isRightSidebarOpen) {
      uiStore.openRightSidebar("files");
    }

    const sessionState = useSessionStore.getState();
    const activeSession = sessionState.sessions.find(
      (s) => s.id === sessionState.activeSessionId
    );
    const activeProjectId =
      activeSession?.project_id || sessionState.activeProjectId || null;
    const boundProject = activeProjectId
      ? sessionState.projects.find((p) => p && p.id === activeProjectId)
      : null;

    let clean = rawPath.trim();
    clean = clean.replace(/^[(`"']+|[)`"']+$/g, "");
    clean = clean.replace(/(?:#L|:)\d+$/, "");

    if (clean.startsWith("file://")) {
      clean = clean.replace(/^file:\/\//, "");
      try {
        clean = decodeURIComponent(clean);
      } catch {}
      const projectRoot = (boundProject?.folder_path || "")
        .replace(/\\/g, "/")
        .replace(/\/+$/, "");
      const normalizedClean = clean.replace(/\\/g, "/");
      if (projectRoot && normalizedClean.startsWith(`${projectRoot}/`)) {
        clean = normalizedClean.slice(projectRoot.length + 1);
      } else {
        clean = normalizedClean;
      }
    }

    clean = clean.replace(/^\/+/, "");
    const fileName = clean.split("/").pop() || clean;

    let fileContent = "";
    try {
      const { isElectronDesktop } = await import("@/lib/env");
      if (!isElectronDesktop()) {
        const { getDirectoryHandle, readLocalFile, scanDirectory } =
          await import("@/lib/workspace/localWorkspaceManager");
        type WorkspaceNode = Awaited<ReturnType<typeof scanDirectory>>[number];
        const targetKey = activeProjectId || "genesis-default-workspace";
        let handle = await getDirectoryHandle(targetKey);
        if (!handle && targetKey !== "genesis-default-workspace") {
          handle = await getDirectoryHandle("genesis-default-workspace");
        }

        if (handle) {
          if (!clean.includes("/")) {
            try {
              const tree = await scanDirectory(handle, "", 0, 4);
              const findPath = (nodes: WorkspaceNode[]): string | null => {
                for (const n of nodes) {
                  if (
                    n.kind === "file" &&
                    (n.name === clean || n.path.endsWith("/" + clean))
                  ) {
                    return n.path;
                  }
                  if (n.children) {
                    const p = findPath(n.children);
                    if (p) return p;
                  }
                }
                return null;
              };
              const matched = findPath(tree);
              if (matched) {
                clean = matched;
              }
            } catch {}
          }

          try {
            const fileRes = await readLocalFile(handle, clean);
            fileContent = fileRes.content;
          } catch {}
        }
      }

      if (!fileContent) {
        const { fetchWorkspaceFileApi } = await import("@/lib/api/workspace");
        const apiRes = await fetchWorkspaceFileApi(
          clean,
          activeSession?.id || null,
          activeProjectId
        );
        if (apiRes?.success && typeof apiRes.content === "string") {
          fileContent = apiRes.content;
        }
      }
    } catch (err) {
      console.warn("[MarkdownRenderer] 读取工作区文件失败，采用空模板打开:", err);
    }

    const workbench = useWorkbenchStore.getState();
    workbench.openFileInExplorer({
      filePath: clean,
      title: fileName,
      content: fileContent || `// ${clean}\n// (从工作区加载中...)`,
    });
  }, []);

  const components: Components = useMemo(
    () => ({
      pre({ children }) {
        return <>{children}</>;
      },

      code({
        node,
        className,
        children,
        ...props
      }: React.ComponentPropsWithoutRef<"code"> & {
        node?: { data?: { meta?: string | null } };
      }) {
        const match = /language-([^\s]+)/.exec(className || "");
        const isInline = !match && !String(children).includes("\n");

        if (isInline) {
          const textContent = String(children);
          const isFileRef = isFilePathOrReference(textContent);

          if (isFileRef) {
            return (
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleOpenFile(textContent);
                }}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 my-0.5 rounded-ctrl bg-elevated hover:bg-active border border-hairline hover:border-strong text-fg-primary font-mono text-code transition-colors cursor-pointer group select-none text-left align-baseline"
                title={`点击在工作台中预览：${textContent}`}
              >
                <FileCode className="w-3 h-3 text-fg-muted group-hover:text-accent shrink-0 transition-colors" />
                <span className="leading-none">{children}</span>
              </button>
            );
          }

          return (
            <code
              className="font-mono text-code px-1.5 py-0.5 rounded-ctrl bg-elevated text-fg-primary border border-hairline mx-0.5 font-normal"
              {...props}
            >
              {children}
            </code>
          );
        }

        const codeString = String(children).replace(/\n$/, "");
        const meta = node?.data?.meta;
        const { language, filename, filePath } = extractCodeMetadata(
          className,
          codeString,
          meta || undefined
        );

        return (
          <CodeBlock
            language={language}
            code={codeString}
            filename={filename}
            filePath={filePath}
          />
        );
      },

      p({ children }) {
        return (
          <p
            className={
              isMuted
                ? "mb-2 last:mb-0 text-sm leading-relaxed text-fg-secondary"
                : "mb-3 last:mb-0 text-prose text-fg-primary"
            }
          >
            {children}
          </p>
        );
      },

      strong({ children }) {
        return (
          <strong className={`font-semibold ${headingColorClass}`}>
            {children}
          </strong>
        );
      },

      blockquote({ children }) {
        return (
          <blockquote className="border-l-2 border-strong pl-3.5 my-3 text-fg-secondary">
            {children}
          </blockquote>
        );
      },

      table({ children }) {
        return (
          <div className="my-3.5 overflow-x-auto rounded-card border border-hairline">
            <table className="w-full border-collapse text-xs text-left">
              {children}
            </table>
          </div>
        );
      },

      thead({ children }) {
        return (
          <thead className="bg-panel border-b border-hairline text-fg-primary font-medium">
            {children}
          </thead>
        );
      },

      th({ children }) {
        return (
          <th className="px-2.5 py-2 font-medium border-r border-hairline last:border-r-0">
            {children}
          </th>
        );
      },

      td({ children }) {
        return (
          <td className="px-2.5 py-2 border-t border-hairline border-r border-hairline last:border-r-0 text-fg-secondary">
            {children}
          </td>
        );
      },

      ul({ children }) {
        return (
          <ul
            className={`list-disc pl-5 my-2.5 space-y-1.5 ${bodySizeClass} ${bodyColorClass} marker:text-fg-muted`}
          >
            {children}
          </ul>
        );
      },

      ol({ children }) {
        return (
          <ol
            className={`list-decimal pl-5 my-2.5 space-y-1.5 ${bodySizeClass} ${bodyColorClass} marker:text-fg-muted`}
          >
            {children}
          </ol>
        );
      },

      li({ children }) {
        return <li className={bodySizeClass}>{children}</li>;
      },

      h1({ children }) {
        return (
          <h1
            className={`${
              isMuted ? "text-sm mt-4 mb-2" : "text-title mt-5 mb-2.5"
            } font-semibold tracking-tight ${headingColorClass} border-b border-hairline pb-1.5 font-sans`}
          >
            {children}
          </h1>
        );
      },

      h2({ children }) {
        return (
          <h2
            className={`${
              isMuted ? "text-sm mt-3.5 mb-1.5" : "text-prose mt-4 mb-2"
            } font-semibold tracking-tight ${headingColorClass} font-sans`}
          >
            {children}
          </h2>
        );
      },

      h3({ children }) {
        return (
          <h3
            className={`${
              isMuted ? "text-xs mt-3 mb-1" : "text-sm mt-3.5 mb-1.5"
            } font-semibold ${headingColorClass} font-sans`}
          >
            {children}
          </h3>
        );
      },

      hr() {
        return <hr className="my-5 border-t border-hairline" />;
      },

      a({ href, children }) {
        const textContent = String(children);
        const isFile =
          isFilePathOrReference(textContent) ||
          (href ? isFilePathOrReference(href) : false);

        if (isFile) {
          const targetPath =
            href && href.startsWith("file://") ? href : textContent;
          return (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleOpenFile(targetPath);
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ctrl bg-elevated hover:bg-active border border-hairline hover:border-strong text-fg-primary font-mono text-code transition-colors my-0.5 group cursor-pointer select-none text-left align-baseline"
              title={`点击在工作台中预览：${textContent}`}
            >
              <FileText className="w-3 h-3 text-fg-muted group-hover:text-accent shrink-0 transition-colors" />
              <span className="leading-none">{children}</span>
            </button>
          );
        }

        return (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-accent hover:underline underline-offset-4 transition-colors inline-flex items-center gap-0.5"
          >
            <span>{children}</span>
            <ExternalLink className="w-3 h-3 opacity-60 ml-0.5" />
          </a>
        );
      },
    }),
    [handleOpenFile, isMuted, bodySizeClass, bodyColorClass, headingColorClass]
  );

  return (
    <div
      className={`max-w-none font-sans tracking-normal ${bodySizeClass} ${bodyColorClass}`}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {renderedContent}
      </ReactMarkdown>
      {isStreaming && (
        <span
          className="inline-block w-1.5 h-4 ml-1 bg-accent align-middle rounded-ctrl animate-pulse"
          aria-hidden="true"
        />
      )}
    </div>
  );
}
