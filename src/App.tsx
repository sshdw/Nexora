import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import Composer from "./components/Composer";
import CommandPalette from "./components/CommandPalette";
import ConversationPane, { type PaneSlot } from "./components/ConversationPane";
import type { ConversationRunsSnapshot } from "./components/ConversationView";
import type { ModelConnectionGroup } from "./components/ModelPicker";
import ConversationTabs, { type TabEntry } from "./components/ConversationTabs";
import RightOverviewPanel, {
  INSPECTOR_WIDTH_DEFAULT,
  INSPECTOR_WIDTH_MAX,
  INSPECTOR_WIDTH_MIN,
  type InspectorTab,
} from "./components/RightOverviewPanel";
import type { FileDeepLink } from "./components/inspector/FilesTab";
import type { SubagentSelection } from "./components/inspector/SubagentsTab";
import ActivityHealthPanel from "./components/ActivityHealthPanel";
import AuditPanel from "./components/AuditPanel";
import DebtPanel from "./components/DebtPanel";
import Dock, { type DockSetupProps } from "./components/Dock";
import SessionsPanel from "./components/SessionsPanel";
import DocsPanel from "./components/DocsPanel";
import ReleasePanel from "./components/ReleasePanel";
import { ExportModal, ImportModal } from "./components/ImportExportModals";
import ModalShell from "./components/Modal";
import IssuesPanel from "./components/IssuesPanel";
import {
  NavigationProvider,
  type Navigation,
} from "./components/NavigationContext";
import NexoraMark from "./components/NexoraMark";
import OnboardingFlow from "./components/OnboardingFlow";
import PromptLibraryView from "./components/PromptLibraryView";
import SettingsView from "./components/SettingsView";
import ShortcutsDialog from "./components/ShortcutsDialog";
import { SnackbarProvider } from "./components/SnackbarHost";
import TaskPanel from "./components/TaskPanel";
import VersionControlPanel from "./components/VersionControlPanel";
import WindowChrome from "./components/WindowChrome";
import { buildCommands, recordUse, type PaletteCommand } from "./lib/commands";
import {
  COMBO_HELP_F1,
  COMBO_HELP_QUESTION,
  COMBO_HELP_SLASH,
  COMBO_INSPECTOR_TOGGLE,
  COMBO_PALETTE_K,
  COMBO_PALETTE_P,
  COMBO_SIDEBAR_TOGGLE_CTRL,
  COMBO_SIDEBAR_TOGGLE_META,
  COMBO_SPLIT_TOGGLE,
  COMBO_TAB_CLOSE,
  COMBO_TAB_NEXT_PAGEDOWN,
  COMBO_TAB_NEXT_TAB,
  COMBO_TAB_PREV_PAGEDUP,
  COMBO_TASKS_OPEN,
  COMBO_TERMINAL_TOGGLE,
  matchesAnyCombo,
  matchesCombo,
} from "./lib/shortcuts";
import { applyTheme, useAppearance } from "./lib/useAppearance";
import { useAttachments } from "./lib/useAttachments";
import { useAutonomy } from "./lib/useAutonomy";
import { LocaleProvider, useLocale, useStrings } from "./lib/useLocale";
import { useConversations } from "./lib/useConversations";
import { useConversationTabs } from "./lib/useConversationTabs";
import { useLiveSessionStatuses } from "./lib/useLiveSessionStatuses";
import { useImportExport } from "./lib/useImportExport";
import { useOnboarding } from "./lib/useOnboarding";
import {
  markSetupSkillsViewed,
  useSetupChecklist,
} from "./lib/useSetupChecklist";
import { autonomyModeForProfile } from "./lib/accessProfileMode";
import { readLastSession, rememberSession } from "./lib/lastSession";
import { useOverlayRouter } from "./lib/useOverlayRouter";
import {
  agentSetMode,
  attachFile,
  getResolvedSettings,
  type AccessProfile,
  type ConnectionModelCapabilities,
} from "./lib/tauri";
import {
  connectionBlocked,
  formatLocalGroupName,
  isLocalProvider,
  mergeConnectionModels,
  providerStatusLabel,
  useProviders,
  type ProviderStatus,
} from "./lib/useProviders";
import { useSpendLimit } from "./lib/useSpendLimit";
import type { ComposerPromptDraft, ComposerPromptDraftStore } from "./lib/useComposerContext";
import { useWorkspace } from "./lib/useWorkspace";

export { mergeConnectionModels };

export function buildConnectionGroups(
  providers: readonly ProviderStatus[],
  capabilities: readonly ConnectionModelCapabilities[],
  selectedProvider: string | null
): ModelConnectionGroup[] {
  return providers
    .filter((entry) => {
      if (
        entry.personalProvider?.requires_reconnect ||
        connectionBlocked(entry.discovery)
      ) {
        return false;
      }
      if (entry.available || entry.supported.name === selectedProvider) {
        return true;
      }
      if (isLocalProvider(entry.supported.name)) {
        return capabilities.some(
          (cap) => cap.connection_id === entry.supported.name
        );
      }
      return false;
    })
    .map((entry) => ({
      connectionId: entry.supported.name,
      connectionName: isLocalProvider(entry.supported.name)
        ? formatLocalGroupName(entry.supported.display_name)
        : entry.supported.display_name,
      models: mergeConnectionModels(
        entry.supported.models,
        entry.supported.name,
        capabilities,
        undefined,
        entry.discovery
      ),
      ...(entry.modelLabels ? { modelLabels: entry.modelLabels } : {}),
      ...(entry.discovery?.is_stale ? { isStale: true } : {}),
    }))
    .filter(
      (group) =>
        !isLocalProvider(group.connectionId) ||
        group.models.length > 0 ||
        group.connectionId === selectedProvider
    );
}

const SIDEBAR_DOCK_BREAKPOINT = 1180;
const WIDE_BOTH_BREAKPOINT = 1440;
const SIDEBAR_EXPANDED_WIDTH = 256;
const SIDEBAR_COLLAPSED_WIDTH = 52;
const MIN_CENTER_STAGE_PX = 440;
const SHELL_FRAME_PX = 8;
const SIDEBAR_STORAGE_KEY = "nexora.sidebarExpanded";
const INSPECTOR_WIDTH_STORAGE_KEY = "nexora.inspectorWidth";

function readViewportWidth(): number {
  return typeof window !== "undefined" ? window.innerWidth : WIDE_BOTH_BREAKPOINT;
}

function readInitialInspectorWidth(): number {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return Math.max(
          INSPECTOR_WIDTH_MIN,
          Math.min(INSPECTOR_WIDTH_MAX, Math.round(parsed))
        );
      }
    }
  } catch {
    // Storage unavailable — fall back to default width.
  }
  return INSPECTOR_WIDTH_DEFAULT;
}

function isNarrowViewport(): boolean {
  return readViewportWidth() < SIDEBAR_DOCK_BREAKPOINT;
}

function readInitialSidebarExpanded(narrow: boolean): boolean {
  if (narrow) return false;
  try {
    const stored = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (stored === "true") return true;
    if (stored === "false") return false;
  } catch {
    // Storage unavailable — fall back to viewport default.
  }
  return true;
}

