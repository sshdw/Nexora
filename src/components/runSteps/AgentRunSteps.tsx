//! The run row itself: the ONE line (status + steps + duration + real
//! results), the error block, the approval park with its countdown, the
//! Activity Spine, and the foldable timeline composing the step sections
//! (AC-208 split, per the review §3.1 plan — moved verbatim from
//! `AgentRunSteps.tsx`, which re-exports this module).

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  AgentRunView,
  AgentStepView,
  RevertOutcome,
} from "../../lib/useAgentRun";
import { formatIpcError, type FileCheckpoint } from "../../lib/tauri";
import { tp, tr } from "../../lib/strings";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import Toolbar from "../Toolbar";
import MessageMarkdown from "../MessageMarkdown";
import ThinkingBlock from "../ThinkingBlock";
import { CheckIcon, ChevronRightIcon, TaskIcon } from "../icons";
import {
  countedPhrase,
  diffCounts,
  fadeClass,
  formatRunDuration,
  isFailedStatus,
  isProtectedRow,
  NOUN_COMMANDS,
  runStateClass,
  statusLabel,
  stepTarget,
} from "./labels";
import { foldCounts, foldableRun, groupSteps, isGroup } from "./grouping";
import ApprovalPanel from "./ApprovalPanel";
import { DiffView, StepSection } from "./StepSection";
import { StepGroupSection } from "./StepGroupSection";
import SubagentCard from "./SubagentCard";

export interface AgentRunStepsProps {
  run: AgentRunView;
  /** Every callback carries its own `runId`: the parent owns the binding so
   * the props stay referentially stable across renders. An inline arrow per
   * row (one per run, rebuilt on every message frame) would defeat the memo
   * below and re-render every run in the thread each time any run advances. */
  onResolveApproval: (
    runId: number,
    callId: string,
    approved: boolean,
    scope?: "single" | "group"
  ) => void;
  onKillSubagent?: (runId: number, subagentId: string) => void;
  /** Optional handler to inspect a subagent in the Right Overview Panel (UI-PR 5). */
  onInspectSubagent?: (runId: number, subagentId: string) => void;
  /** Optional handler when clicking a workspace file chip in Markdown (UI-PR 5). */
  onOpenFile?: (path: string) => void;
  onContinue: (runId: number) => void;
  onPause?: (runId: number) => void;
  onResume?: (runId: number) => void;
  onExpandStep?: (runId: number, seq: number) => void;
  onCollapseStep?: (runId: number, seq: number) => void;
  /** AC-102/ADD-08 lazy steps: fired when this run's step list is (or
   *  becomes) visible with no steps loaded — the store dedupes and fetches
   *  the persisted list once. The parent owns the binding so the prop stays
   *  referentially stable across frames, like every callback above. */
  onLoadRunSteps?: (runId: number) => void;
  /** Lazy-load pre/post-mutation checkpoints when a run with file edits expands. */
  onLoadCheckpoints?: (runId: number) => void;
  /** Revert a single checkpoint (`force=true` overwrites external changes). */
  onRevertCheckpoint?: (
    runId: number,
    checkpointId: number,
    force?: boolean
  ) => Promise<RevertOutcome>;
  /** Revert every un-reverted checkpoint recorded in `turnIndex`. */
  onRevertTurn?: (
    runId: number,
    turnIndex: number,
    force?: boolean
  ) => Promise<RevertOutcome>;
  /** Provider capability flag (`false` -> honest unsupported note on Thinking). */
  supportsThinking?: boolean | null;
  /** Render the Final Result card inside the run block (default true). */
  showFinalResult?: boolean;
  /** Whether any agent run in this conversation is currently active. */
  hasActiveRun?: boolean;
  /** Render pending approval controls inline inside the run block (default true;
   *  ConversationView passes false and pins approvals above the Composer). */
  renderApprovalInline?: boolean;
}

type RevertTarget =
  | Readonly<{ kind: "file"; checkpointId: number; path: string }>
  | Readonly<{ kind: "turn"; turnIndex: number }>;

type RevertOperation = Readonly<{ id: number; target: RevertTarget }>;
type RevertRequest = Readonly<{
  phase: "checking" | "forcing";
  operation: RevertOperation;
}>;
type RevertDecision = Readonly<{
  phase: "conflict";
  operation: RevertOperation;
}>;
type RevertFlow =
  | RevertRequest
  | RevertDecision
  | { phase: "error"; message: string };

function revertTargetKey(target: RevertTarget) {
  return target.kind === "file"
    ? `file:${target.checkpointId}`
    : `turn:${target.turnIndex}`;
}

