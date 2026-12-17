//! Compact clickable subagent row inside `AgentRunSteps` (`#25`, Stage 13 UI-PR 4).
//!
//! Replaces the pill-stuffed inline card with a single scannable row
//! (`[Icon] Title · Status · N steps ›`). When `onInspectSubagent` is wired
//! (UI-PR 5 Right Overview Panel -> Subagents), clicking opens that subagent
//! in the inspector; otherwise falls back to a clean inline disclosure.

import { memo, useId, useState } from "react";

import type { SubagentView } from "../../lib/useAgentRun";
import { tp, tr } from "../../lib/strings";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import { CheckIcon, ChevronRightIcon, CloseIcon, MinusIcon } from "../icons";
import { MatrixLoader } from "../MatrixLoader";

export interface SubagentCardProps {
  runId: number;
  subagent: SubagentView;
  onKillSubagent?: (runId: number, subagentId: string) => void;
  /** Ready to hook into UI-PR 5 Right Overview Panel -> Subagents. */
  onInspectSubagent?: (runId: number, subagentId: string) => void;
}

export function subagentStatusKey(status: string):
  | "agent.subagentStatusRunning"
  | "agent.subagentStatusCompleted"
  | "agent.subagentStatusFailed"
  | "agent.subagentStatusCancelled"
  | "agent.subagentStatusTimedOut"
  | "agent.subagentStatusUnavailable" {
  switch (status) {
    case "running":
      return "agent.subagentStatusRunning";
    case "completed":
      return "agent.subagentStatusCompleted";
    case "cancelled":
      return "agent.subagentStatusCancelled";
    case "timed_out":
      return "agent.subagentStatusTimedOut";
    case "finished_unknown":
      return "agent.subagentStatusUnavailable";
    default:
      return "agent.subagentStatusFailed";
  }
}

export function subagentResultHeadingKey(subagent: SubagentView) {
  return subagent.result_summary_generation !== undefined &&
    (subagent.turn_generation ?? 0) > subagent.result_summary_generation
    ? "inspector.subagentsPreviousResult"
    : "agent.subagentResultHeading";
}

export function SubagentStatusGlyph({ status }: { status: string }) {
  return (
    <span className="nex-subagents-status-icon" aria-hidden="true">
      {status === "running" ? <MatrixLoader className="nex-tab-status-spinner" /> :
        status === "completed" ? <CheckIcon size={16} /> :
          status === "finished_unknown" ? <MinusIcon size={16} /> : <CloseIcon size={16} />}
    </span>
  );
}

function SubagentCard({
  runId,
  subagent,
  onKillSubagent,
  onInspectSubagent,
}: SubagentCardProps) {
  const { locale, t } = useStrings();
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const isRunning = subagent.status === "running";
  const statusText = t(subagentStatusKey(subagent.status));
  const stepsText = tp(locale, "steps", subagent.steps_taken);

  const handleRowClick = () => {
    if (onInspectSubagent) {
      onInspectSubagent(runId, subagent.subagent_id);
      return;
    }
    setExpanded((prev) => !prev);
  };

  return (
    <article
      className={onInspectSubagent ? "nex-subagent-card is-compact" : "nex-subagent-card"}
      data-subagent-id={subagent.subagent_id}
      data-subagent-status={subagent.status}
    >
      <div className="nex-subagent-header">
        <button
          type="button"
          className="nex-subagent-toggle"
          aria-label={
            onInspectSubagent
              ? tr(locale, "agent.subagentInspectAria", {
                  title: subagent.title,
                })
              : undefined
          }
          aria-description={onInspectSubagent ? `${statusText} · ${stepsText}` : undefined}
          aria-expanded={onInspectSubagent ? undefined : expanded}
          aria-controls={onInspectSubagent ? undefined : bodyId}
          onClick={handleRowClick}
        >
          <SubagentStatusGlyph status={subagent.status} />
          <span className="nex-subagent-title">{subagent.title}</span>
          <span className="nex-subagent-meta">
            {!onInspectSubagent && <>
              <span>{statusText}</span>
              <span aria-hidden="true">·</span>
            </>}
            <span>{stepsText}</span>
            {!onInspectSubagent && subagent.patch_conflict && <>
              <span aria-hidden="true">·</span>
              <span className="nex-subagent-conflict-text">{t("agent.subagentPatchConflict")}</span>
            </>}
          </span>
          <span
            className="nex-subagent-chevron"
            aria-hidden="true"
            data-expanded={!onInspectSubagent && expanded ? "true" : "false"}
          >
            <ChevronRightIcon size={16} />
          </span>
        </button>

        {!onInspectSubagent && isRunning && onKillSubagent && (
          <div className="nex-subagent-actions">
            <Button
              variant="quiet"
              size="sm"
              aria-label={tr(locale, "agent.subagentStopAria", {
                title: subagent.title,
              })}
              onClick={() => onKillSubagent(runId, subagent.subagent_id)}
            >
              {t("agent.subagentStop")}
            </Button>
          </div>
        )}
      </div>

      {!onInspectSubagent && expanded && (
        <div id={bodyId} className="nex-subagent-body">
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

          {subagent.result_summary && (
            <div className="nex-subagent-summary">
              <div className="nex-subagent-section-label">
                {t(subagentResultHeadingKey(subagent))}
              </div>
              <p className="nex-subagent-summary-text">
                {subagent.result_summary}
              </p>
            </div>
          )}

          {subagent.error && (
            <div className="nex-subagent-error" role="status">
              <div className="nex-subagent-section-label">
                {t("agent.subagentErrorHeading")}
              </div>
              <p className="nex-subagent-error-text">{subagent.error}</p>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export default memo(SubagentCard);
