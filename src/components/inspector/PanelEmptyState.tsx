//! Shared understated monochrome empty state for Right Overview Panel tabs
//! (Stage 13 UI-PR 5 refactor). Keeps icon, title, and optional 1-line hint
//! aligned on the panel's 16px grid with flat neutral restraint.

import type { ReactNode } from "react";

export interface PanelEmptyStateProps {
  icon: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  /** Tighter vertical padding for split-pane sub-regions (e.g. Files list). */
  compact?: boolean;
}

export default function PanelEmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
}: PanelEmptyStateProps) {
  return (
    <div
      className={"nex-panel-empty" + (compact ? " is-compact" : "")}
      role="status"
    >
      <span className="nex-panel-empty-icon" aria-hidden="true">
        {icon}
      </span>
      <p className="nex-panel-empty-title">{title}</p>
      {description && <p className="nex-panel-empty-desc">{description}</p>}
      {action && <div className="nex-panel-empty-action">{action}</div>}
    </div>
  );
}
