//! Sessions panel — Stage 14 PR 2 (`#46` compact one-line rows).
//!
//! Searchable history list anchored in the collapsible left sidebar. Displays
//! compact 32px single-line rows with leading live run indicators (12px
//! monochrome Spinner for active runs; 6px `--state-warn` dot with tooltip and
//! `aria-label` for parked approval runs), inline-flex vertically centered
//! search magnifier, unclipped 2px×16px left `--tick` on the active row, and
//! zero-shift hover/focus-within swap between right-aligned relative time and
//! single Portal `<Tooltip>` hover actions on a solid `--bg-surface-2` plate.

import { useMemo, useRef, useState } from "react";

import { formatRelativeTime } from "../lib/format";
import type { Conversation } from "../lib/tauri";
import type { SessionLiveStatus } from "../lib/useLiveSessionStatuses";
import { useStrings } from "../lib/useLocale";
import ConfirmDialog from "./ConfirmDialog";
import IconButton from "./IconButton";
import Toolbar from "./Toolbar";
import Tooltip from "./Tooltip";
import { Spinner } from "./ui/spinner";
import {
  ArchiveIcon,
  ChevronRightIcon,
  CloseIcon,
  ExportIcon,
  PencilIcon,
  SearchIcon,
  TrashIcon,
  UnarchiveIcon,
} from "./icons";

export interface SessionsPanelProps {
  conversations: readonly Conversation[];
  loading: boolean;
  activeId: number | null;
  /** Live execution / approval statuses keyed by conversation id. */
  liveStatuses?: Readonly<Record<number, SessionLiveStatus>>;
  /** A rename/archive/restore/delete is in flight. */
  busy?: boolean;
  onOpen: (id: number) => void;
  onExport: (id: number) => void;
  onRename: (id: number, title: string) => Promise<boolean>;
  onArchive: (id: number) => Promise<boolean>;
  onRestore: (id: number) => Promise<boolean>;
  onDelete: (id: number) => Promise<boolean>;
}

