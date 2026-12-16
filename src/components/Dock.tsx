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

import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { useStrings } from "../lib/useLocale";
import ErrorBoundary from "./ErrorBoundary";
import IconButton from "./IconButton";
import NexoraMark from "./NexoraMark";
import Tooltip from "./Tooltip";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  PlusIcon,
  SidebarLeftIcon,
  SlidersIcon,
  StackIcon,
  TaskIcon,
} from "./icons";

export type DockPanel = "sessions" | "settings";

export interface DockSetupStep {
  id: "provider" | "workspace" | "git" | "terminal" | "skills";
  label: string;
  done: boolean;
  actionLabel?: string;
  onAction: () => void;
}

export interface DockSetupProps {
  visible: boolean;
  expanded: boolean;
  allRequiredDone: boolean;
  requiredDone: number;
  requiredTotal: number;
  requiredSteps: readonly DockSetupStep[];
  optionalSteps: readonly DockSetupStep[];
  onToggleExpanded: () => void;
  onCloseExpanded: () => void;
  onDismiss: () => void;
  onOpenFromRail: () => void;
}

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
  /** Inline "Setup your workspace" checklist above Settings (Stage 14 #39). */
  setup?: DockSetupProps;
}

interface RailButtonProps {
  label: string;
  tooltip: string;
  icon: ReactNode;
  emphasized?: boolean;
  isActive?: boolean;
  isExpandedTrigger?: boolean;
  hasAttention?: boolean;
  hasProgressDot?: boolean;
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
  hasProgressDot = false,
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
      {hasProgressDot && !hasAttention && (
        <span
          className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--text-3)]"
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
  setup,
}: DockProps) {
  const { t } = useStrings();
  const asideRef = useRef<HTMLElement>(null);
  const expanded =
    expandedProp !== undefined ? expandedProp : activePanel === "sessions";
  const [prevExpanded, setPrevExpanded] = useState(expanded);
  const [hasToggled, setHasToggled] = useState(false);
  if (prevExpanded !== expanded) {
    setPrevExpanded(expanded);
    if (!hasToggled) setHasToggled(true);
  }
  const transitionAttr = hasToggled ? "true" : undefined;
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

  // Escape closes the expanded setup checklist panel first (in both docked and
  // overlay modes). In overlay mode (< 1180px), a subsequent Escape or outside
  // pointerdown collapses the drawer, unless a modal dialog owns interaction.
  useEffect(() => {
    const setupPanelOpen = Boolean(expanded && setup?.visible && setup.expanded);
    if (!expanded || (!overlay && !setupPanelOpen)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      if (setupPanelOpen && setup) {
        event.preventDefault();
        setup.onCloseExpanded();
        return;
      }
      if (!overlay || !canDismissOverlay) return;
      event.preventDefault();
      handleCollapse();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!overlay || !canDismissOverlay) return;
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
    if (overlay) {
      window.addEventListener("pointerdown", onPointerDown);
    }
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (overlay) {
        window.removeEventListener("pointerdown", onPointerDown);
      }
    };
  });

  if (!expanded) {
    return (
      <aside
        ref={asideRef}
        aria-label={t("dock.aria")}
        data-sidebar-state="collapsed"
        data-sidebar-transition={transitionAttr}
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
          {setup && setup.visible && !setup.allRequiredDone && (
            <RailButton
              label={t("setup.title")}
              tooltip={`${t("setup.title")} (${setup.requiredDone}/${setup.requiredTotal})`}
              icon={<TaskIcon size={20} />}
              hasProgressDot
              onClick={setup.onOpenFromRail}
            />
          )}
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
      data-sidebar-transition={overlay ? undefined : transitionAttr}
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

      {setup && setup.visible && (
        <section className="nex-setup" aria-label={t("setup.title")}>
          <div className="nex-setup-card">
            <div className="nex-setup-header">
              <button
                type="button"
                className="nex-setup-toggle"
                aria-expanded={setup.expanded}
                onClick={setup.onToggleExpanded}
              >
                {setup.allRequiredDone && !setup.expanded ? (
                  <>
                    <CheckIcon size={16} className="nex-setup-ready-icon" />
                    <span className="nex-setup-label">{t("setup.ready")}</span>
                  </>
                ) : (
                  <>
                    <span className="nex-setup-label">{t("setup.title")}</span>
                    <span className="nex-setup-progress">
                      {setup.requiredDone}/{setup.requiredTotal}
                    </span>
                  </>
                )}
                <ChevronDownIcon
                  size={16}
                  className={cn(
                    "nex-setup-chevron",
                    setup.expanded && "is-open"
                  )}
                />
              </button>
              <button
                type="button"
                className="nex-setup-dismiss-icon"
                aria-label={t("setup.dismiss")}
                onClick={setup.onDismiss}
              >
                <CloseIcon size={16} />
              </button>
            </div>

            <div
              className="nex-setup-progress-track"
              role="progressbar"
              aria-label={t("setup.title")}
              aria-valuemin={0}
              aria-valuemax={setup.requiredTotal}
              aria-valuenow={setup.requiredDone}
            >
              <div
                className="nex-setup-progress-fill"
                style={{
                  transform: `scaleX(${
                    setup.requiredTotal > 0
                      ? Math.min(
                          1,
                          Math.max(0, setup.requiredDone / setup.requiredTotal)
                        )
                      : 0
                  })`,
                }}
              />
            </div>

            {setup.expanded && (
              <div className="nex-setup-body">
                <ul className="nex-setup-list">
                  {setup.requiredSteps.map((step) => (
                    <li
                      key={step.id}
                      className={cn("nex-setup-step", step.done && "is-done")}
                    >
                      {step.done ? (
                        <div className="nex-setup-step-row">
                          <span className="nex-setup-glyph" aria-hidden="true">
                            <CheckIcon size={16} className="nex-setup-check" />
                          </span>
                          <span className="nex-setup-step-label">
                            {step.label}
                          </span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="nex-setup-step-btn"
                          onClick={step.onAction}
                        >
                          <span className="nex-setup-glyph" aria-hidden="true">
                            <span className="nex-setup-dot" />
                          </span>
                          <span className="nex-setup-step-label">
                            {step.label}
                          </span>
                          {step.actionLabel && (
                            <span className="nex-setup-step-action">
                              {step.actionLabel}
                            </span>
                          )}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>

                {setup.optionalSteps.length > 0 && (
                  <>
                    <div className="nex-setup-section-label">
                      {t("setup.optional")}
                    </div>
                    <ul className="nex-setup-list">
                      {setup.optionalSteps.map((step) => (
                        <li
                          key={step.id}
                          className={cn(
                            "nex-setup-step",
                            step.done && "is-done"
                          )}
                        >
                          {step.done ? (
                            <div className="nex-setup-step-row">
                              <span
                                className="nex-setup-glyph"
                                aria-hidden="true"
                              >
                                <CheckIcon
                                  size={16}
                                  className="nex-setup-check"
                                />
                              </span>
                              <span className="nex-setup-step-label">
                                {step.label}
                              </span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="nex-setup-step-btn"
                              onClick={step.onAction}
                            >
                              <span
                                className="nex-setup-glyph"
                                aria-hidden="true"
                              >
                                <span className="nex-setup-dot" />
                              </span>
                              <span className="nex-setup-step-label">
                                {step.label}
                              </span>
                              {step.actionLabel && (
                                <span className="nex-setup-step-action">
                                  {step.actionLabel}
                                </span>
                              )}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
        </section>
      )}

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
