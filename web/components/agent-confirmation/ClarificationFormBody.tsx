"use client";

import React from "react";
import { AlertTriangle, Check } from "lucide-react";
import type { ConfirmationEngineAPI } from "./engine/useConfirmationEngine";
import { Badge, Button, Kbd } from "@/components/ui";

export interface ClarificationFormBodyProps {
  engine: ConfirmationEngineAPI;
}

/**
 * 原生 IDE 单选 / 多选澄清与结构化参数表单体（<= 320 行）
 */
export function ClarificationFormBody({ engine }: ClarificationFormBodyProps) {
  const { currentItem, currentAnswer, currentErrors, entry } = engine;
  if (!currentItem || !entry) return null;

  const options = currentItem.options || [];
  const formFields = currentItem.form_fields || [];
  const selectedIds = currentAnswer?.selected_ids || [];
  const focusedIdx = entry.draft.focusedOptionIndex ?? 0;

  return (
    <div className="space-y-2.5">
      {options.length > 0 && (
        <div
          data-testid="cf-options-container"
          className="space-y-1 transition-opacity duration-150"
          style={{ opacity: engine.isOverrideActive ? 0.38 : 1 }}
        >
          {options.map((opt, idx) => {
            const isSelected = selectedIds.includes(opt.id);
            const isFocused = idx === focusedIdx;
            const isMulti = currentItem.selection_mode === "multi";

            return (
              <button
                key={opt.id}
                type="button"
                disabled={engine.isSubmitting}
                data-cf-focused={isFocused ? "true" : undefined}
                onMouseEnter={() => engine.setFocusedOptionIndex(idx)}
                onClick={() =>
                  isMulti
                    ? engine.toggleMultiOption(opt.id)
                    : engine.selectSingleOption(opt.id)
                }
                className={`w-full px-2.5 py-2 rounded-ctrl border text-left transition-colors flex items-start gap-2.5 cursor-pointer ${
                  isSelected
                    ? "bg-active border-accent text-fg-primary"
                    : isFocused
                    ? "bg-hover border-strong text-fg-primary"
                    : "bg-surface border-hairline text-fg-secondary hover:bg-hover hover:text-fg-primary"
                }`}
              >
                <span
                  className={`mt-0.5 w-4 h-4 rounded-ctrl border flex items-center justify-center shrink-0 font-mono text-2xs tabular-nums ${
                    isSelected
                      ? "bg-accent border-accent text-accent-fg"
                      : "bg-panel border-hairline text-fg-muted"
                  }`}
                >
                  {isSelected ? (
                    <Check className="w-3 h-3 stroke-[2.5]" />
                  ) : (
                    idx + 1
                  )}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-fg-primary">
                      {opt.label}
                    </span>
                    {opt.recommended && (
                      <Badge tone="accent" mono={false}>
                        推荐
                      </Badge>
                    )}
                  </div>
                  {opt.description && (
                    <div className="text-2xs text-fg-muted mt-0.5 leading-snug">
                      {opt.description}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {currentItem.selection_mode === "form" && formFields.length > 0 && (
        <div className="space-y-2.5">
          {formFields.map((field) => {
            const fieldId = `field:${field.key}`;
            const rawVal = currentAnswer?.form_values?.[field.key];
            const err = currentErrors[field.key];
            const borderCls = err
              ? "border-status-danger"
              : "border-hairline focus:border-accent";

            return (
              <div key={field.key} className="space-y-1">
                <label className="flex items-center gap-1 text-xs font-medium text-fg-primary">
                  <span>{field.label}</span>
                  {field.required && (
                    <span className="text-status-danger" aria-hidden="true">
                      *
                    </span>
                  )}
                </label>
                {field.description && (
                  <p className="text-2xs text-fg-muted leading-snug">
                    {field.description}
                  </p>
                )}

                {field.type === "boolean" ? (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(rawVal)}
                    disabled={engine.isSubmitting}
                    onClick={() => engine.setFormValue(field.key, !rawVal)}
                    className={`h-7 px-2.5 rounded-ctrl border text-xs font-mono transition-colors cursor-pointer ${
                      rawVal
                        ? "bg-accent/15 border-accent text-fg-primary"
                        : "bg-canvas border-hairline text-fg-secondary hover:border-strong"
                    }`}
                  >
                    {rawVal ? "true · 已启用" : "false · 未启用"}
                  </button>
                ) : field.type === "select" ? (
                  <select
                    data-cf-field={fieldId}
                    value={String(rawVal ?? "")}
                    disabled={engine.isSubmitting}
                    onFocus={() => engine.setFocusedField(fieldId)}
                    onBlur={() => engine.setFocusedField(null)}
                    onChange={(e) => engine.setFormValue(field.key, e.target.value)}
                    className={`w-full h-8 px-2.5 rounded-ctrl bg-canvas border text-xs text-fg-primary outline-none transition-colors ${borderCls}`}
                  >
                    {(field.options || []).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : field.type === "json" ? (
                  <textarea
                    data-cf-field={fieldId}
                    rows={4}
                    value={
                      typeof rawVal === "string"
                        ? rawVal
                        : rawVal !== undefined
                        ? JSON.stringify(rawVal, null, 2)
                        : ""
                    }
                    disabled={engine.isSubmitting}
                    placeholder={field.placeholder || "{}"}
                    onFocus={() => engine.setFocusedField(fieldId)}
                    onBlur={() => engine.setFocusedField(null)}
                    onChange={(e) => engine.setFormValue(field.key, e.target.value)}
                    className={`w-full p-2.5 rounded-ctrl bg-canvas border font-mono text-code text-fg-primary placeholder:text-fg-muted outline-none resize-y scrollbar-thin transition-colors ${borderCls}`}
                  />
                ) : (
                  <input
                    data-cf-field={fieldId}
                    type={field.type === "number" ? "number" : "text"}
                    value={String(rawVal ?? "")}
                    min={field.min}
                    max={field.max}
                    disabled={engine.isSubmitting}
                    placeholder={field.placeholder}
                    onFocus={() => engine.setFocusedField(fieldId)}
                    onBlur={() => engine.setFocusedField(null)}
                    onChange={(e) => engine.setFormValue(field.key, e.target.value)}
                    className={`w-full h-8 px-2.5 rounded-ctrl bg-canvas border text-xs text-fg-primary placeholder:text-fg-muted outline-none transition-colors ${
                      field.type === "number" ? "font-mono tabular-nums" : ""
                    } ${borderCls}`}
                  />
                )}

                {err && (
                  <div className="flex items-center gap-1.5 text-2xs text-status-danger">
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span>{err}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ClarificationFormFooter({
  engine,
}: {
  engine: ConfirmationEngineAPI;
}) {
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={engine.skipCurrent}
        disabled={engine.isSubmitting}
      >
        跳过
      </Button>
      <div className="flex items-center gap-1.5">
        {!engine.isFirstItem && (
          <Button variant="secondary" size="sm" onClick={engine.goPrev}>
            上一题
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          onClick={() =>
            engine.isLastItem
              ? engine.submitClarificationOrForm()
              : engine.goNext()
          }
          disabled={engine.isSubmitting}
        >
          <span>{engine.isLastItem ? "提交" : "下一步"}</span>
          <Kbd subtle>↵</Kbd>
        </Button>
      </div>
    </>
  );
}
