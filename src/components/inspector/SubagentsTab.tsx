//! Split Subagents Inspector: a persistent child rail beside its reader.

import { Component, createRef, useEffect, useMemo, useRef, type ReactNode } from "react";

import type { AgentRunView, SubagentView } from "../../lib/useAgentRun";
import { resolveSubagentPrompt } from "../../lib/subagentPrompt";
import { useStrings } from "../../lib/useLocale";
import { formatRunDuration, hasToolVerb, toolVerb } from "../runSteps/labels";
import {
  SubagentStatusGlyph,
  subagentResultHeadingKey,
  subagentStatusKey,
} from "../runSteps/SubagentCard";
import Button from "../Button";
import MessageMarkdown from "../MessageMarkdown";
import { RobotIcon } from "../icons";
import { parseFileTarget } from "./FilesTab";
import PanelEmptyState from "./PanelEmptyState";

export { resolveSubagentPrompt } from "../../lib/subagentPrompt";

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
  workspaceRoot?: string | null;
}

interface SubagentItem {
  run: AgentRunView;
  subagent: SubagentView;
}

interface SubagentRailProps {
  label: string;
  order: string;
  children: ReactNode;
}

class SubagentRail extends Component<SubagentRailProps, object, string | null> {
  private readonly rail = createRef<HTMLElement>();

  getSnapshotBeforeUpdate(previous: Readonly<SubagentRailProps>): string | null {
    if (previous.order === this.props.order) return null;
    // Snapshot actual focus before React moves any keyed sibling. A prior
    // blur to a non-focusable surface leaves no focus ownership to restore.
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && this.rail.current?.contains(active)
      ? active.dataset.subagentRailKey ?? null
      : null;
  }

  componentDidUpdate(...args: [Readonly<SubagentRailProps>, object, string | null]) {
    const focusKey = args[2];
    if (!focusKey || document.activeElement !== document.body) return;
    const button = [...(this.rail.current?.querySelectorAll<HTMLButtonElement>("[data-subagent-rail-key]") ?? [])]
      .find((control) => control.dataset.subagentRailKey === focusKey);
    button?.focus({ preventScroll: true });
  }

  render() {
    return (
      <aside ref={this.rail} className="nex-subagents-rail" aria-label={this.props.label}>
        {this.props.children}
      </aside>
    );
  }
}

/** Collect distinct workspace paths written or edited by this subagent. */
export function extractSubagentChangedFiles(subagent: SubagentView): string[] {
  const found = new Set<string>();
  for (const step of subagent.steps) {
    if (
      step.status === "succeeded" &&
      (step.tool_name === "write_file" || step.tool_name === "edit_file")
    ) {
      const path = step.target;
      // Never reinterpret an older absolute or ambiguous display target
      // as a file relative to the active workspace.
      if (
        path && !/[\\:]/.test(path) && !Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
        path.split("/").every((part) => part && !part.endsWith(".") && !part.endsWith(" "))
      ) found.add(path);
    }
  }
  return [...found];
}

