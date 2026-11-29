//! Full-height 52px Left Rail Dock — Stage 13 (`CFS-3`, `#33`).
//!
//! Persistent primary navigation rail glued to the left edge of the window:
//! Top cluster: monochrome NexoraMark + New + Sessions (with live attention
//! dot when background runs need approval). Bottom cluster: Settings.
//! `Activity / Tasks` is retired from the Dock (`#33`) — live run indicators
//! live directly on Sessions rows and ConversationTabs.
//!
//! Geometry: `width: var(--dock-width)` (`52px` in `src/index.css`), full
//! viewport height on `--bg-surface-1` with `1px solid var(--border)` right
//! seam. Active destination shows a `2px × 16px` left `--tick` and
//! `--bg-elevated` icon state. Single Portal `<Tooltip side="right">` (no
//! native `title`).

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { useStrings } from "../lib/useLocale";
import NexoraMark from "./NexoraMark";
import Tooltip from "./Tooltip";
import { PlusIcon, SlidersIcon, StackIcon } from "./icons";

export type DockPanel = "sessions" | "settings";

export interface DockProps {
  /** Panel currently open; drives `active` fill + `aria-expanded`. */
  activePanel?: DockPanel | null;
  /** Pending approval / attention count surfaced on the Sessions button. */
  attentionCount?: number;
  /** New command — never a destination, never `active`. */
  onNew?: () => void;
  /** Opens / closes a dock panel. */
  onPanelToggle?: (panel: DockPanel) => void;
}

interface DockButtonProps {
  id: string;
  kind: "command" | "panel";
  panel?: DockPanel;
  label: string;
  tooltip: string;
  icon: ReactNode;
  emphasized?: boolean;
  isActive?: boolean;
  hasAttention?: boolean;
  onClick?: () => void;
}

function DockButton({
  kind,
  panel,
  label,
  tooltip,
  icon,
  emphasized = false,
  isActive = false,
  hasAttention = false,
  onClick,
}: DockButtonProps) {
  const expanded = kind === "panel" && isActive;

  const button = (
    <button
      type="button"
      data-dock-trigger={kind === "panel" ? panel : undefined}
      aria-expanded={kind === "panel" ? expanded : undefined}
      aria-controls={kind === "panel" ? `nex-dock-panel-${panel}` : undefined}
      aria-label={label}
      className={cn(
        "relative flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-transparent outline-none [&_svg]:pointer-events-none [&_svg]:shrink-0",
        "transition-[transform,background-color,color,border-color] [transition-duration:var(--motion-duration-hover)] [transition-timing-function:var(--ease-out)]",
        "active:scale-[var(--motion-scale-press)] motion-reduce:active:scale-none",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:z-10",
        expanded
          ? "bg-[var(--bg-elevated)] border-[var(--border)] text-foreground"
          : emphasized
            ? "bg-[var(--bg-surface-2)] border-[var(--hairline-soft)] text-foreground hover:bg-[var(--bg-elevated)]"
            : "bg-transparent text-muted-foreground hover:bg-[var(--bg-surface-2)] hover:text-foreground"
      )}
      onClick={onClick}
    >
      {expanded && (
        <span
          aria-hidden="true"
          className="absolute -left-[var(--space-xs)] top-1/2 -translate-y-1/2 h-4 w-[2px] rounded-full bg-[var(--tick)]"
        />
      )}
      <span
        className="inline-flex items-center justify-center"
        aria-hidden="true"
      >
        {icon}
      </span>
      {hasAttention && (
        <span
          className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--state-warn)]"
          aria-hidden="true"
        />
      )}
    </button>
  );

  // Suppress the tooltip while this panel is expanded: the drawer sits right
  // beside the trigger and would be overlapped by a focus-retained tooltip.
  if (expanded) return button;

  return (
    <Tooltip label={tooltip} portal side="right">
      {button}
    </Tooltip>
  );
}

export default function Dock({
  activePanel = null,
  attentionCount = 0,
  onNew,
  onPanelToggle,
}: DockProps) {
  const { t } = useStrings();
  const isActive = (panel: DockPanel) => activePanel === panel;
  const hasAttention = attentionCount > 0;
  const sessionsLabel = hasAttention
    ? t("dock.sessionsNeedsYou", { count: attentionCount })
    : t("dock.sessions");

  return (
    <nav
      role="navigation"
      aria-label={t("dock.aria")}
      className="nex-dock fixed inset-y-0 left-0 z-[var(--nex-sys-z-popover)] flex flex-col items-center justify-between bg-[var(--bg-surface-1)] border-r border-[var(--border)] py-[var(--space-sm)] px-[var(--space-xs)]"
      style={{ width: "var(--dock-width)" }}
    >
      <div className="flex flex-col items-center gap-[var(--space-1-5)]">
        <span
          className="flex size-9 items-center justify-center mb-[var(--space-xxs)]"
          aria-hidden="true"
        >
          <NexoraMark className="nex-logo" width={20} height={20} alt="" />
        </span>
        {/* New — command, never active */}
        <DockButton
          id="new"
          kind="command"
          label={t("dock.new")}
          tooltip={t("dock.new")}
          icon={<PlusIcon size={20} />}
          emphasized
          onClick={onNew}
        />
        {/* Sessions — history & live run status drawer */}
        <DockButton
          id="sessions"
          kind="panel"
          panel="sessions"
          label={sessionsLabel}
          tooltip={sessionsLabel}
          icon={<StackIcon size={20} />}
          isActive={isActive("sessions")}
          hasAttention={hasAttention}
          onClick={() => onPanelToggle?.("sessions")}
        />
      </div>

      <div className="flex flex-col items-center gap-[var(--space-1-5)] mt-auto">
        {/* Settings — pinned bottom */}
        <DockButton
          id="settings"
          kind="panel"
          panel="settings"
          label={t("dock.settings")}
          tooltip={t("dock.settings")}
          icon={<SlidersIcon size={20} />}
          isActive={isActive("settings")}
          onClick={() => onPanelToggle?.("settings")}
        />
      </div>
    </nav>
  );
}
