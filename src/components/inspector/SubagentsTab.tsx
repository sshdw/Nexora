//! Subagents master-detail tab inside RightOverviewPanel (Stage 13 UI-PR 5, `#25`).
//!
//! Master list groups active vs completed subagents spawned in the current
//! conversation. Selecting a row (or deep-linking from `SubagentCard` in the
//! thread) opens the detail view with `<- Back`, delegated prompt/brief from
//! `spawn_subagent`, step list, changed files, status, and `Stop` action.

import { useEffect, useMemo, useRef } from "react";

import type { AgentRunView, SubagentView } from "../../lib/useAgentRun";
import { tp } from "../../lib/strings";
import { useStrings } from "../../lib/useLocale";
import { formatRunDuration } from "../runSteps/labels";
import Button from "../Button";
import { Spinner } from "../ui/spinner";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  FileTextIcon,
  RobotIcon,
} from "../icons";
import PanelEmptyState from "./PanelEmptyState";

export interface SubagentSelection {
  runId: number;
  subagentId: string;
}

export interface SubagentsTabProps {
  runs: readonly AgentRunView[];
  selected: SubagentSelection | null;
  onSelect: (selection: SubagentSelection | null) => void;
  onKillSubagent?: (runId: number, subagentId: string) => void;
  onLoadRunSteps?: (runId: number) => void;
  onOpenFile?: (path: string) => void;
}

interface SubagentItem {
  run: AgentRunView;
  subagent: SubagentView;
  indexInRun: number;
}

function subagentStatusKey(status: string):
  | "agent.subagentStatusRunning"
  | "agent.subagentStatusCompleted"
  | "agent.subagentStatusFailed"
  | "agent.subagentStatusCancelled"
  | "agent.subagentStatusTimedOut" {
  switch (status) {
    case "running":
      return "agent.subagentStatusRunning";
    case "completed":
      return "agent.subagentStatusCompleted";
    case "cancelled":
      return "agent.subagentStatusCancelled";
    case "timed_out":
      return "agent.subagentStatusTimedOut";
    default:
      return "agent.subagentStatusFailed";
  }
}

interface ParsedSpawnArgs {
  prompt: string | null;
  title: string | null;
}

function parseSpawnArgs(raw: string | null): ParsedSpawnArgs {
  if (!raw) return { prompt: null, title: null };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const promptCandidate =
      typeof parsed.prompt === "string" && parsed.prompt.trim().length > 0
        ? parsed.prompt.trim()
        : typeof parsed.task === "string" && parsed.task.trim().length > 0
          ? parsed.task.trim()
          : null;
    const titleCandidate =
      typeof parsed.title === "string" && parsed.title.trim().length > 0
        ? parsed.title.trim()
        : null;
    return { prompt: promptCandidate, title: titleCandidate };
  } catch {
    return { prompt: null, title: null };
  }
}

/** Resolve the parent's delegated prompt/brief from matching `spawn_subagent` steps. */
export function resolveSubagentPrompt(
  run: AgentRunView,
  subagent: SubagentView,
  indexInRun: number
): string | null {
  const spawnSteps = run.steps.filter(
    (step) => step.kind === "tool_call" && step.tool_name === "spawn_subagent"
  );
  if (spawnSteps.length === 0) return null;

  // 1. Exact id match in step observation (backend echoes subagent_id on spawn).
  const byId = spawnSteps.find((step) =>
    (step.observation ?? "").includes(subagent.subagent_id)
  );
  if (byId) {
    const parsed = parseSpawnArgs(byId.arguments);
    if (parsed.prompt) return parsed.prompt;
  }

  // 2. Title match in arguments.
  for (const step of spawnSteps) {
    const parsed = parseSpawnArgs(step.arguments);
    if (parsed.title && parsed.title === subagent.title && parsed.prompt) {
      return parsed.prompt;
    }
  }

  // 3. Positional fallback matching spawn order.
  const positional = spawnSteps[indexInRun];
  if (positional) {
    return parseSpawnArgs(positional.arguments).prompt;
  }
  return null;
}

/** Collect distinct workspace paths written or edited by this subagent. */
export function extractSubagentChangedFiles(subagent: SubagentView): string[] {
  const seen = new Set<string>();
  for (const step of subagent.steps) {
    if (
      (step.tool_name === "write_file" || step.tool_name === "edit_file") &&
      step.target &&
      step.target.trim().length > 0
    ) {
      seen.add(step.target.trim());
    }
  }
  return [...seen];
}

function StatusGlyph({ status }: { status: string }) {
  if (status === "running") {
    return (
      <span className="nex-subagents-status-icon" aria-hidden="true">
        <Spinner className="nex-tab-status-spinner" />
      </span>
    );
  }
  if (status === "completed") {
    return (
      <span
        className="nex-subagents-status-icon is-completed"
        aria-hidden="true"
      >
        <CheckIcon size={16} />
      </span>
    );
  }
  return (
    <span className="nex-subagents-status-icon is-failed" aria-hidden="true">
      <CloseIcon size={16} />
    </span>
  );
}

