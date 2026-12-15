//! Context popover body — what the removed Conversation/Context switch used
//! to show (R6-05).
//!
//! The stage no longer has a second view: the context ring's popover owns
//! this body. The ring already fetched `conversation_context_stats`, so the
//! stats arrive as a prop and this component never asks for them again —
//! one fetch, one reading. The heavy part (runs → steps → diffs) is loaded
//! HERE, on mount, and Radix unmounts popover content while it is closed, so
//! that work happens only while the popover is open. No timers.
//!
//! Diff rendering reuses the existing `DiffView` classifier from
//! `AgentRunSteps` — no new diff engine.
//!
//! #230 P3 — the budget block's three decisions are unchanged:
//!
//!  1. BUDGET HAIRLINE + READOUT (MAP row 20, `progress.md`). The panel's
//!     one control is the budget slider, and its value is real rather than
//!     decorative: it is persisted (src/lib/useContextBudget.ts) and the
//!     reading under it — tokens used against tokens budgeted — is computed
//!     from that same number, so moving the thumb changes what the panel
//!     says. The hairline is that reading drawn as a proportion: a filled
//!     track at the used share, never a generic spinner and never a bar that
//!     animates on its own. Its accessible name carries the two numbers, so
//!     the proportion is never visual-only.
//!
//!  2. COST ON HOVER (SYSTEM §8 "cost on hover … details without permanent
//!     clutter"). Total cost is the budget readout's `title` — one hover
//!     away, not a permanent row — and the SAME sentence is in the
//!     hairline's accessible name, so the detail is never hover-only for a
//!     keyboard or screen-reader user.
//!
//!  3. THE BREAKDOWN LEGEND IS NO LONGER HUE (THEME §1). The four segments
//!     are CATEGORICAL data (who spent the tokens), not state, so they may
//!     not be painted as if they were. They read as four tone steps off the
//!     achromatic ink ladder (see context.css), which survives grayscale and
//!     high-contrast, and each legend entry keeps its text label and its
//!     percentage — the meaning never rides on colour alone (SYSTEM §8).

import { useCallback, useEffect, useId, useState } from "react";

import {
  isFallbackContextWindow,
  resolveContextWindow,
  resolveUsagePercent,
} from "../lib/contextUsage";
import {
  formatIpcError,
  getAgentStepObservation,
  listAgentRuns,
  listAgentSteps,
  type AgentStep,
  type ConversationContextStats,
} from "../lib/tauri";
import { DiffView } from "./AgentRunSteps";
import { formatCompactTokens, formatUsagePercent } from "./ContextRing";
import { ChevronRightIcon, FileTextIcon } from "./icons";
import LoadingIndicator from "./LoadingIndicator";
import { diffCounts } from "./runSteps/labels";
import {
  CONTEXT_BUDGET_MAX,
  contextBudgetBounds,
  useContextBudget,
} from "../lib/useContextBudget";
import { getLocale, tr } from "../lib/strings";
import { useStrings } from "../lib/useLocale";
import { Slider } from "./ui/slider";

export interface ChangedFile {
  path: string;
  observation: string;
  runId: number;
  seq: number;
}

export interface ContextPanelProps {
  conversationId: number;
  /** The ring's already-fetched stats. `null` = the fetch failed. */
  stats: ConversationContextStats | null;
}

function parseWritePath(args: string | null): string | null {
  if (!args) return null;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    const path = parsed.path;
    return typeof path === "string" && path.length > 0 ? path : null;
  } catch {
    return null;
  }
}

function formatCount(value: number): string {
  return value.toLocaleString("en-US").replace(/,/g, " ");
}

function formatCost(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  return `${usd.toFixed(2)} $`;
}

