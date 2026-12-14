//! Sidebar "Setup your workspace" checklist state & persistence (Stage 14 PR 4, #39).
//!
//! Tracks honest readiness signals across 3 required steps (provider, workspace,
//! git) and 2 optional steps (terminal, skills). Persists per-device UI flags
//! in `localStorage` under `nexora.setup.*` — strictly separate from
//! `nexora.onboarding.completed`.

import { useCallback, useEffect, useRef, useState } from "react";

import { gitInfo } from "./tauri";

export const SETUP_DISMISSED_KEY = "nexora.setup.dismissed";
export const SETUP_COLLAPSED_KEY = "nexora.setup.collapsed";
export const SETUP_WORKSPACE_CHOSEN_KEY = "nexora.setup.workspaceChosen";
export const SETUP_TERMINAL_OPENED_KEY = "nexora.setup.terminalOpened";
export const SETUP_SKILLS_VIEWED_KEY = "nexora.setup.skillsViewed";
export const SETUP_READY_SHOWN_KEY = "nexora.setup.readyShown";

const SETUP_CHANGE_EVENT = "nexora:setup-change";

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    if (value) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    // Best-effort per-device UI state.
  }
}

function notifySetupChange(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SETUP_CHANGE_EVENT));
  }
}

/** Mark that the user explicitly picked a workspace root (not a default fallback). */
export function markSetupWorkspaceChosen(): void {
  writeFlag(SETUP_WORKSPACE_CHOSEN_KEY, true);
  notifySetupChange();
}

/** Mark that the Terminal tab has been mounted at least once. */
export function markSetupTerminalOpened(): void {
  writeFlag(SETUP_TERMINAL_OPENED_KEY, true);
  notifySetupChange();
}

/** Mark that the Skills catalog has been viewed at least once. */
export function markSetupSkillsViewed(): void {
  writeFlag(SETUP_SKILLS_VIEWED_KEY, true);
  notifySetupChange();
}

export interface UseSetupChecklistOptions {
  anyProviderAvailable: boolean;
  workspaceRoot: string | null;
  providersLoading?: boolean;
  workspaceLoading?: boolean;
}

export interface SetupChecklistStore {
  /** Whether the sidebar checklist entry should render. */
  visible: boolean;
  /** Whether the inline checklist panel is currently expanded. */
  expanded: boolean;
  /** Whether all 3 required steps are complete. */
  allRequiredDone: boolean;
  requiredDone: number;
  requiredTotal: number;
  providerDone: boolean;
  workspaceDone: boolean;
  gitDone: boolean;
  terminalDone: boolean;
  skillsDone: boolean;
  toggleExpanded: () => void;
  closeExpanded: () => void;
  openExpanded: () => void;
  openFromPalette: () => void;
  dismiss: () => void;
}