export default function SubagentsTab({
  runs,
  selected,
  onSelect,
  onKillSubagent,
  onLoadRunSteps,
  onOpenFile,
}: SubagentsTabProps) {
  const { locale, t } = useStrings();

  const items = useMemo<SubagentItem[]>(() => {
    const collected: SubagentItem[] = [];
    for (const run of runs) {
      const list = run.subagents ?? [];
      list.forEach((subagent, indexInRun) => {
        collected.push({ run, subagent, indexInRun });
      });
    }
    return collected.sort(
      (a, b) => b.subagent.started_at - a.subagent.started_at
    );
  }, [runs]);

  const activeItems = useMemo(
    () => items.filter((item) => item.subagent.status === "running"),
    [items]
  );
  const completedItems = useMemo(
    () => items.filter((item) => item.subagent.status !== "running"),
    [items]
  );

  const selectedItem = useMemo(() => {
    if (!selected) return null;
    return (
      items.find(
        (item) =>
          item.run.run_id === selected.runId &&
          item.subagent.subagent_id === selected.subagentId
      ) ?? null
    );
  }, [items, selected]);

  const onLoadRunStepsRef = useRef(onLoadRunSteps);
  onLoadRunStepsRef.current = onLoadRunSteps;
  const requestedRunStepsRef = useRef<Set<number>>(new Set());

  const selectedRunId = selectedItem?.run.run_id ?? null;
  const selectedRunNeedsSteps =
    selectedItem !== null &&
    !selectedItem.run.steps_loaded &&
    selectedItem.run.steps.length === 0;
  const hasLoadRunSteps = Boolean(onLoadRunSteps);

  // Lazy-load parent run steps once per run if needed so delegated spawn_subagent prompt resolves.
  useEffect(() => {
    if (selectedRunId === null || !selectedRunNeedsSteps || !hasLoadRunSteps) {
      return;
    }
    if (requestedRunStepsRef.current.has(selectedRunId)) return;
    const load = onLoadRunStepsRef.current;
    if (!load) return;
    requestedRunStepsRef.current.add(selectedRunId);
    load(selectedRunId);
  }, [selectedRunId, selectedRunNeedsSteps, hasLoadRunSteps]);

  if (selectedItem) {
    const { run, subagent, indexInRun } = selectedItem;
    const isRunning = subagent.status === "running";
    const statusText = t(subagentStatusKey(subagent.status));
    const delegatedPrompt = resolveSubagentPrompt(run, subagent, indexInRun);
    const changedFiles = extractSubagentChangedFiles(subagent);
    const duration = formatRunDuration(
      subagent.started_at,
      subagent.finished_at,
      locale
    );

    return (
      <div className="nex-inspector-scroll">
        <div className="nex-subagents-detail-head">
          <button
            type="button"
            className="nex-subagents-back-btn"
            onClick={() => onSelect(null)}
          >
            <ArrowLeftIcon size={16} />
            <span>{t("inspector.subagentsBack")}</span>
          </button>
          <h3 className="nex-subagents-detail-title">{subagent.title}</h3>
          {isRunning && onKillSubagent && (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => onKillSubagent(run.run_id, subagent.subagent_id)}
            >
              {t("agent.subagentStop")}
            </Button>
          )}
        </div>

        <div className="nex-subagents-meta-strip">
          <StatusGlyph status={subagent.status} />
          <span>{statusText}</span>
          {subagent.model && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {subagent.effort
                  ? `${subagent.model} (${subagent.effort})`
                  : subagent.model}
              </span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span>
            {t("inspector.subagentsTurns", {
              taken: subagent.steps_taken,
              max: subagent.max_turns,
            })}
          </span>
          {duration && (
            <>
              <span aria-hidden="true">·</span>
              <span>{duration}</span>
            </>
          )}
          {subagent.worktree_isolated && (
            <span className="nex-tag nex-tag-mono">
              {t("inspector.subagentsWorktreeBadge")}
            </span>
          )}
          {subagent.patch_applied && (
            <span className="nex-tag nex-tag-mono">
              {t("inspector.subagentsPatchApplied")}
            </span>
          )}
          {subagent.patch_conflict && (
            <span className="nex-tag nex-tag-mono">
              {t("inspector.subagentsPatchConflict")}
            </span>
          )}
        </div>

        <section className="nex-subagents-detail-section">
          <h4 className="nex-inspector-group-title">
            {t("inspector.subagentsPromptHeading")}
          </h4>
          {delegatedPrompt ? (
            <p className="nex-subagents-prompt-box">{delegatedPrompt}</p>
          ) : (
            <p className="nex-inspector-empty">
              {t("inspector.subagentsPromptUnavailable")}
            </p>
          )}
        </section>

        <section className="nex-subagents-detail-section">
          <h4 className="nex-inspector-group-title">
            {t("inspector.subagentsStepsHeading", { n: subagent.steps.length })}
          </h4>
          {subagent.steps.length > 0 ? (
            <ol className="nex-subagent-steps">
              {subagent.steps.map((step) => (
                <li key={step.seq} className="nex-subagent-step">
                  <div className="nex-subagent-step-row">
                    <span className="nex-subagent-step-kind">
                      {step.tool_name ?? t("agent.kindModelTurn")}
                    </span>
                    {step.target && (
                      <code className="nex-subagent-step-target">
                        {step.target}
                      </code>
                    )}
                    {step.status && (
                      <span className="nex-subagent-step-status">
                        {step.status}
                      </span>
                    )}
                  </div>
                  {step.observation && (
                    <p className="nex-subagent-step-obs">{step.observation}</p>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className="nex-subagent-empty">{t("agent.subagentNoSteps")}</p>
          )}
        </section>

        {changedFiles.length > 0 && (
          <section className="nex-subagents-detail-section">
            <h4 className="nex-inspector-group-title">
              {t("inspector.subagentsChangedFilesHeading", {
                n: changedFiles.length,
              })}
            </h4>
            <ul className="nex-subagents-changed-list">
              {changedFiles.map((filePath) => (
                <li key={filePath}>
                  <button
                    type="button"
                    className="nex-files-row"
                    onClick={() => onOpenFile?.(filePath)}
                  >
                    <FileTextIcon size={16} />
                    <span className="nex-files-row-name">{filePath}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {subagent.result_summary && (
          <section className="nex-subagents-detail-section">
            <h4 className="nex-inspector-group-title">
              {t("agent.subagentResultHeading")}
            </h4>
            <p className="nex-subagent-summary-text">
              {subagent.result_summary}
            </p>
          </section>
        )}

        {subagent.error && (
          <section className="nex-subagents-detail-section" role="status">
            <h4 className="nex-inspector-group-title">
              {t("agent.subagentErrorHeading")}
            </h4>
            <p className="nex-subagent-error-text">{subagent.error}</p>
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="nex-inspector-scroll">
      {items.length === 0 ? (
        <PanelEmptyState
          icon={<RobotIcon size={20} />}
          title={t("inspector.subagentsEmptyTitle")}
          description={t("inspector.subagentsEmpty")}
        />
      ) : (
        <>
          {activeItems.length > 0 && (
            <section className="nex-subagents-detail-section">
              <h3 className="nex-inspector-group-title">
                {t("inspector.subagentsActive", { n: activeItems.length })}
              </h3>
              <ul className="nex-subagents-list">
                {activeItems.map(({ run, subagent }) => (
                  <li key={`${run.run_id}:${subagent.subagent_id}`}>
                    <button
                      type="button"
                      className="nex-subagents-row"
                      onClick={() =>
                        onSelect({
                          runId: run.run_id,
                          subagentId: subagent.subagent_id,
                        })
                      }
                    >
                      <StatusGlyph status={subagent.status} />
                      <span className="nex-subagents-row-main">
                        <span className="nex-subagents-row-title">
                          {subagent.title}
                        </span>
                        <span className="nex-subagents-row-meta">
                          <span>{t(subagentStatusKey(subagent.status))}</span>
                          <span aria-hidden="true">·</span>
                          <span>{tp(locale, "steps", subagent.steps_taken)}</span>
                        </span>
                      </span>
                      <ChevronRightIcon size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {completedItems.length > 0 && (
            <section className="nex-subagents-detail-section">
              <h3 className="nex-inspector-group-title">
                {t("inspector.subagentsCompleted", {
                  n: completedItems.length,
                })}
              </h3>
              <ul className="nex-subagents-list">
                {completedItems.map(({ run, subagent }) => {
                  const duration = formatRunDuration(
                    subagent.started_at,
                    subagent.finished_at,
                    locale
                  );
                  return (
                    <li key={`${run.run_id}:${subagent.subagent_id}`}>
                      <button
                        type="button"
                        className="nex-subagents-row"
                        onClick={() =>
                          onSelect({
                            runId: run.run_id,
                            subagentId: subagent.subagent_id,
                          })
                        }
                      >
                        <StatusGlyph status={subagent.status} />
                        <span className="nex-subagents-row-main">
                          <span className="nex-subagents-row-title">
                            {subagent.title}
                          </span>
                          <span className="nex-subagents-row-meta">
                            <span>{t(subagentStatusKey(subagent.status))}</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {tp(locale, "steps", subagent.steps_taken)}
                            </span>
                            {duration && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{duration}</span>
                              </>
                            )}
                          </span>
                        </span>
                        <ChevronRightIcon size={16} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
