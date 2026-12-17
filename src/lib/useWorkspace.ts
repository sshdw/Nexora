//! Agent workspace folder state hook (1.3.0; multi-root registry follow-up).
//!
//! Loads the 5-entry MRU picker history via `list_workspace_recent` and the
//! effective root and unbounded registry via `roots_list` (separate from the
//! 5-entry ring so registering a root never evicts another). The Tauri dialog
//! plugin (`directory: true`); the chosen path is persisted backend-side via
//! `set_workspace_root` (single active root — runs the identical validation
//! as `roots_add`, including the nesting refusal) or `roots_add` (register +
//! activate), which canonicalize, guard, and maintain the registry. Removal
//! (`roots_remove`) unregisters only — directories are never deleted. The
//! backend owns validation; this hook preserves order.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";

import {
  type CommandError,
  listWorkspaceRecent,
  rootsAdd,
  rootsList,
  rootsRemove,
  setWorkspaceRoot,
} from "./tauri";
import { getLocale, tr } from "./strings";

export interface WorkspaceStore {
  root: string | null;
  configured: boolean;
  recent: string[];
  /** Registered roots, active first (`roots_list`). Empty until loaded. */
  roots: string[];
  loading: boolean;
  saving: boolean;
  error: CommandError | null;
  reload: () => Promise<void>;
  /** Open the native folder picker and persist the chosen root. */
  pickFolder: () => Promise<string | null>;
  /** Persist a root from the recent list. */
  selectRecent: (path: string) => Promise<string | null>;
  /** Open the native folder picker and register the chosen root
   * (active on success). Returns the updated registry, or null. */
  addRootFolder: () => Promise<string[] | null>;
  /** Register `path` as a root and make it active. */
  addRoot: (path: string) => Promise<string[] | null>;
  /** Unregister `path` from the registry (never deletes directories). */
  removeRoot: (path: string) => Promise<string[] | null>;
}

function toCommandError(error: unknown): CommandError {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as CommandError).kind === "string" &&
    typeof (error as CommandError).message === "string"
  ) {
    const e = error as CommandError;
    return { kind: e.kind, message: e.message };
  }
  if (typeof error === "string") return { kind: "unknown", message: error };
  if (error instanceof Error)
    return { kind: "unknown", message: error.message };
  return {
    kind: "unknown",
    message: tr(getLocale(), "common.workspaceUnreachable"),
  };
}

export type ProjectRegistryStatus = "loading" | "partial" | "unavailable" | "complete";