function AgentRunSteps({
  run,
  onResolveApproval,
  onKillSubagent,
  onInspectSubagent,
  onOpenFile,
  onContinue,
  onPause,
  onResume,
  onExpandStep,
  onCollapseStep,
  onLoadRunSteps,
  onLoadCheckpoints,
  onRevertCheckpoint,
  onRevertTurn,
  supportsThinking = null,
  showFinalResult = true,
  hasActiveRun = false,
  renderApprovalInline = true,
}: AgentRunStepsProps) {
  const { locale, t } = useStrings();
  const sorted = useMemo(
    () => [...run.steps].sort((a, b) => a.seq - b.seq),
    [run.steps]
  );
  const isInterrupted = run.interrupted === true || run.status === "interrupted";
  const effectiveStatus = isInterrupted ? "interrupted" : run.status;
  const isRunning = effectiveStatus === "running";
  const isPaused = effectiveStatus === "paused";
  const isActive = isRunning || isPaused;
  const streamingSteps = useMemo<AgentStepView[]>(() => {
    if (!isActive || !run.streaming_commands?.length) return [];
    const baseSeq = sorted.length > 0 ? sorted[sorted.length - 1].seq : 0;
    return run.streaming_commands.map((cmd, idx) => {
      const stderrPart = cmd.stderr
        ? `${cmd.stdout && !cmd.stdout.endsWith("\n") ? "\n" : ""}--- stderr ---\n${cmd.stderr}`
        : "";
      return {
        id: -(idx + 1),
        step_id: 0,
        run_id: run.run_id,
        seq: baseSeq + idx + 1,
        kind: "tool_call",
        tool_name: "execute_command",
        arguments: JSON.stringify({ command: cmd.command }),
        observation: `${cmd.stdout}${stderrPart}`,
        observation_len: null,
        observation_truncated: false,
        observation_full: null,
        observation_loading: false,
        observation_error: null,
        status: null,
        started_at: cmd.started_at,
        duration_ms: null,
        streaming: true,
        stream_call_id: cmd.call_id,
        command_truncated: cmd.truncated,
        command_killed: cmd.killed,
      };
    });
  }, [isActive, run.run_id, run.streaming_commands, sorted]);
  const timelineSteps = useMemo(
    () => (streamingSteps.length > 0 ? [...sorted, ...streamingSteps] : sorted),
    [sorted, streamingSteps]
  );
  const pending = isInterrupted ? null : run.pending_approval;
  const thinkingText = run.streaming_thinking || run.thinking || null;
  const displayTimelineSteps = useMemo(() => {
    const finalTrim = run.final_content?.trim() ?? "";
    const thinkingTrim = thinkingText?.trim() ?? "";
    return timelineSteps.filter((step) => {
      if (step.kind !== "model_turn") return true;
      const obs = step.observation?.trim() ?? "";
      if (finalTrim && obs === finalTrim) return false;
      if (thinkingTrim && obs === thinkingTrim) return false;
      if (!obs && (finalTrim || thinkingTrim)) return false;
      return true;
    });
  }, [run.final_content, thinkingText, timelineSteps]);

  // ---- #153: spine, fade, fold -------------------------------------------
  // A parked run keeps the persisted `running` status, so `status` alone
  // cannot tell "working" from "waiting for you" — the pending approval can,
  // and a run that is waiting for a human must not look like it is burning
  // cycles. The spine therefore pulses only for `running` with no approval
  // outstanding; every other frame keeps the identical rail, connectors and
  // status read with no motion at all.
  const parked = pending !== null;
  const spineLive = isRunning && !parked;
  const foldable = foldableRun(run, sorted);
  // One latch instead of a remount on the fold boundary: the rows stay
  // mounted either way, so a row's own open/closed state survives the round
  // trip and expanding restores the original objects in the original order.
  // `null` follows the data (a finished long run starts folded); a click
  // writes an explicit override that survives every step frame.
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const collapsed = manualExpanded === null ? foldable : !manualExpanded;
  // Stable per run, so the line's `aria-controls` survives every step frame
  // and stays unique when a thread renders several runs at once.
  const timelineId = `nex-agent-timeline-${run.run_id}`;
  const [recoveryRows, setRecoveryRows] = useState<ReadonlySet<number>>(
    () => new Set()
  );
  const expandRecoveryOutput = useCallback(
    (runId: number, seq: number) => {
      // The store clears observation_error as soon as retry starts. Keep this
      // control and result visible until the reader opens the full timeline.
      setRecoveryRows((prev) => (prev.has(seq) ? prev : new Set([...prev, seq])));
      onExpandStep?.(runId, seq);
    },
    [onExpandStep]
  );
  const handleLineToggle = useCallback(() => {
    // The full timeline becomes the way to inspect recovered output again.
    setRecoveryRows((prev) => (prev.size > 0 ? new Set() : prev));
    setManualExpanded((value) => {
      const currentCollapsed = value === null ? foldable : !value;
      return currentCollapsed;
    });
  }, [foldable]);
  // AC-102/ADD-08 lazy steps: a run whose step list is visible but not
  // loaded (rehydrated unloaded — live runs arrive with theirs) asks the
  // store once per visibility change; the store dedupes (loaded / in-flight
  // guards), so a StrictMode double-effect is harmless and a failed fetch
  // retries on the next collapse/expand cycle.
  const sortedCount = sorted.length;
  useEffect(() => {
    if (!collapsed && sortedCount === 0) onLoadRunSteps?.(run.run_id);
  }, [collapsed, sortedCount, onLoadRunSteps, run.run_id]);
  const hasMutatingSteps = useMemo(
    () =>
      sorted.some(
        (step) =>
          step.tool_name === "write_file" || step.tool_name === "edit_file"
      ),
    [sorted]
  );
  useEffect(() => {
    if (!collapsed && hasMutatingSteps && run.checkpoints_loaded !== true) {
      onLoadCheckpoints?.(run.run_id);
    }
  }, [
    collapsed,
    hasMutatingSteps,
    run.checkpoints_loaded,
    onLoadCheckpoints,
    run.run_id,
  ]);
  const runDisclosure = useRef<HTMLButtonElement>(null);
  const revertOrigin = useRef<HTMLElement | null>(null);
  const conflictRegion = useRef<HTMLDivElement>(null);
  const errorRegion = useRef<HTMLDivElement>(null);
  const checkpointTurns = useMemo(() => {
    const list = run.checkpoints ?? [];
    if (list.length === 0) return [];
    const byTurn = new Map<number, FileCheckpoint[]>();
    for (const cp of list) {
      const bucket = byTurn.get(cp.turn_index);
      if (bucket) bucket.push(cp);
      else byTurn.set(cp.turn_index, [cp]);
    }
    return [...byTurn.entries()]
      .sort(([a], [b]) => a - b)
      .map(([turnIndex, items]) => ({ turnIndex, items }));
  }, [run.checkpoints]);
  const [revertFlow, setRevertFlow] = useState<RevertFlow | null>(null);
  const revertFlowRef = useRef<RevertFlow | null>(null);
  const nextRevertId = useRef(0);
  const publishRevertFlow = useCallback((flow: RevertFlow | null) => {
    // Claim or release synchronously; two events can precede a React commit.
    revertFlowRef.current = flow;
    setRevertFlow(flow);
  }, []);
  useLayoutEffect(
    () => () => {
      revertFlowRef.current = null;
    },
    []
  );

  const revertLocked = revertFlow !== null && revertFlow.phase !== "error";
  const decision = revertFlow?.phase === "conflict" ? revertFlow : null;
  const conflict =
    decision ?? (revertFlow?.phase === "forcing" ? revertFlow : null);
  const revertingKey =
    revertFlow?.phase === "checking" || revertFlow?.phase === "forcing"
      ? revertTargetKey(revertFlow.operation.target)
      : null;
  const revertError = revertFlow?.phase === "error" ? revertFlow.message : null;
  useLayoutEffect(() => {
    const origin = revertOrigin.current;
    if (!origin || revertingKey !== null) return;
    const active = document.activeElement;
    // Don't steal focus from something the user selected during the request.
    if (
      active !== origin &&
      active !== document.body &&
      !conflictRegion.current?.contains(active)
    ) {
      revertOrigin.current = null;
      return;
    }
    if (conflict) {
      conflictRegion.current
        ?.querySelector<HTMLButtonElement>("[data-revert-cancel]")
        ?.focus();
    } else if (revertError) {
      errorRegion.current?.focus();
    } else {
      const available =
        origin.isConnected &&
        !origin.closest("[hidden], [inert]") &&
        !origin.matches(":disabled");
      (available ? origin : runDisclosure.current)?.focus();
      revertOrigin.current = null;
    }
  }, [conflict, revertError, revertingKey]);

  const [expandedDiffIds, setExpandedDiffIds] = useState<Set<number>>(
    () => new Set()
  );

  const toggleCheckpointDiff = useCallback((checkpointId: number) => {
    setExpandedDiffIds((prev) => {
      const next = new Set(prev);
      if (next.has(checkpointId)) next.delete(checkpointId);
      else next.add(checkpointId);
      return next;
    });
  }, []);

  const checkpointForStep = useCallback(
    (step: AgentStepView): FileCheckpoint | null => {
      const list = run.checkpoints ?? [];
      if (
        list.length === 0 ||
        (step.tool_name !== "write_file" && step.tool_name !== "edit_file")
      ) {
        return null;
      }
      const byStepId = list.find(
        (cp) =>
          cp.step_id !== null &&
          (cp.step_id === step.step_id || cp.step_id === step.id)
      );
      if (byStepId) return byStepId;
      const targetPath = stepTarget(step)?.text;
      if (!targetPath) return null;
      return (
        list.find(
          (cp) =>
            cp.tool_name === step.tool_name && cp.relative_path === targetPath
        ) ?? null
      );
    },
    [run.checkpoints]
  );

  const stepForCheckpoint = useCallback(
    (cp: FileCheckpoint): AgentStepView | null => {
      if (cp.step_id !== null) {
        const direct = sorted.find(
          (step) => step.step_id === cp.step_id || step.id === cp.step_id
        );
        if (direct) return direct;
      }
      return (
        [...sorted]
          .reverse()
          .find(
            (step) =>
              step.tool_name === cp.tool_name &&
              stepTarget(step)?.text === cp.relative_path
          ) ?? null
      );
    },
    [sorted]
  );

  const planText =
    run.plan_content && run.plan_content.trim().length > 0
      ? run.plan_content
      : run.is_plan && run.final_content && run.final_content.trim().length > 0
        ? run.final_content
        : null;
  const finalResultText =
    !run.is_plan && run.final_content && run.final_content.trim().length > 0
      ? run.final_content
      : null;

  const executeRevert = useCallback(
    async (request: RevertRequest) => {
      const { target } = request.operation;
      const force = request.phase === "forcing";
      let outcome: RevertOutcome;
      try {
        outcome =
          target.kind === "file"
            ? await onRevertCheckpoint!(run.run_id, target.checkpointId, force)
            : await onRevertTurn!(run.run_id, target.turnIndex, force);
      } catch (cause) {
        outcome = { status: "error", message: formatIpcError(cause) };
      }
      // Only the exact outstanding request in this mounted run can settle.
      if (revertFlowRef.current !== request) return;
      if (outcome.status === "reverted") {
        publishRevertFlow(null);
      } else if (outcome.status === "conflict" && !force) {
        publishRevertFlow({ phase: "conflict", operation: request.operation });
      } else {
        // Force is a single explicit decision; its failure needs a fresh check.
        publishRevertFlow({ phase: "error", message: outcome.message });
      }
    },
    [onRevertCheckpoint, onRevertTurn, publishRevertFlow, run.run_id]
  );

  const beginRevert = useCallback(
    (target: RevertTarget, origin: HTMLButtonElement) => {
      const current = revertFlowRef.current;
      if (current !== null && current.phase !== "error") return;
      if (target.kind === "file" ? !onRevertCheckpoint : !onRevertTurn) return;
      revertOrigin.current = origin;
      const request: RevertRequest = {
        phase: "checking",
        operation: { id: ++nextRevertId.current, target },
      };
      publishRevertFlow(request);
      void executeRevert(request);
    },
    [executeRevert, onRevertCheckpoint, onRevertTurn, publishRevertFlow]
  );

  const decideRevert = (offered: RevertDecision, force: boolean) => {
    if (revertFlowRef.current !== offered) return;
    const kind = offered.operation.target.kind;
    if (!force || (kind === "file" ? !onRevertCheckpoint : !onRevertTurn)) {
      publishRevertFlow(null);
      return;
    }
    const request: RevertRequest = {
      phase: "forcing",
      operation: offered.operation,
    };
    publishRevertFlow(request);
    void executeRevert(request);
  };
  const handleStepRevert = useCallback(
    (checkpoint: FileCheckpoint, origin: HTMLButtonElement) => {
      beginRevert(
        {
          kind: "file",
          checkpointId: checkpoint.id,
          path: checkpoint.relative_path,
        },
        origin
      );
    },
    [beginRevert]
  );
  // Stable per group: the identity is the head step's seq — unique within the
  // run (only one group starts at a given seq) and invariant across the
  // per-frame re-sort/re-group. Derived from seq, not from a sanitised text
  // blob: two non-consecutive groups with the same tool+target share that
  // text, and a non-latin target can sanitise to "" and collide even harder.
  const groupId = (id: string): string => `${timelineId}-${id}`;

  // ---- THE ONE LINE (D6, carrying #230 P3's real results) --------------
  // The run is no longer a card with a header: it is ONE compact line in the
  // thread. The line says what the run is doing and how many steps it has —
  // "Working… · 3 steps" while live, "Done in 7 steps · 12s" when finished.
  // The real results (files actually written, commands actually run, tool
  // calls actually made) are still counted from this run's own steps and
  // shown once, in the expanded detail row. "No changes needed" is only ever
  // said for a run that genuinely finished: an errored or cancelled run never
  // gets to claim it did nothing wrong.
  const counts = foldCounts(sorted);
  const ranCalls = counts.calls;
  // Distinct files actually written/edited: dedupe on the target path each
  // step reports. A step whose target can't be resolved is excluded — we
  // never invent a file, and two steps touching the same path count once.
  const changedFiles = new Set<string>();
  for (const step of sorted) {
    if (step.kind !== "tool_call") continue;
    if (step.tool_name !== "write_file" && step.tool_name !== "edit_file")
      continue;
    if (isFailedStatus(step)) continue;
    const target = stepTarget(step);
    if (target === null) continue;
    changedFiles.add(target.text);
  }
  const filesChanged = changedFiles.size;
  const finishedClean = run.status === "completed";
  const summaryParts: string[] = [];
  if (filesChanged > 0)
    summaryParts.push(tp(locale, "changedFiles", filesChanged));
  if (counts.commands > 0) {
    summaryParts.push(
      countedPhrase(
        locale,
        "agent.summaryCommands",
        counts.commands,
        NOUN_COMMANDS
      )
    );
  }
  if (summaryParts.length === 0) {
    if (ranCalls > 0) {
      summaryParts.push(
        finishedClean
          ? tr(locale, "agent.summaryNoChanges")
          : tp(locale, "toolCalls", ranCalls)
      );
    }
  } else if (ranCalls > 0) {
    summaryParts.push(tp(locale, "toolCalls", ranCalls));
  }
  const summaryText = summaryParts.join(" · ");
  // AC-102/ADD-08: while the persisted step list is still unloaded, every
  // count on the line reads the run's persisted `total_steps` column — never
  // the (still empty) in-memory list — so a completed 12-step run cannot
  // flash "Done in 0 steps" in the moment before its lazy fetch resolves.
  // Any step on screen (loaded list or live frames) switches the counts back
  // to the real rows, which is how live runs keep their per-frame tallies.
  const unloaded = !run.steps_loaded && sorted.length === 0;
  const lineStepCount = unloaded ? (run.total_steps ?? 0) : sorted.length;
  // Cancelled runs say what a cancel means, because a cancelled run that
  // had already written files must not read as "done". While the step list
  // is unloaded the persisted count stands in for the tool tally, so an
  // unloaded cancelled run with recorded steps never claims "nothing ran".
  const cancelledNote =
    run.status === "cancelled" &&
    (unloaded ? lineStepCount === 0 : ranCalls === 0);

  // The line's own sentence. `tp(locale, "steps", n)` carries the declensed
  // noun; the duration is appended only when `finished_at` is real.
  const stepPhrase = tp(locale, "steps", lineStepCount);
  const durationText = formatRunDuration(
    run.started_at,
    run.finished_at,
    locale
  );
  let lineText: string;
  if (isInterrupted) {
    lineText = statusLabel("interrupted", locale);
    if (lineStepCount > 0) lineText += ` · ${stepPhrase}`;
  } else if (parked) {
    lineText = t(
      pending.name === "ask_user_question" ? "agent.questionTitle" : "agent.approvalTitle"
    );
  } else if (isRunning && lineStepCount === 0) {
    lineText = tr(locale, "agent.runStarting");
  } else if (isRunning) {
    const latestStep = sorted[sorted.length - 1];
    lineText = tr(
      locale,
      !thinkingText && latestStep?.kind === "model_turn"
        ? "agent.thinking"
        : "agent.working"
    );
  } else if (run.status === "completed") {
    lineText = tr(locale, "agent.doneIn", { steps: stepPhrase });
  } else if (lineStepCount === 0) {
    lineText = statusLabel(run.status, locale);
  } else {
    lineText = `${statusLabel(run.status, locale)} · ${stepPhrase}`;
  }
  const elapsedLead = durationText !== null && effectiveStatus === "completed"
    ? t("inspector.subagentsWorkedFor", { duration: durationText })
    : null;
  if (durationText !== null && elapsedLead === null) lineText += ` · ${durationText}`;
  if (cancelledNote)
    lineText = `${lineText} · ${tr(locale, "agent.cancelledNote")}`;

  const summaryLabel = elapsedLead === null ? lineText : (
    <>
      {elapsedLead}
      <span className="nex-agent-run-outcome">{` · ${lineText}`}</span>
    </>
  );

  const hasDetails =
    displayTimelineSteps.length > 0 ||
    Boolean(thinkingText) ||
    (unloaded && !isActive && (run.total_steps ?? 0) > 0);
  // A single row the reader has touched must not remount inside a repeat
  // group when another call arrives. Uninspected neighbors still coalesce.
  const [inspected, setInspected] = useState<ReadonlySet<number>>(
    () => new Set()
  );
  const preserveSingle = (seq: number) =>
    setInspected((prev) => prev.has(seq) ? prev : new Set([...prev, seq]));

  // ---- THE ERROR BLOCK (SYSTEM §8) --------------------------------------
  // "Errors answer: what happened / what survived / next action."
  //
  // The run's error used to be a bare string inside the header toolbar, in
  // a `white-space: nowrap` span — which meant a long provider error was
  // CLIPPED at the toolbar's width, and nothing said what survived or what
  // to do next. The error now lives in its own block, always visible, never
  // folded away, answering all three questions in words.
  // A GENUINE failure, not every stop. `budget_exhausted` is excluded on
  // purpose: it is a pause with its own affordance (the Continue button in
  // this very header) and a summary line that already says what ran, so a
  // three-line failure block on top of it would be the loudest thing in
  // the run for a state that is waiting on a decision the user is being
  // offered. `error` and `spend_limit_exceeded` stopped on their own and
  // get the block.
  const isErrorRun =
    !isInterrupted &&
    (effectiveStatus === "error" || effectiveStatus === "spend_limit_exceeded");
  const survived =
    ranCalls > 0 || sorted.length > 0
      ? [
          ...(filesChanged > 0
            ? [tp(locale, "changedFiles", filesChanged)]
            : []),
          ...(ranCalls > 0 ? [tp(locale, "toolCalls", ranCalls)] : []),
        ].join(" · ")
      : tr(locale, "agent.errorSurvivedNone");
  const nextAction =
    effectiveStatus === "spend_limit_exceeded"
      ? t("agent.errorNextSpend")
      : t("agent.errorNextGeneric");

  return (
    <section
      className={
        "nex-agent-run " +
        runStateClass(effectiveStatus) +
        (parked ? " nex-agent-run-parked" : "")
      }
      aria-label={t("agent.runAria", { id: run.run_id })}
    >
      <div className="nex-agent-run-line">
        {/* THE ONE line. Status + step count + real duration, once. A parked
            run keeps the persisted `running` status but is waiting on a
            human, not burning cycles. The line is the disclosure: pressing
            it opens the step list in place, with no card around it. An
            unloaded foldable run (AC-102/ADD-08) has no rows to show yet but
            MUST still render as the disclosure — a static line here would
            leave a folded run with no way to expand, so its steps could
            never lazy-load. */}
        {!hasDetails ? (
          <span className="nex-agent-run-disclosure is-static" role="status">
            <span
              className={
                "nex-agent-run-status" + (spineLive ? " is-live" : "")
              }
            >
              {summaryLabel}
            </span>
          </span>
        ) : (
          <button
            type="button"
            className="nex-agent-run-disclosure"
            ref={runDisclosure}
            aria-expanded={!collapsed}
            aria-controls={timelineId}
            onClick={handleLineToggle}
          >
            <span
              className={
                "nex-agent-run-status" + (spineLive ? " is-live" : "")
              }
              role="status"
            >
              {summaryLabel}
            </span>
            <span className="nex-agent-disclosure-chevron" aria-hidden="true">
              <ChevronRightIcon size={16} />
            </span>
          </button>
        )}
        {((isRunning && onPause) ||
          (isPaused && onResume) ||
          run.status === "budget_exhausted" ||
          isInterrupted) && (
          <Toolbar
            label={t("agent.controlsAria", { id: run.run_id })}
            className="nex-agent-run-actions"
          >
            {isRunning && onPause && (
              <Button
                variant="quiet"
                size="sm"
                onClick={() => onPause(run.run_id)}
              >
                {t("agent.pause")}
              </Button>
            )}
            {isPaused && onResume && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onResume(run.run_id)}
              >
                {t("agent.resume")}
              </Button>
            )}
            {(run.status === "budget_exhausted" || isInterrupted) && (
              <Button
                variant="secondary"
                size="sm"
                disabled={isInterrupted && hasActiveRun}
                title={isInterrupted ? t("agent.continueHint") : undefined}
                onClick={() => onContinue(run.run_id)}
              >
                {t("agent.continue")}
              </Button>
            )}
          </Toolbar>
        )}
      </div>

      {/* The error block: what happened / what survived / next action, in
          that order, in words. Outside the timeline, so it is never
          collapsed by the run fold nor dimmed by the temporal fade
          (SYSTEM §8: errors persist, findable, never faded). */}
      {isInterrupted && (
        <p className="nex-agent-run-summary">{t("agent.interruptedHistory")}</p>
      )}
      {run.compaction_status === "compacting" && (
        <p className="nex-agent-run-summary" role="status">
          {t("agent.compacting")}
        </p>
      )}
      {run.compaction_status === "compacted" && run.last_compaction && (
        <p className="nex-agent-run-summary" role="status">
          {t("agent.compacted", {
            summarized: run.last_compaction.summarized,
            retained: run.last_compaction.retained,
          })}
        </p>
      )}
      {run.compaction_status === "failed" && (
        <p className="nex-agent-run-summary" role="status">
          {t("agent.compactionFailed")}
        </p>
      )}
      {isErrorRun && (
        <div className="nex-agent-failure" role="alert">
          <p className="nex-agent-failure-line">
            <span className="nex-agent-failure-key">
              {t("agent.errorWhat")}
            </span>
            <span className="nex-agent-failure-value">
              {run.error ?? t("agent.errorWhatUnknown")}
            </span>
          </p>
          <p className="nex-agent-failure-line">
            <span className="nex-agent-failure-key">
              {t("agent.errorSurvived")}
            </span>
            <span className="nex-agent-failure-value">{survived}</span>
          </p>
          <p className="nex-agent-failure-line">
            <span className="nex-agent-failure-key">
              {t("agent.errorNext")}
            </span>
            <span className="nex-agent-failure-value">{nextAction}</span>
          </p>
        </div>
      )}

      {renderApprovalInline && !isInterrupted && (
        <ApprovalPanel run={run} onResolveApproval={onResolveApproval} />
      )}

      {sorted.length === 0 &&
        !isActive &&
        run.steps_loaded &&
        !run.error &&
        !planText &&
        !finalResultText &&
        !thinkingText && (
          <p className="nex-agent-empty-state">{t("agent.emptyRunState")}</p>
        )}

      {/* Recovery stays usable without opening unrelated work. Only explicit
          disclosure renders the protected step's bounded output. */}
      {collapsed &&
        displayTimelineSteps
          .filter((step) => isProtectedRow(step) || recoveryRows.has(step.seq))
          .map((step) => {
            const cp = checkpointForStep(step);
            return (
              <StepSection
                key={step.seq}
                step={step}
                runId={run.run_id}
                defaultOpen={false}
                fade=""
                live={false}
                onExpandStep={onExpandStep ? expandRecoveryOutput : undefined}
                onCollapseStep={onCollapseStep}
                checkpoint={cp}
                onRevertCheckpoint={onRevertCheckpoint ? handleStepRevert : undefined}
                revertDisabled={revertLocked}
                reverting={cp !== null && revertingKey === `file:${cp.id}`}
              />
            );
          })}

      {/* Revert feedback belongs to the run, even when its timeline is inert. */}
      {revertError && (
        <div
          className="nex-agent-checkpoint-error"
          role="alert"
          tabIndex={-1}
          ref={errorRegion}
        >
          {revertError}
        </div>
      )}
      {conflict && (
        <div
          key={conflict.operation.id}
          className="nex-agent-checkpoint-conflict"
          role="alertdialog"
          ref={conflictRegion}
          aria-describedby={`${timelineId}-conflict-target ${timelineId}-conflict`}
          aria-label={t("agent.checkpointConflictTitle")}
        >
          <div className="nex-agent-checkpoint-conflict-title">
            {t("agent.checkpointConflictTitle")}
          </div>
          <div
            id={`${timelineId}-conflict-target`}
            className="nex-agent-checkpoint-conflict-target"
          >
            {conflict.operation.target.kind === "file" ? (
              <code dir="auto">{conflict.operation.target.path}</code>
            ) : (
              t("agent.checkpointTurnLabel", {
                turn: conflict.operation.target.turnIndex + 1,
              })
            )}
          </div>
          <p
            id={`${timelineId}-conflict`}
            className="nex-agent-checkpoint-conflict-body"
          >
            {t("agent.checkpointConflictBody")}
          </p>
          <div className="nex-agent-checkpoint-conflict-actions">
            <Button
              variant="primary"
              size="sm"
              disabled={!decision}
              onClick={() => decision && decideRevert(decision, true)}
            >
              {t("agent.checkpointForceRevert")}
            </Button>
            <Button
              variant="quiet"
              size="sm"
              disabled={!decision}
              data-revert-cancel=""
              onClick={() => decision && decideRevert(decision, false)}
            >
              {t("agent.checkpointCancelRevert")}
            </Button>
          </div>
        </div>
      )}

      {hasDetails && (
        <>
          {/* Keep rows mounted so their own disclosures survive a fold.
              `inert` removes the folded timeline from interaction and the
              a11y tree immediately, even during its exit transition. */}
          <div
            className="nex-agent-timeline nex-agent-details"
            id={timelineId}
            hidden={collapsed}
            inert={collapsed}
          >
            {thinkingText && (
              <ThinkingBlock
                thinking={thinkingText}
                streaming={spineLive && Boolean(run.streaming_thinking)}
                supportsThinking={supportsThinking}
              />
            )}

            {!collapsed && displayTimelineSteps.length > 0 && summaryText && (
              <div className="nex-agent-run-detail">
                <span className="nex-agent-run-summary">{summaryText}</span>
              </div>
            )}

            {unloaded && !isActive && (
              <div className="nex-agent-run-detail">
                {t("agent.waitingSteps")}
                {onLoadRunSteps && (
                  <Button
                    size="sm"
                    variant="quiet"
                    onClick={() => onLoadRunSteps(run.run_id)}
                  >
                    {t("common.retry")}
                  </Button>
                )}
              </div>
            )}
            <div className="nex-agent-steps">
              {groupSteps(displayTimelineSteps, inspected).map((item, idx, all) => {
                const isLast = idx === all.length - 1;
                const protectedRow = isGroup(item)
                  ? item.steps.some(isProtectedRow)
                  : isProtectedRow(item);
                const failed = isGroup(item)
                  ? item.steps.some(isFailedStatus)
                  : isFailedStatus(item);
                const slotClass =
                  "nex-agent-step-slot" +
                  (isLast && isActive && !protectedRow
                    ? " nex-agent-step-slot-current"
                    : "") +
                  // The same predicate the fold gate and the fade ladder read:
                  // a denied or cancelled call keeps the failure tone too.
                  (failed ? " nex-agent-step-slot-failed" : "");
                const fade =
                  isLast || protectedRow ? "" : fadeClass(all.length - 1 - idx);
                // Commands have a bounded terminal view and are the only
                // current output we open automatically. Other outputs can
                // take over the thread, including raw model narration.
                const single = isGroup(item)
                  ? item.steps.length === 1 ? item.steps[0] : undefined
                  : item;
                const autoOpen =
                  isLast &&
                  isActive &&
                  single?.kind === "tool_call" &&
                  single.tool_name === "execute_command";
                if (!isGroup(item)) {
                  const cp = checkpointForStep(item);
                  return (
                    <div
                      key={
                        item.stream_call_id
                          ? `${run.run_id}-stream-${item.stream_call_id}`
                          : `${run.run_id}-${item.seq}`
                      }
                      className={slotClass}
                    >
                      <StepSection
                        step={item}
                        defaultOpen={autoOpen}
                        fade={fade}
                        live={spineLive}
                        runId={run.run_id}
                        onExpandStep={onExpandStep}
                        onCollapseStep={onCollapseStep}
                        checkpoint={cp}
                        onRevertCheckpoint={
                          onRevertCheckpoint ? handleStepRevert : undefined
                        }
                        revertDisabled={revertLocked}
                        reverting={
                          cp !== null && revertingKey === `file:${cp.id}`
                        }
                      />
                    </div>
                  );
                }
                // A group of one is not a group — it renders as the plain
                // row, so the extra disclosure never wraps a single item.
                if (item.steps.length === 1) {
                  const singleStep = item.steps[0];
                  const cp = checkpointForStep(singleStep);
                  return (
                    <div
                      key={`${run.run_id}-${singleStep.seq}`}
                      onFocus={() => preserveSingle(singleStep.seq)}
                      onClick={() => preserveSingle(singleStep.seq)}
                      className={slotClass}
                    >
                      <StepSection
                        step={singleStep}
                        defaultOpen={autoOpen}
                        fade={fade}
                        live={spineLive}
                        runId={run.run_id}
                        onExpandStep={onExpandStep}
                        onCollapseStep={onCollapseStep}
                        checkpoint={cp}
                        onRevertCheckpoint={
                          onRevertCheckpoint ? handleStepRevert : undefined
                        }
                        revertDisabled={revertLocked}
                        reverting={
                          cp !== null && revertingKey === `file:${cp.id}`
                        }
                      />
                    </div>
                  );
                }
                return (
                  <div key={`${run.run_id}-${item.id}`} className={slotClass}>
                    <StepGroupSection
                      group={item}
                      fade={fade}
                      live={spineLive}
                      runId={run.run_id}
                      timelineId={groupId(item.id)}
                      onExpandStep={onExpandStep}
                      onCollapseStep={onCollapseStep}
                      checkpointForStep={checkpointForStep}
                      onRevertCheckpoint={
                        onRevertCheckpoint ? handleStepRevert : undefined
                      }
                      revertDisabled={revertLocked}
                      revertingKey={revertingKey}
                    />
                  </div>
                );
              })}
            </div>
            {!collapsed &&
              hasMutatingSteps &&
              run.checkpoints_loaded === true &&
              checkpointTurns.length === 0 && (
                <p className="nex-agent-checkpoints-empty">
                  {t("agent.noFileChanges")}
                </p>
              )}
            {checkpointTurns.length > 0 && (
              <div className="nex-agent-checkpoints">
                <div className="nex-agent-checkpoints-head">
                  {tr(locale, "agent.checkpointsTitle", {
                    n: (run.checkpoints ?? []).length,
                  })}
                </div>
                <div className="nex-agent-checkpoint-turns">
                  {checkpointTurns.map(({ turnIndex, items }) => {
                    const hasUnreverted = items.some(
                      (cp) => cp.reverted_at === null
                    );
                    const turnKey = `turn:${turnIndex}`;
                    return (
                      <div
                        key={turnIndex}
                        className="nex-agent-checkpoint-turn"
                      >
                        <div className="nex-agent-checkpoint-turn-head">
                          <span className="nex-agent-checkpoint-turn-label">
                            {tr(locale, "agent.checkpointTurnLabel", {
                              turn: turnIndex + 1,
                            })}
                          </span>
                          {hasUnreverted && onRevertTurn && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={revertLocked}
                              onClick={(event) =>
                                beginRevert(
                                  { kind: "turn", turnIndex },
                                  event.currentTarget
                                )
                              }
                            >
                              {revertingKey === turnKey
                                ? t("agent.checkpointReverting")
                                : t("agent.checkpointRevertTurn")}
                            </Button>
                          )}
                        </div>
                        <div className="nex-agent-checkpoint-list">
                          {items.map((cp) => {
                            const fileKey = `file:${cp.id}`;
                            const reverted = cp.reverted_at !== null;
                            const linkedStep = stepForCheckpoint(cp);
                            const diffObservation = linkedStep
                              ? (linkedStep.observation_full ??
                                linkedStep.observation)
                              : null;
                            const counts = diffCounts(diffObservation);
                            const diffOpen = expandedDiffIds.has(cp.id);
                            const diffRegionId = `${timelineId}-cp-diff-${cp.id}`;
                            return (
                              <div
                                key={cp.id}
                                className="nex-agent-checkpoint-item"
                              >
                                <div className="nex-agent-checkpoint-row">
                                  <div className="nex-agent-checkpoint-info">
                                    <span className="nex-tag nex-agent-checkpoint-kind">
                                      {cp.pre_existed
                                        ? t("agent.checkpointModified")
                                        : t("agent.checkpointCreated")}
                                    </span>
                                    <code className="nex-agent-checkpoint-path">
                                      {cp.relative_path}
                                    </code>
                                    {counts !== null && (
                                      <span
                                        className="nex-agent-step-change nex-tag-mono"
                                        title={tr(
                                          locale,
                                          "agent.diffCountsTitle",
                                          counts
                                        )}
                                      >
                                        {tr(locale, "agent.diffCounts", counts)}
                                      </span>
                                    )}
                                  </div>
                                  <div className="nex-agent-checkpoint-actions">
                                    <Button
                                      variant="quiet"
                                      size="sm"
                                      aria-expanded={diffOpen}
                                      aria-controls={diffRegionId}
                                      onClick={() => toggleCheckpointDiff(cp.id)}
                                    >
                                      {diffOpen
                                        ? t("agent.checkpointHideDiff")
                                        : t("agent.checkpointShowDiff")}
                                    </Button>
                                    {reverted ? (
                                      <span className="nex-tag nex-agent-checkpoint-reverted">
                                        {t("agent.checkpointReverted")}
                                      </span>
                                    ) : (
                                      onRevertCheckpoint && (
                                        <Button
                                          variant="quiet"
                                          size="sm"
                                          disabled={revertLocked}
                                          onClick={(event) =>
                                            handleStepRevert(cp, event.currentTarget)
                                          }
                                        >
                                          {revertingKey === fileKey
                                            ? t("agent.checkpointReverting")
                                            : t("agent.checkpointRevertFile")}
                                        </Button>
                                      )
                                    )}
                                  </div>
                                </div>
                                {diffOpen && (
                                  <div
                                    id={diffRegionId}
                                    className="nex-agent-checkpoint-diff"
                                  >
                                    {diffObservation &&
                                    diffObservation.trim().length > 0 ? (
                                      <DiffView observation={diffObservation} />
                                    ) : (
                                      <p className="nex-agent-checkpoint-nodiff">
                                        {t("agent.checkpointNoDiff")}
                                      </p>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {run.subagents && run.subagents.length > 0 && (
        <section
          className="nex-subagents-section"
          aria-label={t("agent.subagentsTitle")}
        >
          <div className="nex-subagents-heading">
            {t("agent.subagentsTitle")}
          </div>
          <div className="nex-subagents-list">
            {run.subagents.map((subagent) => (
              <SubagentCard
                key={subagent.subagent_id}
                runId={run.run_id}
                subagent={subagent}
                onKillSubagent={onKillSubagent}
                onInspectSubagent={onInspectSubagent}
              />
            ))}
          </div>
        </section>
      )}

      {planText && (
        <section
          className="nex-agent-card nex-agent-card-plan"
          data-card-kind="plan"
          aria-label={t("agent.planCardTitle")}
        >
          <header className="nex-agent-card-head">
            <TaskIcon />
            <span className="nex-agent-card-title">
              {t("agent.planCardTitle")}
            </span>
            {run.plan_decision_status &&
              run.plan_decision_status !== "none" &&
              (run.plan_decision_status !== "accepted" ||
                run.plan_implemented_run_id !== null) && (
                <span className="nex-agent-card-badge">
                  {run.plan_decision_status === "accepted"
                    ? t("plan.statusAccepted")
                    : run.plan_decision_status === "rejected"
                      ? t("plan.statusRejected")
                      : run.plan_decision_status === "custom_reply"
                        ? t("plan.statusCustomReply")
                        : t("plan.statusPending")}
                </span>
              )}
          </header>
          <div className="nex-agent-card-body">
            <MessageMarkdown
              messageId={run.run_id * 10000 + 1}
              content={planText}
              onOpenFile={onOpenFile}
            />
          </div>
        </section>
      )}

      {showFinalResult && finalResultText && (
        <section
          className="nex-agent-card nex-agent-card-result"
          data-card-kind="result"
          aria-label={t("agent.finalResultTitle")}
        >
          <header className="nex-agent-card-head">
            <CheckIcon />
            <span className="nex-agent-card-title">
              {t("agent.finalResultTitle")}
            </span>
          </header>
          <div className="nex-agent-card-body">
            <MessageMarkdown
              messageId={run.run_id * 10000 + 2}
              content={finalResultText}
              onOpenFile={onOpenFile}
            />
          </div>
        </section>
      )}
    </section>
  );
}

// A different conversation/run must not reuse this run's in-flight request,
// disclosure, focus origin or Force decision, even if a caller reuses the view.
export default memo(function ScopedAgentRunSteps(props: AgentRunStepsProps) {
  const { conversation_id, run_id } = props.run;
  return <AgentRunSteps key={`${conversation_id}:${run_id}`} {...props} />;
});
