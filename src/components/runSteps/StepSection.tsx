//! One step row: the body renderers (terminal, diff), the MAP-row-8 grammar
//! line, and the memoized collapsible section (AC-208 split, per the review
//! §3.1 plan — moved verbatim from `AgentRunSteps.tsx`).

import { memo, useCallback, useId, useLayoutEffect, useRef, useState } from "react";

import type { FileCheckpoint } from "../../lib/tauri";
import type { AgentStepView } from "../../lib/useAgentRun";
import { tr, type Locale } from "../../lib/strings";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import { ChevronRightIcon } from "../icons";
import { FILE_TOOLS } from "./grouping";
import {
  diffCounts,
  formatStepArguments,
  hasToolVerb,
  parseToolArgs,
  ruPlural,
  splitPathTarget,
  SUBAGENT_TOOLS,
  stepTarget,
  toolVerb,
  verifyWord,
} from "./labels";

function TerminalView({ step }: { step: AgentStepView }) {
  const { t } = useStrings();
  const args = parseToolArgs(step.arguments);
  const command =
    typeof args?.command === "string" ? (args.command as string) : "";
  const cwd = typeof args?.cwd === "string" ? (args.cwd as string) : null;
  const observation = step.observation ?? "";
  const sep = "--- stderr ---\n";
  const sepIdx = observation.indexOf(sep);
  const stdout = sepIdx >= 0 ? observation.slice(0, sepIdx) : observation;
  const stderr = sepIdx >= 0 ? observation.slice(sepIdx + sep.length) : null;
  const hasStderr = stderr !== null && stderr.length > 0;
  const isStreaming = Boolean(step.streaming);
  const isTruncated =
    Boolean(step.command_truncated || step.observation_truncated) ||
    observation.includes("MAX_CAPTURE_BYTES") ||
    observation.includes("[output truncated,") ||
    observation.includes("[truncated:");
  const isKilled =
    Boolean(step.command_killed) ||
    step.status === "cancelled" ||
    observation.includes("command timed out") ||
    observation.includes("execution was cancelled");
  const showHeader = Boolean(command) || isStreaming || isTruncated || isKilled;
  return (
    <div
      className="nex-agent-terminal"
      role="group"
      aria-label={t("agent.terminalOut")}
    >
      {showHeader && (
        <div className="nex-agent-terminal-header">
          {command && (
            <>
              <span className="nex-agent-terminal-prompt" aria-hidden="true">
                $
              </span>
              <span className="nex-agent-terminal-command nex-tag-mono">
                {command}
              </span>
              {cwd && (
                <span className="nex-agent-terminal-cwd nex-tag-mono">
                  ({cwd})
                </span>
              )}
            </>
          )}
          {(isStreaming || isTruncated || isKilled) && (
            <span className="nex-agent-terminal-badges">
              {isStreaming && (
                <span className="nex-agent-terminal-badge">
                  {t("agent.streaming")}
                </span>
              )}
              {isTruncated && (
                <span className="nex-agent-terminal-badge">
                  {t("agent.truncated")}
                </span>
              )}
              {isKilled && (
                <span className="nex-agent-terminal-badge is-killed">
                  {t("agent.killed")}
                </span>
              )}
            </span>
          )}
        </div>
      )}
      <div className="nex-agent-terminal-body">
        {stdout && <pre className="nex-agent-terminal-stdout">{stdout}</pre>}
        {hasStderr && (
          <>
            <div className="nex-agent-terminal-separator" aria-hidden="true">
              --- stderr ---
            </div>
            <pre className="nex-agent-terminal-stderr">{stderr}</pre>
          </>
        )}
        {!stdout && !hasStderr && (
          <span className="nex-agent-step-empty">
            {isStreaming ? t("agent.verifyRunning") : t("agent.noOutput")}
          </span>
        )}
      </div>
    </div>
  );
}