export default function SubagentsTab({
  runs, selected, onSelect, onKillSubagent, onLoadRunSteps, onOpenFile, workspaceRoot,
}: SubagentsTabProps) {
  const { t } = useStrings();
  const items = useMemo(() => runs.flatMap((run) =>
    (run.subagents ?? []).map((subagent) => ({ run, subagent }))
  ).sort((a, b) => b.subagent.started_at - a.subagent.started_at), [runs]);
  const item = items.find(({ run, subagent }) =>
    run.run_id === selected?.runId && subagent.subagent_id === selected?.subagentId);
  const runId = item?.run.run_id ?? null;
  const conversationId = item?.run.conversation_id ?? null;
  const needSteps = Boolean(item && !item.run.steps_loaded && item.run.steps.length === 0);
  const loadStepsRef = useRef(onLoadRunSteps);
  loadStepsRef.current = onLoadRunSteps;
  const requested = useRef(new Set<string>());
  const canLoadSteps = Boolean(onLoadRunSteps);

  useEffect(() => {
    if (runId === null || !needSteps || !canLoadSteps || !loadStepsRef.current) return;
    const key = `${conversationId}:${runId}`;
    if (requested.current.has(key)) return;
    requested.current.add(key);
    loadStepsRef.current(runId);
  }, [conversationId, runId, needSteps, canLoadSteps]);

  const groups = [
    { key: "inspector.subagentsActive" as const, children: items.filter(({ subagent }) => subagent.status === "running") },
    { key: "inspector.subagentsCompleted" as const, children: items.filter(({ subagent }) => subagent.status !== "running") },
  ];

  const order = groups.map(({ children }) => children.map(({ run, subagent }) =>
    `${run.run_id}:${subagent.subagent_id}`).join(",")).join("|");

  return (
    <div className="nex-subagents-split">
      {items.length > 0 && (
        <SubagentRail label={t("inspector.subagentsRailLabel")} order={order}>
          <ul className="nex-subagents-rail-list">
            {groups.filter(({ children }) => children.length).flatMap(({ key, children }) => [
              <li key={key} className="nex-subagents-rail-heading">
                <h3 className="nex-inspector-group-title">{t(key, { n: children.length })}</h3>
              </li>,
              ...children.map((child) => {
                const { run, subagent } = child;
                const childKey = `${run.run_id}:${subagent.subagent_id}`;
                const label = `${subagent.title} · ${t(subagentStatusKey(subagent.status))} · ${childKey}`;
                return (
                  <li key={childKey}>
                    <button type="button" className="nex-subagents-row" title={label} aria-label={label}
                      data-subagent-rail-key={childKey} data-status={subagent.status} aria-pressed={item === child}
                      onClick={() => onSelect({ runId: run.run_id, subagentId: subagent.subagent_id })}>
                      <SubagentStatusGlyph status={subagent.status} />
                      <span className="nex-subagents-status-dot" aria-hidden="true" />
                      <span className="nex-subagents-row-title">{subagent.title}</span>
                      <span className="nex-subagents-row-id">{childKey}</span>
                    </button>
                  </li>
                );
              }),
            ])}
          </ul>
        </SubagentRail>
      )}
      <div className="nex-inspector-scroll nex-subagents-reader"
        key={item ? `${conversationId}:${runId}:${item.subagent.subagent_id}` : "empty"}>
        {item ? (
          <SubagentReader item={item} onKillSubagent={onKillSubagent} onOpenFile={onOpenFile}
            workspaceRoot={workspaceRoot} />
        ) : (
          <PanelEmptyState icon={<RobotIcon size={20} />}
            title={t(items.length ? "inspector.subagentsSelect" : "inspector.subagentsEmptyTitle")}
            description={items.length ? undefined : t("inspector.subagentsEmpty")} />
        )}
      </div>
    </div>
  );
}

function displayStepTarget(step: SubagentView["steps"][number]): string | null {
  // Match the main timeline: an unknown call keeps its redacted name,
  // not an argument or a bare "Called" label.
  return step.tool_name && !hasToolVerb(step) ? step.tool_name : step.target;
}