function AppShell() {
  const {
    conversations,
    loading,
    error,
    creating,
    working,
    reload,
    create,
    rename,
    archive,
    restore,
    remove,
  } = useConversations();
  // Single provider/model/credential store shared by the Settings view and the
  // conversation composer, so the selection made in Settings is the selection
  // used when sending (FR-004).
  const providers = useProviders();
  // Appearance preference is loaded once here so the persisted theme applies
  // at startup, not only while Settings is open (FR-012 persistence).
  const appearance = useAppearance();
  // Interface language (EN default, persisted per device in localStorage):
  // every chrome string renders through the catalog for this locale.
  const { locale, setLocale } = useLocale();
  const { t } = useStrings();
  // Multi-conversation tabs + split: extension of the former single
  // `selectedId` — open tab ids, the primary pane id, and the optional
  // secondary split-pane id (see useConversationTabs.ts).
  const tabs = useConversationTabs();
  // Overlay router (NEX-FE-001): the workspace-scoped destinations own their
  // visibility + deep-link payloads here; `router.active` is the
  // discriminated view of which overlay is on top. Since #219 only settings,
  // vcs and tasks are reachable from this shell — the other overlays keep
  // their flags, openers and panels but no UI can raise them.
  const router = useOverlayRouter();
  // Per-conversation composer drafts, keyed by conversation id: each tab (and
  // each split pane) owns its draft, so typing in one pane never clobbers the
  // other and switching tabs preserves in-progress input (tab state survives
  // conversation switch). The Prompt Library stages into the active pane's
  // draft (FR-007).
  const [drafts, setDrafts] = useState<Record<number, { text: string }>>({});
  const [draftThreadText, setDraftThreadText] = useState("");
  const [draftThreadAgentMode, setDraftThreadAgentMode] = useState(true);
  const [draftThreadPlanMode, setDraftThreadPlanMode] = useState(false);
  const [draftThreadCreating, setDraftThreadCreating] = useState(false);
  const draftAttachments = useAttachments(null);
  const draftThreadIdRef = useRef<number | null>(null);
  const draftAttachedIdsRef = useRef<number[]>([]);
  const [pendingInitialPrompt, setPendingInitialPrompt] = useState<{
    conversationId: number;
    content: string;
    agentMode: boolean;
    planMode: boolean;
    attachmentIds?: number[];
  } | null>(null);
  const [promptDrafts, setPromptDrafts] = useState<Record<number, ComposerPromptDraft>>({});
  const reviewingTabs = useRef(new Set<number>());
  const [pendingReviews, setPendingReviews] = useState<ReadonlySet<number>>(new Set());
  // Import/Export (FR-010, FR-011): the conversation being exported (opens the
  // export modal when set) and whether the import modal is shown.
  const io = useImportExport();
  const [exportTargetId, setExportTargetId] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  // Agent workspace folder (1.3.0): Composer, Settings and the
  // onboarding flow share this store. Since #219 it has no sidebar picker —
  // the folder + roots controls left the rail; the palette's "Workspace: Add
  // Folder…" and onboarding's step 2 still register a root.
  const workspace = useWorkspace();
  // Per-run spend guard (micro-USD budget): Settings edits it, new agent runs
  // read it backend-side.
  const spendLimit = useSpendLimit();
  // Agent-autonomy default (NEX-FE-003): single source shared by Settings
  // and Composer, so either surface's change reflects in the
  // other immediately (no mirrors, no focus-resync).
  // The lifted store also owns the live persisted access profile shared by both panes and Settings.
  const autonomy = useAutonomy();
  // E2: apply project-scope theme override at launch / workspace switch, and
  // restore the personal theme when leaving a themed workspace or when the
  // project has no theme override. Wait for `appearance.loaded` so we never
  // race `useAppearance`'s startup `getSetting("appearance.theme")`.
  useEffect(() => {
    if (!appearance.loaded) return;
    if (!workspace.root) {
      applyTheme(appearance.theme);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const payload = await getResolvedSettings();
        if (cancelled || !payload) return;
        const themeEntry = payload.entries["appearance.theme"];
        if (
          themeEntry?.source === "project" &&
          (themeEntry.value === "dark" || themeEntry.value === "light")
        ) {
          applyTheme(themeEntry.value);
        } else {
          applyTheme(appearance.theme);
        }
      } catch {
        // Optional in standalone harnesses that do not mount layered settings IPC.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspace.root, appearance.theme, appearance.loaded]);
  // Command palette (Ctrl+K): launcher over the registry in lib/commands.ts.
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Shortcuts help dialog (Ctrl+/): grouped table over lib/shortcuts.ts.
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Right Overview Panel (Stage 13 CFS-1, UI-PR 5): 6-tab right dock inspector
  // (400px docked on >= 1180px, 380px overlay drawer on < 1180px).
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("diff");
  const [inspectorWidth, setInspectorWidth] = useState<number>(
    readInitialInspectorWidth
  );
  const [inspectorTargetFile, setInspectorTargetFile] =
    useState<FileDeepLink | null>(null);
  useEffect(() => {
    setInspectorTargetFile((current) =>
      current?.workspaceRoot === workspace.root ? current : null
    );
  }, [workspace.root]);
  const [selectedSubagent, setSelectedSubagent] =
    useState<SubagentSelection | null>(null);
  const [activeRunsSnapshot, setActiveRunsSnapshot] =
    useState<ConversationRunsSnapshot | null>(null);
  const [contextRefreshTick, setContextRefreshTick] = useState(0);

  const handleInspectorWidthChange = useCallback((nextWidth: number) => {
    const clamped = Math.max(
      INSPECTOR_WIDTH_MIN,
      Math.min(INSPECTOR_WIDTH_MAX, Math.round(nextWidth))
    );
    setInspectorWidth(clamped);
    try {
      window.localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // Storage unavailable.
    }
  }, []);
  // Simplified first-run onboarding (3-step overlay): auto-shows once on
  // fresh installs (no usable provider AND no workspace root — see
  // useOnboarding for the documented signal). Any dismissal marks
  // completion, so this fires at most once per device; re-entry is via
  // the palette command + the Settings nav entry below.
  const onboarding = useOnboarding();
  const dismissOnboarding = onboarding.dismiss;
  const replayOnboardingFlow = onboarding.replay;
  // A palette-chosen command runs after the palette unmounts (see the
  // deferred-run effect below), so focus moves land on live targets.
  const [pendingPaletteRun, setPendingPaletteRun] = useState<
    (() => void) | null
  >(null);

  const draftFor = useCallback((id: number) => drafts[id]?.text ?? "", [drafts]);
  const setDraftFor = useCallback(
    (id: number) => (value: string) =>
      setDrafts((prev) =>
        prev[id]?.text === value ? prev : { ...prev, [id]: { text: value } }
      ),
    []
  );

  const acceptDraftFor = (id: number) => {
    const submitted = drafts[id];
    return () => {
      setDrafts((current) => submitted && current[id] === submitted
        ? { ...current, [id]: { text: "" } }
        : current);
    };
  };

  const promptDraftFor = (id: number): ComposerPromptDraftStore => ({
    value: promptDrafts[id],
    update: (edit) => setPromptDrafts((current) => {
      const next = edit(current[id]);
      return next && next !== current[id] ? { ...current, [id]: next } : current;
    }),
  });

  const reviewSendFor = (id: number) => ({
    pending: pendingReviews.has(id),
    begin: () => {
      const pending = reviewingTabs.current;
      if (pending.has(id)) return null;
      pending.add(id);
      setPendingReviews(new Set(pending));
      return () => {
        pending.delete(id);
        setPendingReviews(new Set(pending));
      };
    },
  });

  // Model list + selection dispatch for the composer's model picker
  // (#220). Both come out of the ONE provider store above — the
  // composer lists what it is given and dispatches a choice back,
  // so there is no second copy of the selection anywhere.
  const selectedProviderEntry = providers.providers.find(
    (entry) => entry.supported.name === providers.selectedProvider
  );
  const selectedBlocked = Boolean(
    selectedProviderEntry?.personalProvider?.requires_reconnect ||
      connectionBlocked(selectedProviderEntry?.discovery)
  );
  // Keep the persisted selection for recovery, but withhold it from run/send actions.
  const usableProvider = selectedBlocked ? null : providers.selectedProvider;
  const selectionUnavailableReason =
    selectedBlocked && selectedProviderEntry
      ? providerStatusLabel(selectedProviderEntry, t)
      : null;
  const providerModels = useMemo<string[]>(() => {
    const match = providers.providers.find(
      (entry) => entry.supported.name === providers.selectedProvider
    );
    return match &&
      !match.personalProvider?.requires_reconnect &&
      !connectionBlocked(match.discovery)
      ? mergeConnectionModels(
          match.supported.models,
          match.supported.name,
          providers.capabilities,
          undefined,
          match.discovery
        )
      : [];
  }, [providers.providers, providers.capabilities, providers.selectedProvider]);
  const connectionGroups = useMemo<ModelConnectionGroup[]>(
    () =>
      buildConnectionGroups(
        providers.providers,
        providers.capabilities,
        providers.selectedProvider
      ),
    [providers.providers, providers.capabilities, providers.selectedProvider]
  );
  const capabilitiesByKey = useMemo(
    () =>
      new Map(
        providers.capabilities.map((cap) => [
          `${cap.connection_id}::${cap.model_id}`,
          cap,
        ])
      ),
    [providers.capabilities]
  );
  const selectModel = useCallback(
    (model: string) => {
      void providers.selectModel(model);
    },
    [providers]
  );
  const selectConnectionModel = useCallback(
    (connectionId: string, model: string) => {
      void providers.selectProviderAndModel(connectionId, model);
    },
    [providers]
  );
  const selectEffort = useCallback(
    (effort: string | null) => {
      void providers.selectEffort(effort);
    },
    [providers]
  );
  const modelError = providers.error ? providers.error.message : null;

  // Drop tabs for conversations that no longer exist (deleted). Archived
  // conversations stay listed (ConversationList.tsx:69-70 groups them), so
  // archiving never closes a tab.
  //
  // Retain-vs-drop for drafts: drafts of closed/pruned tabs are dropped,
  // not retained. Retaining would grow the map without bound across a
  // session and resurrect stale input if the id is ever reused; dropping
  // is safe because a closed tab has no visible composer to preserve.
  // Syncing to openIds (rather than hooking every close call site) covers
  // tab close, Alt+W, prune, and backend delete uniformly.
  useEffect(() => {
    const open = new Set(tabs.openIds);
    setPromptDrafts((previous) => {
      if (Object.keys(previous).every((key) => open.has(Number(key)))) return previous;
      return Object.fromEntries(Object.entries(previous).filter(([key]) => open.has(Number(key))));
    });
    setDrafts((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((key) => open.has(Number(key)))) return prev;
      const next: typeof prev = {};
      for (const [key, value] of Object.entries(prev)) {
        if (open.has(Number(key))) next[Number(key)] = value;
      }
      return next;
    });
  }, [tabs.openIds]);

  useEffect(() => {
    tabs.prune(new Set(conversations.map((c) => c.id)));
    // `tabs.prune` identity follows tab state; running the validation pass on
    // every tab change is harmless (early return when all ids are valid).
  }, [conversations, tabs]);

  // Last-session restore (O-13): once the list has landed, reopen the
  // conversation the previous launch ended on — but only if nothing is open
  // yet (a deep link or a New click always wins) and only if that id still
  // exists (it may have been archived or deleted between launches). Runs once
  // per mount: `restored` is the guard, not the list, so a later delete does
  // not resurrect a stale id.
  const restoredSession = useRef(false);
  useEffect(() => {
    if (restoredSession.current) return;
    if (loading || conversations.length === 0) return;
    restoredSession.current = true;
    if (tabs.openIds.length > 0) return;
    const remembered = readLastSession();
    if (remembered !== null && conversations.some((c) => c.id === remembered)) {
      tabs.open(remembered);
    }
  }, [loading, conversations, tabs]);

  // Write-through: the active conversation IS the memory, so it is updated on
  // every switch rather than only on unload (a crash keeps the last session).
  // Only a real id is written: the first render has no active tab, and
  // writing that `null` would erase the very id the restore effect above is
  // about to read.
  useEffect(() => {
    if (tabs.activeId !== null) rememberSession(tabs.activeId);
  }, [tabs.activeId]);

  // After a successful import the conversation list is reloaded from the
  // backend (single source of truth) and the new conversation is opened.
  const handleImported = async (newId: number) => {
    await reload();
    tabs.open(newId);
    router.closeAll();
  };

  // Unified collapsible left sidebar (CFS-3, left-sidebar-spec.md):
  // 256px expanded by default at >= 1180px (persisted in nexora.sidebarExpanded),
  // 52px collapsed rail at < 1180px (expanding renders an overlay drawer).
  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth);
  const narrowViewport = viewportWidth < SIDEBAR_DOCK_BREAKPOINT;
  const [sidebarExpanded, setSidebarExpanded] = useState<boolean>(() =>
    readInitialSidebarExpanded(isNarrowViewport())
  );

  useEffect(() => {
    const onResize = () => {
      const nextWidth = readViewportWidth();
      setViewportWidth((prevWidth) => {
        const wasNarrow = prevWidth < SIDEBAR_DOCK_BREAKPOINT;
        const nextNarrow = nextWidth < SIDEBAR_DOCK_BREAKPOINT;
        if (!wasNarrow && nextNarrow) {
          setSidebarExpanded(false);
        }
        return nextWidth;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Responsive coordination with LeftSidebar (left-sidebar-spec.md §2):
  // - On < 1180px: opening Inspector closes Left overlay; opening Left closes Inspector overlay.
  // - On 1180..1439px: opening Inspector auto-collapses Left Sidebar to 52px if needed so
  //   center thread stays >= 440px (and generously wide).
  const openInspector = useCallback(
    (tab?: InspectorTab) => {
      if (router.hasOverlay) {
        router.closeAll();
      }
      if (tab) {
        setInspectorTab(tab);
      }
      const vw = readViewportWidth();
      if (vw < SIDEBAR_DOCK_BREAKPOINT) {
        setSidebarExpanded(false);
      } else if (vw < WIDE_BOTH_BREAKPOINT) {
        setSidebarExpanded(false);
      }
      setInspectorOpen(true);
    },
    [router]
  );

  const toggleInspector = useCallback(() => {
    if (inspectorOpen) {
      setInspectorOpen(false);
      return;
    }
    openInspector();
  }, [inspectorOpen, openInspector]);

  const toggleTerminal = useCallback(() => {
    if (router.hasOverlay) {
      router.closeAll();
      openInspector("terminal");
      return;
    }
    if (inspectorOpen && inspectorTab === "terminal") {
      setInspectorOpen(false);
      return;
    }
    openInspector("terminal");
  }, [router, inspectorOpen, inspectorTab, openInspector]);

  const toggleContextInspector = useCallback(() => {
    if (router.hasOverlay) {
      router.closeAll();
      openInspector("context");
      return;
    }
    if (inspectorOpen && inspectorTab === "context") {
      setInspectorOpen(false);
      return;
    }
    openInspector("context");
  }, [router, inspectorOpen, inspectorTab, openInspector]);

  const handleOpenFile = useCallback(
    (path: string) => {
      setInspectorTargetFile({ path, token: Date.now(), workspaceRoot: workspace.root });
      openInspector("files");
    },
    [openInspector, workspace.root]
  );

  const handleInspectSubagent = useCallback(
    (runId: number, subagentId: string) => {
      setSelectedSubagent({ runId, subagentId });
      openInspector("subagents");
    },
    [openInspector]
  );

  const handleRunsChange = useCallback(
    (snapshot: ConversationRunsSnapshot) => {
      setActiveRunsSnapshot(snapshot);
    },
    []
  );

  const toggleSidebar = useCallback(() => {
    setSidebarExpanded((prev) => {
      const next = !prev;
      if (next && narrowViewport) {
        setInspectorOpen(false);
      }
      if (!narrowViewport) {
        try {
          window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
        } catch {
          // Storage unavailable.
        }
      }
      return next;
    });
  }, [narrowViewport]);

  const collapseSidebar = useCallback(() => {
    setSidebarExpanded(false);
    if (!narrowViewport) {
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "false");
      } catch {
        // Storage unavailable.
      }
    }
  }, [narrowViewport]);

  const liveStatuses = useLiveSessionStatuses(tabs.activeId, tabs.openIds);
  const dockAttentionCount = useMemo(
    () =>
      Object.values(liveStatuses).filter((status) => status === "approval")
        .length,
    [liveStatuses]
  );

  // Leading-edge guard for conversation creation: synchronous rapid clicks on
  // "New Conversation" all land before the button's disabled state re-renders,
  // so re-entrant calls are dropped here until the in-flight create resolves.
  // Stabilized with useCallback (NEX-FE-002): the palette registry memo
  // depends on this handler, so a fresh closure every render would rebuild
  // the registry on every keystroke render.
  const creatingInFlight = useRef(false);
  const createAndOpenConversation = useCallback(
    async (workspaceRoot?: string | null) => {
      if (creatingInFlight.current) return;
      creatingInFlight.current = true;
      try {
        const id = await create(workspaceRoot);
        if (id !== null) {
          tabs.open(id);
          if (narrowViewport) setSidebarExpanded(false);
          // Verbatim from the pre-router body: every overlay EXCEPT Settings
          // closes (pre-existing asymmetry, preserved — new conversations stay
          // behind an open Settings panel).
          router.closeLibrary();
          router.closeVcs();
          router.closeActivity();
          router.closeTasks();
          router.closeAudit();
          router.closeDebt();
          router.closeDocs();
          router.closeGh();
          router.closeRelease();
        }
      } finally {
        creatingInFlight.current = false;
      }
    },
    [create, tabs, router, narrowViewport]
  );

  const handleNewConversation = useCallback(
    () => createAndOpenConversation(),
    [createAndOpenConversation]
  );

  const handleNewConversationInProject = useCallback(
    (workspaceRoot: string) => createAndOpenConversation(workspaceRoot),
    [createAndOpenConversation]
  );

  // Stabilized with useCallback (NEX-FE-002): consumed by the memoized
  // navigation context value.
  const handleSelect = useCallback(
    (id: number) => {
      tabs.open(id);
      // Below 1180px, selecting a conversation auto-collapses the overlay drawer.
      if (narrowViewport) setSidebarExpanded(false);
      router.closeAll();
    },
    [tabs, router, narrowViewport]
  );

  // FR-007 "Use": stage the prompt's content into the active pane's composer,
  // then return to the conversation so the staged text is visible.
  const handleUsePrompt = (content: string) => {
    if (tabs.activeId !== null) {
      setDraftFor(tabs.activeId)(content);
    } else {
      setDraftThreadText(content);
    }
    router.closeLibrary();
  };

  useEffect(() => {
    if (tabs.openIds.length > 0) {
      draftThreadIdRef.current = null;
      draftAttachedIdsRef.current = [];
    }
  }, [tabs.openIds.length]);

  const handleDraftThreadSubmit = async () => {
    const content = draftThreadText.trim();
    if (
      !content ||
      !usableProvider ||
      !providers.selectedModel ||
      draftThreadCreating ||
      draftAttachments.busy
    ) {
      return;
    }
    draftAttachments.reportError(null);
    setDraftThreadCreating(true);
    try {
      const id = draftThreadIdRef.current ?? (await create());
      if (id !== null) {
        draftThreadIdRef.current = id;
        for (const staged of draftAttachments.attachments) {
          try {
            const attached = await attachFile(
              id,
              staged.file_name,
              staged.file_path,
              staged.mime_type
            );
            draftAttachedIdsRef.current.push(attached.id);
            await draftAttachments.remove(staged.id);
          } catch (e) {
            draftAttachments.reportError(e);
            return;
          }
        }
        const attachmentIds = [...draftAttachedIdsRef.current];
        draftThreadIdRef.current = null;
        draftAttachedIdsRef.current = [];
        await draftAttachments.refresh();
        setPendingInitialPrompt({
          conversationId: id,
          content,
          agentMode: draftThreadAgentMode,
          planMode: draftThreadAgentMode && draftThreadPlanMode,
          attachmentIds,
        });
        setDraftThreadText("");
        tabs.open(id);
      }
    } finally {
      setDraftThreadCreating(false);
    }
  };
  // Split toggle (Alt+S and the permanent strip): close the secondary pane
  // when open; otherwise split the most-recently opened other tab beside the
  // active one. Single-tab state cannot split (button disables).
  const handleToggleSplit = useCallback(() => {
    if (tabs.splitId !== null) {
      tabs.closeSplit();
      return;
    }
    if (tabs.activeId === null) return;
    const other = [...tabs.openIds]
      .reverse()
      .find((id) => id !== tabs.activeId);
    if (other !== undefined) tabs.openInSplit(other);
  }, [tabs]);

  // Language switch (Settings appearance segmented control + palette
  // command): a straight EN<->RU toggle, persisted per device.
  const toggleLanguage = useCallback(() => {
    setLocale(locale === "en" ? "ru" : "en");
  }, [locale, setLocale]);

  // Focus the active pane's composer (palette "Focus message input"):
  // overlays close first, then focus lands after the re-render commits.
  const focusComposer = useCallback(() => {
    router.closeAll();
    window.setTimeout(() => {
      const target =
        document.querySelector<HTMLElement>(
          '[data-composer-input="true"][data-composer-active="true"]'
        ) ??
        document.querySelector<HTMLElement>('[data-composer-input="true"]') ??
        document.querySelector<HTMLElement>(".nex-composer-input");
      target?.focus();
    }, 0);
  }, [router]);

  const exportActiveConversation = useCallback(() => {
    if (tabs.activeId !== null) setExportTargetId(tabs.activeId);
  }, [tabs.activeId]);

  // No-argument Settings opener for click targets (NEX-FE-001): button
  // `onClick` handlers receive the native click event, which must never
  // reach the parameterized router opener (it would become the section).
  const openDefaultSettings = useCallback(() => {
    router.openSettings();
  }, [router]);

  // Global tab/split shortcuts (full map documented in
  // useConversationTabs.ts). Guarded: typing targets (inputs, textareas,
  // selects, contentEditable, rename fields) keep their keys — only the
  // window-level combos below are intercepted, and none collides with the
  // existing unmodified keys (composer Enter, rename/modal/toolbar Escape,
  // segmented arrows).
  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // Tab mutations surface the conversation: same overlay-exit contract
      // as clicking a tab or sidebar row (Settings/Library/VCS never sit
      // above a switched tab) — see router.closeAll.
      // Global combos read their definitions from the SHORTCUTS registry
      // (lib/shortcuts.ts) — the matcher below is identical to the
      // previous inline key checks (same modifiers, same shift tolerance).
      if (event.ctrlKey && !event.altKey && !event.metaKey) {
        // shortcut:tabs.next
        if (matchesCombo(event, COMBO_TAB_NEXT_TAB)) {
          event.preventDefault();
          router.closeAll();
          if (event.shiftKey) tabs.prev();
          else tabs.next();
          return;
        }
        // shortcut:tabs.next
        if (matchesCombo(event, COMBO_TAB_NEXT_PAGEDOWN)) {
          event.preventDefault();
          router.closeAll();
          tabs.next();
          return;
        }
        // shortcut:tabs.prev
        if (matchesCombo(event, COMBO_TAB_PREV_PAGEDUP)) {
          event.preventDefault();
          router.closeAll();
          tabs.prev();
          return;
        }
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        // Non-character shortcuts run even from typing targets: Alt+W/S
        // produce no text in inputs, so close/split never steal composer
        // input. Alt+digits stay guarded — they can compose characters on
        // some layouts, so the typing-target check still owns that branch.
        // shortcut:tabs.close-active
        if (matchesCombo(event, COMBO_TAB_CLOSE)) {
          event.preventDefault();
          router.closeAll();
          if (tabs.activeId !== null) tabs.close(tabs.activeId);
        } else if (matchesCombo(event, COMBO_SPLIT_TOGGLE)) {
          // shortcut:layout.split
          event.preventDefault();
          handleToggleSplit();
        } else {
          if (isTypingTarget(event.target)) return;
          // shortcut:tabs.jump — range match (position math lives here);
          // the guard shape is documented as COMBO_TAB_JUMP_GUARD.
          if (event.key >= "1" && event.key <= "9") {
            event.preventDefault();
            router.closeAll();
            const position =
              event.key === "9"
                ? tabs.openIds.length - 1
                : Number(event.key) - 1;
            tabs.jumpTo(position);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tabs, handleToggleSplit, router]);

  // Command-palette toggle (shortcut:palette.toggle — Ctrl+K, with Ctrl+P
  // as a collision-free alias: the existing Ctrl map owns only
  // Tab/PageUp/PageDown — see useConversationTabs.ts:12-28 — and no other
  // feature binds Ctrl+P). Unlike Alt+digits (which can compose characters
  // on some layouts), Ctrl+K/Ctrl+P insert no text in inputs, so the palette
  // opens from anywhere (VS Code norm) — including typing targets. An open
  // dialog still owns the keyboard (no stacked dialogs). The palette input
  // autofocuses on open; ModalShell restores focus to the invoker on close.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesAnyCombo(event, [COMBO_PALETTE_K, COMBO_PALETTE_P])) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      event.preventDefault();
      setPaletteOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Shortcuts help dialog (shortcut:help.show-shortcuts). Ctrl+/ is the
  // primary (web-app norm for a shortcuts overlay); "?" covers layouts where
  // Ctrl+Shift+/ produces "?" instead of "/"; F1 is the universal-help alias
  // (preventDefault suppresses browser help). All three insert no text, so
  // the dialog opens from anywhere — including typing targets — while an open
  // dialog still owns the keyboard (no stacked dialogs). ModalShell owns
  // Esc + focus trap/return for the dialog itself.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !matchesAnyCombo(event, [
          COMBO_HELP_SLASH,
          COMBO_HELP_QUESTION,
          COMBO_HELP_F1,
        ])
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]') !== null) return;
      event.preventDefault();
      setShortcutsOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Sidebar toggle (shortcut:layout.sidebar — Ctrl+B / Cmd+B): instant 0ms
  // toggle on docked wide viewports; toggles overlay drawer below 1180px.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !matchesAnyCombo(event, [
          COMBO_SIDEBAR_TOGGLE_CTRL,
          COMBO_SIDEBAR_TOGGLE_META,
        ])
      ) {
        return;
      }
      if (router.hasOverlay) return;
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      toggleSidebar();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [router.hasOverlay, toggleSidebar]);

  // Right Overview Panel toggle (shortcut:layout.inspector — Ctrl+Alt+O) and
  // Terminal toggle (shortcut:layout.terminal — Ctrl+`).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      if (matchesCombo(event, COMBO_INSPECTOR_TOGGLE)) {
        if (router.hasOverlay) return;
        event.preventDefault();
        toggleInspector();
        return;
      }
      if (matchesCombo(event, COMBO_TERMINAL_TOGGLE)) {
        event.preventDefault();
        toggleTerminal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [router.hasOverlay, toggleInspector, toggleTerminal]);

  // Tasks shortcut (shortcut:go.tasks — Ctrl+Shift+T): same guarded pattern
  // (opens from anywhere including typing targets — the combo inserts no
  // text — while an open dialog still owns the keyboard).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesCombo(event, COMBO_TASKS_OPEN)) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      event.preventDefault();
      router.openTasks();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [router]);

  // Onboarding "Open Settings" exit: dismiss the flow, then deep-link the
  // credentials section (the most likely next setup action).
  const handleOnboardingOpenSettings = useCallback(() => {
    dismissOnboarding();
    router.openSettings("credentials");
  }, [dismissOnboarding, router]);

  // First-run auto-show: fresh installs (no usable provider AND no
  // workspace root) see the flow once, only when no overlay or dialog is
  // open. Any dismissal marks completion (useOnboarding), so this never
  // re-fires; the app underneath stays usable with zero keys.
  const anyProviderAvailable = providers.providers.some((p) => p.available);
  const setupChecklist = useSetupChecklist({
    providers: providers.providers,
    compatReady: providers.compatSetupReady,
    readyLocalProviders: providers.readyLocalProviders,
    workspaceConfigured: workspace.configured,
    workspaceRoot: workspace.root,
    providersLoading: providers.loading,
    workspaceLoading: workspace.loading,
  });

  const openSetupChecklist = useCallback(() => {
    router.closeAll();
    setPaletteOpen(false);
    setShortcutsOpen(false);
    setSidebarExpanded(true);
    if (narrowViewport) {
      setInspectorOpen(false);
    } else {
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "true");
      } catch {
        // Storage unavailable.
      }
    }
    setupChecklist.openFromPalette();
  }, [router, narrowViewport, setupChecklist]);

  const handleOpenSetupFromRail = useCallback(() => {
    setSidebarExpanded(true);
    if (narrowViewport) {
      setInspectorOpen(false);
    } else {
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "true");
      } catch {
        // Storage unavailable.
      }
    }
    setupChecklist.openExpanded();
  }, [narrowViewport, setupChecklist]);

  const activeConversation =
    tabs.activeId !== null
      ? conversations.find((c) => c.id === tabs.activeId)
      : undefined;

  const handleSetupOpenSkills = useCallback(() => {
    if (narrowViewport) setSidebarExpanded(false);
    if (activeConversation !== undefined) {
      router.closeAll();
      window.dispatchEvent(new Event("nexora:open-skills"));
    } else {
      markSetupSkillsViewed();
      router.openLibrary();
    }
  }, [activeConversation, narrowViewport, router]);

  const dockSetup: DockSetupProps = useMemo(
    () => ({
      visible: setupChecklist.visible,
      expanded: setupChecklist.expanded,
      allRequiredDone: setupChecklist.allRequiredDone,
      requiredDone: setupChecklist.requiredDone,
      requiredTotal: setupChecklist.requiredTotal,
      requiredSteps: [
        {
          id: "provider",
          label: t("setup.stepProvider"),
          done: setupChecklist.providerDone,
          actionLabel: t("setup.actionOpen"),
          onAction: () => {
            if (narrowViewport) setSidebarExpanded(false);
            router.openSettings("credentials");
          },
        },
        {
          id: "workspace",
          label: t("setup.stepWorkspace"),
          done: setupChecklist.workspaceDone,
          actionLabel: t("setup.actionPick"),
          onAction: () => {
            if (narrowViewport) setSidebarExpanded(false);
            void workspace.pickFolder();
          },
        },
        {
          id: "git",
          label: t("setup.stepGit"),
          done: setupChecklist.gitDone,
          actionLabel: t("setup.actionPick"),
          onAction: () => {
            if (narrowViewport) setSidebarExpanded(false);
            void workspace.pickFolder();
          },
        },
      ],
      optionalSteps: [
        {
          id: "terminal",
          label: t("setup.stepTerminal"),
          done: setupChecklist.terminalDone,
          actionLabel: t("setup.actionOpen"),
          onAction: () => {
            if (narrowViewport) setSidebarExpanded(false);
            router.closeAll();
            setInspectorTab("terminal");
            setInspectorOpen(true);
          },
        },
        {
          id: "skills",
          label: t("setup.stepSkills"),
          done: setupChecklist.skillsDone,
          actionLabel: t("setup.actionOpen"),
          onAction: handleSetupOpenSkills,
        },
      ],
      onToggleExpanded: setupChecklist.toggleExpanded,
      onCloseExpanded: setupChecklist.closeExpanded,
      onDismiss: setupChecklist.dismiss,
      onOpenFromRail: handleOpenSetupFromRail,
    }),
    [
      setupChecklist,
      t,
      narrowViewport,
      router,
      workspace,
      handleSetupOpenSkills,
      handleOpenSetupFromRail,
    ]
  );
  useEffect(() => {
    if (onboarding.completed || onboarding.open) return;
    if (providers.loading || workspace.loading) return;
    if (router.hasOverlay || paletteOpen || shortcutsOpen) {
      return;
    }
    if (anyProviderAvailable || workspace.root !== null) return;
    replayOnboardingFlow();
  }, [
    onboarding.completed,
    onboarding.open,
    replayOnboardingFlow,
    providers.loading,
    anyProviderAvailable,
    workspace.loading,
    workspace.root,
    router.hasOverlay,
    paletteOpen,
    shortcutsOpen,
  ]);

  // The palette registry: every entry wraps the existing UI handler, so
  // invoking from the palette === clicking its UI equivalent. Rebuilt on
  // language switch so titles/sections render in the active locale.
  const paletteCommands = useMemo(
    () =>
      buildCommands(
        {
          goConversations: router.closeAll,
          openSettings: router.openSettings,
          openVcs: router.openVcs,
          openTasks: router.openTasks,
          toggleTerminal,
          newConversation: () => void handleNewConversation(),
          openImport: () => setImportOpen(true),
          exportActive: exportActiveConversation,
          focusComposer,
          tabNext: () => {
            router.closeAll();
            tabs.next();
          },
          tabPrev: () => {
            router.closeAll();
            tabs.prev();
          },
          tabCloseActive: () => {
            router.closeAll();
            if (tabs.activeId !== null) tabs.close(tabs.activeId);
          },
          toggleSplit: handleToggleSplit,
          showShortcuts: () => setShortcutsOpen(true),
          toggleLanguage,
          addWorkspaceRoot: () => void workspace.addRootFolder(),
          openSetupWorkspace: openSetupChecklist,
          jumpToTab: (index: number) => {
            router.closeAll();
            tabs.jumpTo(index);
          },
          tabCount: () => tabs.openIds.length,
        },
        locale
      ),
    [
      router,
      handleNewConversation,
      exportActiveConversation,
      focusComposer,
      tabs,
      handleToggleSplit,
      toggleLanguage,
      openSetupChecklist,
      toggleTerminal,
      workspace,
      locale,
    ]
  );

  // Choosing a command closes the palette first; the command itself runs
  // after the palette unmounts (post-commit, inert lifted), so focus moves
  // and overlay switches land on live targets.
  const handlePaletteRun = useCallback((command: PaletteCommand) => {
    recordUse(command.id);
    setPendingPaletteRun(() => command.run);
    setPaletteOpen(false);
  }, []);

  useEffect(() => {
    if (!paletteOpen && pendingPaletteRun !== null) {
      const run = pendingPaletteRun;
      setPendingPaletteRun(null);
      run();
    }
  });

  const splitConversation =
    tabs.splitId !== null
      ? conversations.find((c) => c.id === tabs.splitId)
      : undefined;
  // A tab can outlive its list entry briefly (delete reload in flight); fall
  // back to the id so the pane keeps its keyed state until prune lands.
  const resolveTab = (id: number): TabEntry => {
    const found = conversations.find((c) => c.id === id);
    return {
      id,
      title: found?.title ?? t("common.conversation"),
      archived: found?.status === "archived",
      liveStatus: liveStatuses[id] ?? null,
    };
  };
  // A prompt can only be staged when a conversation is open.
  const hasActiveConversation = activeConversation != null;
  const showFullOverlays = router.hasOverlay && router.active !== "settings";
  const settingsModalOpen = router.active === "settings";
  const splitVisible =
    !showFullOverlays &&
    tabs.splitId !== null &&
    splitConversation !== undefined;

  // AC-305 (review 03 §2): the ten props every ConversationPane call site
  // passes identically, built once and spread at each of the three call
  // sites below — a pane contributes only its conversation, draft pair, and
  // placement flags.
  const paneSlot: PaneSlot = {
    selectedProvider: usableProvider,
    persistedProvider: providers.selectedProvider,
    selectionUnavailableReason,
    selectedModel: providers.selectedModel,
    models: providerModels,
    onSelectModel: selectModel,
    connectionGroups,
    onSelectConnectionModel: selectConnectionModel,
    selectedCapabilities: providers.selectedCapabilities,
    capabilitiesByKey,
    selectedEffort: providers.selectedEffort,
    onSelectEffort: selectEffort,
    modelError,
    autonomy,
    onOpenSettings: openDefaultSettings,
    onMessageSent: () => void reload(),
    workspace,
    onOpenFile: handleOpenFile,
    onToggleContext: toggleContextInspector,
    contextOpen: inspectorOpen && inspectorTab === "context",
    contextRefreshTick,
  };

  // The Inspector reads only the primary pane's runs. A split secondary
  // keeps its inline subagent controls rather than opening the wrong session.
  const inspectedPaneSlot = {
    onInspectSubagent: handleInspectSubagent,
    onRunsChange: handleRunsChange,
  };

  const activeRuns =
    activeRunsSnapshot && activeRunsSnapshot.conversationId === tabs.activeId
      ? activeRunsSnapshot.runs
      : [];
  const capabilityRevision = providers.selectedCapabilities
    ? `${providers.selectedCapabilities.connection_id}:${providers.selectedCapabilities.model_id}:${providers.selectedCapabilities.context_window}:${providers.selectedCapabilities.max_output_tokens}:${providers.selectedCapabilities.context_window_semantics}:${providers.selectedCapabilities.provenance}:${providers.selectedCapabilities.fetched_at}`
    : "none";
  const baseContextRevision =
    activeRunsSnapshot && activeRunsSnapshot.conversationId === tabs.activeId
      ? activeRunsSnapshot.contextRevision
      : "";
  const activeContextRevision = `${baseContextRevision}:${capabilityRevision}`;
  const activeSnapshotKill =
    activeRunsSnapshot && activeRunsSnapshot.conversationId === tabs.activeId
      ? activeRunsSnapshot.killSubagent
      : null;
  const activeSnapshotLoadSteps =
    activeRunsSnapshot && activeRunsSnapshot.conversationId === tabs.activeId
      ? activeRunsSnapshot.loadRunSteps
      : null;
  const activeKillSubagent = useMemo(
    () =>
      activeSnapshotKill
        ? (runId: number, subagentId: string) => {
            void activeSnapshotKill(runId, subagentId);
          }
        : undefined,
    [activeSnapshotKill]
  );
  const activeLoadRunSteps = useMemo(
    () =>
      activeSnapshotLoadSteps
        ? (runId: number) => {
            void activeSnapshotLoadSteps(runId);
          }
        : undefined,
    [activeSnapshotLoadSteps]
  );

  const handleSettingsAccessProfileApplied = useCallback(
    (profile: AccessProfile) => {
      if (
        !activeRunsSnapshot ||
        activeRunsSnapshot.conversationId !== tabs.activeId
      ) {
        return;
      }
      const mode = autonomyModeForProfile(profile);
      for (const run of activeRunsSnapshot.runs) {
        if (run.status === "running" || run.status === "paused") {
          void agentSetMode(run.run_id, mode).catch(() => {
            // Best-effort live switch: the run may have completed concurrently.
          });
        }
      }
    },
    [activeRunsSnapshot, tabs.activeId]
  );

  const leftDockedWidth =
    !narrowViewport && sidebarExpanded
      ? SIDEBAR_EXPANDED_WIDTH
      : SIDEBAR_COLLAPSED_WIDTH;
  const maxInspectorDockedWidth = Math.min(
    INSPECTOR_WIDTH_MAX,
    Math.max(
      INSPECTOR_WIDTH_MIN,
      viewportWidth - leftDockedWidth - MIN_CENTER_STAGE_PX - SHELL_FRAME_PX * 2
    )
  );

  // Live pane content, extracted so Settings/Library overlays render above
  // still-mounted panes (hidden via CSS, never unmounted) instead of
  // replacing them — see the overlay branch below.
  const conversationContent =
    activeConversation === undefined ? (
      tabs.openIds.length === 0 ? (
        loading ? null : (
        // Ready empty/draft thread: Composer is visible and focused on
        // startup, and no DB row is created until the first message is sent.
        <section className="nex-pane" aria-label={t("common.conversation")}>
          <div className="nex-pane-body">
            <div className="nex-main-conversation is-empty">
              <div className="nex-thread" aria-hidden="true" />
              {draftAttachments.error && (
                <div className="nex-composer-strip-error nex-fade-in" role="alert">
                  {draftAttachments.error.message}
                </div>
              )}
              <Composer
                draft={draftThreadText}
                onDraftChange={setDraftThreadText}
                onSubmit={() => void handleDraftThreadSubmit()}
                sending={draftThreadCreating}
                agentBusy={false}
                attachmentsBusy={draftAttachments.busy}
                canSend={Boolean(
                  draftThreadText.trim() &&
                    usableProvider &&
                    providers.selectedModel &&
                    !draftThreadCreating &&
                    !draftAttachments.busy
                )}
                attachments={draftAttachments.attachments}
                onPickFiles={() => void draftAttachments.pickAndAttach()}
                onDropPaths={(paths) => void draftAttachments.attachPaths(paths)}
                onPasteFiles={(files) => void draftAttachments.attachFiles(files)}
                onRemoveAttachment={(id) => void draftAttachments.remove(id)}
                agentMode={draftThreadAgentMode}
                onAgentModeChange={setDraftThreadAgentMode}
                planMode={draftThreadAgentMode ? draftThreadPlanMode : false}
                onPlanModeChange={setDraftThreadPlanMode}
                autonomy={autonomy}
                selectedModel={providers.selectedModel}
                models={providerModels}
                onSelectModel={selectModel}
                connectionGroups={connectionGroups}
                selectedConnectionId={usableProvider}
                persistedConnectionId={providers.selectedProvider}
                selectionUnavailableReason={selectionUnavailableReason}
                onSelectConnectionModel={selectConnectionModel}
                selectedCapabilities={providers.selectedCapabilities}
                capabilitiesByKey={capabilitiesByKey}
                selectedEffort={providers.selectedEffort}
                onSelectEffort={selectEffort}
                modelError={modelError}
                ready={Boolean(
                  usableProvider && providers.selectedModel
                )}
                onOpenSettings={openDefaultSettings}
                conversationId={null}
                contextRevision="draft"
                liveRunId={null}
                onStop={() => {}}
                workspace={workspace}
                autoFocusField
              />
            </div>
          </div>
        </section>
        )
      ) : (
        // Tabs exist but the active id has no list entry yet (reload in
        // flight after delete/import) — hold the calm placeholder.
        <div className="nex-main-placeholder nex-empty-enter">
          <span className="nex-placeholder-mark-wrap" aria-hidden="true">
            <NexoraMark
              className="nex-placeholder-mark"
              width={30}
              height={30}
            />
          </span>
          <p className="nex-placeholder-title">
            {t("app.noConversationTitle")}
          </p>
          <p className="nex-placeholder-text">{t("app.noConversationText")}</p>
        </div>
      )
    ) : splitVisible && splitConversation ? (
      <div className="nex-split">
        <ConversationPane
          {...paneSlot}
          {...inspectedPaneSlot}
          conversation={activeConversation}
          draft={draftFor(activeConversation.id)}
          setDraft={setDraftFor(activeConversation.id)}
          onDraftAccepted={acceptDraftFor(activeConversation.id)}
          promptDraft={promptDraftFor(activeConversation.id)}
          reviewSend={reviewSendFor(activeConversation.id)}
          secondary={false}
          split
          initialPrompt={
            pendingInitialPrompt?.conversationId === activeConversation.id
              ? pendingInitialPrompt
              : null
          }
          onInitialPromptConsumed={() => setPendingInitialPrompt(null)}
        />
        <ConversationPane
          {...paneSlot}
          conversation={splitConversation}
          draft={draftFor(splitConversation.id)}
          setDraft={setDraftFor(splitConversation.id)}
          onDraftAccepted={acceptDraftFor(splitConversation.id)}
          promptDraft={promptDraftFor(splitConversation.id)}
          reviewSend={reviewSendFor(splitConversation.id)}
          secondary
          split
        />
      </div>
    ) : (
      <ConversationPane
        {...paneSlot}
        {...inspectedPaneSlot}
        conversation={activeConversation}
        draft={draftFor(activeConversation.id)}
        setDraft={setDraftFor(activeConversation.id)}
        onDraftAccepted={acceptDraftFor(activeConversation.id)}
        promptDraft={promptDraftFor(activeConversation.id)}
        reviewSend={reviewSendFor(activeConversation.id)}
        secondary={false}
        initialPrompt={
          pendingInitialPrompt?.conversationId === activeConversation.id
            ? pendingInitialPrompt
            : null
        }
        onInitialPromptConsumed={() => setPendingInitialPrompt(null)}
      />
    );

  // Navigation context value (NEX-FE-001): everything Sidebar took as props.
  // All openers are no-argument wrappers so rail click events never reach the
  // parameterized router openers. Memoized so Sidebar only re-renders when
  // navigation state actually changes. Since #219 it names the five kept
  // destinations only — the sidebar renders no row for anything else.
  const navigation: Navigation = useMemo(
    () => ({
      conversations,
      loading,
      error,
      creating,
      busy: working,
      selectedId: tabs.activeId,
      onSelect: handleSelect,
      onExport: setExportTargetId,
      onNewConversation: () => void handleNewConversation(),
      onRetry: reload,
      onOpenSettings: openDefaultSettings,
      vcsActive: router.active === "vcs",
      onOpenVersionControl: () => router.openVcs(),
      tasksActive: router.active === "tasks",
      onOpenTasks: router.openTasks,
      onRename: rename,
      onArchive: (id: number) => archive(id),
      onRestore: (id: number) => restore(id),
      onDelete: (id: number) => void remove(id),
    }),
    [
      conversations,
      loading,
      error,
      creating,
      working,
      tabs,
      handleSelect,
      handleNewConversation,
      reload,
      openDefaultSettings,
      router,
      rename,
      archive,
      restore,
      remove,
    ]
  );

  return (
    <SnackbarProvider>
      <div className={showFullOverlays ? "nex-app is-full-overlay" : "nex-app"}>
        <a className="nex-skip-link" href="#nex-main-content">
          {t("app.skipLink")}
        </a>
        {!showFullOverlays && (
          <NavigationProvider value={navigation}>
            <Dock
              expanded={sidebarExpanded}
              overlay={narrowViewport && sidebarExpanded}
              canDismissOverlay={exportTargetId === null}
              settingsActive={router.settingsOpen}
              attentionCount={dockAttentionCount}
              onNew={handleNewConversation}
              onToggleExpanded={toggleSidebar}
              onCollapse={collapseSidebar}
              onOpenSettings={openDefaultSettings}
              setup={dockSetup}
              sessions={
                <SessionsPanel
                  conversations={conversations}
                  loading={loading}
                  activeId={tabs.activeId}
                  workspaceRoots={workspace.roots}
                  activeWorkspaceRoot={workspace.root}
                  liveStatuses={liveStatuses}
                  busy={working || workspace.saving}
                  onOpen={handleSelect}
                  onExport={setExportTargetId}
                  onRename={rename}
                  onArchive={archive}
                  onRestore={restore}
                  onDelete={remove}
                  onAddProject={workspace.addRootFolder}
                  onNewInProject={handleNewConversationInProject}
                  onSelectProject={workspace.selectRecent}
                  onRemoveProject={workspace.removeRoot}
                />
              }
            />
          </NavigationProvider>
        )}
        <div className="nex-shell-body">
          <WindowChrome>
            {!showFullOverlays && (
              <ConversationTabs
                tabs={tabs.openIds.map(resolveTab)}
                activeId={tabs.activeId}
                splitId={tabs.splitId}
                onActivate={(id) => {
                  tabs.activate(id);
                  router.closeAll();
                }}
                onClose={tabs.close}
                splitOpen={tabs.splitId !== null}
                onToggleSplit={handleToggleSplit}
                inspectorOpen={inspectorOpen}
                onToggleInspector={toggleInspector}
              />
            )}
          </WindowChrome>
          <div className="nex-workspace">
            <div className="nex-main" id="nex-main-content" tabIndex={-1}>
              {showFullOverlays ? (
                <>
                  {/* Live panes stay mounted under full-screen overlays (VCS,
                    Tasks, etc.): hidden via CSS (display:none) but never
                    unmounted. Settings renders as a centered modal above the
                    still-visible workspace instead of taking over this branch. */}
                  <div className="nex-main-hidden" aria-hidden="true">
                    {conversationContent}
                  </div>
                  {router.libraryOpen ? (
                    <PromptLibraryView
                      onClose={router.closeLibrary}
                      hasActiveConversation={hasActiveConversation}
                      onUse={handleUsePrompt}
                      initialEditId={router.promptToEditId}
                    />
                  ) : router.vcsOpen ? (
                    <VersionControlPanel
                      onClose={router.closeVcs}
                      request={router.vcsRequest}
                      onSendToAgent={
                        hasActiveConversation
                          ? (prompt: string) => {
                              if (tabs.activeId !== null) {
                                setDraftFor(tabs.activeId)(prompt);
                              }
                              router.closeVcs();
                            }
                          : undefined
                      }
                    />
                  ) : router.activityOpen ? (
                    <ActivityHealthPanel
                      onClose={router.closeActivity}
                      initialTab={router.activityTab}
                      tabRequest={router.activityRequest}
                      activeConversationId={tabs.activeId}
                    />
                  ) : router.tasksOpen ? (
                    <TaskPanel
                      onClose={router.closeTasks}
                      defaultProvider={usableProvider}
                      defaultModel={providers.selectedModel}
                    />
                  ) : router.auditOpen ? (
                    <AuditPanel onClose={router.closeAudit} />
                  ) : router.debtOpen ? (
                    <DebtPanel onClose={router.closeDebt} />
                  ) : router.ghOpen ? (
                    <IssuesPanel onClose={router.closeGh} />
                  ) : router.docsOpen ? (
                    <DocsPanel onClose={router.closeDocs} />
                  ) : router.releaseOpen ? (
                    <ReleasePanel onClose={router.closeRelease} />
                  ) : null}
                </>
              ) : (
                conversationContent
              )}
            </div>
            {!showFullOverlays && (
              <RightOverviewPanel
                open={inspectorOpen}
                activeTab={inspectorTab}
                onTabChange={setInspectorTab}
                onClose={() => setInspectorOpen(false)}
                overlay={narrowViewport}
                width={inspectorWidth}
                onWidthChange={handleInspectorWidthChange}
                maxDockedWidth={maxInspectorDockedWidth}
                conversationId={tabs.activeId}
                runs={activeRuns}
                selectedSubagent={selectedSubagent}
                onSelectSubagent={setSelectedSubagent}
                onKillSubagent={activeKillSubagent}
                onLoadRunSteps={activeLoadRunSteps}
                workspaceRoot={workspace.root}
                targetFile={inspectorTargetFile}
                onOpenFile={handleOpenFile}
                selectedProvider={usableProvider}
                selectedModel={providers.selectedModel}
                contextRevision={activeContextRevision}
                onContextCompacted={() => setContextRefreshTick((v) => v + 1)}
                onSendToAgent={
                  hasActiveConversation
                    ? (prompt: string) => {
                        if (tabs.activeId !== null) {
                          setDraftFor(tabs.activeId)(prompt);
                        }
                      }
                    : undefined
                }
                onOpenFullTasks={router.openTasks}
              />
            )}
          </div>
        </div>
        {settingsModalOpen && (
          <ModalShell
            title={t("settings.title")}
            onClose={router.closeSettings}
            size="settings"
            hideTitle
          >
            {(requestClose) => (
              <SettingsView
                store={providers}
                appearance={appearance}
                locale={locale}
                onLocaleChange={setLocale}
                workspaceRoot={workspace.root}
                workspaceConfigured={workspace.configured}
                workspaceScopeKnown={Boolean(workspace.root)}
                onRetryWorkspaceScope={workspace.reload}
                workspaceLoading={workspace.loading}
                spendLimit={spendLimit}
                autonomy={autonomy}
                onClose={requestClose}
                onDataCleared={() => void reload()}
                initialSection={router.settingsSection}
                onOpenImport={() => setImportOpen(true)}
                onExportActive={exportActiveConversation}
                onAccessProfileApplied={handleSettingsAccessProfileApplied}
              />
            )}
          </ModalShell>
        )}
        {exportTargetId !== null &&
          (() => {
            const target = conversations.find((c) => c.id === exportTargetId);
            if (!target) return null;
            return (
              <ExportModal
                conversationId={target.id}
                conversationTitle={target.title}
                store={io}
                onClose={() => {
                  setExportTargetId(null);
                  io.clearStatus();
                }}
              />
            );
          })()}
        {importOpen && (
          <ImportModal
            store={io}
            onImported={(newId) => void handleImported(newId)}
            onClose={() => {
              setImportOpen(false);
              io.clearStatus();
            }}
          />
        )}
        {paletteOpen && (
          <CommandPalette
            commands={paletteCommands}
            onClose={() => setPaletteOpen(false)}
            onRun={handlePaletteRun}
          />
        )}
        {shortcutsOpen && (
          <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />
        )}
        {onboarding.open && (
          <OnboardingFlow
            key={onboarding.runId}
            providers={providers}
            workspace={workspace}
            onClose={dismissOnboarding}
            onOpenSettings={handleOnboardingOpenSettings}
          />
        )}
      </div>
    </SnackbarProvider>
  );
}

/** Root: the locale provider wraps the shell so every chrome string (and
 * the module-level locale for non-React call sites) follows one store. */
export default function App() {
  return (
    <LocaleProvider>
      <AppShell />
    </LocaleProvider>
  );
}