export default function SessionsPanel({
  conversations,
  loading,
  activeId,
  liveStatuses,
  busy = false,
  onOpen,
  onExport,
  onRename,
  onArchive,
  onRestore,
  onDelete,
}: SessionsPanelProps) {
  const { t, locale } = useStrings();
  const [query, setQuery] = useState("");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);
  const rowRefs = useRef(new Map<number, HTMLButtonElement>());
  const skipBlur = useRef(false);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return conversations;
    return conversations.filter((c) => c.title.toLowerCase().includes(needle));
  }, [conversations, query]);

  const active = filtered.filter((c) => c.status === "active");
  const archived = filtered.filter((c) => c.status !== "active");
  const showArchived = archivedExpanded || query.trim() !== "";

  const returnFocus = (id: number) => {
    window.setTimeout(() => rowRefs.current.get(id)?.focus(), 0);
  };

  const beginRename = (conversation: Conversation) => {
    skipBlur.current = false;
    setRenameDraft(conversation.title);
    setRenamingId(conversation.id);
  };

  const cancelRename = (id: number, restoreFocus = true) => {
    skipBlur.current = false;
    setRenamingId(null);
    setRenameDraft("");
    if (restoreFocus) returnFocus(id);
  };

  const commitRename = async (
    conversation: Conversation,
    restoreFocus: boolean
  ) => {
    if (skipBlur.current) {
      skipBlur.current = false;
      return;
    }
    const next = renameDraft.trim();
    if (next === "" || next === conversation.title) {
      cancelRename(conversation.id, restoreFocus);
      return;
    }
    if (restoreFocus) skipBlur.current = true;
    setRenamingId(null);
    setRenameDraft("");
    await onRename(conversation.id, next);
    if (restoreFocus) returnFocus(conversation.id);
  };

  const row = (conversation: Conversation) => {
    const isCurrent = conversation.id === activeId;
    const isArchived = conversation.status !== "active";
    const renaming = renamingId === conversation.id;
    const liveStatus = liveStatuses?.[conversation.id] ?? null;

    return (
      <li key={conversation.id} className="nex-sessions-item">
        {renaming ? (
          <div className="nex-sessions-row is-renaming">
            <input
              className="nex-sessions-rename-input"
              value={renameDraft}
              aria-label={t("list.renameAria")}
              autoFocus
              onChange={(event) => setRenameDraft(event.target.value)}
              onBlur={() => void commitRename(conversation, false)}
              onKeyDown={(event) => {
                // shortcut:rename.commit / shortcut:rename.cancel.
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commitRename(conversation, true);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelRename(conversation.id);
                }
              }}
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              ref={(element) => {
                if (element === null) rowRefs.current.delete(conversation.id);
                else rowRefs.current.set(conversation.id, element);
              }}
              className={"nex-sessions-row" + (isCurrent ? " is-current" : "")}
              aria-current={isCurrent ? "true" : undefined}
              onClick={() => onOpen(conversation.id)}
            >
              {liveStatus === "running" ? (
                <Tooltip portal side="top" label={t("dock.sessionsRunning")}>
                  <Spinner
                    className="size-3 nex-sessions-status-spinner"
                    role="img"
                    aria-hidden={undefined}
                    aria-label={t("dock.sessionsRunning")}
                  />
                </Tooltip>
              ) : liveStatus === "approval" ? (
                <Tooltip portal side="top" label={t("dock.sessionsApproval")}>
                  <span
                    className="nex-sessions-status-dot is-approval"
                    role="img"
                    aria-label={t("dock.sessionsApproval")}
                  />
                </Tooltip>
              ) : null}
              <span className="nex-sessions-row-title">
                {conversation.title}
              </span>
              <span className="nex-sessions-row-meta">
                {formatRelativeTime(conversation.updated_at, locale)}
              </span>
            </button>
            <div className="nex-sessions-row-actions">
              <Toolbar
                label={t("list.itemActions", { title: conversation.title })}
                className="nex-sessions-actions"
              >
                <IconButton
                  size="sm"
                  className="size-[26px]"
                  tooltipPortal
                  tooltipSide="top"
                  label={t("list.actionRename")}
                  disabled={busy}
                  onClick={() => beginRename(conversation)}
                >
                  <PencilIcon />
                </IconButton>
                {isArchived ? (
                  <IconButton
                    size="sm"
                    className="size-[26px]"
                    tooltipPortal
                    tooltipSide="top"
                    label={t("list.actionRestore")}
                    disabled={busy}
                    onClick={() => void onRestore(conversation.id)}
                  >
                    <UnarchiveIcon />
                  </IconButton>
                ) : (
                  <IconButton
                    size="sm"
                    className="size-[26px]"
                    tooltipPortal
                    tooltipSide="top"
                    label={t("list.actionArchive")}
                    disabled={busy}
                    onClick={() => void onArchive(conversation.id)}
                  >
                    <ArchiveIcon />
                  </IconButton>
                )}
                <IconButton
                  size="sm"
                  className="size-[26px]"
                  tooltipPortal
                  tooltipSide="top"
                  label={t("list.actionExport")}
                  disabled={busy}
                  onClick={() => onExport(conversation.id)}
                >
                  <ExportIcon />
                </IconButton>
                <IconButton
                  size="sm"
                  className="size-[26px]"
                  tooltipPortal
                  tooltipSide="top"
                  danger
                  label={t("list.actionDelete")}
                  disabled={busy}
                  onClick={() => setPendingDelete(conversation)}
                >
                  <TrashIcon />
                </IconButton>
              </Toolbar>
            </div>
          </>
        )}
      </li>
    );
  };

  return (
    <div className="nex-sessions">
      <div className="nex-sessions-search">
        <div className="nex-sessions-search-field">
          <SearchIcon
            className="nex-sessions-search-icon"
            aria-hidden="true"
          />
          <input
            className="nex-sessions-search-input"
            type="search"
            data-dock-panel-autofocus
            value={query}
            placeholder={t("dock.sessionsFilter")}
            aria-label={t("dock.sessionsFilter")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query !== "" && (
            <button
              type="button"
              className="nex-sessions-search-clear"
              aria-label={t("dock.clearFilter")}
              onClick={() => setQuery("")}
            >
              <CloseIcon size={16} />
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <p className="nex-dock-panel-note">{t("common.loading")}</p>
      ) : filtered.length === 0 ? (
        <p className="nex-dock-panel-note">
          {conversations.length === 0
            ? t("dock.sessionsEmpty")
            : t("dock.sessionsNoMatch")}
        </p>
      ) : (
        <div className="nex-sessions-scroll">
          {active.length > 0 && (
            <>
              <p className="nex-dock-panel-group">{t("common.active")}</p>
              <ul className="nex-sessions-list">{active.map(row)}</ul>
            </>
          )}
          {archived.length > 0 && (
            <>
              <button
                type="button"
                className="nex-sessions-group-toggle"
                aria-expanded={showArchived}
                onClick={() => setArchivedExpanded((prev) => !prev)}
              >
                <span className="nex-sessions-group-chevron" aria-hidden="true">
                  <ChevronRightIcon size={16} />
                </span>
                <span>
                  {t("dock.archivedCount", { count: archived.length })}
                </span>
              </button>
              {showArchived && (
                <ul className="nex-sessions-list">{archived.map(row)}</ul>
              )}
            </>
          )}
        </div>
      )}

      {pendingDelete !== null && (
        <ConfirmDialog
          title={t("dock.sessionsDeleteTitle")}
          body={t("dock.sessionsDeleteBody", { title: pendingDelete.title })}
          confirmLabel={t("dock.sessionsDeleteConfirm")}
          danger
          busy={busy}
          onConfirm={() => {
            const id = pendingDelete.id;
            setPendingDelete(null);
            void onDelete(id);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}
