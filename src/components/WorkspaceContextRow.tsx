//! Workspace control row (D3 / R5-06 / R6-03 / Stage 14 #36).
//!
//! One line above the composer card, housing two adjacent ghost pills:
//!   1. Workspace folder selector (active root, MRU, registered roots, Choose folder…).
//!   2. Git branch selector (active global workspace root's branch / detached HEAD,
//!      lazy branch list, search, dirty-tree & merge-in-progress guards, inline create).
//!
//! Data honesty:
//!   - no root → folder trigger says so; no git read and no branch pill,
//!   - non-git folder or unborn HEAD → folder pill only (branch pill hidden),
//!   - detached HEAD (`branch === null` with commits) → `detached` pill with
//!     "Not on a branch" tooltip; switching allowed,
//!   - branch switch/create broadcasts `nexora:git-changed` so VCS/Diff panels
//!     stay in sync without a new Tauri event,
//!   - branch deletion is intentionally absent here (stays in VCS panel).

import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  type CommandError,
  type GitBranch,
  type GitInfo,
  gitBranchCreate,
  gitBranches,
  gitBranchSwitch,
  gitInfo,
} from "../lib/tauri";
import { useStrings } from "../lib/useLocale";
import type { WorkspaceStore } from "../lib/useWorkspace";
import IconButton from "./IconButton";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "./ui/popover";
import {
  BranchIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  PlusIcon,
  SearchIcon,
} from "./icons";

export const GIT_CHANGED_EVENT = "nexora:git-changed";

export interface WorkspaceContextRowProps {
  /** The app's single workspace store (root, MRU, registry, actions). */
  workspace: WorkspaceStore;
}

/** Last path segment, either separator style. Roots arrive as the OS
 *  wrote them (`C:\src\app`, `/home/me/app`). */
export function workspaceFolderName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  if (trimmed === "") return root;
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut === -1 ? trimmed : trimmed.slice(cut + 1);
}

/** Split a long name into the part CSS may truncate and a fixed tail.
 *  A short name stays whole (no empty tail element is rendered). */
export function splitForMiddleEllipsis(
  name: string,
  tailLength = 10
): [head: string, tail: string] {
  const chars = [...name];
  if (chars.length <= tailLength * 2) return [name, ""];
  return [
    chars.slice(0, chars.length - tailLength).join(""),
    chars.slice(-tailLength).join(""),
  ];
}

/** Recent paths that are not the current root and not already in the
 *  registered-roots registry. A path registered as a workspace must not
 *  appear twice in the same menu; the Recent section simply disappears
 *  when this returns nothing. */
export function recentWithoutRegistered(
  recent: readonly string[],
  roots: readonly string[],
  root: string | null,
  limit = 5
): string[] {
  const registered = new Set(roots);
  return recent
    .filter((path) => path !== root && !registered.has(path))
    .slice(0, limit);
}

/** Client-side pre-check for new branch names; backend `validate_branch_name`
 *  remains authoritative. Allows slashes and unicode (e.g. `feat/релиз`). */
export function isValidBranchNameCandidate(raw: string): boolean {
  const name = raw.trim();
  if (name.length === 0) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) {
    return false;
  }
  if (name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) {
    return false;
  }
  if (/[\s~^:?*[\\]/.test(name)) return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function extractCommandError(error: unknown): {
  kind?: string;
  message: string;
} {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as CommandError).message === "string"
  ) {
    return {
      kind: (error as CommandError).kind,
      message: (error as CommandError).message,
    };
  }
  if (error instanceof Error) return { message: error.message };
  return { message: String(error) };
}

function FolderName({ path }: { path: string }) {
  const name = workspaceFolderName(path);
  const [head, tail] = splitForMiddleEllipsis(name);
  return (
    <span className="nex-composer-context-name" title={path}>
      <span className="nex-composer-context-head">{head}</span>
      {tail !== "" && <span className="nex-composer-context-tail">{tail}</span>}
    </span>
  );
}