export function useSetupChecklist({
  anyProviderAvailable,
  workspaceRoot,
  providersLoading = false,
  workspaceLoading = false,
}: UseSetupChecklistOptions): SetupChecklistStore {
  const [dismissed, setDismissed] = useState<boolean>(() =>
    readFlag(SETUP_DISMISSED_KEY)
  );
  const [workspaceDone, setWorkspaceDone] = useState<boolean>(() =>
    readFlag(SETUP_WORKSPACE_CHOSEN_KEY)
  );
  const [terminalDone, setTerminalDone] = useState<boolean>(() =>
    readFlag(SETUP_TERMINAL_OPENED_KEY)
  );
  const [skillsDone, setSkillsDone] = useState<boolean>(() =>
    readFlag(SETUP_SKILLS_VIEWED_KEY)
  );
  const [gitDone, setGitDone] = useState<boolean>(false);
  const [gitSettled, setGitSettled] = useState<boolean>(false);
  const [expanded, setExpanded] = useState<boolean>(
    () => !readFlag(SETUP_COLLAPSED_KEY)
  );
  const [forceVisible, setForceVisible] = useState<boolean>(false);

  // Whether the one-session "Workspace ready" banner was already shown in a
  // previous session. Captured at mount so completing all 3 required steps
  // during this session still displays the banner until the next session.
  const readyShownPriorSessionRef = useRef<boolean>(
    readFlag(SETUP_READY_SHOWN_KEY)
  );
  const prevAllRequiredDoneRef = useRef<boolean>(false);

  // Sync localStorage flags when other components mark completion.
  useEffect(() => {
    const sync = () => {
      setDismissed(readFlag(SETUP_DISMISSED_KEY));
      setWorkspaceDone(readFlag(SETUP_WORKSPACE_CHOSEN_KEY));
      setTerminalDone(readFlag(SETUP_TERMINAL_OPENED_KEY));
      setSkillsDone(readFlag(SETUP_SKILLS_VIEWED_KEY));
    };
    window.addEventListener(SETUP_CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(SETUP_CHANGE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  // Honest Git readiness probe: resolves iff the effective workspace is a git repo.
  useEffect(() => {
    if (dismissed || workspaceLoading) return;
    let cancelled = false;
    void gitInfo(1)
      .then(() => {
        if (!cancelled) {
          setGitDone(true);
          setGitSettled(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGitDone(false);
          setGitSettled(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [dismissed, workspaceLoading, workspaceRoot]);

  const providerDone = anyProviderAvailable;
  const requiredDone =
    (providerDone ? 1 : 0) + (workspaceDone ? 1 : 0) + (gitDone ? 1 : 0);
  const requiredTotal = 3;
  const allRequiredDone = requiredDone === requiredTotal;
  const signalsSettled = !providersLoading && !workspaceLoading && gitSettled;

  // When all 3 required steps complete: collapse the expanded panel and record
  // `readyShown` so the entry shows `Workspace ready` for this session and
  // hides automatically on the next session. Wait until async startup probes
  // settle so Session 2 does not wipe `readyShown` while signals are loading.
  useEffect(() => {
    if (!signalsSettled) return;
    if (allRequiredDone) {
      if (!prevAllRequiredDoneRef.current) {
        setExpanded(false);
      }
      writeFlag(SETUP_READY_SHOWN_KEY, true);
    } else {
      readyShownPriorSessionRef.current = false;
      writeFlag(SETUP_READY_SHOWN_KEY, false);
    }
    prevAllRequiredDoneRef.current = allRequiredDone;
  }, [allRequiredDone, signalsSettled]);

  const suppressWhileSettling =
    !signalsSettled && readyShownPriorSessionRef.current;
  const visible =
    !dismissed &&
    (forceVisible ||
      (!suppressWhileSettling &&
        (!allRequiredDone || !readyShownPriorSessionRef.current)));

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      writeFlag(SETUP_COLLAPSED_KEY, !next);
      return next;
    });
  }, []);

  const closeExpanded = useCallback(() => {
    writeFlag(SETUP_COLLAPSED_KEY, true);
    setExpanded(false);
  }, []);

  const openExpanded = useCallback(() => {
    writeFlag(SETUP_COLLAPSED_KEY, false);
    setExpanded(true);
  }, []);

  const openFromPalette = useCallback(() => {
    writeFlag(SETUP_DISMISSED_KEY, false);
    writeFlag(SETUP_COLLAPSED_KEY, false);
    setDismissed(false);
    setForceVisible(true);
    setExpanded(true);
  }, []);

  const dismiss = useCallback(() => {
    writeFlag(SETUP_DISMISSED_KEY, true);
    setDismissed(true);
    setForceVisible(false);
    setExpanded(false);
  }, []);

  return {
    visible,
    expanded,
    allRequiredDone,
    requiredDone,
    requiredTotal,
    providerDone,
    workspaceDone,
    gitDone,
    terminalDone,
    skillsDone,
    toggleExpanded,
    closeExpanded,
    openExpanded,
    openFromPalette,
    dismiss,
  };
}
