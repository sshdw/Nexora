//! Collapsible 6-tab Right Overview Panel (`CFS-1`, Stage 13 UI-PR 5).
//!
//! - Docked (`>= 1180px`): `400px` default (`320–560px` resizable via left drag
//!   handle without ever animating `width`), `--bg-surface-1`, `border-left`.
//! - Overlay (`< 1180px`): `380px` right-edge drawer (`@starting-style` GPU
//!   `translateX` + `opacity`, `--nex-sys-elevation-level1`), Escape closes.
//! - 6 tabs (`0ms` swap): `Review / Diff`, `Files`, `Terminal`, `Subagents`,
//!   `Background Tasks`, `Context`. Keeps `Terminal` PTY mounted across tab
//!   switches while the panel stays open.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import type { AgentRunView } from "../lib/useAgentRun";
import { useStrings } from "../lib/useLocale";
import { useReducedMotion } from "../lib/useReducedMotion";
import IconButton from "./IconButton";
import Tooltip from "./Tooltip";
import {
  CloseIcon,
  DiffIcon,
  FolderIcon,
  GaugeIcon,
  RobotIcon,
  TaskIcon,
  TerminalIcon,
} from "./icons";
import ContextTab from "./inspector/ContextTab";
import DiffTab from "./inspector/DiffTab";
import FilesTab, { type FileDeepLink } from "./inspector/FilesTab";
import SubagentsTab, {
  type SubagentSelection,
} from "./inspector/SubagentsTab";
import TasksTab from "./inspector/TasksTab";
import TerminalTab from "./inspector/TerminalTab";

export type InspectorTab =
  | "diff"
  | "files"
  | "terminal"
  | "subagents"
  | "tasks"
  | "context";

export const INSPECTOR_WIDTH_MIN = 320;
export const INSPECTOR_WIDTH_DEFAULT = 400;
export const INSPECTOR_WIDTH_MAX = 560;
const PANEL_EXIT_MS = 140;

export interface RightOverviewPanelProps {
  open: boolean;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onClose: () => void;
  /** True below 1180px: renders as a 380px fixed overlay drawer. */
  overlay: boolean;
  /** Current docked width in pixels (`320..560`). */
  width: number;
  onWidthChange: (width: number) => void;
  /** Dynamic ceiling so dragging never squeezes the center thread below 440px. */
  maxDockedWidth?: number;
  conversationId: number | null;
  workspaceRoot: string | null;
  runs: readonly AgentRunView[];
  selectedSubagent: SubagentSelection | null;
  onSelectSubagent: (selection: SubagentSelection | null) => void;
  onKillSubagent?: (runId: number, subagentId: string) => void;
  onLoadRunSteps?: (runId: number) => void;
  targetFile?: FileDeepLink | null;
  onOpenFile: (path: string) => void;
  selectedProvider?: string | null;
  selectedModel?: string | null;
  contextRevision?: string;
  onContextCompacted?: () => void;
  onSendToAgent?: (prompt: string) => void;
  onOpenFullTasks?: () => void;
}

const TAB_ORDER: readonly InspectorTab[] = [
  "diff",
  "files",
  "terminal",
  "subagents",
  "tasks",
  "context",
];

function clampWidth(value: number, maxWidth: number): number {
  const ceiling = Math.max(
    INSPECTOR_WIDTH_MIN,
    Math.min(INSPECTOR_WIDTH_MAX, maxWidth)
  );
  return Math.max(INSPECTOR_WIDTH_MIN, Math.min(ceiling, Math.round(value)));
}