function MiddleTruncatedText({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const [head, tail] = splitForMiddleEllipsis(text);
  return (
    <span className={className} title={text}>
      <span className="nex-composer-context-head">{head}</span>
      {tail !== "" && <span className="nex-composer-context-tail">{tail}</span>}
    </span>
  );
}

export default function WorkspaceContextRow({
  workspace,
}: WorkspaceContextRowProps) {
  const { t, tp } = useStrings();
  const {
    root,
    recent,
    roots,
    loading,
    saving,
    error,
    pickFolder,
    selectRecent,
    removeRoot,
  } = workspace;

  const [open, setOpen] = useState(false);
  const [gitState, setGitState] = useState<GitInfo | null>(null);

  // Branch popover state
  const [branchOpen, setBranchOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchBusy, setBranchBusy] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [newBranchName, setNewBranchName] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const selfDispatchingRef = useRef(false);
  const branchRequestIdRef = useRef(0);
  const gitInfoRequestIdRef = useRef(0);

  const refreshGitInfo = useCallback(async () => {
    const requestId = ++gitInfoRequestIdRef.current;
    if (root === null) {
      setGitState(null);
      return;
    }
    try {
      const info = await gitInfo();
      if (gitInfoRequestIdRef.current !== requestId) return;
      setGitState(info);
    } catch {
      if (gitInfoRequestIdRef.current !== requestId) return;
      setGitState(null);
    }
  }, [root]);

  useEffect(() => {
    branchRequestIdRef.current += 1;
    const requestId = ++gitInfoRequestIdRef.current;
    setBranchOpen(false);
    setBranches([]);
    setBranchesLoading(false);
    setBranchError(null);
    setQuery("");
    setNewBranchName("");

    if (root === null) {
      setGitState(null);
      return;
    }
    let cancelled = false;
    setGitState(null);
    gitInfo()
      .then((info) => {
        if (!cancelled && gitInfoRequestIdRef.current === requestId) {
          setGitState(info);
        }
      })
      .catch(() => {
        if (!cancelled && gitInfoRequestIdRef.current === requestId) {
          setGitState(null);
        }
      });
    return () => {
      cancelled = true;
      gitInfoRequestIdRef.current += 1;
      branchRequestIdRef.current += 1;
    };
  }, [root]);

  useEffect(() => {
    const onGitChanged = () => {
      if (selfDispatchingRef.current) return;
      void refreshGitInfo();
    };
    window.addEventListener(GIT_CHANGED_EVENT, onGitChanged);
    return () => {
      window.removeEventListener(GIT_CHANGED_EVENT, onGitChanged);
    };
  }, [refreshGitInfo]);

  const isUnborn =
    gitState !== null &&
    gitState.branch === null &&
    (gitState.commits?.length ?? 0) === 0;
  const isDetached =
    gitState !== null &&
    gitState.branch === null &&
    (gitState.commits?.length ?? 0) > 0;
  const hasNamedBranch =
    gitState !== null && gitState.branch !== null && gitState.branch !== "";
  const showBranchPill = root !== null && (hasNamedBranch || isDetached);

  const dirtyCount =
    (gitState?.files?.length ?? 0) + (gitState?.files_overflow ?? 0);
  const mergeInProgress = Boolean(
    gitState?.merge_in_progress || (gitState?.conflicts?.length ?? 0) > 0
  );

  const handleBranchOpenChange = useCallback(
    (nextOpen: boolean) => {
      setBranchOpen(nextOpen);
      if (!nextOpen) {
        branchRequestIdRef.current += 1;
        setBranches([]);
        setBranchesLoading(false);
        setQuery("");
        setBranchError(null);
        setHighlightedIndex(0);
        return;
      }
      setBranchError(null);
      setQuery("");
      setHighlightedIndex(0);
      setBranches([]);
      setBranchesLoading(true);
      const requestId = ++branchRequestIdRef.current;
      const infoRequestId = ++gitInfoRequestIdRef.current;
      Promise.all([gitBranches(), gitInfo()])
        .then(([branchList, info]) => {
          if (branchRequestIdRef.current !== requestId) return;
          setBranches(branchList);
          if (gitInfoRequestIdRef.current === infoRequestId) {
            setGitState(info);
          }
        })
        .catch((err) => {
          if (branchRequestIdRef.current !== requestId) return;
          setBranchError(extractCommandError(err).message);
        })
        .finally(() => {
          if (branchRequestIdRef.current !== requestId) return;
          setBranchesLoading(false);
        });
    },
    []
  );

  const filteredBranches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(needle));
  }, [branches, query]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [query, branches.length]);

  const broadcastGitChanged = useCallback(() => {
    selfDispatchingRef.current = true;
    try {
      window.dispatchEvent(
        new CustomEvent(GIT_CHANGED_EVENT, { detail: { root } })
      );
    } finally {
      selfDispatchingRef.current = false;
    }
  }, [root]);

  const formatSwitchError = useCallback(
    (err: unknown): string => {
      const { kind, message } = extractCommandError(err);
      if (
        dirtyCount > 0 &&
        (kind === "io" || message.toLowerCase().includes("git operation failed"))
      ) {
        return t("workspace.branch.dirtyConflict");
      }
      return message;
    },
    [dirtyCount, t]
  );

  const handleSwitchBranch = useCallback(
    async (branch: GitBranch) => {
      if (branchesLoading || mergeInProgress || branchBusy) return;
      if (branch.is_current) {
        branchRequestIdRef.current += 1;
        setBranchOpen(false);
        setBranches([]);
        setBranchesLoading(false);
        return;
      }
      branchRequestIdRef.current += 1;
      setBranchBusy(true);
      setBranchError(null);
      try {
        await gitBranchSwitch(branch.name);
        branchRequestIdRef.current += 1;
        setBranchOpen(false);
        setBranches([]);
        setBranchesLoading(false);
        setQuery("");
        setNewBranchName("");
        await refreshGitInfo();
        broadcastGitChanged();
      } catch (err) {
        setBranchError(formatSwitchError(err));
      } finally {
        setBranchBusy(false);
      }
    },
    [
      branchBusy,
      branchesLoading,
      broadcastGitChanged,
      formatSwitchError,
      mergeInProgress,
      refreshGitInfo,
    ]
  );

  const canCreateBranch =
    !branchesLoading &&
    !branchBusy &&
    !mergeInProgress &&
    !isUnborn &&
    isValidBranchNameCandidate(newBranchName);

  const handleCreateBranch = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!canCreateBranch) return;
      const trimmed = newBranchName.trim();
      branchRequestIdRef.current += 1;
      setBranchBusy(true);
      setBranchError(null);
      try {
        await gitBranchCreate(trimmed, true);
        branchRequestIdRef.current += 1;
        setBranchOpen(false);
        setBranches([]);
        setBranchesLoading(false);
        setQuery("");
        setNewBranchName("");
        await refreshGitInfo();
        broadcastGitChanged();
      } catch (err) {
        setBranchError(extractCommandError(err).message);
      } finally {
        setBranchBusy(false);
      }
    },
    [
      broadcastGitChanged,
      canCreateBranch,
      newBranchName,
      refreshGitInfo,
    ]
  );

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (branchesLoading || filteredBranches.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev + 1) % filteredBranches.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlightedIndex(
        (prev) => (prev - 1 + filteredBranches.length) % filteredBranches.length
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filteredBranches[highlightedIndex];
      if (target && !branchesLoading && !mergeInProgress && !branchBusy) {
        void handleSwitchBranch(target);
      }
    }
  };

  const disabled = loading || saving;
  const recentOthers = recentWithoutRegistered(recent, roots, root);
  const registryOthers = roots.filter((path) => path !== root);

  const chooseFolder = async () => {
    const selected = await pickFolder();
    if (selected !== null) setOpen(false);
  };

  const usePath = async (path: string) => {
    const selected = await selectRecent(path);
    if (selected !== null) setOpen(false);
  };

  const branchPillLabel = isDetached
    ? t("workspace.branch.detached")
    : (gitState?.branch ?? "");
  const branchPillTooltip = isDetached
    ? t("workspace.branch.detachedTooltip")
    : (gitState?.branch ?? "");

  return (
    <div className="nex-composer-context-row">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <span className="nex-composer-anchor-wrap">
            <PopoverTrigger asChild>
              <button
                type="button"
                className="nex-composer-context"
                aria-label={t("conv.workspaceContextAria")}
                title={root ?? t("workspace.none")}
              >
                <FolderIcon size={16} aria-hidden="true" />
                {root === null ? (
                  <span className="nex-composer-context-none">
                    {t("workspace.none")}
                  </span>
                ) : (
                  <FolderName path={root} />
                )}
                <ChevronDownIcon
                  size={16}
                  className="nex-composer-context-chevron"
                />
              </button>
            </PopoverTrigger>
          </span>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          side="top"
          sideOffset={8}
          collisionPadding={8}
          className="nex-composer-workspace-menu"
        >
          <PopoverHeader>
            <PopoverTitle>{t("workspace.menuTitle")}</PopoverTitle>
          </PopoverHeader>

          {loading && (
            <p className="nex-composer-model-empty">{t("common.loading")}</p>
          )}
          {error !== null && (
            <p className="nex-composer-model-empty" role="alert">
              {error.message}
            </p>
          )}

          {root !== null && (
            <div className="nex-workspace-menu-current">
              <CheckIcon
                size={16}
                className="nex-workspace-menu-check"
                aria-hidden="true"
              />
              <span className="nex-workspace-menu-text">
                <span className="nex-workspace-menu-name">
                  {workspaceFolderName(root)}
                </span>
                <span className="nex-workspace-menu-path" title={root}>
                  {root}
                </span>
              </span>
            </div>
          )}

          {recentOthers.length > 0 && (
            <section
              className="nex-workspace-menu-section"
              aria-label={t("workspace.recent")}
            >
              <p className="nex-workspace-menu-group">{t("workspace.recent")}</p>
              <ul className="nex-workspace-menu-list">
                {recentOthers.map((path) => (
                  <li key={`recent-${path}`}>
                    <button
                      type="button"
                      className="nex-workspace-menu-row"
                      title={path}
                      disabled={disabled}
                      onClick={() => void usePath(path)}
                    >
                      <FolderIcon size={16} aria-hidden="true" />
                      <span className="nex-workspace-menu-text">
                        <span className="nex-workspace-menu-name">
                          {workspaceFolderName(path)}
                        </span>
                        <span className="nex-workspace-menu-path">{path}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {registryOthers.length > 0 && (
            <section
              className="nex-workspace-menu-section"
              aria-label={t("workspace.roots")}
            >
              <p className="nex-workspace-menu-group">{t("workspace.roots")}</p>
              <ul className="nex-workspace-menu-list">
                {registryOthers.map((path) => (
                  <li key={`root-${path}`} className="nex-workspace-menu-root">
                    <button
                      type="button"
                      className="nex-workspace-menu-row"
                      title={path}
                      disabled={disabled}
                      onClick={() => void usePath(path)}
                    >
                      <FolderIcon size={16} aria-hidden="true" />
                      <span className="nex-workspace-menu-text">
                        <span className="nex-workspace-menu-name">
                          {workspaceFolderName(path)}
                        </span>
                        <span className="nex-workspace-menu-path">{path}</span>
                      </span>
                    </button>
                    <IconButton
                      size="sm"
                      label={t("roots.remove")}
                      disabled={disabled}
                      onClick={() => void removeRoot(path)}
                    >
                      <CloseIcon />
                    </IconButton>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <button
            type="button"
            className="nex-workspace-menu-choose"
            disabled={disabled}
            onClick={() => void chooseFolder()}
          >
            <PlusIcon size={16} aria-hidden="true" />
            <span>{t("workspace.chooseFolder")}</span>
          </button>

          {root === null && (
            <p className="nex-workspace-menu-hint">{t("workspace.openHint")}</p>
          )}
        </PopoverContent>
      </Popover>

      {showBranchPill && (
        <>
          <span className="nex-composer-context-sep" aria-hidden="true">
            ·
          </span>
          <Popover open={branchOpen} onOpenChange={handleBranchOpenChange}>
            <PopoverAnchor asChild>
              <span className="nex-composer-anchor-wrap">
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className={`nex-composer-branch-pill${isDetached ? " is-detached" : ""}`}
                    aria-label={t("workspace.branch.triggerAria")}
                    title={branchPillTooltip}
                  >
                    <BranchIcon size={16} aria-hidden="true" />
                    <span
                      className="nex-composer-context-branch"
                      title={branchPillTooltip}
                    >
                      {branchPillLabel}
                    </span>
                    <ChevronDownIcon
                      size={16}
                      className="nex-composer-context-chevron"
                    />
                  </button>
                </PopoverTrigger>
              </span>
            </PopoverAnchor>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={6}
              collisionPadding={8}
              className="nex-branch-popover"
            >
              <PopoverHeader className="nex-branch-header">
                <PopoverTitle className="nex-branch-title">
                  <BranchIcon size={16} aria-hidden="true" />
                  <span>{t("workspace.branch.menuTitle")}</span>
                </PopoverTitle>
                {root !== null && (
                  <PopoverDescription
                    className="nex-branch-subtitle"
                    title={root}
                  >
                    {`${workspaceFolderName(root)} · ${root}`}
                  </PopoverDescription>
                )}
              </PopoverHeader>

              <div className="nex-branch-search-field">
                <SearchIcon
                  size={16}
                  className="nex-branch-search-icon"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  className="nex-branch-search-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t("workspace.branch.searchPlaceholder")}
                  aria-label={t("workspace.branch.searchAria")}
                />
              </div>

              {mergeInProgress && (
                <p className="nex-branch-merge-warn" role="status">
                  {t("workspace.branch.mergeGuard")}
                </p>
              )}

              {dirtyCount > 0 && (
                <p className="nex-branch-dirty-note">
                  {tp("uncommittedChanges", dirtyCount)}
                </p>
              )}

              {branchError !== null && (
                <p className="nex-branch-error" role="alert">
                  {branchError}
                </p>
              )}

              {branchesLoading ? (
                <div
                  className="nex-branch-skeleton"
                  role="status"
                  aria-label={t("workspace.branch.loadingAria")}
                >
                  <div className="nex-skeleton-row nex-branch-skeleton-row" />
                  <div className="nex-skeleton-row nex-branch-skeleton-row" />
                </div>
              ) : filteredBranches.length === 0 ? (
                <p className="nex-branch-empty">{t("workspace.branch.empty")}</p>
              ) : (
                <ul className="nex-branch-list">
                  {filteredBranches.map((branch, idx) => {
                    const isHighlighted = idx === highlightedIndex;
                    const rightMeta =
                      branch.upstream ??
                      (branch.is_current && dirtyCount > 0
                        ? tp("files", dirtyCount)
                        : null);
                    return (
                      <li key={branch.name}>
                        <button
                          type="button"
                          className={`nex-branch-row${branch.is_current ? " is-current" : ""}${isHighlighted ? " is-highlighted" : ""}`}
                          disabled={mergeInProgress || branchBusy}
                          title={branch.name}
                          onMouseEnter={() => setHighlightedIndex(idx)}
                          onClick={() => void handleSwitchBranch(branch)}
                        >
                          {branch.is_current ? (
                            <CheckIcon
                              size={16}
                              className="nex-branch-row-check"
                              aria-hidden="true"
                            />
                          ) : (
                            <span
                              className="nex-branch-row-check-spacer"
                              aria-hidden="true"
                            />
                          )}
                          <MiddleTruncatedText
                            text={branch.name}
                            className="nex-branch-row-name"
                          />
                          {rightMeta !== null && (
                            <span
                              className="nex-branch-row-upstream"
                              title={rightMeta}
                            >
                              {rightMeta}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="nex-branch-divider" role="separator" />

              {isUnborn ? (
                <p className="nex-branch-unborn-hint">
                  {t("workspace.branch.unbornHint")}
                </p>
              ) : (
                <form
                  className="nex-branch-create"
                  onSubmit={(e) => void handleCreateBranch(e)}
                >
                  <input
                    type="text"
                    className="nex-branch-create-input"
                    value={newBranchName}
                    onChange={(e) => setNewBranchName(e.target.value)}
                    placeholder={t("workspace.branch.createPlaceholder")}
                    aria-label={t("workspace.branch.createAria")}
                    disabled={branchesLoading || branchBusy || mergeInProgress}
                  />
                  <button
                    type="submit"
                    className="nex-branch-create-btn"
                    disabled={!canCreateBranch}
                  >
                    {t("workspace.branch.createAction")}
                  </button>
                </form>
              )}
            </PopoverContent>
          </Popover>
        </>
      )}
    </div>
  );
}