function SubagentReader({
  item: { run, subagent }, onKillSubagent, onOpenFile, workspaceRoot,
}: {
  item: SubagentItem;
  onKillSubagent: SubagentsTabProps["onKillSubagent"];
  onOpenFile: SubagentsTabProps["onOpenFile"];
  workspaceRoot: SubagentsTabProps["workspaceRoot"];
}) {
  const { t, locale } = useStrings();
  const prompt = resolveSubagentPrompt(run, subagent);
  const files = extractSubagentChangedFiles(subagent);
  // A historical filename is not proof of where it was written. Only the
  // live native dispatcher can attest a successful write in this exact root.
  const openableFiles = new Set(workspaceRoot && onOpenFile
    ? subagent.steps.filter((step) =>
      step.changed_file_workspace === workspaceRoot && step.status === "succeeded" &&
      (step.tool_name === "write_file" || step.tool_name === "edit_file")
    ).map((step) => step.target)
    : []);
  const duration = formatRunDuration(subagent.started_at, subagent.finished_at, locale);
  const parentCanStop = run.finished_at === null &&
    ["running", "paused", "budget_exhausted", "spend_limit_exceeded"].includes(run.status);
  const error = subagent.error_code === "cancelled" ? null :
    subagent.error_code === "patch_conflict" ? t("inspector.subagentsPatchConflict") :
    subagent.error_code ? t(subagentStatusKey(subagent.error_code)) : subagent.error;

  return (
    <article className="nex-subagents-detail">
      <header className="nex-subagents-detail-head">
        <div className="nex-subagents-title-block">
          <h3 className="nex-subagents-detail-title">{subagent.title}</h3>
          {subagent.status === "finished_unknown"
            ? <p className="nex-subagents-worked">{t("agent.subagentStatusUnavailable")}</p>
            : duration && <p className="nex-subagents-worked">{t("inspector.subagentsWorkedFor", { duration })}</p>}
        </div>
        {parentCanStop && subagent.status === "running" && onKillSubagent && (
          <Button variant="destructive" size="sm" onClick={() => onKillSubagent(run.run_id, subagent.subagent_id)}>
            {t("agent.subagentStop")}
          </Button>
        )}
      </header>

      <div className="nex-subagents-meta-strip">
        {subagent.model && <span>{subagent.effort ? `${subagent.model} (${subagent.effort})` : subagent.model}</span>}
        {subagent.max_turns > 0 && <span>{t("inspector.subagentsTurns", { taken: subagent.steps_taken, max: subagent.max_turns })}</span>}
        {subagent.worktree_isolated && <span>{t("inspector.subagentsWorktreeBadge")}</span>}
        {subagent.patch_applied && <span>{t("inspector.subagentsPatchApplied")}</span>}
        {subagent.patch_conflict && <span>{t("inspector.subagentsPatchConflict")}</span>}
      </div>

      <section className="nex-subagents-detail-section">
        <h4 className="nex-inspector-group-title">{t("inspector.subagentsPromptHeading")}</h4>
        {prompt ? <p className="nex-subagents-prompt-box">{prompt}</p> :
          <p className="nex-subagent-empty">{t("inspector.subagentsPromptUnavailable")}</p>}
      </section>

      {subagent.result_summary && (
        <section className="nex-subagents-detail-section">
          <h4 className="nex-inspector-group-title">
            {t(subagentResultHeadingKey(subagent))}
          </h4>
          <div className="nex-agent-card-body nex-message-body">
            <MessageMarkdown messageId={run.run_id} content={subagent.result_summary} onOpenFile={onOpenFile} />
          </div>
        </section>
      )}

      <section className="nex-subagents-detail-section">
        <h4 className="nex-inspector-group-title">{t("inspector.subagentsStepsHeading", { n: subagent.steps.length })}</h4>
        {subagent.steps.length ? (
          <ol className="nex-subagent-steps">
            {subagent.steps.map((step) => {
              const target = displayStepTarget(step);
              return (
                <li key={step.seq} className="nex-subagent-step">
                  <div className="nex-subagent-step-row">
                    <span className="nex-subagent-step-kind">
                      {step.tool_name ? toolVerb(step, locale) : t("agent.kindModelTurn")}
                    </span>
                    {target && <code className="nex-subagent-step-target">{target}</code>}
                    {step.status && <span className="nex-subagent-step-status">{step.status}</span>}
                  </div>
                  {step.observation && (
                    <pre className="nex-agent-step-observation" role="region" aria-label={t("agent.toolOutput")} tabIndex={0}>
                      {step.observation}
                    </pre>
                  )}
                </li>
              );
            })}
          </ol>
        ) : <p className="nex-subagent-empty">{t("agent.subagentNoSteps")}</p>}
      </section>

      {files.length > 0 && (
        <section className="nex-subagents-detail-section">
          <h4 className="nex-inspector-group-title">{t("inspector.subagentsChangedFilesHeading", { n: files.length })}</h4>
          <ul className="nex-subagents-changed-list">
            {files.map((file) => (
              <li key={file}>
                {onOpenFile && openableFiles.has(file) && parseFileTarget(file).path === file ? (
                  <button type="button" className="nex-subagents-changed-file" onClick={() => onOpenFile(file)}>
                    <code>{file}</code>
                  </button>
                ) : <code>{file}</code>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {error && (
        <section className="nex-subagents-detail-section" role="status">
          <h4 className="nex-inspector-group-title">{t("agent.subagentErrorHeading")}</h4>
          <p className="nex-subagent-error-text">{error}</p>
        </section>
      )}
    </article>
  );
}
