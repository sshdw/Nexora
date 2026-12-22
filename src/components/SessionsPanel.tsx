//! Sessions panel — Stage 14 PR 2 & PR 3 (`#46` compact one-line rows +
//! `#35` Projects grouping reusing `conversations.workspace_root`).
//!
//! Searchable history list anchored in the collapsible left sidebar. Displays:
//!   - `PROJECTS` section: collapsible project groups from the workspace roots
//!     registry plus any orphan `workspace_root` found on active conversations,
//!     sorted active project first, then most recent `updated_at` desc, then
//!     registry order; `Show N more` after 5 rows; persisted collapse state in
//!     `localStorage["nexora.projects.collapsed"]`.
//!   - `CONVERSATIONS` section: active unbound rows (`workspace_root == null`).
//!   - `ARCHIVED (N)` global collapsible section below `CONVERSATIONS`.

import { useEffect, useMemo, useRef, useState } from "react";

import { formatRelativeTime } from "../lib/format";
import type { Conversation } from "../lib/tauri";
import type { ProjectRegistryStatus } from "../lib/useWorkspace";
import type { SessionLiveStatus } from "../lib/useLiveSessionStatuses";
import { useStrings } from "../lib/useLocale";
import ConfirmDialog from "./ConfirmDialog";
import IconButton from "./IconButton";
import Toolbar from "./Toolbar";
import Tooltip from "./Tooltip";
import { MatrixLoader } from "./MatrixLoader";
import {
  ArchiveIcon,
  ChevronRightIcon,
  CloseIcon,
  ExportIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
  UnarchiveIcon,
} from "./icons";

export const PROJECTS_COLLAPSED_STORAGE_KEY = "nexora.projects.collapsed";
export const PROJECTS_VISIBLE_LIMIT = 5;

function readCollapsedProjects(): Set<string> {
  try {
    const raw = window.localStorage.getItem(PROJECTS_COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === "string")
    );
  } catch {
    return new Set();
  }
}

