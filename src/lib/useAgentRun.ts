//! Conversation-owned live presentation and read-only durable reconciliation.
//! Initial metadata stays bounded to 50 runs; old steps and full observations
//! retain their lazy APIs. A serialized forward reader acknowledges only fully
//! processed pages, while generation and request fences isolate async work.

import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";

import {
  type AgentRunEventPayload,
  type ApprovalMetadata,
  type AgentStep,
  type DurableRunEvent,
  type FileCheckpoint,
  type PendingQuestionView,
  type PlanDecisionStatus,
  type RunPlan,
  type RunQuestion,
  type StepEventFrame,
  type SubagentSnapshot,
  type SubagentStepSnapshot,
  answerRunQuestion,
  clarifyAgentRun,
  formatIpcError,
  getAgentStepObservation,
  inspectRunLive,
  killSubagent as invokeKillSubagent,
  listAgentRuns,
  listAgentSteps,
  listConversationRunEvents,
  listRunCheckpoints,
  listRunPlans,
  listRunQuestions,
  revertFileCheckpoint,
  revertTurnCheckpoints,
} from "./tauri";

/** Bounded rehydration page (AC-102/ADD-08): the newest 50 runs of a
 * conversation load on switch; older history stays unpaged (no load-more
 * affordance in this change — a later cursor page through `beforeRunId` is
 * the extension point). 50 covers any realistic visible thread while keeping
 * the switch-off IPC count flat as histories grow. */
const REHYDRATION_RUN_PAGE = 50;

/** One step as rendered in the accordion (persisted shape + live append).
 * NEX-PERF-003: `observation` is the bounded preview (or the full text when
 * short); the full text of a truncated step loads on demand into
 * `observation_full` and is dropped again on collapse, so the render tree
 * stays bounded no matter how long the run is. */
export interface AgentStepView {
  id: number; // 0 for live-only before rehydration; real id after reload
  step_id: number; // agent_steps.id — the on-demand full-text fetch key (0 for legacy live-only frames)
  run_id: number;
  seq: number;
  kind: string;
  tool_name: string | null;
  arguments: string | null;
  observation: string | null;
  observation_len: number | null;
  observation_truncated: boolean;
  observation_full: string | null;
  observation_loading: boolean;
  observation_error: string | null;
  status: string | null;
  started_at: number | null;
  duration_ms: number | null;
  streaming?: boolean;
  stream_call_id?: string;
  command_truncated?: boolean;
  command_killed?: boolean;
}

/** Active incremental `execute_command` output stream while a tool runs. */
export interface ActiveCommandView {
  call_id: string;
  command: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
  killed: boolean;
  started_at: number;
}

export type SubagentStepView = SubagentStepSnapshot;

export interface SubagentView extends Omit<SubagentSnapshot, "steps"> {
  steps: SubagentStepView[];
}

/** One run as rendered by `AgentRunSteps` (Task 5.1 §6.3). */
export interface AgentRunView {
  run_id: number;
  conversation_id: number;
  status: string;
  model: string;
  started_at: number;
  /** A live frame arrived before persisted run metadata; its receive clock is not a database timestamp. */
  started_at_provisional?: boolean;
  /** Exact persisted acceptance identity; undefined before hydration. */
  accepted_user_message_id?: number | null;
  finished_at: number | null;
  /** Receive clock shown until a persisted timestamp is actually read. */
  finished_at_provisional?: boolean;
  /** App-scope Finished frame retained without asserting a persisted timestamp. */
  terminal_frame_seen?: boolean;
  /** Reconciliation is required before exposing actions for an ambiguous row. */
  controls_unverified?: boolean;
  error: string | null;
  steps: AgentStepView[];
  /** AC-102/ADD-08: false while the run rehydrated WITHOUT its step list
   *  (steps lazy-load through `loadRunSteps` when the run's step list is
   *  shown). Live runs are true from birth — their steps stream in. */
  steps_loaded: boolean;
  /** Persisted `agent_runs.total_steps` (0 for live placeholders until a
   *  reload lands). Lets the run line stay honest while steps are unloaded. */
  total_steps: number | null;
  /** Ephemeral live-streamed assistant text while the run turn is executing. */
  streaming_text?: string;
  /** Ephemeral live-streamed provider-native thinking while the run turn is executing. */
  streaming_thinking?: string;
  /** Ephemeral incremental `execute_command` streams while running. */
  streaming_commands?: ActiveCommandView[];
  /** Retained provider-native thinking emitted during the run (never fabricated). */
  thinking?: string | null;
  /** Persisted or terminal final assistant result for this run. */
  final_content?: string | null;
  /** Optional plan outline content when the run produced or carries a plan. */
  plan_content?: string | null;
  /** True when the run itself is a read-only plan run. */
  is_plan?: boolean;
  /** Persisted decision status for Plan runs (`pending | accepted | rejected | custom_reply`). */
  plan_decision_status?: PlanDecisionStatus | null;
  /** Optional custom reply text recorded when `plan_decision_status === "custom_reply"`. */
  plan_decision_reply?: string | null;
  /** Follow-up implementation run id launched from this Plan run, if any. */
  plan_implemented_run_id?: number | null;
  /** Parent interrupted run id when this run was started via explicit Continue. */
  continued_from_run_id?: number | null;
  /** Backend persisted interrupted flag (preserved alongside normalized status). */
  interrupted?: boolean;
  pending_approval: {
    metadata?: ApprovalMetadata;
    call_id: string;
    name: string;
    arguments: string;
    timeout_secs: number;
    requested_at: number;
  } | null;
  /** Active `ask_user_question` prompt while the run is parked awaiting input. */
  pending_question?: PendingQuestionView | null;
  /** Latest `Clarify now` steering message delivered to the active run. */
  last_steering?: string | null;
  /** Disk-backed pre-mutation file checkpoints for this run, lazy-loaded. */
  checkpoints?: FileCheckpoint[];
  /** True after `listRunCheckpoints` has completed for the current run view. */
  checkpoints_loaded?: boolean;
  /** In-run context compaction status (`M16`). */
  compaction_status?: "compacting" | "compacted" | "failed" | null;
  /** Latest compaction details observed on this run (`M16`). */
  last_compaction?: {
    reason: string;
    summarized: number;
    retained: number;
    before_tokens?: number;
    after_tokens?: number;
  } | null;
  /** Visible task-scoped subagents spawned by this run (`M19`). */
  subagents?: SubagentView[];
}

