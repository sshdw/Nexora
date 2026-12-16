//! Permanent 40px top tab strip — Stage 13 (`UI-PR 2`).
//!
//! Renders open session tabs with `0ms` instant switching, `2px` bottom
//! `--tick` on the active tab, live lifecycle indicators (running monochrome
//! `Spinner`, pending approval `--state-warn` dot, completed unread dot on
//! background tabs), and aligned trailing `[Split]` + `[Overview]` controls.
//! Uses custom Portal `<Tooltip>` (zero native HTML `title=` tooltips).

import { useEffect, useRef } from "react";

import type { SessionLiveStatus } from "../lib/useLiveSessionStatuses";
import { useStrings } from "../lib/useLocale";
import Button from "./Button";
import IconButton from "./IconButton";
import Tooltip from "./Tooltip";
import { MatrixLoader } from "./MatrixLoader";
import { CloseIcon, InspectorIcon } from "./icons";

export interface TabEntry {
  id: number;
  title: string;
  archived: boolean;
  /** Live execution / completion state for this conversation tab. */
  liveStatus?: SessionLiveStatus | null;
}

export interface ConversationTabsProps {
  tabs: TabEntry[];
  activeId: number | null;
  splitId: number | null;
  onActivate: (id: number) => void;
  onClose: (id: number) => void;
  splitOpen: boolean;
  onToggleSplit: () => void;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
}

export default function ConversationTabs({
  tabs,
  activeId,
  splitId,
  onActivate,
  onClose,
  splitOpen,
  onToggleSplit,
  inspectorOpen = false,
  onToggleInspector,
}: ConversationTabsProps) {
  const { t } = useStrings();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const tabIdentity = tabs.map((tab) => tab.id).join(",");
  useEffect(() => {
    const ids = tabIdentity.length === 0 ? [] : tabIdentity.split(",");
    const index = activeId === null ? -1 : ids.indexOf(String(activeId));
    if (index !== -1) {
      tabRefs.current[index]?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
    }
  }, [tabIdentity, activeId]);

  const focusTab = (index: number) => {
    const count = tabs.length;
    const next = ((index % count) + count) % count;
    tabRefs.current[next]?.focus();
    const tab = tabs[next];
    if (tab && tab.id !== activeId) onActivate(tab.id);
  };

  // shortcut:tabstrip.move / shortcut:tabstrip.edges — scoped keys stay inline.
  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        event.preventDefault();
        focusTab(index + 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        event.preventDefault();
        focusTab(index - 1);
        break;
      case "Home":
        event.preventDefault();
        focusTab(0);
        break;
      case "End":
        event.preventDefault();
        focusTab(tabs.length - 1);
        break;
    }
  };

  return (
    <div
      className="nex-tabstrip"
      role="region"
      aria-label={t("tabs.region")}
      data-tauri-drag-region
    >
      <div
        className="nex-tabstrip-list"
        role={tabs.length > 0 ? "tablist" : undefined}
        aria-label={tabs.length > 0 ? t("tabs.list") : undefined}
        data-tauri-drag-region
      >
        {tabs.map((tab, index) => {
          const selected = tab.id === activeId;
          const inSplit = tab.id === splitId;
          const status = tab.liveStatus ?? null;
          const showUnread = status === "unread" && !selected;
          const statusSuffix =
            status === "running"
              ? t("tabs.runningSuffix")
              : status === "approval"
                ? t("tabs.approvalSuffix")
                : showUnread
                  ? t("tabs.unreadSuffix")
                  : "";
          return (
            <div
              key={tab.id}
              role="presentation"
              className={
                "nex-tab nex-tab-enter" + (selected ? " is-active" : "")
              }
            >
              <button
                ref={(element) => {
                  tabRefs.current[index] = element;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-label={
                  tab.title +
                  statusSuffix +
                  (inSplit ? t("tabs.inSplitSuffix") : "") +
                  (tab.archived ? t("tabs.archivedSuffix") : "")
                }
                tabIndex={selected ? undefined : -1}
                className="nex-tab-label"
                onClick={() => onActivate(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {status === "running" ? (
                  <MatrixLoader
                    className="nex-tab-status-spinner"
                    aria-hidden="true"
                  />
                ) : status === "approval" ? (
                  <span
                    className="nex-tab-status-dot is-approval"
                    aria-hidden="true"
                  />
                ) : showUnread ? (
                  <span
                    className="nex-tab-status-dot is-unread"
                    aria-hidden="true"
                  />
                ) : null}
                <span className="nex-tab-text">{tab.title}</span>
                {inSplit && (
                  <span className="nex-tab-split-mark" aria-hidden="true">
                    2
                  </span>
                )}
              </button>
              <IconButton
                size="sm"
                tooltipPortal
                label={t("tabs.closeTab", { title: tab.title })}
                className="nex-tab-close"
                onClick={() => onClose(tab.id)}
              >
                <CloseIcon />
              </IconButton>
            </div>
          );
        })}
      </div>
      <div className="nex-tabstrip-actions">
        <Tooltip label={t("tabs.splitTitle")} portal side="bottom">
          <Button
            variant="quiet"
            size="sm"
            onClick={onToggleSplit}
            aria-pressed={splitOpen}
            disabled={
              !splitOpen &&
              (activeId === null || !tabs.some((tab) => tab.id !== activeId))
            }
          >
            {splitOpen ? t("app.splitClose") : t("app.split")}
          </Button>
        </Tooltip>
        {onToggleInspector && (
          <Tooltip
            label={t("inspector.toggleTooltip")}
            portal
            side="bottom"
            align="end"
          >
            <Button
              variant="quiet"
              size="sm"
              onClick={onToggleInspector}
              aria-pressed={inspectorOpen}
              data-inspector-toggle=""
            >
              <InspectorIcon size={16} />
              {t("inspector.toggleLabel")}
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
