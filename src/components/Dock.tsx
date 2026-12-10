//! Unified Collapsible Left Sidebar — Stage 13 (`CFS-3`, `left-sidebar-spec.md`).
//!
//! Single full-height `<aside className="nex-sidebar">` glued to the left edge
//! (`100vh`, `--bg-surface-1`, borderless in docked mode so it flows into the
//! outer shell frame; `1px solid var(--border)` in overlay mode) with two
//! clean states:
//!   - **Expanded (`256px`, `--sidebar-width`):** `40px` top header
//!     (`NexoraMark` + `"Nexora"` + `Ctrl+B` collapse toggle), full-width
//!     `+ New Conversation` (`36px`), scrollable `SessionsPanel` body, and
//!     `Settings` pinned in the `44px` bottom footer.
//!   - **Collapsed (`52px`, `--dock-width`):** integer-snapped `pl-[7px] pr-[8px]`
//!     3-icon rail (`NexoraMark`/expand, `+` New, `Sessions` w/ `--state-warn`
//!     attention dot, and `Settings` pinned at bottom). Zero `Activity / Tasks`.
//!
//! Below `1180px`, expanding renders the `256px` sidebar as an overlay drawer
//! (`--nex-sys-elevation-level1`, `@starting-style` GPU `translateX` + `opacity`)
//! while a `52px` rail spacer keeps `.nex-main` steady with zero stage reflow.

