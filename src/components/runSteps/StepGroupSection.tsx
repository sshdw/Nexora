//! Repeated-calls group row (AC-208 split, per the review §3.1 plan — moved
//! verbatim from `AgentRunSteps.tsx`): the group header carries the SAME
//! action/target line as a single row plus a count; expanding restores the
//! same `StepSection` rows in the same order behind `hidden`.

import { memo, useState } from "react";

import type { FileCheckpoint } from "../../lib/tauri";
import type { AgentStepView } from "../../lib/useAgentRun";
import { tp } from "../../lib/strings";
import { useStrings } from "../../lib/useLocale";
import { ChevronRightIcon } from "../icons";
import { isFailedStatus, isProtectedRow, stepTarget, verifyWord } from "./labels";
import type { StepGroup } from "./grouping";
import { StepLine, StepSection } from "./StepSection";

/** Repeated calls, one line, expandable list (MAP row 8, P3 acceptance).
 *
 *  The group header carries the SAME action/target line as a single row
 *  plus a count, so a repeat reads as the fact it is ("Read ×6 src/a.ts")
 *  rather than six near-identical lines. Expanding restores the SAME
 *  `StepSection` elements in the SAME order with their own open state
 *  intact — the `hidden` attribute, never a conditional mount, for the
 *  same reason the run-level fold uses it.
 *
 *  A group with a failed member is never collapsed by default: the failure
 *  has to stay findable (SYSTEM §8 "failure stays findable"), so it opens
 *  itself once and stays open until the reader closes it. */
export const StepGroupSection = memo(function StepGroupSection({
  group,
  fade,
  live,
  runId,
  timelineId,
  onExpandStep,
  onCollapseStep,
  checkpointForStep,
  onRevertCheckpoint,
  revertDisabled = false,
  revertingKey,
}: {
  group: StepGroup;
  fade: string;
  live: boolean;
  runId: number;
  timelineId: string;
  onExpandStep?: (runId: number, seq: number) => void;
  onCollapseStep?: (runId: number, seq: number) => void;
  checkpointForStep?: (step: AgentStepView) => FileCheckpoint | null;
  onRevertCheckpoint?: (
    checkpoint: FileCheckpoint,
    origin: HTMLButtonElement
  ) => void;
  revertDisabled?: boolean;
  revertingKey?: string | null;
}) {
  const { locale, t } = useStrings();
  const head: AgentStepView = group.steps[0];
  const hasFailure = group.steps.some(isProtectedRow);
  const [open, setOpen] = useState(hasFailure);
  const n = group.steps.length;
  const target = stepTarget(head);
  // A failure can arrive after a successful group has already mounted
  // closed. Represent it in the header without forcing the group open.
  const failure = group.steps.find(isFailedStatus);
  const failureWord = failure ? verifyWord(failure.status, live, locale) : null;
  const disclosureLabel = t(open ? "agent.repeatedHide" : "agent.repeatedShow", {
    n: tp(locale, "toolCalls", n),
    target: target?.text ?? "",
  });
  return (
    <div
      className={fade ? `nex-agent-step ${fade}` : "nex-agent-step"}
      data-step-seq={head.seq}
    >
      <button
        type="button"
        className="nex-agent-step-header nex-agent-step-header-group"
        aria-expanded={open}
        aria-controls={timelineId}
        aria-label={
          failureWord ? `${disclosureLabel}: ${failureWord}` : disclosureLabel
        }
        onClick={() => setOpen((v) => !v)}
      >
        <StepLine step={failure ?? head} live={live} locale={locale} />
        <span className="nex-agent-step-count nex-tag-mono">
          {t("agent.repeatedCalls", { n })}
        </span>
        <span className="nex-agent-step-chevron" aria-hidden="true">
          <ChevronRightIcon size={16} />
        </span>
      </button>
      {/* Preserve each row's disclosure state while the group is folded. */}
      <div
        className="nex-agent-step-group nex-agent-details"
        id={timelineId}
        hidden={!open}
        inert={!open}
      >
        {group.steps.map((step) => {
          const cp = checkpointForStep ? checkpointForStep(step) : null;
          return (
            <StepSection
              key={`${runId}-${step.seq}`}
              step={step}
              // A repeat's members are never auto-opened: the group line
              // already said what happened, and opening all six buries the
              // rest of the timeline.
              defaultOpen={false}
              fade=""
              live={live}
              runId={runId}
              onExpandStep={onExpandStep}
              onCollapseStep={onCollapseStep}
              checkpoint={cp}
              onRevertCheckpoint={onRevertCheckpoint}
              revertDisabled={revertDisabled}
              reverting={cp !== null && revertingKey === `file:${cp.id}`}
            />
          );
        })}
      </div>
    </div>
  );
});
