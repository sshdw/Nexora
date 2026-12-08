//! Background Tasks tab inside RightOverviewPanel (Stage 13 UI-PR 5, `#28`, `#33`).
//! Surfaces active & recent autonomous tasks (via `useTasks`) plus any live
//! streaming shell commands from the active conversation's agent runs, with
//! live elapsed time and one-click `Stop` action.

import { useEffect, useMemo, useState } from "react";

import type { AgentRunView } from "../../lib/useAgentRun";
import { useTasks } from "../../lib/useTasks";
import type { AgentTask } from "../../lib/tauri";
import { useStrings, type Strings } from "../../lib/useLocale";
import Button from "../Button";
import LoadingIndicator from "../LoadingIndicator";
import { Spinner } from "../ui/spinner";
import { CheckIcon, CloseIcon, TaskIcon } from "../icons";
import PanelEmptyState from "./PanelEmptyState";

export interface TasksTabProps {
  runs: readonly AgentRunView[];
  onOpenFullTasks?: () => void;
}

function formatElapsedSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}:${String(remMins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function taskStatusText(status: AgentTask["status"], t: Strings["t"]): string {
  switch (status) {
    case "pending":
      return t("task.statusPending");
    case "running":
      return t("task.statusRunning");
    case "completed":
      return t("task.statusCompleted");
    case "failed":
      return t("task.statusFailed");
    case "cancelled":
      return t("task.statusCancelled");
    default:
      return status;
  }
}

export default function TasksTab({ runs, onOpenFullTasks }: TasksTabProps) {
  const { t } = useStrings();
  const store = useTasks();
  const [stoppingId, setStoppingId] = useState<number | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  const liveCommands = useMemo(
    () =>
      runs.flatMap((run) =>
        (run.streaming_commands ?? []).map((cmd) => ({
          key: `${run.run_id}:${cmd.call_id}`,
          command: cmd.command,
          startedAt: cmd.started_at,
        }))
      ),
    [runs]
  );

  const activeTasks = useMemo(
    () =>
      store.tasks.filter(
        (view) =>
          view.task.status === "running" || view.task.status === "pending"
      ),
    [store.tasks]
  );

  const recentTasks = useMemo(
    () =>
      store.tasks.filter(
        (view) =>
          view.task.status !== "running" && view.task.status !== "pending"
      ),
    [store.tasks]
  );

  const hasLiveWork =
    liveCommands.length > 0 ||
    activeTasks.some((view) => view.task.status === "running");

  useEffect(() => {
    if (!hasLiveWork) return;
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasLiveWork]);

  const handleStop = async (taskId: number) => {
    setStoppingId(taskId);
    try {
      await store.stop(taskId);
    } finally {
      setStoppingId((current) => (current === taskId ? null : current));
    }
  };

  const activeCount = activeTasks.length + liveCommands.length;

  return (
    <div className="nex-inspector-scroll">
      <div className="nex-inspector-section-head">
        <h3 className="nex-inspector-group-title">
          {t("inspector.tasksActive", { n: activeCount })}
        </h3>
        {onOpenFullTasks && (
          <Button variant="quiet" size="sm" onClick={onOpenFullTasks}>
            {t("inspector.tasksManage")}
          </Button>
        )}
      </div>

      {store.error && (
        <p className="nex-composer-error" role="alert">
          {store.error}
        </p>
      )}

      {store.loading && store.tasks.length === 0 && liveCommands.length === 0 ? (
        <LoadingIndicator label={t("common.loading")} size="sm" />
      ) : activeCount === 0 && recentTasks.length === 0 ? (
        <PanelEmptyState
          icon={<TaskIcon size={20} />}
          title={t("inspector.tasksEmptyTitle")}
          description={t("inspector.tasksEmpty")}
        />
      ) : (
        <>
          {activeCount > 0 && (
            <ul className="nex-tasks-inspector-list">
              {liveCommands.map((cmd) => (
                <li key={cmd.key} className="nex-tasks-inspector-card">
                  <div className="nex-tasks-inspector-card-head">
                    <Spinner className="nex-tab-status-spinner" />
                    <span className="nex-tasks-inspector-card-title">
                      {cmd.command}
                    </span>
                    <span className="nex-tasks-inspector-elapsed">
                      {formatElapsedSeconds(nowSec - cmd.startedAt)}
                    </span>
                  </div>
                  <div className="nex-tasks-inspector-card-foot">
                    <span className="nex-tasks-inspector-status">
                      {t("inspector.tasksRunningCommand")}
                    </span>
                  </div>
                </li>
              ))}

              {activeTasks.map((view) => {
                const isRunning = view.task.status === "running";
                const doneSteps = view.steps.filter(
                  (s) => s.status === "completed"
                ).length;
                const elapsed = isRunning
                  ? formatElapsedSeconds(nowSec - view.task.created_at)
                  : null;
                return (
                  <li key={view.task.id} className="nex-tasks-inspector-card">
                    <div className="nex-tasks-inspector-card-head">
                      {isRunning && (
                        <Spinner className="nex-tab-status-spinner" />
                      )}
                      <span className="nex-tasks-inspector-card-title">
                        {view.task.title}
                      </span>
                      {elapsed && (
                        <span
                          className="nex-tasks-inspector-elapsed"
                          aria-label={t("inspector.tasksElapsed", {
                            time: elapsed,
                          })}
                        >
                          {elapsed}
                        </span>
                      )}
                    </div>
                    <div className="nex-tasks-inspector-card-foot">
                      <span className="nex-tasks-inspector-status">
                        {taskStatusText(view.task.status, t)}
                        {view.steps.length > 0
                          ? ` · ${t("task.progress", {
                              done: doneSteps,
                              total: view.steps.length,
                            })}`
                          : ""}
                      </span>
                      {isRunning && (
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={stoppingId === view.task.id}
                          onClick={() => void handleStop(view.task.id)}
                        >
                          {t("task.stop")}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {recentTasks.length > 0 && (
            <>
              <h3 className="nex-inspector-group-title">
                {t("inspector.tasksRecent", { n: recentTasks.length })}
              </h3>
              <ul className="nex-tasks-inspector-list">
                {recentTasks.map((view) => {
                  const duration = formatElapsedSeconds(
                    Math.max(0, view.task.updated_at - view.task.created_at)
                  );
                  const isCompleted = view.task.status === "completed";
                  const isFailed = view.task.status === "failed";
                  return (
                    <li key={view.task.id} className="nex-tasks-inspector-card">
                      <div className="nex-tasks-inspector-card-head">
                        <span
                          className={
                            "nex-tasks-inspector-status" +
                            (isCompleted
                              ? " is-completed"
                              : isFailed
                                ? " is-failed"
                                : "")
                          }
                          aria-hidden="true"
                        >
                          {isCompleted ? (
                            <CheckIcon size={16} />
                          ) : (
                            <CloseIcon size={16} />
                          )}
                        </span>
                        <span className="nex-tasks-inspector-card-title">
                          {view.task.title}
                        </span>
                        <span className="nex-tasks-inspector-elapsed">
                          {duration}
                        </span>
                      </div>
                      <div className="nex-tasks-inspector-card-foot">
                        <span className="nex-tasks-inspector-status">
                          {taskStatusText(view.task.status, t)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