/** One unified diff (MAP row 9).
 *
 *  NEVER RENDERS EMPTY (MAP row 9, "Diffs never appear empty"). Three
 *  shapes can arrive here — a real diff, a write that changed nothing, and
 *  a write with no observation text at all — and the old code collapsed the
 *  last two into the same one-word span while a "diff" whose lines are all
 *  headers rendered as a bordered box containing nothing but `--- a/x` and
 *  `+++ b/x`. Now the empty cases SAY what they are, in words, and the
 *  frame only appears when there is something in it.
 *
 *  The counts in the header are counted from the lines themselves
 *  (`diffCounts` above) rather than from any stored number, so a header
 *  can never claim "+12 −3" over a diff that shows none. */
export function DiffView({ observation }: { observation: string | null }) {
  const { locale, t } = useStrings();
  if (!observation)
    return <span className="nex-agent-step-empty">{t("agent.noChanges")}</span>;
  const lines = observation.split("\n");
  const counts = diffCounts(observation);
  if (counts === null) {
    // Headers or context only: there is no change to show, and saying so
    // is more honest than framing an empty box as a diff.
    return (
      <span
        className="nex-agent-step-empty"
        aria-label={t("agent.noChangesAria")}
      >
        {t("agent.noChanges")}
      </span>
    );
  }
  return (
    <div
      className="nex-agent-diff"
      role="group"
      aria-label={t("agent.fileDiff")}
    >
      {/* The compact action line MAP row 9 asks for, carrying the counts as
          OUTLINE badges rather than filled pills. The label says what the
          numbers are, so the badges are never the only carrier. */}
      <div className="nex-agent-diff-header-line">
        <span
          className="nex-agent-diff-counts"
          title={t("agent.diffCountsTitle", counts)}
        >
          <span className="nex-agent-diff-count nex-agent-diff-count-added">
            +{counts.added}
          </span>
          <span className="nex-agent-diff-count nex-agent-diff-count-removed">
            −{counts.removed}
          </span>
        </span>
        <span className="nex-sr-only">
          {tr(locale, "agent.diffCountsTitle", counts)}
        </span>
      </div>
      <div className="nex-agent-diff-body nex-tag-mono">
        {lines.map((line, idx) => {
          // Classify line for styling
          let cls = "nex-agent-diff-line";
          let gutter: string = " ";
          let content: string = line;
          let ariaLabel: string | undefined;
          if (line.startsWith("--- ")) {
            cls += " nex-agent-diff-header";
            gutter = "-";
            ariaLabel = t("agent.ariaRemovedHeader");
          } else if (line.startsWith("+++ ")) {
            cls += " nex-agent-diff-header";
            gutter = "+";
            ariaLabel = t("agent.ariaAddedHeader");
          } else if (line.startsWith("@@")) {
            cls += " nex-agent-diff-hunk";
            gutter = "@";
            ariaLabel = t("agent.ariaHunk");
          } else if (line.startsWith("+") && !line.startsWith("+++")) {
            cls += " nex-agent-diff-added";
            gutter = "+";
            content = line.slice(1);
            ariaLabel = t("agent.ariaAdded");
          } else if (line.startsWith("-") && !line.startsWith("---")) {
            cls += " nex-agent-diff-removed";
            gutter = "-";
            content = line.slice(1);
            ariaLabel = t("agent.ariaRemoved");
          } else if (line.startsWith(" ")) {
            cls += " nex-agent-diff-context";
            gutter = " ";
            content = line.slice(1);
          } else if (line.startsWith("...")) {
            cls += " nex-agent-diff-meta";
            gutter = " ";
          } else if (line === "") {
            // Empty line from trailing newline split: render as empty context
            cls += " nex-agent-diff-context";
            gutter = " ";
            content = "";
          }
          return (
            <div key={idx} className={cls}>
              <span className="nex-agent-diff-gutter" aria-hidden="true">
                {gutter}
              </span>
              {ariaLabel !== undefined && (
                <span className="nex-sr-only">{ariaLabel}: </span>
              )}
              <span className="nex-agent-diff-content">{content}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The one line, in the MAP row 8 grammar. Split out so a grouped
 *  repeat's disclosure row can render the SAME line with a count, without
 *  two copies of the grammar drifting apart. */
export function StepLine({
  step,
  live,
  locale,
}: {
  step: AgentStepView;
  /** The step's run is executing: a statusless row reads "running" rather
   *  than claiming nothing at all. */
  live: boolean;
  locale: Locale;
}) {
  const target = stepTarget(step);
  const verify = verifyWord(step.status, live, locale);
  const counts =
    step.tool_name === "write_file" || step.tool_name === "edit_file"
      ? diffCounts(step.observation)
      : null;
  // Three kinds, three subjects. A `model_turn` is the model's thinking
  // ("Thought"); an `approval` is a persisted decision about a named tool
  // ("Approval · execute_command"); a `tool_call` gets the verb grammar.
  // #230 P3: the old `kindLabel` covered all three, and folding it into the
  // action slot without the approval branch made every approval row read
  // "Thought" — a settled decision reported as the model musing.
  const isCall = step.kind === "tool_call";
  const isApproval = step.kind === "approval";
  const known = hasToolVerb(step);
  const action = (() => {
    if (isCall) return toolVerb(step, locale);
    if (isApproval) {
      return tr(locale, "agent.kindApproval", {
        tool: step.tool_name ?? "",
      }).trim();
    }
    return tr(locale, "agent.kindModelTurn");
  })();
  // A known tool spends the FILE slot on the path it acted on. An unknown
  // one has to spend it on its OWN NAME, because the verb alone ("Called")
  // names nothing — the reader must be able to see which tool ran. Its
  // arguments, including any path, are on the expanded row either way.
  // Approval steps also surface their target (e.g. command or path) directly
  // on the header line so the user never has to expand raw JSON to see what
  // was approved.
  const identity =
    !isCall && !isApproval
      ? null
      : isApproval
        ? target
        : known
          ? target
          : step.tool_name !== null
            ? { text: step.tool_name, title: tr(locale, "agent.toolArgs") }
            : null;
  // Only genuine file targets get the directory/name split. Commands,
  // queries and unknown-tool names render whole as the file-name slot so a
  // non-path value is never forced through a path split. `identity.text` is
  // the single source of truth for both parts.
  const isFilePath = step.tool_name !== null && FILE_TOOLS.has(step.tool_name);
  const { dir, name } =
    isFilePath && identity !== null
      ? splitPathTarget(identity.text)
      : { dir: "", name: "" };
  return (
    <>
      <span className="nex-agent-step-action">{action}</span>
      {identity !== null && (
        <span
          className="nex-agent-step-target nex-tag-mono"
          title={identity.title}
        >
          {isFilePath ? (
            <>
              <span className="nex-agent-step-target-dir">{dir}</span>
              <span className="nex-agent-step-target-name">{name}</span>
            </>
          ) : (
            <span className="nex-agent-step-target-name">{identity.text}</span>
          )}
        </span>
      )}
      {counts !== null && (
        <span
          className="nex-agent-step-change nex-tag-mono"
          title={tr(locale, "agent.diffCountsTitle", counts)}
        >
          {tr(locale, "agent.diffCounts", counts)}
        </span>
      )}
      {verify !== null && (
        <span className="nex-agent-step-verify">{verify}</span>
      )}
    </>
  );
}

export const StepSection = memo(function StepSection({
  step,
  defaultOpen,
  fade,
  live,
  runId,
  onExpandStep,
  onCollapseStep,
  checkpoint = null,
  onRevertCheckpoint,
  revertDisabled = false,
  reverting = false,
}: {
  step: AgentStepView;
  defaultOpen: boolean;
  /** Temporal-fade bucket class ("" = current row), applied by the parent
   * decision in `fadeClass` and read by CSS only. */
  fade: string;
  /** The owning run is executing (not parked, not terminal). Drives the
   *  statusless row's "running" word — never a colour, never motion. */
  live: boolean;
  runId: number;
  onExpandStep?: (runId: number, seq: number) => void;
  onCollapseStep?: (runId: number, seq: number) => void;
  checkpoint?: FileCheckpoint | null;
  onRevertCheckpoint?: (
    checkpoint: FileCheckpoint,
    origin: HTMLButtonElement
  ) => void;
  revertDisabled?: boolean;
  reverting?: boolean;
}) {
  const { locale, t } = useStrings();
  const [autoOpen, setAutoOpen] = useState(defaultOpen);
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? autoOpen;
  const [wasDefaultOpen, setWasDefaultOpen] = useState(defaultOpen);
  // Reset only on the falling edge. A manually closed command must not
  // reopen when it becomes current again.
  if (wasDefaultOpen !== defaultOpen) {
    setWasDefaultOpen(defaultOpen);
    if (!defaultOpen) setAutoOpen(false);
  }

  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [keepBody, setKeepBody] = useState(open);
  if (open && !keepBody) setKeepBody(true);
  useLayoutEffect(() => {
    if (open || !keepBody) return;
    // Retain the body just for its CSS exit, then remove it again so folded
    // steps don't accumulate large observation trees. Reduced motion and
    // older webviews without a transition take the immediate path.
    const animations = bodyRef.current?.getAnimations?.() ?? [];
    if (animations.length === 0) {
      setKeepBody(false);
      return;
    }
    let current = true;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(
      () => {
        if (current) setKeepBody(false);
      }
    );
    return () => {
      current = false;
    };
  }, [open, keepBody]);

  // NEX-PERF-003: `observation` is the bounded preview; the full text loads
  // explicitly into `observation_full` (dropped again on collapse), so the
  // render tree stays bounded no matter how long the run is.
  const expanded = step.observation_full !== null;
  const displayObservation = step.observation_full ?? step.observation ?? "";
  const isTerminal =
    step.kind === "tool_call" && step.tool_name === "execute_command";
  // Both file WRITERS produce a diff, not just `write_file`: an edit that
  // changed nothing still shows "No changes needed", which is the honest
  // read for a tool whose whole job is to change a file.
  const isDiff =
    step.kind === "tool_call" &&
    (step.tool_name === "write_file" || step.tool_name === "edit_file");
  const isQuestion =
    step.kind === "tool_call" && step.tool_name === "ask_user_question";
  const isSpawnSubagent =
    step.kind === "tool_call" && step.tool_name === "spawn_subagent";
  const hasSubagentSnapshot =
    (open || keepBody) &&
    step.kind === "tool_call" &&
    step.tool_name !== null &&
    SUBAGENT_TOOLS.has(step.tool_name) &&
    // Keep a positive classification from the preview: loading can fail or
    // return the persisted cap (an unfinished JSON value plus a marker).
    (isSubagentSnapshot(step.observation ?? "", step.observation_truncated) ||
      (expanded && isSubagentSnapshot(displayObservation, false)));
  // Stable identities (not inline arrows) so the memo above survives a
  // re-render driven by any other row's frame.
  const seq = step.seq;
  const handleExpand = useCallback(() => {
    onExpandStep?.(runId, seq);
  }, [onExpandStep, runId, seq]);
  const handleCollapse = useCallback(() => {
    onCollapseStep?.(runId, seq);
  }, [onCollapseStep, runId, seq]);

  const formattedDuration =
    step.duration_ms !== null && step.duration_ms !== undefined
      ? step.duration_ms >= 1000
        ? `${Math.round(step.duration_ms / 1000)}s`
        : `${step.duration_ms}ms`
      : null;

  return (
    <div
      className={fade ? `nex-agent-step ${fade}` : "nex-agent-step"}
      data-step-seq={step.seq}
    >
      <button
        type="button"
        className="nex-agent-step-header"
        aria-expanded={open}
        aria-controls={open || keepBody ? bodyId : undefined}
        onClick={() => setManualOpen(!open)}
      >
        <StepLine step={step} live={live} locale={locale} />
        {formattedDuration !== null && (
          <span className="nex-agent-step-duration">{formattedDuration}</span>
        )}
        <span className="nex-agent-step-chevron" aria-hidden="true">
          <ChevronRightIcon size={16} />
        </span>
      </button>
      {(open || keepBody) && (
        <div
          className="nex-agent-step-body nex-agent-details"
          id={bodyId}
          ref={bodyRef}
          hidden={!open}
          inert={!open}
        >
          {isTerminal ? (
            <TerminalView step={{ ...step, observation: displayObservation }} />
          ) : isDiff ? (
            <>
              {checkpoint && (
                <div className="nex-agent-step-diff-bar">
                  <div className="nex-agent-checkpoint-info">
                    <span className="nex-tag nex-agent-checkpoint-kind">
                      {checkpoint.pre_existed
                        ? t("agent.checkpointModified")
                        : t("agent.checkpointCreated")}
                    </span>
                    <code className="nex-agent-checkpoint-path">
                      {checkpoint.relative_path}
                    </code>
                  </div>
                  {checkpoint.reverted_at !== null ? (
                    <span className="nex-tag nex-agent-checkpoint-reverted">
                      {t("agent.checkpointReverted")}
                    </span>
                  ) : (
                    onRevertCheckpoint && (
                      <Button
                        variant="quiet"
                        size="sm"
                        disabled={revertDisabled || reverting}
                        onClick={(event) =>
                          onRevertCheckpoint(checkpoint, event.currentTarget)
                        }
                      >
                        {reverting
                          ? t("agent.checkpointReverting")
                          : t("agent.checkpointRevertFile")}
                      </Button>
                    )
                  )}
                </div>
              )}
              <DiffView observation={displayObservation} />
            </>
          ) : isQuestion ? (
            <QuestionStepView
              argsJson={step.arguments}
              observation={displayObservation}
              answerLabel={t("agent.questionAnswerLabel")}
            />
          ) : isSpawnSubagent || hasSubagentSnapshot ? (
            <SubagentStepView
              step={step}
              observation={displayObservation}
              showReadableObservation={!hasSubagentSnapshot}
            />
          ) : (
            (() => {
              const formattedArgs = formatStepArguments(step);
              return (
                <>
                  {formattedArgs.length > 0 && (
                    <dl
                      className="nex-agent-step-args-list nex-tag-mono"
                      aria-label={t("agent.toolArgs")}
                    >
                      {formattedArgs.map((entry) => (
                        <div key={entry.key} className="nex-agent-step-arg-row">
                          <dt className="nex-agent-step-arg-key">{entry.key}</dt>
                          <dd className="nex-agent-step-arg-val">
                            {entry.value}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {displayObservation && (
                    <StepObservation observation={displayObservation} />
                  )}
                  {step.kind === "model_turn" && !displayObservation && (
                    <span className="nex-agent-step-empty">
                      {t("agent.noContent")}
                    </span>
                  )}
                </>
              );
            })()
          )}
          {step.observation_error && !expanded && !step.observation_loading && (
            <div className="nex-agent-run-error" role="alert">
              {t("agent.fullLoadError")}
            </div>
          )}
          {/* Keep one control focused as its action changes after the read. */}
          {(step.observation_truncated ||
            step.observation_loading ||
            step.observation_error ||
            expanded) && (
            <Button
              variant="quiet"
              size="sm"
              aria-disabled={step.observation_loading || undefined}
              onClick={() => {
                if (step.observation_loading) return;
                if (expanded) handleCollapse();
                else handleExpand();
              }}
            >
              {expanded
                ? t("agent.showLess")
                : step.observation_loading
                  ? t("agent.loadingFull")
                  : step.observation_error
                    ? t("common.retry")
                    : t("agent.showFull", {
                        bytes: step.observation_len ?? 0,
                        unit:
                          locale === "ru"
                            ? ruPlural(step.observation_len ?? 0, [
                                "байт",
                                "байта",
                                "байтов",
                              ])
                            : (step.observation_len ?? 0) === 1
                              ? "byte"
                              : "bytes",
                      })}
            </Button>
          )}
        </div>
      )}
    </div>
  );
});

function StepObservation({ observation }: { observation: string }) {
  const { t } = useStrings();
  return (
    <pre
      className="nex-agent-step-observation"
      role="region"
      aria-label={t("agent.toolOutput")}
      tabIndex={0}
    >
      {observation}
    </pre>
  );
}

function isSubagentSnapshot(observation: string, truncated: boolean): boolean {
  const parsed = parseToolArgs(observation);
  if (parsed && Object.prototype.hasOwnProperty.call(parsed, "subagents"))
    return true;
  // list_subagents may serialize either top-level counter before its array
  // (serde can sort the keys). Match the known prefix, not nested keys or
  // prose that merely mentions subagents, when the JSON was cut mid-value.
  return (
    truncated &&
    /^\s*\{\s*(?:"(?:active_count|max_concurrency)"\s*:\s*\d+\s*,\s*)*"subagents"\s*:\s*\[/.test(observation)
  );
}

function SubagentStepView({
  step,
  observation,
  showReadableObservation,
}: {
  step: AgentStepView;
  observation: string;
  showReadableObservation: boolean;
}) {
  const { t } = useStrings();
  const [showRaw, setShowRaw] = useState(false);
  const formattedArgs = formatStepArguments(step);
  const trimmedObs = observation.trim();
  const looksLikeRawJson =
    trimmedObs.startsWith("{") || trimmedObs.startsWith("[");
  const hasRawPayload = formattedArgs.length > 0 || trimmedObs.length > 0;

  return (
    <div className="nex-agent-subagent-step">
      <div className="nex-agent-subagent-step-row">
        <span className="nex-agent-subagent-step-note">
          {t("agent.subagentToolOutput")}
        </span>
        {hasRawPayload && (
          <Button
            variant="quiet"
            size="sm"
            aria-expanded={showRaw}
            onClick={() => setShowRaw((prev) => !prev)}
          >
            {showRaw ? t("agent.hideRawOutput") : t("agent.showRawOutput")}
          </Button>
        )}
      </div>
      {showReadableObservation &&
        trimmedObs.length > 0 &&
        !looksLikeRawJson &&
        !showRaw && (
          <p className="nex-agent-question-step-status">{trimmedObs}</p>
        )}
      {showRaw && (
        <>
          {formattedArgs.length > 0 && (
            <dl
              className="nex-agent-step-args-list nex-tag-mono"
              aria-label={t("agent.toolArgs")}
            >
              {formattedArgs.map((entry) => (
                <div key={entry.key} className="nex-agent-step-arg-row">
                  <dt className="nex-agent-step-arg-key">{entry.key}</dt>
                  <dd className="nex-agent-step-arg-val">{entry.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {observation && (
            <StepObservation observation={observation} />
          )}
        </>
      )}
    </div>
  );
}

function QuestionStepView({
  argsJson,
  observation,
  answerLabel,
}: {
  argsJson: string | null;
  observation: string;
  answerLabel: string;
}) {
  const args = parseToolArgs(argsJson);
  const questionText =
    typeof args?.question === "string" ? args.question.trim() : "";

  let selectedOptions: string[] = [];
  let freeText: string | null = null;
  let parsedOk = false;
  const trimmedObs = observation.trim();
  if (trimmedObs.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmedObs) as {
        selected_options?: unknown;
        free_text?: unknown;
        answer?: unknown;
      };
      if (Array.isArray(parsed.selected_options)) {
        selectedOptions = parsed.selected_options.filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0
        );
      }
      if (
        typeof parsed.free_text === "string" &&
        parsed.free_text.trim().length > 0
      ) {
        freeText = parsed.free_text.trim();
      } else if (
        typeof parsed.answer === "string" &&
        parsed.answer.trim().length > 0
      ) {
        freeText = parsed.answer.trim();
      }
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }
  const looksLikeRawJson =
    trimmedObs.startsWith("{") || trimmedObs.startsWith("[");

  return (
    <div className="nex-agent-question-step">
      {questionText && (
        <p className="nex-agent-question-step-prompt">{questionText}</p>
      )}
      {parsedOk ? (
        (selectedOptions.length > 0 || freeText !== null) && (
          <div className="nex-agent-question-step-answer">
            <span className="nex-agent-question-step-label">{answerLabel}</span>
            {selectedOptions.length > 0 && (
              <div className="nex-agent-question-step-options">
                {selectedOptions.map((opt) => (
                  <span key={opt} className="nex-tag">
                    {opt}
                  </span>
                ))}
              </div>
            )}
            {freeText !== null && (
              <p className="nex-agent-question-step-free">{freeText}</p>
            )}
          </div>
        )
      ) : (
        trimmedObs.length > 0 &&
        !looksLikeRawJson && (
          <p className="nex-agent-question-step-status">{trimmedObs}</p>
        )
      )}
    </div>
  );
}

/** Re-exported for the folder index: `diffCounts` is part of the original
 * public surface of `AgentRunSteps.tsx` (consumed via the barrel). */
export { diffCounts } from "./labels";
