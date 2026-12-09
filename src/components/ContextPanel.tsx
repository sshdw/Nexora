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

import { useEffect, useId, useState } from "react";

import {
  formatIpcError,
  getAgentStepObservation,
  listAgentRuns,
  listAgentSteps,
  type AgentStep,
  type ConversationContextStats,
} from "../lib/tauri";
import { DiffView } from "./AgentRunSteps";
import { formatUsagePercent } from "./ContextRing";
import LoadingIndicator from "./LoadingIndicator";
import {
  CONTEXT_BUDGET_MAX,
  CONTEXT_BUDGET_MIN,
  CONTEXT_BUDGET_STEP,
  useContextBudget,
} from "../lib/useContextBudget";
import { getLocale, tr, type Locale } from "../lib/strings";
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

function formatTokens(
  value: number,
  known: boolean,
  locale: Locale = getLocale()
): string {
  if (!known) return tr(locale, "common.na");
  return formatCount(value);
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
  // #220: the budget slider's own state (persisted, clamped) — read
  // by the panel's usage reading below, so the control is wired to
  // something real rather than sitting there looking adjustable.
  const budgetStore = useContextBudget();
  const hintId = useId();

  // The heavy half: runs → write_file steps → full diffs. Mounted only
  // while the ring popover is open (Radix unmounts closed content), so a
  // reader who never opens the ring never pays for this read.
  useEffect(() => {
    let cancelled = false;
    setFilesLoading(true);
    setFilesError(null);
    setFiles([]);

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

  const resolvedWindow =
    stats.context_window !== undefined
      ? stats.context_window !== null && stats.context_window > 0
        ? stats.context_window
        : null
      : stats.context_limit > 0
        ? stats.context_limit
        : null;
  const windowUnknown = resolvedWindow === null;

  const bd = stats.category_breakdown;
  const sysTokens = bd?.system_skills_tokens ?? 0;
  const msgTokens = bd?.messages_tokens ?? 0;
  const attTokens = bd?.attachments_tokens ?? 0;
  const toolTokens = bd?.tool_output_tokens ?? 0;
  const accountedTotal = sysTokens + msgTokens + attTokens + toolTokens;
  const showBreakdown = accountedTotal > 0 || stats.has_token_data;
  const pct = (v: number): number =>
    accountedTotal === 0 ? 0 : (v / accountedTotal) * 100;
  // Scale the visual usage bar against the model's actual Context limit
  // (`resolvedWindow`) rather than filling 100% of the bar when only a small
  // fraction of the context window is used. Fall back to `accountedTotal` when
  // the model window is unknown.
  const barDenominator =
    resolvedWindow !== null && resolvedWindow > 0
      ? Math.max(resolvedWindow, accountedTotal)
      : accountedTotal;
  const barPct = (v: number): number =>
    barDenominator === 0 ? 0 : Math.min(100, (v / barDenominator) * 100);

  // Budget reading (#220 / Stage 13 UI-PR 6): clamp the budget slider max and
  // effective displayed budget to the model's actual Context limit when known.
  const sliderMax =
    resolvedWindow !== null && resolvedWindow > 0
      ? Math.min(CONTEXT_BUDGET_MAX, resolvedWindow)
      : CONTEXT_BUDGET_MAX;
  const sliderMin = Math.min(CONTEXT_BUDGET_MIN, sliderMax);
  const budget = Math.min(budgetStore.budget, sliderMax);
  const budgetUsed = stats.has_token_data ? stats.total_tokens : null;
  // `>` and not `>=`: landing exactly ON the budget is using it all,
  // not exceeding it. No token data means no verdict either way.
  const overBudget = budgetUsed !== null && budgetUsed > budget;
  // The hairline's fill share, clamped to the track: a bar never draws
  // past its own end, and the moment there is no reading to show it stays
  // EMPTY rather than animating or guessing a value (SYSTEM §8, no fake
  // progress). Over budget it pins at 100% and the readout below — not the
  // bar — carries the over-budget verdict.
  const budgetShare =
    budgetUsed === null || budget <= 0
      ? 0
      : Math.min(100, (budgetUsed / budget) * 100);

  // A ROW IS A FACT, and a row of "n/a" is not one. The token counters only
  // exist once a provider has reported usage (`has_token_data`); before that
  // they used to occupy five cells saying nothing, which pushed the two rows
  // that DO carry information off the fold. Absent data is now absent rows
  // (D-02: "Не показывать cost/changes/test results, если данных нет"), and
  // the budget readout below already explains the absence in words.
  const tokenRows: Array<{ label: string; value: string; title?: string }> =
    stats.has_token_data
      ? [
          {
            label: t("ctx.labelTotalTokens"),
            value: formatTokens(stats.total_tokens, true),
          },
          {
            label: t("ctx.labelInputTokens"),
            value: formatTokens(stats.input_tokens, true),
          },
          {
            label: t("ctx.labelOutputTokens"),
            value: formatTokens(stats.output_tokens, true),
          },
          {
            label: t("ctx.labelReasoningTokens"),
            value: formatTokens(stats.reasoning_tokens, true),
          },
          {
            label: t("ctx.labelCacheTokens"),
            value: `${formatCount(stats.cache_read_tokens)} / ${formatCount(stats.cache_write_tokens)}`,
          },
        ]
      : [];

  // Session title, Provider, and Model are omitted here because they are
  // already visible on the active tab and right beside the ContextRing
  // trigger in the Composer toolbar (Stage 13 #8 / #13).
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
          : formatCount(resolvedWindow),
      muted: resolvedWindow === null,
    },
    ...(!windowUnknown && stats.has_token_data
      ? [
          {
            label: t("ctx.labelUsage"),
            value: `${formatUsagePercent(stats.usage_percent)}%`,
          },
        ]
      : []),
    ...tokenRows,
  ];
  // Cost rides on the budget readout and the hairline's accessible name,
  // not on a sixteenth permanent row (SYSTEM §8: "Cost on hover … details
  // without permanent clutter", and never hover-ONLY).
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

  return (
    <div className="nex-context" role="group" aria-label={t("ctx.group")}>
      {/* R5-01 stays binding in the popover: `has_token_data: false` is a
          real state, not zero. Without a usage reading the four percentage
          rows would all say 0% — a measurement the backend never made — so
          the breakdown is absent rather than fabricated. The budget block
          below still explains the absence in words, and the changed-files
          list is independent of token accounting. */}
      {showBreakdown && (
        <section
          className="nex-context-breakdown"
          aria-label={t("ctx.breakdown")}
        >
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
                  <span className="nex-context-legend-label">{item.label}</span>
                </span>
                <span className="nex-context-legend-value">
                  {formatCount(item.tokens)} ({pct(item.tokens).toFixed(1)}%)
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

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
        <section className="nex-context-compaction" aria-label={t("ctx.preservedLabel")}>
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
          <span className="nex-context-budget-value">
            {t("ctx.budgetTokens", { n: formatCount(budget) })}
          </span>
        </div>
        <div className="nex-context-budget-control">
          <Slider
            value={[budget]}
            min={sliderMin}
            max={sliderMax}
            step={CONTEXT_BUDGET_STEP}
            // On the THUMB, where `role="slider"` actually lives.
            thumbProps={{
              "aria-label": t("ctx.budgetLabel"),
              "aria-describedby": hintId,
            }}
            // Live while dragging; persisted only on release, so a
            // drag across the track is one write, not two hundred.
            onValueChange={(next) => budgetStore.setBudget(next[0], sliderMax)}
            onValueCommit={(next) =>
              budgetStore.commitBudget(next[0], sliderMax)
            }
          />
        </div>
        {/* The budget HAIRLINE (MAP row 20, `progress.md`): the readout
            above drawn as a proportion. One filled track, no labels
            inside it, no self-animation — it is a static measurement of a
            persisted number that only changes when the number changes.
            The numbers live in the accessible name AND in the line below,
            so the proportion is never visual-only. */}
        <div
          className={
            "nex-context-meter" +
            (overBudget ? " is-over" : "") +
            (budgetUsed === null ? " is-empty" : "")
          }
          role="img"
          /* Both numbers AND the cost, in the element's accessible name —
             which is what keeps cost-on-hover from being hover-ONLY
             (SYSTEM §8). The visible `title` on the reading below is the
             mouse affordance for the same sentence. */
          aria-label={
            (budgetUsed === null
              ? t("ctx.noTokenData")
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
        {/* The live reading. Over budget it is announced as a status
            (the value changed under a control that was already there)
            and it takes the destructive tone — which is what the hint
            below promises, so the hint has to be true or be deleted.
            Cost rides on this line's `title` (MAP row 20, "cost-on-hover")
            and in the hairline's accessible name above, so the detail is
            never hover-only. */}
        {budgetUsed !== null && (
          <p
            className={
              "nex-context-budget-reading" + (overBudget ? " is-over" : "")
            }
            role={overBudget ? "status" : undefined}
            title={t("ctx.totalCostTitle", { cost })}
          >
            {overBudget
              ? t("ctx.budgetExceeded", { budget: formatCount(budget) })
              : t("ctx.budgetUsed", {
                  used: formatCount(budgetUsed),
                  budget: formatCount(budget),
                })}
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
        aria-label={t("vcs.changedTitle", { n: files.length })}
      >
        {!filesLoading && filesError === null && files.length === 0 ? (
          <div className="nex-context-files-empty">
            <h3 className="nex-context-section-title">
              {t("vcs.changedTitle", { n: files.length })}
            </h3>
            <p className="nex-agent-empty">{t("ctx.noFiles")}</p>
          </div>
        ) : (
          <>
            <h3 className="nex-context-section-title">
              {t("vcs.changedTitle", { n: files.length })}
            </h3>
            {filesLoading ? (
              <LoadingIndicator label={t("ctx.loadingFiles")} size="sm" />
            ) : filesError !== null ? (
              <p className="nex-composer-error" role="alert">
                {filesError}
              </p>
            ) : (
              <ul className="nex-context-file-list">
                {files.map((file) => (
                  <li
                    key={`${file.runId}-${file.seq}-${file.path}`}
                    className="nex-context-file"
                  >
                    <header className="nex-context-file-header">
                      <span
                        className="nex-tag nex-tag-mono"
                        title={t("ctx.changedPath")}
                      >
                        {file.path}
                      </span>
                    </header>
                    <DiffView observation={file.observation} />
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
    </div>
  );
}