function formatDateTime(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ContextPanel({
  conversationId,
  stats,
}: ContextPanelProps) {
  const { t } = useStrings();
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [filesLoading, setFilesLoading] = useState<boolean>(true);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(
    () => new Set()
  );
  // #220: the budget slider's own state (persisted, clamped) — read
  // by the panel's usage reading below, so the control is wired to
  // something real rather than sitting there looking adjustable.
  const budgetStore = useContextBudget();
  const hintId = useId();

  const toggleFile = useCallback((key: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // The heavy half: runs → write_file steps → full diffs. Mounted only
  // while the panel is open, so a reader who never opens Context never
  // pays for this read.
  useEffect(() => {
    let cancelled = false;
    setFilesLoading(true);
    setFilesError(null);
    setFiles([]);
    setExpandedFiles(new Set());

    const load = async () => {
      try {
        const runs = await listAgentRuns(conversationId);
        if (cancelled) return;
        // First pass over previews only: elect the winning step per path
        // (max seq, same rule as before) so the full-text fetch below hits
        // ONLY winners instead of every write_file step sequentially.
        const winners = new Map<
          string,
          {
            path: string;
            preview: string;
            runId: number;
            seq: number;
            stepId: number;
          }
        >();
        for (const run of runs) {
          let steps: AgentStep[] = [];
          try {
            steps = await listAgentSteps(run.id);
          } catch {
            steps = [];
          }
          for (const step of steps) {
            if (step.kind !== "tool_call" || step.tool_name !== "write_file")
              continue;
            if (!step.observation) continue;
            const path =
              parseWritePath(step.arguments) ??
              tr(getLocale(), "ctx.runStepFallback", {
                run: run.id,
                seq: step.seq,
              });
            const prev = winners.get(path);
            if (!prev || step.seq >= prev.seq) {
              winners.set(path, {
                path,
                preview: step.observation,
                runId: run.id,
                seq: step.seq,
                stepId: step.id,
              });
            }
          }
        }
        if (cancelled) return;
        // NEX-PERF-003: list items carry bounded previews; the file view
        // needs the full diff, fetched on demand per winning write_file step
        // (best-effort — a failed fetch still renders the preview, whose
        // marker says honestly that it was cut).
        const loaded = await Promise.all(
          [...winners.values()].map(async (win) => {
            let observation = win.preview;
            try {
              const full = await getAgentStepObservation(win.stepId);
              if (cancelled) return { ...win, observation: win.preview };
              observation = full;
            } catch {
              // Keep the preview fallback.
            }
            return { ...win, observation };
          })
        );
        if (cancelled) return;
        setFiles(
          loaded
            .map(({ path, observation, runId, seq }) => ({
              path,
              observation,
              runId,
              seq,
            }))
            .sort((a, b) => a.path.localeCompare(b.path))
        );
      } catch (e) {
        if (!cancelled)
          setFilesError(formatIpcError(e));
      } finally {
        if (!cancelled) setFilesLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  if (stats === null) {
    return (
      <p className="nex-composer-error nex-fade-in" role="alert">
        {t("ctx.unavailable")}
      </p>
    );
  }

  const resolvedWindow = resolveContextWindow(stats);
  const fallbackWindow = isFallbackContextWindow(stats);
  const windowUnknown = resolvedWindow === null;
  const usagePercent = resolveUsagePercent(stats, resolvedWindow);

  // Primary 6px usage meter: provider-reported total_tokens against the
  // resolved window. Empty track + caption when has_token_data === false.
  const usageFillPct =
    stats.has_token_data && resolvedWindow !== null && resolvedWindow > 0
      ? Math.min(100, (stats.total_tokens / resolvedWindow) * 100)
      : 0;
  const usageWarn =
    stats.has_token_data && usagePercent !== null && usagePercent >= 80;

  const bd = stats.category_breakdown;
  const sysTokens = bd?.system_skills_tokens ?? 0;
  const msgTokens = bd?.messages_tokens ?? 0;
  const attTokens = bd?.attachments_tokens ?? 0;
  const toolTokens = bd?.tool_output_tokens ?? 0;
  const accountedTotal = sysTokens + msgTokens + attTokens + toolTokens;
  const showBreakdown = accountedTotal > 0;
  // Legend percentages are shares of the RESOLVED WINDOW (not of the estimate).
  const pctDenominator =
    resolvedWindow !== null && resolvedWindow > 0
      ? resolvedWindow
      : accountedTotal;
  const pct = (v: number): number =>
    pctDenominator === 0 ? 0 : (v / pctDenominator) * 100;
  // Scale the 4-segment breakdown bar against the resolved window.
  const barDenominator =
    resolvedWindow !== null && resolvedWindow > 0
      ? Math.max(resolvedWindow, accountedTotal)
      : accountedTotal;
  const barPct = (v: number): number =>
    barDenominator === 0 ? 0 : Math.min(100, (v / barDenominator) * 100);

  // Budget reading (#220 / Stage 13 UI-PR 6 / Stage 14 PR 8): clamp the budget
  // slider bounds (`sliderMin < sliderMax`) and displayed budget to the
  // resolved model window.
  const {
    min: sliderMin,
    max: sliderMax,
    step: sliderStep,
  } = contextBudgetBounds(resolvedWindow ?? CONTEXT_BUDGET_MAX);
  const budget = Math.max(sliderMin, Math.min(budgetStore.budget, sliderMax));
  const budgetUsed = stats.has_token_data ? stats.total_tokens : null;
  // `>` and not `>=`: landing exactly ON the budget is using it all,
  // not exceeding it. No token data means no verdict either way.
  const overBudget = budgetUsed !== null && budgetUsed > budget;
  const budgetShare =
    budgetUsed === null || budget <= 0
      ? 0
      : Math.min(100, (budgetUsed / budget) * 100);

  // Only render facts that actually exist: Messages and Context limit always;
  // token counters and Usage only when provider usage data exists.
  const tokenRows: Array<{ label: string; value: string; title?: string }> =
    stats.has_token_data
      ? [
          {
            label: t("ctx.labelTotalTokens"),
            value: formatCount(stats.total_tokens),
          },
          ...(!windowUnknown && usagePercent !== null
            ? [
                {
                  label: t("ctx.labelUsage"),
                  value: `${formatUsagePercent(usagePercent)}%`,
                },
              ]
            : []),
          {
            label: t("ctx.labelInputTokens"),
            value: formatCount(stats.input_tokens),
          },
          {
            label: t("ctx.labelOutputTokens"),
            value: formatCount(stats.output_tokens),
          },
          ...(stats.reasoning_tokens > 0
            ? [
                {
                  label: t("ctx.labelReasoningTokens"),
                  value: formatCount(stats.reasoning_tokens),
                },
              ]
            : []),
          ...(stats.cache_read_tokens > 0 || stats.cache_write_tokens > 0
            ? [
                {
                  label: t("ctx.labelCacheTokens"),
                  value: `${formatCount(stats.cache_read_tokens)} / ${formatCount(stats.cache_write_tokens)}`,
                },
              ]
            : []),
        ]
      : [];

  const rows: Array<{
    label: string;
    value: string;
    title?: string;
    spanFull?: boolean;
    muted?: boolean;
  }> = [
    { label: t("ctx.labelMessages"), value: formatCount(stats.message_count) },
    {
      label: t("ctx.labelContextLimit"),
      value:
        resolvedWindow === null
          ? t("ctx.windowUnknown")
          : formatCompactTokens(resolvedWindow),
      title:
        resolvedWindow === null
          ? t("ctx.windowUnknown")
          : fallbackWindow
            ? `${formatCount(resolvedWindow)} (${t("ctx.windowModelDefault")})`
            : formatCount(resolvedWindow),
      muted: resolvedWindow === null,
    },
    ...tokenRows,
  ];
  const cost = formatCost(stats.total_cost_micro_usd);

  const breakdownItems = [
    {
      key: "sys",
      segClass: "nex-context-seg-user",
      label: t("ctx.catSystemSkills"),
      tokens: sysTokens,
    },
    {
      key: "msg",
      segClass: "nex-context-seg-assistant",
      label: t("ctx.catMessages"),
      tokens: msgTokens,
    },
    {
      key: "att",
      segClass: "nex-context-seg-tools",
      label: t("ctx.catAttachments"),
      tokens: attTokens,
    },
    {
      key: "tool",
      segClass: "nex-context-seg-other",
      label: t("ctx.catToolOutput"),
      tokens: toolTokens,
    },
  ];

  // Aggregate diff counts across changed files from the same observation text
  // DiffView parses — never invented stored counts.
  const fileEntries = files.map((file) => ({
    file,
    key: `${file.runId}-${file.seq}-${file.path}`,
    counts: diffCounts(file.observation),
  }));
  const totalAdded = fileEntries.reduce(
    (sum, entry) => sum + (entry.counts?.added ?? 0),
    0
  );
  const totalRemoved = fileEntries.reduce(
    (sum, entry) => sum + (entry.counts?.removed ?? 0),
    0
  );

  return (
    <div className="nex-context" role="group" aria-label={t("ctx.group")}>
      <section className="nex-context-usage" aria-label={t("conv.contextWindow")}>
        <div
          className={
            "nex-context-usage-track" +
            (usageWarn ? " is-warn" : "") +
            (!stats.has_token_data ? " is-empty" : "")
          }
          role="img"
          aria-label={
            stats.has_token_data &&
            resolvedWindow !== null &&
            usagePercent !== null
              ? t("ctx.usageMeterAria", {
                  used: formatCompactTokens(stats.total_tokens),
                  limit: formatCompactTokens(resolvedWindow),
                  percent: formatUsagePercent(usagePercent),
                })
              : t("ctx.noTokenDataYet")
          }
        >
          <span
            className="nex-context-usage-fill"
            style={{ width: `${usageFillPct}%` }}
          />
        </div>
        {!stats.has_token_data && (
          <p className="nex-context-usage-caption">{t("ctx.noTokenDataYet")}</p>
        )}

        {showBreakdown && (
          <div
            className="nex-context-breakdown"
            role="region"
            aria-label={t("ctx.estimatedBreakdown")}
          >
            <span className="nex-context-breakdown-label">
              {t("ctx.estimatedBreakdown")}
            </span>
            <div
              className="nex-context-bar"
              role="img"
              aria-label={t("ctx.categoryBreakdownAria", {
                sys: pct(sysTokens).toFixed(1),
                msg: pct(msgTokens).toFixed(1),
                att: pct(attTokens).toFixed(1),
                tool: pct(toolTokens).toFixed(1),
              })}
            >
              {breakdownItems.map((item) =>
                item.tokens > 0 ? (
                  <span
                    key={item.key}
                    className={`nex-context-seg ${item.segClass}`}
                    style={{ width: `${barPct(item.tokens)}%` }}
                  />
                ) : null
              )}
            </div>
            <ul className="nex-context-legend">
              {breakdownItems.map((item) => (
                <li key={item.key} className="nex-context-legend-row">
                  <span className="nex-context-legend-left">
                    <span
                      className={`nex-context-dot ${item.segClass}`}
                      aria-hidden="true"
                    />
                    <span className="nex-context-legend-label">
                      {item.label}
                    </span>
                  </span>
                  <span className="nex-context-legend-value">
                    {formatCount(item.tokens)} ({pct(item.tokens).toFixed(1)}%)
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <dl className="nex-context-grid">
        {rows.map((row) => (
          <div
            key={row.label}
            className={"nex-context-cell" + (row.spanFull ? " is-full" : "")}
          >
            <dt className="nex-context-label">{row.label}</dt>
            <dd
              className={"nex-context-value" + (row.muted ? " is-muted" : "")}
              title={row.title ?? row.value}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>

      {(stats.compaction_count ?? 0) > 0 && (
        <section
          className="nex-context-compaction"
          aria-label={t("ctx.preservedLabel")}
        >
          <div className="nex-context-cell">
            <span className="nex-context-label">
              {t("ctx.compactedAt", { count: stats.compaction_count ?? 0 })}
            </span>
            {stats.last_compacted_at && (
              <span className="nex-context-value">
                {formatDateTime(stats.last_compacted_at)}
              </span>
            )}
          </div>
          <p className="nex-context-budget-hint">{t("ctx.preservedLabel")}</p>
        </section>
      )}

      <section
        className="nex-context-budget"
        aria-labelledby={`${hintId}-title`}
      >
        <div className="nex-context-budget-header">
          <h3 className="nex-context-section-title" id={`${hintId}-title`}>
            {t("ctx.budgetTitle")}
          </h3>
          <span
            className="nex-context-budget-value"
            title={t("ctx.budgetTokens", { n: formatCount(budget) })}
          >
            {formatCompactTokens(budget)}
          </span>
        </div>
        <div className="nex-context-budget-control">
          <Slider
            value={[budget]}
            min={sliderMin}
            max={sliderMax}
            step={sliderStep}
            thumbProps={{
              "aria-label": t("ctx.budgetLabel"),
              "aria-describedby": hintId,
            }}
            onValueChange={(next) => budgetStore.setBudget(next[0], sliderMax)}
            onValueCommit={(next) =>
              budgetStore.commitBudget(next[0], sliderMax)
            }
          />
        </div>
        <div
          className={
            "nex-context-meter" +
            (overBudget ? " is-over" : "") +
            (budgetUsed === null ? " is-empty" : "")
          }
          role="img"
          aria-label={
            (budgetUsed === null
              ? t("ctx.noTokenDataYet")
              : t("ctx.budgetMeterAria", {
                  used: formatCount(budgetUsed),
                  budget: formatCount(budget),
                })) +
            ". " +
            t("ctx.totalCostTitle", { cost })
          }
        >
          <span
            className="nex-context-meter-fill"
            style={{ width: `${budgetShare}%` }}
          />
        </div>
        <p
          className="nex-context-budget-reading"
          title={t("ctx.totalCostTitle", { cost })}
        >
          {resolvedWindow !== null
            ? t("ctx.budgetOfWindow", {
                budget: formatCompactTokens(budget),
                window: formatCompactTokens(resolvedWindow),
              })
            : t("ctx.budgetTokens", { n: formatCount(budget) })}
        </p>
        {overBudget && (
          <p className="nex-context-budget-reading is-over" role="status">
            {t("ctx.budgetExceeded", { budget: formatCompactTokens(budget) })}
          </p>
        )}
        <p className="nex-context-budget-hint" id={hintId}>
          {t("ctx.budgetHint")}
        </p>
        {budgetStore.error && (
          <p className="nex-context-budget-error" role="alert">
            {budgetStore.error}
          </p>
        )}
      </section>

      <section
        className="nex-context-files"
        aria-label={t("ctx.changedFilesHeader", { n: files.length })}
      >
        <div className="nex-context-files-header">
          <h3 className="nex-context-section-title">
            {t("ctx.changedFilesHeader", { n: files.length })}
          </h3>
          {files.length > 0 && (totalAdded > 0 || totalRemoved > 0) && (
            <span className="nex-context-diff-totals">
              <span className="nex-context-diff-added">+{totalAdded}</span>
              <span className="nex-context-diff-removed">−{totalRemoved}</span>
            </span>
          )}
        </div>
        {filesLoading ? (
          <LoadingIndicator label={t("ctx.loadingFiles")} size="sm" />
        ) : filesError !== null ? (
          <p className="nex-composer-error" role="alert">
            {filesError}
          </p>
        ) : files.length === 0 ? (
          <p className="nex-agent-empty">{t("ctx.noFiles")}</p>
        ) : (
          <ul className="nex-context-file-list">
            {fileEntries.map(({ file, key, counts }) => {
              const isOpen = expandedFiles.has(key);
              return (
                <li key={key} className="nex-context-file">
                  <button
                    type="button"
                    className="nex-context-file-row"
                    aria-expanded={isOpen}
                    onClick={() => toggleFile(key)}
                  >
                    <FileTextIcon size={16} className="nex-context-file-icon" />
                    <span className="nex-context-file-path" title={file.path}>
                      {file.path}
                    </span>
                    <span className="nex-context-file-counts">
                      {counts && (
                        <>
                          <span className="nex-context-diff-added">
                            +{counts.added}
                          </span>
                          <span className="nex-context-diff-removed">
                            −{counts.removed}
                          </span>
                        </>
                      )}
                    </span>
                    <ChevronRightIcon
                      size={16}
                      className={
                        "nex-context-file-chevron" + (isOpen ? " is-open" : "")
                      }
                    />
                  </button>
                  {isOpen && (
                    <div className="nex-context-file-diff">
                      <DiffView observation={file.observation} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