export function useWorkspace(): WorkspaceStore & {
  projectRoots: string[];
  projectRegistryStatus: ProjectRegistryStatus;
  projectActions: {
    addFolder: () => Promise<string[] | null>;
    select: (path: string) => Promise<string | null>;
    remove: (path: string) => Promise<string[] | null>;
  };
} {
  const [root, setRoot] = useState<string | null>(null);
  const [configured, setConfigured] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const [implicitRoot, setImplicitRoot] = useState<string | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [projectRead, setProjectRead] = useState<{ status: ProjectRegistryStatus; request: number }>({
    status: "loading", request: 0,
  });
  const latestRead = useRef(0);
  const verifiedRead = useRef<number | null>(null);
  const loading = projectRead.status === "loading";
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<CommandError | null>(null);

  const applyRegistry = useCallback(async (): Promise<string[] | null | undefined> => {
    const request = ++latestRead.current;
    verifiedRead.current = null;
    setProjectRead({ status: "loading", request });
    setError(null);
    try {
      // Recent-folder history is optional; only roots_list tells us which
      // workspace is active and whether its project list is complete.
      const [recents, registry] = await Promise.all([
        listWorkspaceRecent().catch(() => null),
        rootsList(),
      ]);
      if (request !== latestRead.current) return undefined;
      setRoot(registry.active);
      setConfigured(registry.configured === true);
      if (recents !== null) setRecent(recents);
      const complete = registry.registry_complete === true;
      verifiedRead.current = complete ? request : null;
      setProjectRead({ status: complete ? "complete" : "partial", request });
      setImplicitRoot(complete && registry.active_is_implicit === true ? registry.active : null);
      setRoots(registry.roots);
      return registry.roots;
    } catch (error) {
      if (request !== latestRead.current) return undefined;
      // Keep the last projection visible. Failed refreshes never grant
      // permission to rewrite it or pretend that it is current.
      setProjectRead({ status: "unavailable", request });
      setError(toCommandError(error));
      return null;
    }
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    await applyRegistry();
  }, [applyRegistry]);

  const persist = useCallback(async (path: string): Promise<string | null> => {
    setSaving(true);
    setError(null);
    try {
      // The legacy setter also validates and registers the active root.
      const canonical = await setWorkspaceRoot(path);
      // A superseded read is not a failed setter.
      return (await applyRegistry()) === null ? null : canonical;
    } catch (error) {
      setError(toCommandError(error));
      return null;
    } finally {
      setSaving(false);
    }
  }, [applyRegistry]);

  const pickFolder = useCallback(async (): Promise<string | null> => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string" || !selected) return null;
    return persist(selected);
  }, [persist]);

  const selectRecent = useCallback(
    async (path: string): Promise<string | null> => persist(path),
    [persist]
  );

  const addRoot = useCallback(
    async (path: string): Promise<string[] | null> => {
      setSaving(true);
      setError(null);
      try {
        await rootsAdd(path);
        return (await applyRegistry()) ?? null;
      } catch (e) {
        setError(toCommandError(e));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [applyRegistry]
  );

  const removeRoot = useCallback(
    async (path: string): Promise<string[] | null> => {
      setSaving(true);
      setError(null);
      try {
        await rootsRemove(path);
        return (await applyRegistry()) ?? null;
      } catch (e) {
        setError(toCommandError(e));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [applyRegistry]
  );

  const addRootFolder = useCallback(async (stillVerified?: () => boolean): Promise<string[] | null> => {
    if (stillVerified && !stillVerified()) return null;
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string" || !selected || (stillVerified && !stillVerified())) return null;
    return addRoot(selected);
  }, [addRoot]);

  useEffect(() => {
    void reload();
    return () => {
      latestRead.current += 1;
      verifiedRead.current = null;
    };
  }, [reload]);

  // Bind sidebar mutations to exactly the complete read that exposed them.
  // The check is synchronous, including after a deferred native picker.
  const projectActions = useMemo(() => {
    const stillVerified = () => projectRead.status === "complete" &&
      verifiedRead.current === projectRead.request;
    return {
      addFolder: () => addRootFolder(stillVerified),
      select: (path: string) => stillVerified() ? selectRecent(path) : Promise.resolve(null),
      remove: (path: string) => stillVerified() ? removeRoot(path) : Promise.resolve(null),
    };
  }, [projectRead, addRootFolder, selectRecent, removeRoot]);

  // Only Projects omits the injected execution root. Keep the picker and
  // execution state unchanged, including registered roots with the same name.
  const projectRoots = useMemo(
    () => implicitRoot === null ? roots : roots.filter((path) => path !== implicitRoot),
    [implicitRoot, roots]
  );

  // Memoized store identity (NEX-FE-002 audit): App threads `workspace`
  // through the palette-registry memo, so a fresh literal every render
  // rebuilt the ~35-item registry on every keystroke render.
  return useMemo(
    () => ({
      root,
      configured,
      recent,
      roots,
      projectRoots,
      projectRegistryStatus: projectRead.status,
      projectActions,
      loading,
      saving,
      error,
      reload,
      pickFolder,
      selectRecent,
      addRoot,
      removeRoot,
      addRootFolder,
    }),
    [
      root,
      configured,
      recent,
      roots,
      projectRoots,
      projectRead.status,
      projectActions,
      loading,
      saving,
      error,
      reload,
      pickFolder,
      selectRecent,
      addRoot,
      removeRoot,
      addRootFolder,
    ]
  );
}
