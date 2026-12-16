"use client";

import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, FileCode, Terminal } from "lucide-react";
import type { ConfirmationEngineAPI } from "./engine/useConfirmationEngine";
import type { DerivedConfirmationContext } from "./styles/ConfirmationCardCore";
import { Badge, Button, IconButton, Kbd } from "@/components/ui";

export interface ToolApprovalBodyProps {
  engine: ConfirmationEngineAPI;
  ctx: DerivedConfirmationContext;
}

/**
 * 原生 IDE 单色代码 / Diff / 命令审阅体（<= 320 行）
 */
export function ToolApprovalBody({ engine, ctx }: ToolApprovalBodyProps) {
  const { currentItem } = engine;
  const {
    codePreview, parsedDiff, isTruncatable, codeExpanded,
    visibleDiffLines, visiblePlainLines, hiddenLineCount, riskMeta,
  } = ctx;

  if (!currentItem || !codePreview) return null;

  const headerTitle =
    codePreview.filename || currentItem.tool_name || codePreview.language.toUpperCase();

  return (
    <div className="rounded-card border border-hairline bg-canvas overflow-hidden">
      <div className="h-7 px-2.5 flex items-center justify-between gap-2 bg-panel border-b border-hairline text-2xs font-mono text-fg-secondary">
        <div className="flex items-center gap-1.5 min-w-0">
          {codePreview.language === "bash" ? (
            <Terminal className="w-3 h-3 text-fg-muted shrink-0" />
          ) : (
            <FileCode className="w-3 h-3 text-fg-muted shrink-0" />
          )}
          <span className="truncate text-fg-primary">{headerTitle}</span>
          <span className="text-fg-muted uppercase shrink-0">{codePreview.language}</span>
        </div>
        <Badge tone={riskMeta.tone} dot mono={false}>{riskMeta.label}</Badge>
      </div>

      <div
        className={`overflow-x-auto font-mono text-code leading-[1.55] tabular-nums select-text scrollbar-thin ${
          codeExpanded ? "max-h-72 overflow-y-auto" : ""
        }`}
      >
        {parsedDiff ? (
          <div className="py-1">
            {visibleDiffLines.map((line, idx) => {
              const rowClass =
                line.kind === "add"
                  ? "bg-status-success/10 text-fg-primary"
                  : line.kind === "del"
                  ? "bg-status-danger/10 text-fg-primary"
                  : line.kind === "hunk"
                  ? "bg-panel text-accent"
                  : line.kind === "meta"
                  ? "text-fg-muted"
                  : "text-fg-secondary";
              const prefixClass =
                line.kind === "add"
                  ? "text-status-success"
                  : line.kind === "del"
                  ? "text-status-danger"
                  : line.kind === "hunk"
                  ? "text-accent"
                  : "text-fg-muted";
              return (
                <div
                  key={`${idx}-${line.oldLine ?? "n"}-${line.newLine ?? "n"}`}
                  className={`flex items-start px-2.5 whitespace-pre ${rowClass}`}
                >
                  <span className="w-8 pr-2 text-right text-2xs text-fg-muted select-none shrink-0">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="w-8 pr-2 text-right text-2xs text-fg-muted select-none shrink-0">
                    {line.newLine ?? ""}
                  </span>
                  <span className={`w-4 text-center select-none shrink-0 ${prefixClass}`}>
                    {line.prefix}
                  </span>
                  <span className="flex-1 min-w-0">{line.content}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="py-1.5">
            {visiblePlainLines.map((line) => (
              <div
                key={line.lineNo}
                className="flex items-start px-2.5 whitespace-pre text-fg-primary"
              >
                <span className="w-8 pr-2.5 text-right text-2xs text-fg-muted select-none shrink-0">
                  {line.lineNo}
                </span>
                <span className="flex-1 min-w-0">{line.content}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {isTruncatable && !codeExpanded && (
        <button
          type="button"
          onClick={engine.toggleCodeExpanded}
          className="w-full h-7 px-3 border-t border-hairline bg-panel hover:bg-hover text-2xs font-mono text-fg-secondary hover:text-fg-primary transition-colors text-left cursor-pointer"
        >
          已折叠剩余 {hiddenLineCount} 行 · 点击展开审阅
        </button>
      )}
    </div>
  );
}

export function ToolApprovalFooter({
  engine,
  ctx,
  agentName,
}: {
  engine: ConfirmationEngineAPI;
  ctx: DerivedConfirmationContext;
  agentName: string;
}) {
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const scopeMenuRef = useRef<HTMLDivElement | null>(null);
  const currentItemId = engine.currentItem?.item_id;
  const { isBatch, isPlan, isHighRisk, hasSessionScope, canWorkspaceRule, allowAllLabel } =
    ctx;

  useEffect(() => {
    setScopeMenuOpen(false);
  }, [currentItemId]);

  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (scopeMenuRef.current && !scopeMenuRef.current.contains(e.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setScopeMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [scopeMenuOpen]);

  if (isBatch) {
    return (
      <>
        <div className="flex items-center gap-1.5 flex-wrap">
          <Button variant="secondary" size="sm" onClick={() => engine.decideBatchItem("rejected", "once", true)} disabled={engine.isSubmitting}>
            拒绝
          </Button>
          {engine.batchNonHighCount > 0 && (
            <Button variant="ghost" size="sm" onClick={engine.approveAllBatchNonHigh} disabled={engine.isSubmitting}>
              {allowAllLabel}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {engine.batchAllResolved ? (
            <Button variant="primary" size="sm" onClick={engine.submitBatch} disabled={engine.isSubmitting}>
              <span>提交全部 ({engine.batchItems.length})</span>
              <Kbd subtle>⌘↵</Kbd>
            </Button>
          ) : (
            <Button variant="primary" size="sm" onClick={() => engine.decideBatchItem("approved", "once", true)} disabled={engine.isSubmitting}>
              <span>{isHighRisk ? "批准此项 · 点击确认" : "批准并下一条"}</span>
              <Kbd subtle>{isHighRisk ? "⌘↵" : "↵"}</Kbd>
            </Button>
          )}
        </div>
      </>
    );
  }

  const handlePrimaryClick = () => {
    if (isPlan) {
      if (engine.isOverrideActive) engine.requestPlanChanges(engine.customText);
      else engine.approvePlan();
      return;
    }
    if (engine.isOverrideActive) engine.denyAndRedirect(engine.customText);
    else engine.approveOnce();
  };

  return (
    <>
      <div className="flex items-center gap-1.5 flex-wrap">
        {!isPlan && (
          <Button variant="secondary" size="sm" onClick={engine.rejectTool} disabled={engine.isSubmitting}>
            拒绝
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => (isPlan ? engine.requestPlanChanges(engine.customText) : engine.denyAndRedirect(engine.customText))}
          disabled={engine.isSubmitting}
        >
          {isPlan ? "提出修改意见" : `让 ${agentName} 修改`}
        </Button>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        {hasSessionScope && (
          <div ref={scopeMenuRef} className="relative inline-flex items-center">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => { setScopeMenuOpen(false); engine.approveSession(); }}
              disabled={engine.isSubmitting}
              className={canWorkspaceRule ? "rounded-r-none border-r-0" : ""}
            >
              <span>本会话始终允许</span>
              <Kbd subtle>⇧⌘↵</Kbd>
            </Button>
            {canWorkspaceRule && (
              <IconButton
                variant="secondary"
                size="sm"
                aria-label="更多允许范围"
                aria-haspopup="menu"
                aria-expanded={scopeMenuOpen}
                onClick={() => setScopeMenuOpen((v) => !v)}
                disabled={engine.isSubmitting}
                className="rounded-l-none w-6"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </IconButton>
            )}
            {scopeMenuOpen && canWorkspaceRule && (
              <div role="menu" className="absolute right-0 bottom-full mb-1.5 w-48 rounded-card bg-elevated border border-strong p-1 z-30">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setScopeMenuOpen(false); engine.approveSession(); }}
                  className="w-full text-left px-2 py-1.5 rounded-ctrl text-xs text-fg-primary hover:bg-hover flex items-center justify-between cursor-pointer"
                >
                  <span>本会话允许</span>
                  <Kbd>⇧⌘↵</Kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setScopeMenuOpen(false); engine.approveWorkspaceRule(); }}
                  className="w-full text-left px-2 py-1.5 rounded-ctrl text-xs text-fg-primary hover:bg-hover flex items-center justify-between cursor-pointer"
                >
                  <span>此工作区永久允许</span>
                  <span className="text-2xs text-fg-muted">跨会话</span>
                </button>
              </div>
            )}
          </div>
        )}

        <Button variant="primary" size="sm" onClick={handlePrimaryClick} disabled={engine.isSubmitting}>
          <span>
            {isPlan
              ? engine.isOverrideActive ? "提交修改意见" : "批准并执行"
              : engine.isOverrideActive ? "拒绝并发送" : isHighRisk ? "允许本次 · 点击确认" : "允许本次"}
          </span>
          <Kbd subtle>{isHighRisk && !engine.isOverrideActive ? "⌘↵" : "↵"}</Kbd>
        </Button>
      </div>
    </>
  );
}