function upsertSubagent(
  existing: SubagentView[] | undefined,
  incoming: SubagentSnapshot
): SubagentView[] {
  const list = existing ?? [];
  const idx = list.findIndex(
    (item) => item.subagent_id === incoming.subagent_id
  );
  const incomingSteps = incoming.steps ?? [];
  if (idx < 0) {
    return [...list, { ...incoming, steps: incomingSteps }];
  }
  const prev = list[idx];
  const incomingTurn = incoming.turn_generation ?? 0;
  const priorTurn = prev.turn_generation ?? 0;
  if (incomingTurn < priorTurn ||
      (incomingTurn > 0 && incomingTurn === priorTurn &&
        prev.status !== "running" && incoming.status === "running")) return list;
  const mergedSteps =
    incomingSteps.length > 0 ? incomingSteps : prev.steps;
  const child: SubagentView = { ...prev, ...incoming, steps: mergedSteps };
  // Optional terminal metadata is owned by the accepted frame, not inherited
  // from a previous generation (or from a durable projection).
  if (incoming.error_code === undefined) delete child.error_code;
  if (incoming.result_summary_generation === undefined) delete child.result_summary_generation;
  return list.map((item, i) => i === idx ? child : item);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableText(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isStoredSubagentStep(value: unknown): value is SubagentStepSnapshot {
  return isRecord(value) && Number.isSafeInteger(value.seq) &&
    typeof value.kind === "string" && isNullableText(value.tool_name) &&
    isNullableText(value.target) && isNullableText(value.status) &&
    isNullableText(value.observation) &&
    (value.observation === null || (value.kind === "model_turn" && value.tool_name === null));
}

function isStoredSubagent(value: unknown): value is SubagentSnapshot {
  return isRecord(value) &&
    typeof value.subagent_id === "string" && typeof value.title === "string" &&
    ["completed", "failed", "cancelled", "timed_out"].some((status) => status === value.status) &&
    typeof value.model === "string" && typeof value.access === "string" &&
    typeof value.worktree_isolated === "boolean" &&
    typeof value.patch_applied === "boolean" && typeof value.patch_conflict === "boolean" &&
    Number.isSafeInteger(value.steps_taken) && Number.isSafeInteger(value.max_turns) &&
    Number.isSafeInteger(value.started_at) && Number.isSafeInteger(value.finished_at) &&
    (value.turn_generation === undefined || Number.isSafeInteger(value.turn_generation)) &&
    (value.result_summary_generation === undefined || Number.isSafeInteger(value.result_summary_generation)) &&
    isNullableText(value.effort) && isNullableText(value.result_summary) && value.error === null &&
    (value.error_code === undefined ||
      ["cancelled", "timed_out", "failed", "patch_conflict"].some((code) => code === value.error_code)) &&
    (value.steps === undefined || (Array.isArray(value.steps) && value.steps.every(isStoredSubagentStep)));
}

function mergeStoredSubagents(
  current: SubagentView[] | undefined,
  json: string | null | undefined,
  terminalParent: boolean,
): SubagentView[] | undefined {
  if (!json || json.length > 64 * 1024) return current;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return current;
  }
  if (!Array.isArray(parsed)) return current;
  let next = current;
  for (const stored of parsed.filter(isStoredSubagent)) {
    const snap: SubagentSnapshot = {
      ...stored,
      steps: stored.steps?.map((step) => ({
        ...step,
        changed_file_workspace: undefined,
      })),
    };
    const prior = next?.find((child) => child.subagent_id === snap.subagent_id);
    if (!prior) {
      next = upsertSubagent(next, snap);
      continue;
    }
    if (prior.status === "running" && !terminalParent) continue;
    const turn = snap.turn_generation ?? 0;
    const previousTurn = prior.turn_generation ?? 0;
    if (turn < previousTurn) continue;
    if (turn > previousTurn || (prior.status === "running" && terminalParent) ||
      (snap.finished_at ?? 0) > (prior.finished_at ?? 0) ||
      (terminalParent && snap.finished_at === prior.finished_at &&
        (snap.steps?.length ?? 0) > prior.steps.length)) {
      next = upsertSubagent(next, snap);
    }
  }
  return next;
}

function finishUnmatchedSubagents(
  children: SubagentView[] | undefined,
): SubagentView[] | undefined {
  if (!children?.some((child) => child.status === "running")) return children;
  return children.map((child) => {
    if (child.status !== "running") return child;
    // We know the parent ended; the bounded history may not prove how this
    // generation ended. Keep its identity/steps without inventing a result.
    const settled = { ...child, status: "finished_unknown", finished_at: null, error: null };
    delete settled.error_code;
    return settled;
  });
}

function hasTerminalParent(run: AgentRunView): boolean {
  return run.finished_at !== null || !isActive(run.status);
}

function presentSubagentOutcomes(run: AgentRunView): AgentRunView {
  if (!hasTerminalParent(run)) return run;
  const subagents = finishUnmatchedSubagents(run.subagents);
  return subagents === run.subagents ? run : { ...run, subagents };
}

function appendSubagentStep(
  existing: SubagentView[] | undefined,
  subagentId: string,
  step: SubagentStepView
): SubagentView[] | undefined {
  if (!existing) return existing;
  const idx = existing.findIndex((item) => item.subagent_id === subagentId);
  if (idx < 0) return existing;
  return existing.map((item, i) => {
    if (i !== idx) return item;
    if (item.steps.some((s) => s.seq === step.seq)) return item;
    return {
      ...item,
      steps: [...item.steps, step].sort((a, b) => a.seq - b.seq),
    };
  });
}

export type RevertOutcome =
  | { status: "reverted" }
  | { status: "conflict"; message: string }
  | { status: "error"; message: string };

function parseRevertError(cause: unknown): RevertOutcome {
  if (typeof cause === "object" && cause !== null) {
    const record = cause as { kind?: unknown; message?: unknown };
    const message =
      typeof record.message === "string"
        ? record.message
        : cause instanceof Error
          ? cause.message
          : String(cause);
    if (record.kind === "conflict") {
      return { status: "conflict", message };
    }
    return { status: "error", message };
  }
  return {
    status: "error",
    message: formatIpcError(cause),
  };
}

function toStepView(step: AgentStep): AgentStepView {
  return {
    id: step.id,
    step_id: step.id,
    run_id: step.run_id,
    seq: step.seq,
    kind: step.kind,
    tool_name: step.tool_name,
    arguments: step.arguments,
    observation: step.observation,
    observation_len: step.observation_len,
    observation_truncated: step.observation_truncated,
    observation_full: null,
    observation_loading: false,
    observation_error: null,
    status: step.status,
    started_at: step.started_at,
    duration_ms: step.duration_ms,
  };
}

function toStepViewFromFrame(
  runId: number,
  frame: StepEventFrame
): AgentStepView {
  return {
    id: 0,
    step_id: frame.step_id,
    run_id: runId,
    seq: frame.seq,
    kind: frame.kind,
    tool_name: frame.tool_name,
    arguments: frame.arguments,
    observation: frame.observation,
    observation_len: frame.observation_len,
    observation_truncated: frame.observation_truncated,
    observation_full: null,
    observation_loading: false,
    observation_error: null,
    status: frame.status,
    started_at: null,
    duration_ms: frame.duration_ms,
  };
}

export interface AgentRunStore {
  runs: AgentRunView[];
  loading: boolean;
  error: string | null;
  /** Monotonic counter bumped whenever a durable or live `context_compacted` event lands. */
  compactionVersion?: number;
  reload: () => Promise<void>;
  /** AC-102/ADD-08: lazy-load one run's persisted step list (bounded
   * previews, NEX-PERF-003). Idempotent — a no-op for live runs (their steps
   * streamed in) and for runs already loaded or in flight. */
  loadRunSteps: (runId: number) => Promise<void>;
  /** Fetch the full observation text of one truncated step (NEX-PERF-003
   * on-demand expand). Sets the step's loading flag, fills
   * `observation_full` on success or `observation_error` on failure. */
  expandStep: (runId: number, seq: number) => Promise<void>;
  /** Drop a step's fetched full text, back to the bounded preview. */
  collapseStep: (runId: number, seq: number) => void;
  /** Lazy-load pre/post-mutation file checkpoints recorded for one run. */
  loadRunCheckpoints: (runId: number) => Promise<void>;
  /** Revert one file checkpoint (`force=true` overrides external conflict). */
  revertCheckpoint: (
    runId: number,
    checkpointId: number,
    force?: boolean
  ) => Promise<RevertOutcome>;
  /** Revert all un-reverted checkpoints recorded during a single turn. */
  revertTurn: (
    runId: number,
    turnIndex: number,
    force?: boolean
  ) => Promise<RevertOutcome>;
  /** Submit the user's answer to a pending `ask_user_question` prompt. */
  answerQuestion: (
    runId: number,
    questionId: number,
    selectedOptions: string[],
    freeText?: string
  ) => Promise<RunQuestion>;
  /** Inject a live `Clarify now` steering message into an active run. */
  clarifyRun: (runId: number, content: string) => Promise<void>;
  /** Synchronously merge a recorded Plan decision into the local run view. */
  applyPlanDecision: (runId: number, plan: RunPlan) => void;
  /** Stop one individual subagent of an active run without cancelling the parent run (`M19`). */
  killSubagent: (runId: number, subagentId: string) => Promise<void>;
}

/** Merge previews by durable identity first, with seq as the legacy fallback.
 * Existing expanded text belongs to the displayed step, not a stale snapshot. */
function mergeSteps(
  current: AgentStepView[],
  incoming: AgentStepView[]
): AgentStepView[] {
  const result = [...current];
  for (const step of incoming) {
    const index = result.findIndex(
      (old) =>
        (step.step_id > 0 && old.step_id === step.step_id) ||
        old.seq === step.seq
    );
    if (index < 0) result.push(step);
    else if (
      (result[index].step_id === 0 && step.step_id > 0) ||
      (result[index].id === 0 && step.id > 0)
    ) {
      result[index] = { ...result[index], id: step.id, step_id: step.step_id };
    }
  }
  return result.sort((a, b) => a.seq - b.seq);
}

function isActive(status: string): boolean {
  return [
    "running",
    "paused",
    "budget_exhausted",
    "spend_limit_exceeded",
  ].includes(status);
}

function parseCommandArgument(rawArgs: string | null): string | null {
  if (!rawArgs) return null;
  try {
    const parsed = JSON.parse(rawArgs) as { command?: unknown };
    return typeof parsed.command === "string" ? parsed.command : null;
  } catch {
    return null;
  }
}

const MAX_STREAM_BUFFER_CHARS = 262_144;

function appendStreamChunk(prev: string, chunk: string): { text: string; overflowed: boolean } {
  if (!chunk) return { text: prev, overflowed: false };
  const combined = prev + chunk;
  if (combined.length <= MAX_STREAM_BUFFER_CHARS) {
    return { text: combined, overflowed: false };
  }
  return {
    text: combined.slice(combined.length - MAX_STREAM_BUFFER_CHARS),
    overflowed: true,
  };
}

function consumeCompletedCommand(
  streaming: ActiveCommandView[] | undefined,
  argumentsJson: string | null
): {
  remaining: ActiveCommandView[] | undefined;
  matched: ActiveCommandView | undefined;
} {
  if (!streaming || streaming.length === 0) {
    return { remaining: streaming, matched: undefined };
  }
  const cmd = parseCommandArgument(argumentsJson);
  let idx = cmd ? streaming.findIndex((item) => item.command === cmd) : -1;
  if (idx < 0) idx = 0;
  const matched = streaming[idx];
  const rest = streaming.filter((_, i) => i !== idx);
  return { remaining: rest.length > 0 ? rest : undefined, matched };
}

function placeholder(runId: number, conversationId: number): AgentRunView {
  return {
    run_id: runId,
    conversation_id: conversationId,
    status: "running",
    model: "",
    started_at: Date.now() / 1000,
    started_at_provisional: true,
    finished_at: null,
    error: null,
    steps: [],
    steps_loaded: false,
    total_steps: null,
    pending_approval: null,
    pending_question: null,
  };
}

interface ConversationSession {
  conversationId: number;
  runs: AgentRunView[];
  request: number;
  revision: Map<number, number>;
  stepsLoading: Set<number>;
  checkpointsLoading: Set<number>;
  observations: Map<string, symbol>;
  cursor: number;
  initialHighWater: number | null;
  historyFloor: number;
  ready: boolean;
  dirty: boolean;
  drain: Promise<void> | null;
}

export function useAgentRun(conversationId: number | null): AgentRunStore {
  const [runs, setRuns] = useState<AgentRunView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [compactionVersion, setCompactionVersion] = useState(0);
  // A fresh object per effect lifetime fences A -> B -> A and unmount, not
  // merely changes of numeric conversation id. All async writes use it.
  const sessionRef = useRef<ConversationSession | null>(null);
  const current = useCallback(
    (session: ConversationSession) => sessionRef.current === session,
    []
  );
  const publish = useCallback(
    (session: ConversationSession, next: AgentRunView[]) => {
      if (sessionRef.current !== session) return;
      session.runs = next;
      setRuns(next);
    },
    []
  );
  const patch = useCallback(
    (
      session: ConversationSession,
      runId: number,
      change: (run: AgentRunView) => AgentRunView
    ) => {
      if (sessionRef.current !== session) return;
      const old = session.runs.find((run) => run.run_id === runId);
      // A late buffered Running frame still contributes its identity and
      // generation; it cannot make a definitively terminal parent's child live.
      const next = presentSubagentOutcomes(change(old ?? placeholder(runId, session.conversationId)));
      if (next === old) return;
      session.revision.set(runId, (session.revision.get(runId) ?? 0) + 1);
      publish(
        session,
        old
          ? session.runs.map((run) => (run.run_id === runId ? next : run))
          : [...session.runs, next]
      );
    },
    [publish]
  );

  const catchUp = useCallback(
    (session: ConversationSession): Promise<void> => {
      if (!current(session)) return Promise.resolve();
      session.dirty = true;
      if (!session.ready) return Promise.resolve();
      if (session.drain) return session.drain;
      // One forward reader per generation. Hints arriving during a read request
      // another pass; their event_id is never an acknowledged cursor.
      const drain = async () => {
        try {
          while (current(session) && session.dirty) {
            session.dirty = false;
            let more = true;
            while (current(session) && more) {
              const after = session.cursor;
              const revisions = new Map(session.revision);
              const page = await listConversationRunEvents(
                session.conversationId,
                after,
                100
              );
              if (!current(session)) return;
              session.initialHighWater ??= page.high_water_event_id;
              const protectedTerminals = new Set(
                session.runs
                  .filter(
                    (run) =>
                      !isActive(run.status) &&
                      (session.revision.get(run.run_id) ?? 0) !==
                        (revisions.get(run.run_id) ?? 0)
                  )
                  .map((run) => run.run_id)
              );
              const seen = new Set<number>();
              for (const event of page.events) {
                if (event.event_id <= after || seen.has(event.event_id))
                  continue;
                seen.add(event.event_id);
                if (
                  event.conversation_id !== session.conversationId ||
                  (event.step &&
                    (event.step.run_id !== event.run_id ||
                      event.step.id !== event.step_id)) ||
                  (event.terminal &&
                    event.terminal.conversation_id !== session.conversationId)
                ) {
                  throw new Error("Run history identity mismatch");
                }
                if (event.kind === "context_compacted") {
                  setCompactionVersion((v) => v + 1);
                  if (
                    event.run_id !== null &&
                    event.run_id >= session.historyFloor
                  ) {
                    applyDurable(session, event, protectedTerminals);
                  }
                  continue;
                }
                // Old history remains bounded to the metadata page. Process its
                // cursor identities without materializing off-screen old runs.
                if (
                  event.run_id === null ||
                  event.run_id < session.historyFloor
                )
                  continue;
                applyDurable(session, event, protectedTerminals);
              }
              if (
                page.next_cursor < after ||
                (page.has_more && page.next_cursor <= after)
              ) {
                throw new Error("Run history cursor did not advance");
              }
              // Only a fully processed page can advance the cursor. A page's
              // high-water may include records still on later pages.
              session.cursor = page.next_cursor;
              more = page.has_more;
            }
          }
        } catch (cause) {
          if (current(session))
            setError(formatIpcError(cause));
        } finally {
          session.drain = null;
        }
      };
      const applyDurable = (
        owner: ConversationSession,
        event: DurableRunEvent,
        protectedTerminals: Set<number>
      ) => {
        const runId = event.run_id;
        if (runId === null) return;
        patch(owner, runId, (run) => {
          if (event.kind === "context_compacted") {
            let parsed: {
              reason?: string;
              summarized?: number;
              retained?: number;
              before_tokens?: number;
              after_tokens?: number;
            } = {};
            if (event.payload) {
              try {
                parsed = JSON.parse(event.payload) as typeof parsed;
              } catch {
                parsed = {};
              }
            }
            return {
              ...run,
              compaction_status: "compacted",
              last_compaction: {
                reason: parsed.reason ?? "threshold",
                summarized: parsed.summarized ?? 0,
                retained: parsed.retained ?? 0,
                before_tokens: parsed.before_tokens,
                after_tokens: parsed.after_tokens,
              },
            };
          }
          if (event.step) {
            // Only wholly unloaded terminal history stays lazy. A partial
            // live list must accept missing committed steps even when Finished
            // arrives before this page; its nonempty list will not trigger the
            // component's lazy history load.
            if (
              !run.steps_loaded &&
              run.steps.length === 0 &&
              !isActive(run.status) &&
              event.event_id <= (owner.initialHighWater ?? 0)
            )
              return run;
            return {
              ...run,
              steps: mergeSteps(run.steps, [toStepView(event.step)]),
              streaming_commands:
                event.step.tool_name === "execute_command"
                  ? consumeCompletedCommand(
                      run.streaming_commands,
                      event.step.arguments
                    ).remaining
                  : run.streaming_commands,
            };
          }
          if (event.terminal && (event.kind === "run_finished" || event.kind === "run_interrupted")) {
            // A newer live Finished protects parent presentation, not the
            // committed terminal child of an equal/newer generation.
            const subagents = mergeStoredSubagents(run.subagents, event.subagent_snapshots, true);
            if (protectedTerminals.has(runId)) return subagents === run.subagents ? run : { ...run, subagents };
            return {
              ...run,
              status: event.terminal.status,
              error: event.terminal.error,
              finished_at: run.finished_at ?? event.created_at,
              pending_approval: null,
              pending_question: null,
              streaming_commands: undefined,
              subagents,
            };
          }
          return run;
        });
      };
      session.drain = drain();
      return session.drain;
    },
    [current, patch]
  );

  const reload = useCallback(async (): Promise<void> => {
    const session = sessionRef.current;
    if (!session || session.conversationId !== conversationId) return;
    const request = ++session.request;
    const revisions = new Map(session.revision);
    setLoading(true);
    setError(null);
    try {
      const fetched = await listAgentRuns(session.conversationId, {
        limit: REHYDRATION_RUN_PAGE,
      });
      if (!current(session) || request !== session.request) return;
      const owned = fetched.filter(
        (run) => run.conversation_id === session.conversationId
      );
      if (!session.ready)
        session.historyFloor = owned.length
          ? Math.min(...owned.map((run) => run.id))
          : 0;
      const hasRunning = owned.some((run) => run.status === "running");
      const live = hasRunning
        ? await inspectRunLive(session.conversationId).catch(() => undefined)
        : undefined;
      const persistedPendingQuestions =
        hasRunning &&
        live?.parked_reason === "awaiting_question" &&
        !live?.pending_question
          ? await listRunQuestions(session.conversationId).catch(() => [])
          : [];
      const needsPlanFetch = owned.some(
        (run) => run.is_plan && !run.plan_content
      );
      const persistedPlans = needsPlanFetch
        ? await listRunPlans(session.conversationId).catch(() => [])
        : [];
      const plansByRun = new Map(persistedPlans.map((p) => [p.run_id, p]));
      if (!current(session) || request !== session.request) return;
      const views = owned.map((row): AgentRunView => {
        const old = session.runs.find((run) => run.run_id === row.id);
        const status = row.interrupted ? "interrupted" : row.status;
        const planRow = plansByRun.get(row.id);
        const changed =
          (session.revision.get(row.id) ?? 0) !== (revisions.get(row.id) ?? 0);
        // A positive finish witness outranks the shared budget status:
        // a park frame cannot invalidate a finalized row, and a stale
        // unfinalized read cannot unfinish a witnessed terminal frame.
        const hasNewFinish = row.finished_at !== null && (old?.finished_at ?? null) === null;
        const preserve =
          old && !hasNewFinish &&
          (changed ||
            (old.finished_at !== null && row.finished_at === null) ||
            (!isActive(old.status) && isActive(status)));
        const merged: AgentRunView = {
          ...placeholder(row.id, session.conversationId),
          ...old,
          steps_loaded:
            old?.steps_loaded === true && row.total_steps <= old.steps.length,
          model: row.model,
          started_at: row.started_at,
          started_at_provisional: false,
          accepted_user_message_id: row.accepted_user_message_id,
          status: preserve ? old.status : status,
          interrupted: Boolean(row.interrupted),
          finished_at: preserve ? old.finished_at : row.finished_at,
          finished_at_provisional: preserve ? old.finished_at_provisional : false,
          error: preserve ? old.error : row.error,
          final_content: preserve
            ? old.final_content
            : (row.final_content ?? old?.final_content ?? null),
          is_plan: row.is_plan ?? old?.is_plan ?? false,
          plan_content:
            row.plan_content ??
            planRow?.plan_content ??
            old?.plan_content ??
            (row.is_plan ? (row.final_content ?? old?.final_content ?? null) : null),
          plan_decision_status:
            row.plan_decision_status ??
            planRow?.decision_status ??
            old?.plan_decision_status ??
            null,
          plan_decision_reply:
            row.plan_decision_reply ??
            planRow?.decision_reply ??
            old?.plan_decision_reply ??
            null,
          plan_implemented_run_id:
            row.plan_implemented_run_id ??
            planRow?.implemented_run_id ??
            old?.plan_implemented_run_id ??
            null,
          continued_from_run_id:
            row.continued_from_run_id ?? old?.continued_from_run_id ?? null,
          streaming_commands: isActive(preserve ? old.status : status)
            ? old?.streaming_commands
            : undefined,
          total_steps: Math.max(
            row.total_steps,
            old?.total_steps ?? 0,
            old?.steps.length ?? 0
          ),
        };
        // Only the live server snapshot can restore a parked consent UI.
        // Persisted history never creates executable or pending approvals.
        const terminalParent = hasTerminalParent(merged);
        merged.pending_approval = !terminalParent
          ? !changed && live !== undefined
            ? live?.run_id === row.id
              ? live.pending_approval
              : null
            : (old?.pending_approval ?? null)
          : null;
        const liveSubagents = !changed && !terminalParent && live?.run_id === row.id
          ? live.subagents
          : undefined;
        if (liveSubagents?.length) {
          merged.subagents = liveSubagents.reduce<SubagentView[]>(
            (acc, snap) => upsertSubagent(acc, snap), old?.subagents ?? []
          );
        } else if (!changed) {
          merged.subagents = mergeStoredSubagents(old?.subagents, row.subagent_snapshots, terminalParent);
        }
        if (!terminalParent) {
          if (!changed && live !== undefined) {
            if (live?.run_id === row.id && live.pending_question) {
              merged.pending_question = live.pending_question;
            } else {
              const fallback = persistedPendingQuestions.find(
                (q) => q.run_id === row.id && q.status === "pending"
              );
              merged.pending_question = fallback
                ? {
                    question_id: fallback.id,
                    run_id: fallback.run_id,
                    conversation_id: fallback.conversation_id,
                    call_id: fallback.call_id,
                    question: fallback.question,
                    options: fallback.options,
                    multi_select: fallback.multi_select,
                    allow_free_text: fallback.allow_free_text,
                    created_at: fallback.created_at,
                  }
                : null;
            }
          } else {
            merged.pending_question = old?.pending_question ?? null;
          }
        } else {
          merged.pending_question = null;
        }
        if (
          old &&
          (merged.status !== old.status ||
            merged.error !== old.error ||
            merged.finished_at !== old.finished_at)
        ) {
          session.revision.set(row.id, (session.revision.get(row.id) ?? 0) + 1);
        }
        return presentSubagentOutcomes(merged);
      });
      const ids = new Set(views.map((run) => run.run_id));
      publish(session, [
        ...views,
        ...session.runs.filter((run) => !ids.has(run.run_id)),
      ]);
      session.ready = true;
      await catchUp(session);
    } catch (cause) {
      if (current(session) && request === session.request) {
        setError(formatIpcError(cause));
      }
    } finally {
      if (current(session) && request === session.request) setLoading(false);
    }
  }, [conversationId, current, publish, catchUp]);

  const loadRunSteps = useCallback(
    async (runId: number): Promise<void> => {
      const session = sessionRef.current;
      if (
        !session ||
        session.stepsLoading.has(runId) ||
        session.runs.find((run) => run.run_id === runId)?.steps_loaded
      )
        return;
      session.stepsLoading.add(runId);
      try {
        const raw = await listAgentSteps(runId);
        if (!current(session)) return;
        if (raw.some((step) => step.run_id !== runId)) return;
        publish(
          session,
          session.runs.map((run) =>
            run.run_id !== runId
              ? run
              : {
                  ...run,
                  steps: mergeSteps(run.steps, raw.map(toStepView)),
                  steps_loaded: true,
                }
          )
        );
      } catch {
        // Best effort; visibility or a user expand can retry.
      } finally {
        // This set belongs to the originating generation, including on failure.
        session.stepsLoading.delete(runId);
      }
    },
    [current, publish]
  );

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || session.runs !== runs) return;
    // Late frames can partially materialize terminal history after its journal
    // records were acknowledged while unloaded. A nonempty accordion does not
    // request lazy history, so repair that incomplete list with the same fenced,
    // deduplicated reader. Untouched terminal lists remain lazy; a later reload
    // publishes a fresh snapshot and can retry a failed read.
    for (const run of runs) {
      if (!isActive(run.status) && !run.steps_loaded && run.steps.length > 0) {
        void loadRunSteps(run.run_id);
      }
    }
  }, [runs, loadRunSteps]);

  const collapseStep = useCallback(
    (runId: number, seq: number) => {
      const session = sessionRef.current;
      if (!session) return;
      session.observations.delete(`${runId}:${seq}`);
      publish(
        session,
        session.runs.map((run) =>
          run.run_id !== runId
            ? run
            : {
                ...run,
                steps: run.steps.map((step) =>
                  step.seq !== seq
                    ? step
                    : {
                        ...step,
                        observation_full: null,
                        observation_error: null,
                        observation_loading: false,
                      }
                ),
              }
        )
      );
    },
    [publish]
  );

  const loadRunCheckpoints = useCallback(
    async (runId: number): Promise<void> => {
      const session = sessionRef.current;
      if (
        !session ||
        session.checkpointsLoading.has(runId) ||
        !session.runs.some((run) => run.run_id === runId)
      )
        return;
      session.checkpointsLoading.add(runId);
      try {
        const list = await listRunCheckpoints(runId);
        if (!current(session)) return;
        patch(session, runId, (run) => ({
          ...run,
          checkpoints: list,
          checkpoints_loaded: true,
        }));
      } catch {
        // Best effort; expanding again or a manual action can retry.
      } finally {
        session.checkpointsLoading.delete(runId);
      }
    },
    [current, patch]
  );

  const revertCheckpoint = useCallback(
    async (
      runId: number,
      checkpointId: number,
      force = false
    ): Promise<RevertOutcome> => {
      const session = sessionRef.current;
      try {
        const updated = await revertFileCheckpoint(checkpointId, force);
        if (session && current(session)) {
          patch(session, runId, (run) => {
            const existing = run.checkpoints ?? [];
            const next = existing.some((cp) => cp.id === updated.id)
              ? existing.map((cp) => (cp.id === updated.id ? updated : cp))
              : [...existing, updated];
            return { ...run, checkpoints: next };
          });
        }
        return { status: "reverted" };
      } catch (cause) {
        return parseRevertError(cause);
      }
    },
    [current, patch]
  );

  const revertTurn = useCallback(
    async (
      runId: number,
      turnIndex: number,
      force = false
    ): Promise<RevertOutcome> => {
      const session = sessionRef.current;
      try {
        const updatedList = await revertTurnCheckpoints(runId, turnIndex, force);
        if (session && current(session)) {
          patch(session, runId, (run) => ({
            ...run,
            checkpoints: updatedList,
            checkpoints_loaded: true,
          }));
        }
        return { status: "reverted" };
      } catch (cause) {
        return parseRevertError(cause);
      }
    },
    [current, patch]
  );

  const expandStep = useCallback(
    async (runId: number, seq: number): Promise<void> => {
      const session = sessionRef.current;
      if (!session) return;
      const step = session.runs
        .find((run) => run.run_id === runId)
        ?.steps.find((item) => item.seq === seq);
      if (
        !step ||
        !step.step_id ||
        step.observation_full !== null ||
        step.observation_loading
      )
        return;
      const key = `${runId}:${seq}`;
      const token = Symbol();
      session.observations.set(key, token);
      const write = (fields: Partial<AgentStepView>) => {
        if (!current(session) || session.observations.get(key) !== token)
          return;
        publish(
          session,
          session.runs.map((run) =>
            run.run_id !== runId
              ? run
              : {
                  ...run,
                  steps: run.steps.map((item) =>
                    item.step_id !== step.step_id
                      ? item
                      : { ...item, ...fields }
                  ),
                }
          )
        );
      };
      write({ observation_loading: true, observation_error: null });
      try {
        const full = await getAgentStepObservation(step.step_id);
        write({
          observation_full: full,
          observation_loading: false,
          observation_error: null,
        });
      } catch (cause) {
        write({
          observation_loading: false,
          observation_error:
            formatIpcError(cause),
        });
      } finally {
        if (session.observations.get(key) === token)
          session.observations.delete(key);
      }
    },
    [current, publish]
  );

  useEffect(() => {
    const session: ConversationSession | null =
      conversationId === null
        ? null
        : {
            conversationId,
            runs: [],
            request: 0,
            revision: new Map(),
            stepsLoading: new Set(),
            checkpointsLoading: new Set(),
            observations: new Map(),
            cursor: 0,
            initialHighWater: null,
            historyFloor: 0,
            ready: false,
            dirty: false,
            drain: null,
          };
    sessionRef.current = session;
    setRuns([]);
    setError(null);
    setLoading(false);
    if (!session) return;
    let unlisten: (() => void) | undefined;
    void reload();
    void listen<AgentRunEventPayload>("agent-run-event", ({ payload }) => {
      if (!current(session)) return;
      const owner =
        payload.type === "finished"
          ? payload.event.conversation_id
          : payload.conversation_id;
      if (owner !== session.conversationId) return;
      if (payload.type === "durable") {
        void catchUp(session);
      } else if (payload.type === "step") {
        const mutatingDone =
          payload.event.status === "succeeded" &&
          (payload.event.tool_name === "write_file" ||
            payload.event.tool_name === "edit_file");
        patch(session, payload.run_id, (run) => {
          const stepView = toStepViewFromFrame(payload.run_id, payload.event);
          let nextStreamingCommands = run.streaming_commands;
          if (
            payload.event.kind === "tool_call" &&
            payload.event.tool_name === "execute_command"
          ) {
            const consumed = consumeCompletedCommand(
              run.streaming_commands,
              payload.event.arguments
            );
            nextStreamingCommands = consumed.remaining;
            if (consumed.matched) {
              stepView.command_truncated = consumed.matched.truncated;
              stepView.command_killed = consumed.matched.killed;
            }
          }
          return {
            ...run,
            steps: mergeSteps(run.steps, [stepView]),
            streaming_text: undefined,
            streaming_thinking: undefined,
            streaming_commands: nextStreamingCommands,
            steps_loaded:
              run.steps_loaded ||
              !session.runs.some((item) => item.run_id === payload.run_id),
            checkpoints_loaded: mutatingDone ? false : run.checkpoints_loaded,
          };
        });
      } else if (payload.type === "finished") {
        const run = session.runs.find((item) => item.run_id === payload.run_id);
        patch(session, payload.run_id, (old) => ({
          ...old,
          status: payload.event.status,
          error: payload.event.error,
          final_content:
            payload.event.final_content ?? old.final_content ?? null,
          plan_content:
            old.plan_content ??
            (old.is_plan && payload.event.status === "completed"
              ? (payload.event.final_content ?? null)
              : null),
          plan_decision_status:
            old.plan_decision_status ??
            (old.is_plan && payload.event.status === "completed"
              ? "pending"
              : null),
          finished_at: old.finished_at ?? Date.now() / 1000,
          finished_at_provisional: old.finished_at === null || old.finished_at_provisional === true,
          pending_approval: null,
          pending_question: null,
          streaming_text: undefined,
          streaming_thinking: undefined,
          streaming_commands: undefined,
          checkpoints_loaded: false,
        }));
        if (!run || run.steps.length === 0) void loadRunSteps(payload.run_id);
      } else {
        const gov = payload.event;
        patch(session, payload.run_id, (run) => {
          if (gov.type === "plan_ready") {
            return {
              ...run,
              is_plan: true,
              plan_content: gov.plan.plan_content,
              plan_decision_status: gov.plan.decision_status,
              plan_decision_reply: gov.plan.decision_reply,
              plan_implemented_run_id: gov.plan.implemented_run_id,
            };
          }
          if (gov.type === "subagent_updated") {
            return {
              ...run,
              subagents: upsertSubagent(run.subagents, gov.subagent),
            };
          }
          if (gov.type === "subagent_step") {
            return {
              ...run,
              subagents: appendSubagentStep(run.subagents, gov.subagent_id, {
                seq: gov.seq,
                kind: gov.kind,
                tool_name: gov.tool_name,
                target: gov.target,
                status: gov.status,
                observation: gov.observation,
                changed_file_workspace: gov.changed_file_workspace,
              }),
            };
          }
          if (hasTerminalParent(run)) return run;
          if (gov.type === "stream_delta") {
            if (gov.kind === "text") {
              return {
                ...run,
                streaming_text: (run.streaming_text ?? "") + gov.delta,
              };
            }
            if (gov.kind === "thinking") {
              const turnSeparator =
                run.streaming_thinking === undefined && run.thinking
                  ? "\n\n"
                  : "";
              return {
                ...run,
                streaming_thinking: (run.streaming_thinking ?? "") + gov.delta,
                thinking: (run.thinking ?? "") + turnSeparator + gov.delta,
              };
            }
            return run;
          }
          if (gov.type === "command_output") {
            const list = run.streaming_commands ?? [];
            const idx = list.findIndex((item) => item.call_id === gov.call_id);
            const existing: ActiveCommandView =
              idx >= 0
                ? list[idx]
                : {
                    call_id: gov.call_id,
                    command: gov.command ?? "",
                    stdout: "",
                    stderr: "",
                    truncated: false,
                    killed: false,
                    started_at: Date.now() / 1000,
                  };
            const stdoutNext =
              gov.stream === "stdout"
                ? appendStreamChunk(existing.stdout, gov.chunk)
                : { text: existing.stdout, overflowed: false };
            const stderrNext =
              gov.stream === "stderr"
                ? appendStreamChunk(existing.stderr, gov.chunk)
                : { text: existing.stderr, overflowed: false };
            const updated: ActiveCommandView = {
              ...existing,
              command: existing.command || gov.command || "",
              stdout: stdoutNext.text,
              stderr: stderrNext.text,
              truncated:
                existing.truncated ||
                Boolean(gov.truncated) ||
                stdoutNext.overflowed ||
                stderrNext.overflowed,
              killed: existing.killed || Boolean(gov.killed),
            };
            const nextList =
              idx >= 0
                ? list.map((item, i) => (i === idx ? updated : item))
                : [...list, updated];
            return {
              ...run,
              streaming_commands: nextList,
            };
          }
          if (gov.type === "approval_requested")
            return {
              ...run,
              pending_approval: {
                metadata: gov.metadata,
                call_id: gov.call_id,
                name: gov.name,
                arguments: gov.arguments,
                timeout_secs: gov.timeout_secs ?? 0,
                requested_at: Date.now() / 1000,
              },
            };
          if (gov.type === "approval_resolved")
            return {
              ...run,
              pending_approval:
                run.pending_approval?.call_id === gov.call_id
                  ? null
                  : run.pending_approval,
            };
          if (gov.type === "question_requested")
            return {
              ...run,
              pending_question: gov.question,
            };
          if (gov.type === "question_resolved")
            return {
              ...run,
              pending_question:
                run.pending_question?.question_id === gov.question_id
                  ? null
                  : run.pending_question,
            };
          if (gov.type === "steering_injected")
            return {
              ...run,
              last_steering: gov.content,
            };
          if (gov.type === "compaction_started")
            return {
              ...run,
              compaction_status: "compacting",
            };
          if (gov.type === "compaction_finished")
            return {
              ...run,
              compaction_status: "compacted",
              last_compaction: {
                reason: gov.reason,
                summarized: gov.summarized,
                retained: gov.retained,
              },
            };
          if (gov.type === "context_compacted") {
            setCompactionVersion((v) => v + 1);
            return {
              ...run,
              compaction_status: "compacted",
              last_compaction: {
                reason: gov.reason,
                summarized: gov.summarized,
                retained: gov.retained,
                before_tokens: gov.before_tokens,
                after_tokens: gov.after_tokens,
              },
            };
          }
          if (gov.type === "compaction_failed")
            return {
              ...run,
              compaction_status: "failed",
            };
          if (gov.type === "cancelled")
            return {
              ...run,
              status: "cancelled",
              pending_approval: null,
              pending_question: null,
              streaming_commands: undefined,
            };
          if (
            gov.type === "paused" ||
            gov.type === "budget_exhausted" ||
            gov.type === "spend_limit_exceeded"
          )
            return { ...run, status: gov.type };
          if (gov.type === "resumed") return { ...run, status: "running" };
          return run;
        });
      }
    })
      .then((dispose) => {
        if (!current(session)) {
          dispose();
          return;
        }
        unlisten = dispose;
        // Reconcile the subscription setup gap even if no notification arrives.
        void catchUp(session);
      })
      .catch(() => {
        /* Manual reload still reconciles when listening fails. */
      });
    return () => {
      if (sessionRef.current === session) sessionRef.current = null;
      unlisten?.();
    };
  }, [conversationId, reload, current, patch, catchUp, loadRunSteps]);

  const answerQuestion = useCallback(
    async (
      runId: number,
      questionId: number,
      selectedOptions: string[],
      freeText?: string
    ): Promise<RunQuestion> => {
      const answered = await answerRunQuestion(
        runId,
        questionId,
        selectedOptions,
        freeText
      );
      const session = sessionRef.current;
      if (session && session.conversationId === conversationId) {
        patch(session, runId, (run) => ({
          ...run,
          pending_question:
            run.pending_question?.question_id === questionId
              ? null
              : run.pending_question,
        }));
      }
      return answered;
    },
    [conversationId, patch]
  );

  const clarifyRun = useCallback(
    async (runId: number, content: string): Promise<void> => {
      await clarifyAgentRun(runId, content);
    },
    []
  );

  const applyPlanDecision = useCallback(
    (runId: number, plan: RunPlan): void => {
      const session = sessionRef.current;
      if (!session || session.conversationId !== conversationId) return;
      patch(session, runId, (run) => ({
        ...run,
        is_plan: true,
        plan_content: plan.plan_content,
        plan_decision_status: plan.decision_status,
        plan_decision_reply: plan.decision_reply,
        plan_implemented_run_id: plan.implemented_run_id,
      }));
    },
    [conversationId, patch]
  );

  const killSubagent = useCallback(
    async (runId: number, subagentId: string): Promise<void> => {
      await invokeKillSubagent(runId, subagentId);
    },
    []
  );

  return {
    runs,
    loading,
    error,
    compactionVersion,
    reload,
    loadRunSteps,
    expandStep,
    collapseStep,
    loadRunCheckpoints,
    revertCheckpoint,
    revertTurn,
    answerQuestion,
    clarifyRun,
    applyPlanDecision,
    killSubagent,
  };
}