import { useEffect, useRef, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { useStrings } from "../lib/useLocale";
import ErrorBoundary from "./ErrorBoundary";
import IconButton from "./IconButton";
import NexoraMark from "./NexoraMark";
import Tooltip from "./Tooltip";
import { PlusIcon, SidebarLeftIcon, SlidersIcon, StackIcon } from "./icons";

export type DockPanel = "sessions" | "settings";

export interface DockProps {
  /** Whether the unified sidebar is expanded (`256px`) or collapsed (`52px` rail). */
  expanded?: boolean;
  /** True below `1180px` when expanded: renders as a fixed overlay drawer. */
  overlay?: boolean;
  /** False while a modal launched from inside the overlay (e.g. Export) owns interaction. */
  canDismissOverlay?: boolean;
  /** Whether Settings is currently open (drives active highlight). */
  settingsActive?: boolean;
  /** Legacy panel prop kept for isolated Dock tests; maps `"sessions"` -> expanded. */
  activePanel?: DockPanel | null;
  /** Pending approval / attention count surfaced on the collapsed Sessions button. */
  attentionCount?: number;
  /** New Conversation command — never active. */
  onNew?: () => void;
  /** Toggles expanded <-> collapsed (`Ctrl+B` or rail/header button). */
  onToggleExpanded?: () => void;
  /** Collapses the sidebar (used by narrow overlay Escape / outside click). */
  onCollapse?: () => void;
  /** Opens Settings. */
  onOpenSettings?: () => void;
  /** Legacy panel toggle callback for isolated callers. */
  onPanelToggle?: (panel: DockPanel) => void;
  /** Scrollable Sessions list rendered inside the expanded sidebar body. */
  sessions?: ReactNode;
}

interface RailButtonProps {
  label: string;
  tooltip: string;
  icon: ReactNode;
  emphasized?: boolean;
  isActive?: boolean;
  isExpandedTrigger?: boolean;
  hasAttention?: boolean;
  dataSidebarToggle?: "expand" | "collapse";
  dataDockTrigger?: DockPanel;
  onClick?: () => void;
}

function RailButton({
  label,
  tooltip,
  icon,
  emphasized = false,
  isActive = false,
  isExpandedTrigger = false,
  hasAttention = false,
  dataSidebarToggle,
  dataDockTrigger,
  onClick,
}: RailButtonProps) {
  const button = (
    <button
      type="button"
      aria-expanded={isExpandedTrigger ? isActive : undefined}
      aria-label={label}
      data-sidebar-toggle={dataSidebarToggle}
      data-dock-trigger={dataDockTrigger}
      className={cn(
        "relative flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-transparent outline-none [&_svg]:pointer-events-none [&_svg]:shrink-0",
        "transition-[transform,background-color,color,border-color] [transition-duration:var(--motion-duration-hover)] [transition-timing-function:var(--ease-out)]",
        "active:scale-[var(--motion-scale-press)] motion-reduce:active:scale-none",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:z-10",
        isActive
          ? "bg-[var(--bg-elevated)] border-[var(--border)] text-foreground"
          : emphasized
            ? "bg-[var(--bg-surface-2)] border-[var(--hairline-soft)] text-foreground hover:bg-[var(--bg-elevated)]"
            : "bg-transparent text-muted-foreground hover:bg-[var(--bg-surface-2)] hover:text-foreground"
      )}
      onClick={onClick}
    >
      {isActive && (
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

  return (
    <Tooltip label={tooltip} portal side="right" align="center">
      {button}
    </Tooltip>
  );
}

export function LeftSidebar({
  expanded: expandedProp,
  overlay = false,
  canDismissOverlay = true,
  settingsActive: settingsActiveProp,
  activePanel = null,
  attentionCount = 0,
  onNew,
  onToggleExpanded,
  onCollapse,
  onOpenSettings,
  onPanelToggle,
  sessions,
}: DockProps) {
  const { t } = useStrings();
  const asideRef = useRef<HTMLElement>(null);
  const expanded =
    expandedProp !== undefined ? expandedProp : activePanel === "sessions";
  const settingsActive =
    settingsActiveProp !== undefined
      ? settingsActiveProp
      : activePanel === "settings";
  const hasAttention = attentionCount > 0;
  const sessionsLabel = hasAttention
    ? t("dock.sessionsNeedsYou", { count: attentionCount })
    : t("dock.sessions");

  const handleToggle = () => {
    if (onToggleExpanded) {
      onToggleExpanded();
    } else {
      onPanelToggle?.("sessions");
    }
  };

  const handleCollapse = () => {
    if (onCollapse) {
      onCollapse();
    } else if (onToggleExpanded) {
      onToggleExpanded();
    } else {
      onPanelToggle?.("sessions");
    }
  };

  const handleOpenSettings = () => {
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      onPanelToggle?.("settings");
    }
  };

  // Overlay mode (< 1180px): Escape or outside pointerdown collapses the drawer,
  // unless a modal dialog on top owns interaction.
  useEffect(() => {
    if (!expanded || !overlay) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!canDismissOverlay) return;
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      handleCollapse();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!canDismissOverlay) return;
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      const target = event.target as Node | null;
      if (target === null) return;
      if (asideRef.current?.contains(target)) return;
      handleCollapse();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  });

  if (!expanded) {
    return (
      <aside
        ref={asideRef}
        aria-label={t("dock.aria")}
        data-sidebar-state="collapsed"
        className="nex-sidebar nex-dock is-collapsed bg-[var(--bg-surface-1)] pl-[7px] pr-[8px]"
      >
        <div className="flex flex-col items-center gap-[var(--space-1-5)]">
          <Tooltip
            label={t("dock.expandSidebar")}
            portal
            side="right"
            align="center"
          >
            <button
              type="button"
              aria-label={t("dock.expandSidebar")}
              aria-expanded={false}
              onClick={handleToggle}
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-transparent text-foreground outline-none",
                "transition-[transform,background-color] [transition-duration:var(--motion-duration-hover)] [transition-timing-function:var(--ease-out)]",
                "hover:bg-[var(--bg-surface-2)] active:scale-[var(--motion-scale-press)] motion-reduce:active:scale-none",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              )}
            >
              <NexoraMark className="nex-logo" width={20} height={20} alt="" />
            </button>
          </Tooltip>
          <RailButton
            label={t("dock.new")}
            tooltip={t("dock.newConversation")}
            icon={<PlusIcon size={20} />}
            emphasized
            onClick={onNew}
          />
          <RailButton
            label={sessionsLabel}
            tooltip={sessionsLabel}
            icon={<StackIcon size={20} />}
            isExpandedTrigger
            isActive={false}
            hasAttention={hasAttention}
            dataSidebarToggle="expand"
            dataDockTrigger="sessions"
            onClick={handleToggle}
          />
        </div>

        <div className="flex flex-col items-center gap-[var(--space-1-5)] mt-auto">
          <RailButton
            label={t("dock.settings")}
            tooltip={t("dock.settings")}
            icon={<SlidersIcon size={20} />}
            isExpandedTrigger
            isActive={settingsActive}
            onClick={handleOpenSettings}
          />
        </div>
      </aside>
    );
  }

  const expandedAside = (
    <aside
      ref={asideRef}
      aria-label={t("dock.aria")}
      data-sidebar-state={overlay ? "overlay" : "expanded"}
      className={cn(
        "nex-sidebar nex-dock is-expanded bg-[var(--bg-surface-1)]",
        overlay && "is-overlay"
      )}
    >
      <header className="nex-sidebar-head">
        <span className="nex-sidebar-brand">
          <NexoraMark
            className="nex-logo nex-sidebar-brand-mark"
            width={18}
            height={18}
            alt=""
          />
          <span className="nex-sidebar-brand-name">Nexora</span>
        </span>
        <IconButton
          label={t("dock.collapseSidebar")}
          size="sm"
          tooltipPortal
          tooltipSide="bottom"
          tooltipAlign="end"
          aria-expanded={true}
          data-sidebar-toggle="collapse"
          onClick={handleToggle}
        >
          <SidebarLeftIcon size={16} />
        </IconButton>
      </header>

      <div className="nex-sidebar-actions">
        <button
          type="button"
          className="nex-sidebar-new-btn"
          onClick={onNew}
        >
          <PlusIcon size={16} />
          <span>{t("dock.newConversation")}</span>
        </button>
      </div>

      <div className="nex-sidebar-body">
        <ErrorBoundary>{sessions}</ErrorBoundary>
      </div>

      <footer className="nex-sidebar-footer">
        <button
          type="button"
          className={cn(
            "nex-sidebar-footer-btn",
            settingsActive && "is-active"
          )}
          aria-expanded={settingsActive}
          onClick={handleOpenSettings}
        >
          <SlidersIcon size={16} />
          <span>{t("dock.settings")}</span>
        </button>
      </footer>
    </aside>
  );

  if (overlay) {
    return (
      <>
        <div className="nex-sidebar-rail-spacer" aria-hidden="true" />
        {expandedAside}
      </>
    );
  }

  return expandedAside;
}

export default LeftSidebar;