function writeCollapsedProjects(collapsed: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(
      PROJECTS_COLLAPSED_STORAGE_KEY,
      JSON.stringify([...collapsed])
    );
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

function splitPathSegments(path: string): string[] {
  return path.split(/[/\\]+/).filter((part) => part.length > 0);
}

function projectBasename(path: string): string {
  const parts = splitPathSegments(path);
  return parts[parts.length - 1] ?? path;
}

function projectParent(path: string): string | null {
  const parts = splitPathSegments(path);
  return parts.length >= 2 ? (parts[parts.length - 2] ?? null) : null;
}

function buildProjectLabels(paths: readonly string[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const key = projectBasename(path).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const path of paths) {
    const base = projectBasename(path);
    if ((counts.get(base.toLowerCase()) ?? 0) > 1) {
      const parent = projectParent(path);
      labels.set(path, parent ? `${base} · ${parent}` : path);
    } else {
      labels.set(path, base);
    }
  }
  return labels;
}

export interface SessionsPanelProps {
  conversations: readonly Conversation[];
  loading: boolean;
  activeId: number | null;
  /** Registered workspace roots (`roots_list`). */
  workspaceRoots?: readonly string[];
  /** Status of the authoritative read; only a complete read enables writes. */
  projectsStatus: ProjectRegistryStatus;
  onRetryProjects?: () => void;
  /** Currently active global workspace root (`get_workspace_root`). */
  activeWorkspaceRoot?: string | null;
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
  /** Open folder picker and register a new project root (`roots_add`). */
  onAddProject?: () => void | Promise<unknown>;
  /** Create a new conversation stamped with `workspaceRoot`. */
  onNewInProject?: (workspaceRoot: string) => void | Promise<unknown>;
  /** Switch active global workspace root to `workspaceRoot`. */
  onSelectProject?: (workspaceRoot: string) => void | Promise<unknown>;
  /** Unregister `workspaceRoot` from the workspace registry (`roots_remove`). */
  onRemoveProject?: (workspaceRoot: string) => void | Promise<unknown>;
}

interface ProjectGroup {
  path: string;
  label: string;
  registered: boolean;
  isActive: boolean;
  conversations: Conversation[];
  latestUpdatedAt: number;
  registryOrder: number;
}

export default function SessionsPanel({
  conversations,
  loading,
  activeId,
  workspaceRoots = [],
  projectsStatus,
  onRetryProjects,
  activeWorkspaceRoot = null,
  liveStatuses,
  busy = false,
  onOpen,
  onExport,
  onRename,
  onArchive,
  onRestore,
  onDelete,
  onAddProject,
  onNewInProject,
  onSelectProject,
  onRemoveProject,
}: SessionsPanelProps) {
  const { t, locale } = useStrings();
  const projectsLoading = projectsStatus === "loading";
  const projectsPartial = projectsStatus === "partial";
  const projectsUnavailable = projectsStatus === "unavailable";
  const projectWritesEnabled = projectsStatus === "complete";
  const [query, setQuery] = useState("");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    readCollapsedProjects()
  );
  const [expandedMoreProjects, setExpandedMoreProjects] = useState<Set<string>>(
    () => new Set()
  );
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);
  const rowRefs = useRef(new Map<number, HTMLButtonElement>());
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const projectHeads = useRef(new Map<string, HTMLButtonElement>());
  const addAction = useRef<HTMLSpanElement | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    path: string | null;
    origin: Element | null;
  } | null>(null);
  const skipBlur = useRef(false);

  // Registration updates arrive asynchronously. Honor the user's new focus
  // if they navigated elsewhere while the picker or backend was open.
  useEffect(() => {
    if (!focusRequest || busy) return;
    const focused = document.activeElement;
    if (focused === document.body || focused === focusRequest.origin) {
      const row = focusRequest.path ? projectHeads.current.get(focusRequest.path) : undefined;
      (row ?? addAction.current?.querySelector("button"))?.focus();
    }
    setFocusRequest(null);
  }, [focusRequest, busy]);

  const trimmedQuery = query.trim();
  const isFiltering = trimmedQuery !== "";

  useEffect(() => {
    if (openMenuPath === null) return;
    if (!projectWritesEnabled) {
      setOpenMenuPath(null);
      return;
    }
    menuContainerRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuContainerRef.current?.contains(target)) return;
      setOpenMenuPath(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [openMenuPath, projectWritesEnabled]);

  const filtered = useMemo(() => {
    const needle = trimmedQuery.toLowerCase();
    if (needle === "") return conversations;
    return conversations.filter((c) => c.title.toLowerCase().includes(needle));
  }, [conversations, trimmedQuery]);

  const activeAll = useMemo(
    () => conversations.filter((c) => c.status === "active"),
    [conversations]
  );
  const activeFiltered = useMemo(
    () => filtered.filter((c) => c.status === "active"),
    [filtered]
  );
  const archived = useMemo(
    () => filtered.filter((c) => c.status !== "active"),
    [filtered]
  );

  const { projectGroups, unboundActive } = useMemo(() => {
    const registryIndex = new Map<string, number>();
    workspaceRoots.forEach((root, idx) => {
      const trimmed = root.trim();
      if (trimmed !== "" && !registryIndex.has(trimmed)) {
        registryIndex.set(trimmed, idx);
      }
    });

    const allPaths: string[] = [...registryIndex.keys()];
    const seen = new Set<string>(allPaths);
    const latestByRoot = new Map<string, number>();

    for (const c of activeAll) {
      const root = c.workspace_root?.trim() ?? "";
      if (root === "") continue;
      if (!seen.has(root)) {
        seen.add(root);
        allPaths.push(root);
      }
      const prev = latestByRoot.get(root) ?? -1;
      if (c.updated_at > prev) latestByRoot.set(root, c.updated_at);
    }

    const filteredByRoot = new Map<string, Conversation[]>();
    const unbound: Conversation[] = [];
    for (const c of activeFiltered) {
      const root = c.workspace_root?.trim() ?? "";
      if (root === "") {
        unbound.push(c);
      } else {
        const list = filteredByRoot.get(root);
        if (list) list.push(c);
        else filteredByRoot.set(root, [c]);
      }
    }

    const labels = buildProjectLabels(allPaths);
    const normalizedActiveRoot = activeWorkspaceRoot?.trim() || null;

    const groups: ProjectGroup[] = [];
    allPaths.forEach((path, idx) => {
      const items = filteredByRoot.get(path) ?? [];
      if (isFiltering && items.length === 0) return;
      groups.push({
        path,
        label: labels.get(path) ?? projectBasename(path),
        registered: registryIndex.has(path),
        isActive: normalizedActiveRoot !== null && path === normalizedActiveRoot,
        conversations: items,
        latestUpdatedAt: latestByRoot.get(path) ?? -1,
        registryOrder: registryIndex.get(path) ?? allPaths.length + idx,
      });
    });

    groups.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      if (a.latestUpdatedAt !== b.latestUpdatedAt) {
        return b.latestUpdatedAt - a.latestUpdatedAt;
      }
      return a.registryOrder - b.registryOrder;
    });

    return { projectGroups: groups, unboundActive: unbound };
  }, [
    workspaceRoots,
    activeAll,
    activeFiltered,
    activeWorkspaceRoot,
    isFiltering,
  ]);

  const showArchived = archivedExpanded || isFiltering;
  const hasAnyContent =
    projectGroups.length > 0 || unboundActive.length > 0 || archived.length > 0;
  const showProjectsSection =
    projectGroups.length > 0 || projectsPartial || projectsUnavailable ||
    (!isFiltering && onAddProject !== undefined);

  const toggleProjectCollapsed = (path: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      writeCollapsedProjects(next);
      return next;
    });
  };

  const expandMoreForProject = (path: string) => {
    setExpandedMoreProjects((prev) => {
      const next = new Set(prev);
      next.add(path);
      return next;
    });
  };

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
                  <MatrixLoader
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

  const renderProjectGroup = (group: ProjectGroup) => {
    const isExpanded = isFiltering || !collapsedProjects.has(group.path);
    const isMenuOpen = openMenuPath === group.path;
    const showAll = isFiltering || expandedMoreProjects.has(group.path);
    const visibleConversations = showAll
      ? group.conversations
      : group.conversations.slice(0, PROJECTS_VISIBLE_LIMIT);
    const remaining = group.conversations.length - visibleConversations.length;
    // All registry writes (including choosing an active root) can replace
    // the registry. Don't offer them when only part of it was readable.
    const hasMenuActions = projectWritesEnabled && (
      (onSelectProject !== undefined && !group.isActive) ||
      (onRemoveProject !== undefined && group.registered)
    );
    const hasHeaderActions = onNewInProject !== undefined || hasMenuActions;

    return (
      <div
        key={group.path}
        className="nex-project-group"
        data-project-path={group.path}
      >
        <div
          ref={isMenuOpen ? menuContainerRef : undefined}
          onKeyDown={(event) => {
            if (isMenuOpen && event.key === "Escape") {
              // The menu dismisses first, before the narrow sidebar's Escape handler.
              event.preventDefault();
              event.stopPropagation();
              setOpenMenuPath(null);
              menuTrigger.current?.focus();
            }
          }}
          onBlur={(event) => {
            if (isMenuOpen && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
              setOpenMenuPath(null);
            }
          }}
          className={"nex-project-head-wrap" + (isMenuOpen ? " is-menu-open" : "")}
        >
          <Tooltip portal side="top" label={group.path}>
            <button
              type="button"
              className="nex-project-head"
              ref={(node) => {
                if (node) projectHeads.current.set(group.path, node);
                else projectHeads.current.delete(group.path);
              }}
              aria-expanded={isExpanded}
              onClick={() => toggleProjectCollapsed(group.path)}
            >
              <span className="nex-project-chevron" aria-hidden="true">
                <ChevronRightIcon size={16} />
              </span>
              <span className="nex-project-folder" aria-hidden="true">
                <FolderIcon size={16} />
              </span>
              <span className="nex-project-name">{group.label}</span>
              <span className="nex-project-count">
                {group.conversations.length}
              </span>
            </button>
          </Tooltip>
          {hasHeaderActions && (
            <div className="nex-project-actions">
              {onNewInProject && (
                <IconButton
                  size="sm"
                  className="size-[26px]"
                  tooltipPortal
                  tooltipSide="top"
                  label={t("dock.projectNewChat", { name: group.label })}
                  disabled={busy}
                  onClick={() => {
                    setOpenMenuPath(null);
                    void onNewInProject(group.path);
                  }}
                >
                  <PlusIcon />
                </IconButton>
              )}
              {hasMenuActions && (
                <IconButton
                  size="sm"
                  className="size-[26px]"
                  tooltipPortal
                  tooltipSide="top"
                  label={t("dock.projectMenu", { name: group.label })}
                  aria-haspopup="menu"
                  aria-expanded={isMenuOpen}
                  disabled={busy}
                  onClick={(event) => {
                    menuTrigger.current = event.currentTarget;
                    setOpenMenuPath((prev) => prev === group.path ? null : group.path);
                  }}
                >
                  <MoreHorizontalIcon />
                </IconButton>
              )}
            </div>
          )}
          {isMenuOpen && hasMenuActions && (
            <div
              role="menu"
              aria-label={t("dock.projectMenu", { name: group.label })}
              className="nex-project-menu"
            >
              {onSelectProject && !group.isActive && (
                <button
                  type="button"
                  role="menuitem"
                  className="nex-project-menu-item"
                  onClick={async () => {
                    const origin = document.activeElement;
                    setOpenMenuPath(null);
                    await onSelectProject(group.path);
                    setFocusRequest({ path: group.path, origin });
                  }}
                >
                  {t("dock.projectSetActive")}
                </button>
              )}
              {onRemoveProject && group.registered && (
                <button
                  type="button"
                  role="menuitem"
                  className="nex-project-menu-item is-danger"
                  onClick={async () => {
                    const origin = document.activeElement;
                    setOpenMenuPath(null);
                    const result = await onRemoveProject(group.path);
                    const next = projectGroups.find(({ path }) => path !== group.path);
                    setFocusRequest({ path: result === null ? group.path : next?.path ?? null, origin });
                  }}
                >
                  {t("dock.projectRemove")}
                </button>
              )}
            </div>
          )}
        </div>
        {isExpanded && visibleConversations.length > 0 && (
          <div className="nex-project-body">
            <ul className="nex-sessions-list">
              {visibleConversations.map(row)}
            </ul>
            {remaining > 0 && (
              <button
                type="button"
                className="nex-project-show-more"
                onClick={() => expandMoreForProject(group.path)}
              >
                {t("dock.projectShowMore", { count: remaining })}
              </button>
            )}
          </div>
        )}
      </div>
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
      ) : !hasAnyContent && !showProjectsSection ? (
        <p className="nex-dock-panel-note">
          {conversations.length === 0
            ? t("dock.sessionsEmpty")
            : t("dock.sessionsNoMatch")}
        </p>
      ) : (
        <div className="nex-sessions-scroll">
          {showProjectsSection && (
            <>
              <div className="nex-projects-section-head">
                <p className="nex-dock-panel-group nex-projects-section-label">
                  {t("dock.projectsGroup")}
                </p>
                {onAddProject && (
                  <span className="nex-projects-section-action" ref={addAction}>
                    <IconButton
                      size="sm"
                      className="size-[24px]"
                      tooltipPortal
                      tooltipSide="top"
                      tooltipAlign="end"
                      label={t("dock.addProject")}
                      disabled={busy || !projectWritesEnabled}
                      onClick={async (event) => {
                        const origin = event.currentTarget;
                        const roots = await onAddProject();
                        if (Array.isArray(roots) && typeof roots[0] === "string") {
                          setFocusRequest({ path: roots[0], origin });
                        }
                      }}
                    >
                      <PlusIcon />
                    </IconButton>
                  </span>
                )}
              </div>
              {projectsLoading ? (
                <p className="nex-dock-panel-note" role="status">{t("common.loading")}</p>
              ) : projectsPartial || projectsUnavailable ? (
                <div className="nex-dock-panel-note" role="status">
                  {t(projectsPartial ? "dock.projectsPartial" : "dock.projectsUnavailable")}{" "}
                  {onRetryProjects && (
                    <button type="button" className="nex-project-show-more" onClick={onRetryProjects}>
                      {t("common.retry")}
                    </button>
                  )}
                </div>
              ) : projectGroups.length === 0 && !isFiltering ? (
                <p className="nex-dock-panel-note">{t("dock.projectsEmpty")}</p>
              ) : null}
              {projectGroups.length > 0 && (
                <div className="nex-projects-list">
                  {projectGroups.map(renderProjectGroup)}
                </div>
              )}
            </>
          )}

          {unboundActive.length > 0 && (
            <>
              <p className="nex-dock-panel-group">
                {t("dock.conversationsGroup")}
              </p>
              <ul className="nex-sessions-list">{unboundActive.map(row)}</ul>
            </>
          )}

          {!hasAnyContent && !projectsLoading && !projectsPartial && !projectsUnavailable && (
            <p className="nex-dock-panel-note">
              {conversations.length === 0
                ? t("dock.sessionsEmpty")
                : t("dock.sessionsNoMatch")}
            </p>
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