export default function RightOverviewPanel({
  open,
  activeTab,
  onTabChange,
  onClose,
  overlay,
  width,
  onWidthChange,
  maxDockedWidth = INSPECTOR_WIDTH_MAX,
  conversationId,
  workspaceRoot,
  runs,
  selectedSubagent,
  onSelectSubagent,
  onKillSubagent,
  onLoadRunSteps,
  targetFile = null,
  onOpenFile,
  selectedProvider = null,
  selectedModel = null,
  contextRevision = "",
  onContextCompacted,
  onSendToAgent,
  onOpenFullTasks,
}: RightOverviewPanelProps) {
  const { t } = useStrings();
  const reducedMotion = useReducedMotion();
  const [rendered, setRendered] = useState(open);
  const [resizing, setResizing] = useState(false);
  const [terminalActivated, setTerminalActivated] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);

  // Keep mounted through the 140ms exit transition (#69) unless reduced motion
  // is active, in which case unmount immediately with zero lingering timers.
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (reducedMotion) {
      setRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), PANEL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, rendered, reducedMotion]);

  // Activate the PTY terminal on first visit and keep it alive across tab
  // switches while the overview panel stays open; reset on panel close.
  useEffect(() => {
    if (!open) {
      setTerminalActivated(false);
      return;
    }
    if (activeTab === "terminal") {
      setTerminalActivated(true);
    }
  }, [open, activeTab]);

  // Escape closes overlay drawer when no modal dialog owns focus.
  useEffect(() => {
    if (!open || !overlay) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, overlay, onClose]);

  const activeSubagentCount = useMemo(
    () =>
      runs.reduce(
        (sum, run) =>
          sum +
          (run.subagents ?? []).filter((sub) => sub.status === "running")
            .length,
        0
      ),
    [runs]
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (overlay || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: width,
      };
      setResizing(true);
    },
    [overlay, width]
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const delta = drag.startX - event.clientX;
      onWidthChange(clampWidth(drag.startWidth + delta, maxDockedWidth));
    },
    [maxDockedWidth, onWidthChange]
  );

  const finishResize = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      dragStateRef.current = null;
      setResizing(false);
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    },
    []
  );

  const handleResizeKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (overlay) return;
      const step = event.shiftKey ? 32 : 16;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onWidthChange(clampWidth(width + step, maxDockedWidth));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onWidthChange(clampWidth(width - step, maxDockedWidth));
      } else if (event.key === "Home") {
        event.preventDefault();
        onWidthChange(INSPECTOR_WIDTH_MIN);
      } else if (event.key === "End") {
        event.preventDefault();
        onWidthChange(clampWidth(INSPECTOR_WIDTH_MAX, maxDockedWidth));
      }
    },
    [maxDockedWidth, onWidthChange, overlay, width]
  );

  const focusTabAt = (index: number) => {
    const count = TAB_ORDER.length;
    const nextIdx = ((index % count) + count) % count;
    const nextTab = TAB_ORDER[nextIdx];
    if (!nextTab) return;
    tabRefs.current[nextIdx]?.focus();
    onTabChange(nextTab);
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        event.preventDefault();
        focusTabAt(index + 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        event.preventDefault();
        focusTabAt(index - 1);
        break;
      case "Home":
        event.preventDefault();
        focusTabAt(0);
        break;
      case "End":
        event.preventDefault();
        focusTabAt(TAB_ORDER.length - 1);
        break;
    }
  };

  if (!rendered || (!open && reducedMotion)) return null;

  const effectiveWidth = clampWidth(width, maxDockedWidth);
  const tabMeta: Record<
    InspectorTab,
    {
      label: string;
      shortLabel: string;
      icon: React.ReactNode;
      count?: number;
    }
  > = {
    diff: {
      label: t("inspector.tabDiff"),
      shortLabel: t("inspector.tabDiffShort"),
      icon: <DiffIcon size={16} />,
    },
    files: {
      label: t("inspector.tabFiles"),
      shortLabel: t("inspector.tabFilesShort"),
      icon: <FolderIcon size={16} />,
    },
    terminal: {
      label: t("inspector.tabTerminal"),
      shortLabel: t("inspector.tabTerminalShort"),
      icon: <TerminalIcon size={16} />,
    },
    subagents: {
      label: t("inspector.tabSubagents"),
      shortLabel: t("inspector.tabSubagentsShort"),
      icon: <RobotIcon size={16} />,
      count: activeSubagentCount > 0 ? activeSubagentCount : undefined,
    },
    tasks: {
      label: t("inspector.tabTasks"),
      shortLabel: t("inspector.tabTasksShort"),
      icon: <TaskIcon size={16} />,
    },
    context: {
      label: t("inspector.tabContext"),
      shortLabel: t("inspector.tabContextShort"),
      icon: <GaugeIcon size={16} />,
    },
  };

  return (
    <aside
      className={
        "nex-inspector" +
        (overlay ? " is-overlay" : " is-docked") +
        (resizing ? " is-resizing" : "")
      }
      style={overlay ? undefined : { width: `${effectiveWidth}px` }}
      aria-label={t("inspector.regionAria")}
      data-mode={overlay ? "overlay" : "docked"}
      data-state={open ? "open" : "closed"}
      inert={!open}
    >
      {!overlay && (
        <button
          type="button"
          className="nex-inspector-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("inspector.resizeAria")}
          aria-valuemin={INSPECTOR_WIDTH_MIN}
          aria-valuemax={Math.max(
            INSPECTOR_WIDTH_MIN,
            Math.min(INSPECTOR_WIDTH_MAX, maxDockedWidth)
          )}
          aria-valuenow={effectiveWidth}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onKeyDown={handleResizeKeyDown}
        />
      )}

      <header className="nex-inspector-head">
        <div
          className="nex-inspector-tabs"
          role="tablist"
          aria-label={t("inspector.tabsAria")}
        >
          {TAB_ORDER.map((tabId, index) => {
            const meta = tabMeta[tabId];
            const selected = activeTab === tabId;
            const button = (
              <button
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`nex-inspector-tab-${tabId}`}
                aria-controls={`nex-inspector-panel-${tabId}`}
                aria-selected={selected}
                aria-label={meta.label}
                tabIndex={selected ? 0 : -1}
                className={"nex-inspector-tab" + (selected ? " is-active" : "")}
                onClick={() => onTabChange(tabId)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {meta.icon}
                {selected && (
                  <span className="nex-inspector-tab-label">
                    {meta.shortLabel}
                  </span>
                )}
                {meta.count !== undefined && (
                  <span className="nex-inspector-tab-count" aria-hidden="true">
                    {meta.count}
                  </span>
                )}
              </button>
            );

            return (
              <Tooltip key={tabId} label={meta.label} portal side="bottom">
                {button}
              </Tooltip>
            );
          })}
        </div>

        <span className="nex-inspector-close">
          <IconButton
            size="sm"
            tooltipPortal
            tooltipSide="bottom"
            tooltipAlign="end"
            label={t("inspector.close")}
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </IconButton>
        </span>
      </header>

      <div className="nex-inspector-content">
        {activeTab === "diff" && (
          <div
            id="nex-inspector-panel-diff"
            role="tabpanel"
            aria-labelledby="nex-inspector-tab-diff"
            className="nex-inspector-pane"
          >
            <DiffTab onClose={onClose} onSendToAgent={onSendToAgent} />
          </div>
        )}

        {activeTab === "files" && (
          <div
            id="nex-inspector-panel-files"
            role="tabpanel"
            aria-labelledby="nex-inspector-tab-files"
            className="nex-inspector-pane"
          >
            <FilesTab
              workspaceRoot={workspaceRoot}
              conversationId={conversationId}
              targetFile={targetFile?.workspaceRoot === workspaceRoot ? targetFile : null}
            />
          </div>
        )}

        {terminalActivated && (
          <div
            id="nex-inspector-panel-terminal"
            role="tabpanel"
            aria-labelledby="nex-inspector-tab-terminal"
            className="nex-inspector-pane"
            hidden={activeTab !== "terminal"}
          >
            <TerminalTab
              mounted={terminalActivated}
              active={activeTab === "terminal"}
              onClose={onClose}
              selectedProvider={selectedProvider}
              selectedModel={selectedModel}
            />
          </div>
        )}

        {activeTab === "subagents" && (
          <div
            id="nex-inspector-panel-subagents"
            role="tabpanel"
            aria-labelledby="nex-inspector-tab-subagents"
            className="nex-inspector-pane"
          >
            <SubagentsTab
              workspaceRoot={workspaceRoot}
              runs={runs}
              selected={selectedSubagent}
              onSelect={onSelectSubagent}
              onKillSubagent={onKillSubagent}
              onLoadRunSteps={onLoadRunSteps}
              onOpenFile={onOpenFile}
            />
          </div>
        )}

        {activeTab === "tasks" && (
          <div
            id="nex-inspector-panel-tasks"
            role="tabpanel"
            aria-labelledby="nex-inspector-tab-tasks"
            className="nex-inspector-pane"
          >
            <TasksTab runs={runs} onOpenFullTasks={onOpenFullTasks} />
          </div>
        )}

        {activeTab === "context" && (
          <div
            id="nex-inspector-panel-context"
            role="tabpanel"
            aria-labelledby="nex-inspector-tab-context"
            className="nex-inspector-pane"
          >
            <ContextTab
              key={conversationId ?? "none"}
              conversationId={conversationId}
              selectedConnectionId={selectedProvider}
              selectedModel={selectedModel}
              revision={contextRevision}
              onCompacted={onContextCompacted}
            />
          </div>
        )}
      </div>
    </aside>
  );
}
