//! Settings groups (slim surface: 7 top-level groups, in-page search, and an
//! Advanced section for power keys).
//!
//! AC-208 (review §3.1): the seven section bodies live in `settings/` (one
//! file per section id) and the shared data model (section vocabulary,
//! backend keys, flag definitions, parsers/summarizers) in
//! `settings/model.ts`. This file keeps the shell, the in-page search index,
//! and every piece of state — the once-per-mount power-key load and the
//! cross-section persistence of drafts (custom model, spend limit, typed
//! credentials, clear-all error) behave exactly as before the split, which
//! is why the state did not move with the sections.

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { scoreCommand } from "../lib/commands";
import type {
  AccessProfile,
  ResolvedSettingsPayload,
  SettingScope,
  SupportedProvider,
} from "../lib/tauri";
import {
  clearApplicationData,
  getResolvedSettings,
  getSetting,
  saveScopedSetting,
  setSetting,
} from "../lib/tauri";
import {
  getLocale,
  settingsSearchTitle,
  tp,
  tr,
  type Locale,
} from "../lib/strings";
import { useStrings } from "../lib/useLocale";
import {
  applyTheme,
  type AppearanceStore,
  type Theme,
} from "../lib/useAppearance";
import type { AutonomyStore } from "../lib/useAutonomy";
import {
  CHATGPT_PLAN_PROVIDER,
  isCustomModelId,
  isLocalProvider,
  mergeConnectionModels,
  OPENAI_COMPAT_PROVIDER,
  type CompatFormScope,
  type ProvidersStore,
} from "../lib/useProviders";
import { SPEND_LIMIT_KEY, type SpendLimitStore } from "../lib/useSpendLimit";
import IconButton from "./IconButton";
import {
  ArchiveIcon,
  CloseIcon,
  CodeIcon,
  EyeIcon,
  FolderIcon,
  RobotIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SlidersIcon,
} from "./icons";
import RailItem from "./RailItem";
import SegmentedGroup from "./SegmentedGroup";
import AppearanceSection from "./settings/AppearanceSection";
import ProviderSection from "./settings/ProviderSection";
import AgentSection from "./settings/AgentSection";
import WebAccessSection from "./settings/WebAccessSection";
import WorkspaceSection from "./settings/WorkspaceSection";
import CredentialsSection from "./settings/CredentialsSection";
import McpSection from "./settings/McpSection";
import DataSection from "./settings/DataSection";
import AdvancedSection from "./settings/AdvancedSection";
import {
  FLAG_DEFS,
  MCP_SERVERS_KEY,
  PRESET_KEY,
  RECENT_KEY,
  ROUTING_AGENT_KEY,
  ROUTING_CHAT_KEY,
  SECTION_ORDER,
  SECTION_TITLES,
  parseFlagValue,
  parseRecentList,
  type SettingsSectionId,
} from "./settings/model";

/** Re-exported for the command-palette registry (deep links). */
export type { SettingsSectionId };

/** One searchable settings entry: a group title or an individual key label
 * plus hand-written keyword aliases. Matched with the palette's
 * case-insensitive subsequence scorer (scoreCommand — reused, not
 * duplicated). */
interface SettingsSearchEntry {
  group: SettingsSectionId;
  title: string;
  keywords: string[];
}

const STATIC_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  {
    group: "appearance",
    title: "Appearance",
    keywords: ["theme", "dark", "light", "appearance", "look"],
  },
  {
    group: "appearance",
    title: "Theme",
    keywords: ["theme", "dark", "light", "color scheme"],
  },
  {
    group: "provider",
    title: "Provider & model",
    keywords: ["provider", "model", "ai model", "llm"],
  },
  { group: "provider", title: "Provider", keywords: ["provider", "vendor"] },
  {
    group: "provider",
    title: "Model",
    keywords: ["model", "llm", "gpt", "claude", "gemini"],
  },
  {
    group: "provider",
    title: "Custom model ID",
    keywords: ["custom", "model id", "model variant", "exact id"],
  },
  {
    group: "provider",
    title: "Local runtimes",
    keywords: [
      "local",
      "ollama",
      "lmstudio",
      "lm studio",
      "llama.cpp",
      "llama_cpp",
      "local_openai_compatible",
      "runtime",
      "endpoint",
    ],
  },
  {
    group: "agent",
    title: "Agent & budgets",
    keywords: [
      "agent",
      "budget",
      "autonomy",
      "access",
      "profile",
      "spend",
      "cost",
    ],
  },
  {
    group: "agent",
    title: "Access profile",
    keywords: [
      "access",
      "profile",
      "read only",
      "standard",
      "supervised",
      "autonomy",
      "supervised",
      "semi-autonomous",
      "autonomous",
      "approval",
      "agent mode",
    ],
  },
  {
    group: "agent",
    title: "Run cost limit",
    keywords: [
      "spend",
      "budget",
      "cost",
      "limit",
      "micro-usd",
      "micro usd",
      "run cost",
    ],
  },
  {
    group: "agent",
    title: "Web access",
    keywords: [
      "web",
      "search",
      "fetch",
      "internet",
      "duckduckgo",
      "ddg",
      "tavily",
      "brave",
      "exa",
      "searxng",
    ],
  },
  {
    group: "workspace",
    title: "Workspace folder",
    keywords: ["workspace", "folder", "directory", "root", "project path"],
  },
  {
    group: "workspace",
    title: "Current root",
    keywords: ["root", "current", "folder", "scoped"],
  },
  {
    group: "workspace",
    title: "Recent folders",
    keywords: ["recent", "history", "folders", "previous"],
  },
  {
    group: "credentials",
    title: "Credentials",
    keywords: ["api key", "credentials", "connect", "key", "token", "auth"],
  },
  {
    group: "credentials",
    title: "Provider credentials",
    keywords: ["api key", "secret", "keyring", "connect provider"],
  },
  {
    group: "credentials",
    title: "ChatGPT Plus / Pro OAuth",
    keywords: ["chatgpt", "oauth", "pkce", "plus", "pro", "openai", "sign in"],
  },
  {
    group: "data",
    title: "Data management",
    keywords: ["data", "clear", "delete all", "reset", "storage", "database"],
  },
  {
    group: "data",
    title: "Clear all application data",
    keywords: ["clear", "delete", "reset", "wipe", "danger"],
  },
  {
    group: "data",
    title: "Import conversation",
    keywords: ["import", "upload", "restore", "open file"],
  },
  {
    group: "data",
    title: "Export conversation",
    keywords: ["export", "download", "save", "share", "backup"],
  },
  {
    group: "advanced",
    title: "Advanced",
    keywords: ["advanced", "power", "flags", "routing", "mcp", "internals"],
  },
  {
    group: "advanced",
    title: "Feature flags",
    keywords: [
      "flags",
      "feature flags",
      "snapshots",
      "self audit",
      "injection",
      "assembly",
      "rollout",
    ],
  },
  {
    group: "advanced",
    title: "Routing profiles",
    keywords: [
      "routing",
      "profile",
      "order",
      "chat profile",
      "agent profile",
      "fallback",
    ],
  },
  {
    group: "mcp",
    title: "MCP servers",
    keywords: [
      "mcp",
      "servers",
      "tools",
      "stdio",
      "streamable http",
      "oauth",
      "pkce",
      "model context protocol",
    ],
  },
  {
    group: "advanced",
    title: "Agent preset",
    keywords: ["preset", "agent preset", "defaults"],
  },
];

// NEX-SEC-004: there is deliberately NO typed-phrase gate and NO in-app
// confirm dialog here. `clearApplicationData` raises a blocking NATIVE OS
// confirmation prompt, and the backend mints a single-use id bound to
// clear-all only if the user accepts. That native prompt is the single,
// honest confirmation: the removed local gate was UX-only and would have
// meant two prompts for one action, with the weaker of the two (a renderer-
// skippable local check) implying it was the real one.

const SCOPED_SECTIONS: ReadonlySet<SettingsSectionId> = new Set([
  "appearance",
  "provider",
  "agent",
  "advanced",
]);

function sectionIcon(id: SettingsSectionId) {
  switch (id) {
    case "appearance":
      return <EyeIcon size={16} />;
    case "provider":
      return <SlidersIcon size={16} />;
    case "agent":
      return <RobotIcon size={16} />;
    case "workspace":
      return <FolderIcon size={16} />;
    case "credentials":
      return <ShieldCheckIcon size={16} />;
    case "mcp":
      return <CodeIcon size={16} />;
    case "data":
      return <ArchiveIcon size={16} />;
    case "advanced":
      return <SettingsIcon size={16} />;
  }
}

export interface SettingsViewProps {
  onClose: () => void;
  /** Shared provider/model/credential store lifted in App (single source). */
  store: ProvidersStore;
  /** Persisted appearance preference lifted in App so it loads at startup. */
  appearance: AppearanceStore;
  /** Interface-language preference lifted in App (persisted, EN default). */
  locale: Locale;
  /** Persist a language selection. */
  onLocaleChange: (locale: Locale) => void;
  /** Current agent workspace root (1.3.0, read-only here; change via sidebar). */
  workspaceRoot: string | null;
  /** True for an explicit workspace, not the built-in fallback. */
  workspaceConfigured?: boolean;
  /** A failed registry read must not masquerade as an unconfigured workspace. */
  workspaceScopeKnown?: boolean;
  onRetryWorkspaceScope?: () => Promise<void>;
  workspaceLoading: boolean;
  /** Per-run spend guard store lifted in App (single source). */
  spendLimit: SpendLimitStore;
  /** Agent-autonomy default store lifted in App (single source shared with
   * the conversation header — NEX-FE-003). */
  autonomy: AutonomyStore;
  /** Refresh conversation-dependent UI after all local data is cleared. */
  onDataCleared: () => void;
  /** Section to show on open (palette deep links); defaults to appearance. */
  initialSection?: SettingsSectionId;
  /** Open the conversation-import modal (wired by App; hidden when absent). */
  onOpenImport?: () => void;
  /** Export the active conversation (wired by App; hidden when absent). */
  onExportActive?: () => void;
  /** Invoked after a personal-scope access profile save succeeds so App can
   * live-switch active runs without restarting them. */
  onAccessProfileApplied?: (profile: AccessProfile) => void;
}

export default function SettingsView({
  onClose,
  store,
  appearance,
  locale,
  onLocaleChange,
  workspaceRoot,
  workspaceConfigured = workspaceRoot !== null,
  workspaceScopeKnown = true,
  onRetryWorkspaceScope,
  workspaceLoading,
  spendLimit,
  autonomy,
  onDataCleared,
  initialSection = "appearance",
  onOpenImport,
  onExportActive,
  onAccessProfileApplied,
}: SettingsViewProps) {
  const { t } = useStrings();
  const [section, setSection] = useState<SettingsSectionId>(initialSection);
  const contentRef = useRef<HTMLDivElement>(null);
  // Palette deep links retarget an already-mounted panel: follow
  // initialSection instead of pinning the first mount value.
  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  // Reset right-pane scroll position immediately (0ms) on section change.
  useEffect(() => {
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [section]);

  // Clear scoped ChatGPT OAuth errors whenever switching away from Credentials
  // or closing Settings so they never leak across tabs.
  const clearChatGptOAuthError = store.clearChatGptOAuthError;
  useEffect(() => {
    if (section !== "credentials") {
      clearChatGptOAuthError?.();
    }
  }, [section, clearChatGptOAuthError]);
  const [query, setQuery] = useState("");
  const [draftKeys, setDraftKeys] = useState<Record<string, string>>({});
  // Clear-all-data state. The confirmation is the native OS prompt raised by
  // `clearApplicationData` (see CLEAR-CONFIRMATION note above), so there is no
  // local arming step here — `clearError` reports a cancel or a real failure
  // and clears on the next attempt.
  const [clearError, setClearError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  // Workspace-group state: recent folders (read-only here).
  const [recentFolders, setRecentFolders] = useState<string[] | null>(null);
  // Advanced-group state: power-key values loaded once on mount.
  const [advancedValues, setAdvancedValues] = useState<Record<
    string,
    string | null
  > | null>(null);
  const [advancedError, setAdvancedError] = useState<string | null>(null);
  const [flagValues, setFlagValues] = useState<Record<string, boolean>>({});
  const [flagsSaving, setFlagsSaving] = useState<string | null>(null);
  const [flagsError, setFlagsError] = useState<string | null>(null);
  const [saveScope, setSaveScope] = useState<SettingScope>("personal");
  const resolvedScope = useMemo(
    () => ({ workspaceRoot, workspaceConfigured, workspaceScopeKnown, workspaceLoading }),
    [workspaceRoot, workspaceConfigured, workspaceScopeKnown, workspaceLoading],
  );
  const resolvedScopeRef = useRef<typeof resolvedScope | null>(null);
  const resolvedRequest = useRef(0);
  const [resolvedSnapshot, setResolvedSnapshot] = useState<{
    scope: typeof resolvedScope;
    payload: ResolvedSettingsPayload;
  } | null>(null);
  const resolvedSettings = resolvedSnapshot?.scope === resolvedScope
    ? resolvedSnapshot.payload
    : null;
  const [resolvedReadProblem, setResolvedReadProblem] = useState<{
    scope: typeof resolvedScope;
    reason: "read" | "rootMismatch";
    retrying: boolean;
  } | null>(null);
  const [retryAfterRegistry, setRetryAfterRegistry] = useState<number | null>(null);
  const currentReadProblem = resolvedReadProblem?.scope === resolvedScope ? resolvedReadProblem : null;
  const [scopedSaveError, setScopedSaveError] = useState<string | null>(null);
  const accessWriteRef = useRef(false);
  const activeAccessScope = saveScope === "personal" ? "personal" : resolvedScope;
  const [accessWriteScope, setAccessWriteScope] =
    useState<typeof activeAccessScope | null>(null);
  const [accessSuccess, setAccessSuccess] =
    useState<{ scope: typeof activeAccessScope } | null>(null);
  const exposedAccessSuccess = useRef<typeof accessSuccess>(null);
  const [projectAccessWrite, setProjectAccessWrite] = useState<{
    scope: typeof resolvedScope;
    error: string | null;
  } | null>(null);
  const projectAccessFeedback = projectAccessWrite?.scope === resolvedScope
    ? projectAccessWrite : null;

  useLayoutEffect(() => {
    resolvedScopeRef.current = resolvedScope;
    return () => { resolvedScopeRef.current = null; };
  }, [resolvedScope]);

  const ownsResolvedRequest = useCallback((request: number) =>
    resolvedScopeRef.current === resolvedScope && request === resolvedRequest.current,
    [resolvedScope],
  );

  const publishResolvedSettings = useCallback((payload: ResolvedSettingsPayload, request: number) => {
    if (!ownsResolvedRequest(request)) return false;
    if (payload.workspace_root !== (resolvedScope.workspaceConfigured ? resolvedScope.workspaceRoot : null)) {
      // A contradictory root is not a failed refresh of the same snapshot.
      setResolvedSnapshot(null);
      setResolvedReadProblem({ scope: resolvedScope, reason: "rootMismatch", retrying: false });
      return false;
    }
    setResolvedSnapshot({ scope: resolvedScope, payload });
    setResolvedReadProblem(null);
    return true;
  }, [ownsResolvedRequest, resolvedScope]);

  const refreshResolvedSettings = useCallback(async () => {
    if (resolvedScopeRef.current !== resolvedScope ||
        resolvedScope.workspaceLoading || !resolvedScope.workspaceScopeKnown) return;
    const request = ++resolvedRequest.current;
    setResolvedReadProblem((previous) =>
      previous?.scope === resolvedScope ? { ...previous, retrying: true } : previous
    );
    try {
      const payload = await getResolvedSettings();
      if (payload) {
        publishResolvedSettings(payload, request);
        return;
      }
    } catch {
      // A failed read is reported at the provider boundary without exposing its payload.
    }
    if (ownsResolvedRequest(request)) {
      setResolvedReadProblem({ scope: resolvedScope, reason: "read", retrying: false });
    }
  }, [ownsResolvedRequest, publishResolvedSettings, resolvedScope]);

  useEffect(() => {
    void refreshResolvedSettings();
  }, [refreshResolvedSettings]);

  useEffect(() => {
    // A changed workspace starts its own read above. If the registry came
    // back unchanged, retry the settings read with the current owner.
    if (retryAfterRegistry !== null && retryAfterRegistry === resolvedRequest.current) {
      void refreshResolvedSettings();
    }
  }, [refreshResolvedSettings, retryAfterRegistry]);

  const retryProviderScope = async () => {
    if (resolvedScopeRef.current !== resolvedScope || currentReadProblem?.retrying) return;
    if (onRetryWorkspaceScope && (!workspaceScopeKnown || currentReadProblem?.reason === "rootMismatch")) {
      const before = resolvedRequest.current;
      setResolvedReadProblem((previous) =>
        previous?.scope === resolvedScope ? { ...previous, retrying: true } : previous
      );
      try {
        await onRetryWorkspaceScope();
        setRetryAfterRegistry(before);
      } catch {
        // Keep the fixed provider-scope notice; the registry action was read-only.
      } finally {
        setResolvedReadProblem((previous) =>
          previous?.scope === resolvedScope ? { ...previous, retrying: false } : previous
        );
      }
      return;
    }
    await refreshResolvedSettings();
  };

  const hasProjectWorkspace =
    workspaceConfigured && Boolean(workspaceRoot?.trim()) &&
    (resolvedSettings === null || resolvedSettings.workspace_root !== null);

  useEffect(() => {
    if (!hasProjectWorkspace && saveScope === "project") {
      setSaveScope("personal");
    }
  }, [hasProjectWorkspace, saveScope]);

  // Power-key values (recent folders, flags, routing profiles, MCP
  // servers, agent preset) load once on mount. The old focus/visibility
  // re-sync existed only because ConversationView could persist autonomy
  // while Settings was open — autonomy is now a shared store (NEX-FE-003),
  // and Settings is the sole writer of every other key loaded here, so
  // this copy can never go stale.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const results = await Promise.all([
          getSetting(RECENT_KEY),
          getSetting(ROUTING_CHAT_KEY),
          getSetting(ROUTING_AGENT_KEY),
          getSetting(MCP_SERVERS_KEY),
          getSetting(PRESET_KEY),
          ...FLAG_DEFS.map((flag) => getSetting(`flags.${flag.name}`)),
        ]);
        if (cancelled) return;
        const [recentRaw, chatRaw, agentRaw, mcpRaw, presetRaw, ...flagRaws] =
          results;
        setRecentFolders(parseRecentList(recentRaw));
        setAdvancedValues({
          [ROUTING_CHAT_KEY]: chatRaw,
          [ROUTING_AGENT_KEY]: agentRaw,
          [MCP_SERVERS_KEY]: mcpRaw,
          [PRESET_KEY]: presetRaw,
        });
        const nextFlags: Record<string, boolean> = {};
        FLAG_DEFS.forEach((flag, index) => {
          nextFlags[flag.name] = parseFlagValue(flagRaws[index] ?? null);
        });
        setFlagValues(nextFlags);
      } catch {
        if (!cancelled) {
          setAdvancedError(tr(getLocale(), "settings.advancedLoadFail"));
          setRecentFolders([]);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const resolvedEntries = resolvedSettings?.entries ?? null;
  const projectOverrideValue = (key: string): string | null | undefined => {
    const entry = resolvedEntries?.[key];
    if (!entry) return undefined;
    if (entry.source === "project" || entry.source === "session") {
      return entry.value;
    }
    return undefined;
  };

  const scopedProvider = projectOverrideValue("provider.selected");
  const activeProviderName = scopedProvider ?? store.selectedProvider;
  const activeSelectedModel =
    projectOverrideValue("provider.model") ?? store.selectedModel;

  const selected =
    store.providers.find((p) => p.supported.name === activeProviderName) ?? null;
  const selectedDefinition: SupportedProvider | null = selected
    ? selected.supported
    : null;
  // Search index: static group/key entries plus one entry per registered
  // provider (by name and display name) for the provider + credentials groups.
  // Titles render in the UI locale (keywords stay English matching aids).
  const searchEntries = useMemo<SettingsSearchEntry[]>(() => {
    const dynamic: SettingsSearchEntry[] = [];
    for (const { supported } of store.providers) {
      dynamic.push({
        group: "provider",
        title: supported.display_name,
        keywords: [supported.name, supported.display_name, "provider"],
      });
      if (!isLocalProvider(supported.name)) {
        dynamic.push({
          group: "credentials",
          title: tr(locale, "settings.apiKeySearchTitle", {
            name: supported.display_name,
          }),
          keywords: [supported.name, supported.display_name, "api key", "key"],
        });
      }
    }
    return [
      ...STATIC_SEARCH_ENTRIES.map((entry) => ({
        ...entry,
        title: settingsSearchTitle(locale, entry.title),
      })),
      ...dynamic,
    ];
  }, [store.providers, locale]);

  // Search matches whole groups (by group title, key label, or keyword) using
  // the palette subsequence scorer. Null = empty query: show all structure.
  const matches = useMemo<SettingsSectionId[] | null>(() => {
    if (query.trim() === "") return null;
    const scored: { group: SettingsSectionId; score: number }[] = [];
    for (const group of SECTION_ORDER) {
      let best: number | null = null;
      for (const entry of searchEntries) {
        if (entry.group !== group) continue;
        const score = scoreCommand(query, {
          id: `settings-search:${group}:${entry.title}`,
          title: entry.title,
          section: "Settings",
          keywords: entry.keywords,
          run: () => {},
        });
        if (score !== null && (best === null || score > best)) best = score;
      }
      if (best !== null) scored.push({ group, score: best });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.map((item) => item.group);
  }, [query, searchEntries]);

  // Empty query shows structure (single-section view); a query stacks every
  // matching group so matched keys are visible without navigating.
  const visibleSections: SettingsSectionId[] = matches ?? [section];
  const accessSuccessVisible =
    accessSuccess?.scope === activeAccessScope && visibleSections.includes("agent");
  useEffect(() => {
    if (accessSuccessVisible) {
      exposedAccessSuccess.current = accessSuccess;
    } else if (accessSuccess && exposedAccessSuccess.current === accessSuccess) {
      // A result that settled away can be shown on return, but a completion
      // that was already shown must not be re-announced on scope re-entry.
      setAccessSuccess((latest) => latest === accessSuccess ? null : latest);
    }
  }, [accessSuccess, accessSuccessVisible]);

  const hasScopedProvider = scopedProvider !== undefined && scopedProvider !== null;
  const providerScopeReadFailed = !workspaceLoading && (!workspaceScopeKnown || currentReadProblem !== null);
  // roots_list supplies the visible folder identity. Layered Settings
  // confirms its provider scope, including an explicit null for fallback.
  const effectiveCompatScopeCurrent = !workspaceLoading && workspaceScopeKnown &&
    resolvedSettings !== null;
  const providerProjectScopeCurrent = effectiveCompatScopeCurrent && workspaceConfigured;
  const providerSource = hasScopedProvider ? resolvedEntries?.["provider.selected"]?.source : "personal";
  const compatContextKey =
    visibleSections.includes("provider") &&
    selectedDefinition?.name === OPENAI_COMPAT_PROVIDER &&
    effectiveCompatScopeCurrent
      ? JSON.stringify([workspaceRoot, saveScope, providerSource])
      : null;
  const updatesGlobalCompatModel = saveScope === "personal" && !hasScopedProvider;
  const compatFormScope = useMemo<CompatFormScope | null>(() =>
    compatContextKey === null ? null : { updatesGlobalModel: updatesGlobalCompatModel },
    [compatContextKey, updatesGlobalCompatModel],
  );
  const bindCompatSettingsForm = store.bindCompatSettingsForm;
  useLayoutEffect(
    () => bindCompatSettingsForm?.(compatFormScope),
    [bindCompatSettingsForm, compatFormScope],
  );
  const ownCompatForm = !bindCompatSettingsForm ||
    (compatFormScope !== null && store.compatConfigForm === compatFormScope);
  const compatFormConfig = ownCompatForm ? store.compatConfig : null;
  const compatConfigLoadProblem = store.compatConfigLoadError?.form === compatFormScope
    ? store.compatConfigLoadError?.problem
    : undefined;

  const selectedModels = selectedDefinition
    ? mergeConnectionModels(
        selectedDefinition.models,
        selectedDefinition.name,
        store.capabilities ?? [],
        selectedDefinition.name === "openai_compat"
          ? (compatFormConfig?.model ?? null)
          : null
      )
    : [];

  const isPlanProvider = selectedDefinition?.name === CHATGPT_PLAN_PROVIDER;

  /** The model to display: the persisted selection, or the provider default. */
  const effectiveModel =
    activeSelectedModel && selectedModels.includes(activeSelectedModel)
      ? activeSelectedModel
      : (selectedModels[0] ?? null);

  /** A persisted custom model ID (valid but outside the shortlist). */
  const persistedCustom =
    !isPlanProvider &&
    activeSelectedModel &&
    !selectedModels.includes(activeSelectedModel)
      ? activeSelectedModel
      : null;
  /** Local custom draft; non-null means the Custom… option is active. */
  const [customDraft, setCustomDraft] = useState<string | null>(null);
  const customActive = customDraft !== null || persistedCustom !== null;
  const customValue = customDraft ?? persistedCustom ?? "";

  // shortcut:settings.search-jump / shortcut:settings.search-clear.
  const handleSearchKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>
  ) => {
    if (event.key === "Enter" && matches && matches.length > 0) {
      setSection(matches[0]);
    } else if (event.key === "Escape" && query.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    }
  };

  const handleNavSelect = (id: SettingsSectionId) => {
    setSection(id);
    // Selecting a group exits the filtered view back to the structure.
    setQuery("");
  };

  const handleScopeChange = (nextScope: SettingScope) => {
    setScopedSaveError(null);
    if (nextScope === "project" && !hasProjectWorkspace) {
      setScopedSaveError(t("settings.scopeWorkspaceRequired"));
      return;
    }
    setSaveScope(nextScope);
  };

  const persistProjectKey = async (
    key: string,
    value: string | null,
    options?: { suppressError?: boolean; reportError?: (message: string) => void }
  ): Promise<boolean> => {
    const reportError = options?.reportError ?? setScopedSaveError;
    if (resolvedScopeRef.current !== resolvedScope) return false;
    if (!hasProjectWorkspace) {
      if (!options?.suppressError) {
        reportError(t("settings.scopeWorkspaceRequired"));
      }
      return false;
    }
    if ((key === "provider.selected" || key === "provider.model") && !providerProjectScopeCurrent) {
      if (!options?.suppressError) reportError(t("settings.providerScopeLoadFailed"));
      return false;
    }
    setScopedSaveError(null);
    const request = ++resolvedRequest.current;
    try {
      const updated = await saveScopedSetting("project", key, value);
      if (resolvedScopeRef.current !== resolvedScope) return false;
      if (updated && !publishResolvedSettings(updated, request)) void refreshResolvedSettings();
      return true;
    } catch (e) {
      if (resolvedScopeRef.current === resolvedScope && !options?.suppressError) {
        const msg =
          typeof e === "object" && e !== null && "message" in e
            ? String((e as { message: unknown }).message)
            : tr(getLocale(), "settings.scopeWorkspaceRequired");
        reportError(msg);
      }
      if (resolvedScopeRef.current === resolvedScope && request === resolvedRequest.current) {
        void refreshResolvedSettings();
      }
      return false;
    }
  };

  const handleThemeChange = async (theme: Theme) => {
    setScopedSaveError(null);
    if (saveScope === "project") {
      const ok = await persistProjectKey("appearance.theme", theme);
      if (ok) applyTheme(theme);
      return;
    }
    await appearance.setTheme(theme);
    await refreshResolvedSettings();
  };

  const handleAccessProfileChange = async (
    profile: AccessProfile,
    options?: { acknowledgeFullAccess?: boolean }
  ): Promise<string | null> => {
    if (accessWriteRef.current || autonomy.access.saving) {
      return tr(getLocale(), "access.saving");
    }
    accessWriteRef.current = true;
    setAccessWriteScope(activeAccessScope);
    setAccessSuccess(null);
    try {
      setScopedSaveError(null);
      if (saveScope === "project") {
        const pending = { scope: resolvedScope, error: null };
        setProjectAccessWrite(pending);
        let denial = tr(getLocale(), "access.saveFailed");
        const ok = await persistProjectKey("agent.access_profile", profile, {
          reportError: (message) => { denial = message; },
        });
        const error = ok ? null : denial;
        setProjectAccessWrite((latest) => latest === pending
          ? { ...pending, error } : latest);
        if (ok) setAccessSuccess({ scope: resolvedScope });
        return error;
      }
      const err = await autonomy.access.setProfile(profile, options);
      await refreshResolvedSettings();
      if (err === null) {
        setAccessSuccess({ scope: "personal" });
        onAccessProfileApplied?.(profile);
      }
      return err;
    } finally {
      accessWriteRef.current = false;
      setAccessWriteScope(null);
    }
  };

  const handleProviderChange = async (name: string) => {
    // A custom model ID is provider-independent on non-plan providers;
    // ChatGPT subscription only accepts models from its live account catalog.
    const isPlanTarget = name === CHATGPT_PLAN_PROVIDER;
    const keepCustom =
      !isPlanTarget && activeSelectedModel
        ? isCustomModelId(activeSelectedModel)
        : false;
    setCustomDraft(null);
    setScopedSaveError(null);
    if (saveScope === "project") {
      const ok = await persistProjectKey("provider.selected", name);
      if (!ok || keepCustom) return;
      const def = store.providers.find(
        (p) => p.supported.name === name
      )?.supported;
      if (def && def.models.length > 0) {
        await persistProjectKey("provider.model", def.models[0]);
      }
      return;
    }
    await store.selectProvider(name);
    if (!keepCustom) {
      // Persist the default model for the newly selected provider so the
      // selection is never left without a model.
      const def = store.providers.find(
        (p) => p.supported.name === name
      )?.supported;
      if (def && def.models.length > 0) {
        await store.selectModel(def.models[0]);
      }
    }
    await refreshResolvedSettings();
  };

  const handleModelSelect = (value: string) => {
    // The `__custom__` option is UI-only and is never sent to the backend.
    if (value === "__custom__") {
      setCustomDraft(persistedCustom ?? "");
      return;
    }
    setCustomDraft(null);
    setScopedSaveError(null);
    if (saveScope === "project") {
      void persistProjectKey("provider.model", value);
      return;
    }
    void store.selectModel(value).then(() => void refreshResolvedSettings());
  };

  const commitCustom = () => {
    const value = customDraft ?? persistedCustom ?? "";
    if (!value || value === "__custom__") return;
    setScopedSaveError(null);
    if (saveScope === "project") {
      void persistProjectKey("provider.model", value);
      return;
    }
    void store.selectModel(value).then(() => void refreshResolvedSettings());
  };

  /** Local spend-limit draft; null means the persisted value is shown. */
  const [spendDraft, setSpendDraft] = useState<string | null>(null);
  const projectSpend = projectOverrideValue(SPEND_LIMIT_KEY);
  const spendValue =
    spendDraft ??
    (projectSpend !== undefined
      ? (projectSpend ?? "")
      : spendLimit.limitMicroUsd !== null
        ? String(spendLimit.limitMicroUsd)
        : "");
  const commitSpendLimit = () => {
    if (spendDraft === null) return;
    const trimmed = spendDraft.trim();
    setScopedSaveError(null);
    if (saveScope === "project") {
      if (trimmed === "") {
        void persistProjectKey(SPEND_LIMIT_KEY, null).then((ok) => {
          if (ok) setSpendDraft(null);
        });
        return;
      }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 0) {
        setScopedSaveError(tr(getLocale(), "common.spendInvalid"));
        return;
      }
      void persistProjectKey(SPEND_LIMIT_KEY, String(parsed)).then((ok) => {
        if (ok) setSpendDraft(null);
      });
      return;
    }
    if (trimmed === "") {
      void spendLimit.setLimit(null).then((ok) => {
        if (ok) {
          setSpendDraft(null);
          void refreshResolvedSettings();
        }
      });
      return;
    }
    const parsed = Number(trimmed);
    void spendLimit.setLimit(parsed).then((ok) => {
      if (ok) {
        setSpendDraft(null);
        void refreshResolvedSettings();
      }
    });
  };

  const handleFlagToggle = async (name: string, next: boolean) => {
    setFlagsSaving(name);
    setFlagsError(null);
    setScopedSaveError(null);
    try {
      if (saveScope === "project") {
        const ok = await persistProjectKey(
          `flags.${name}`,
          next ? "true" : "false"
        );
        if (ok) setFlagValues((prev) => ({ ...prev, [name]: next }));
      } else {
        // The command gate accepts only true/false (parse_global_bool domain).
        await setSetting(`flags.${name}`, next ? "true" : "false");
        setFlagValues((prev) => ({ ...prev, [name]: next }));
        await refreshResolvedSettings();
      }
    } catch (e) {
      setFlagsError(
        typeof e === "object" && e !== null && "message" in e
          ? String((e as { message: unknown }).message)
          : tr(getLocale(), "settings.flagSaveFail", { name })
      );
    } finally {
      setFlagsSaving(null);
    }
  };

  const handleConnect = async (definition: SupportedProvider) => {
    const credential = draftKeys[definition.name]?.trim() ?? "";
    if (!credential) return;
    const succeeded = await store.connect(
      definition.name,
      definition.display_name,
      credential
    );
    if (!succeeded) return; // Keep the typed key for correction; error is shown.
    // Never keep the secret in component state after it is stored.
    setDraftKeys((prev) => ({ ...prev, [definition.name]: "" }));
  };

  const handleDisconnect = async (definition: SupportedProvider) => {
    await store.disconnect(definition.name);
  };

  const handleClearData = async () => {
    if (clearing) return;
    setClearing(true);
    setClearError(null);
    try {
      // `clearApplicationData` raises the native OS confirmation prompt and
      // only mints a clear-all-bound id if the user accepts; the backend then
      // clears everything atomically — a failure leaves all data intact.
      await clearApplicationData();
      // The cleared settings included the provider/model selection.
      await store.reload();
      onDataCleared();
    } catch (e) {
      // A cancel at the native prompt is reported honestly and distinctly:
      // nothing was deleted, and the panel stays open for another attempt.
      const kind =
        typeof e === "object" && e !== null && "kind" in e
          ? String((e as { kind: unknown }).kind)
          : "";
      setClearError(
        kind === "confirmationRequired"
          ? tr(getLocale(), "settings.clearCancelled")
          : typeof e === "object" && e !== null && "message" in e
            ? String((e as { message: unknown }).message)
            : tr(getLocale(), "settings.clearFail")
      );
    } finally {
      setClearing(false);
    }
  };

  const projectTheme = projectOverrideValue("appearance.theme");
  const effectiveTheme: Theme =
    projectTheme === "light" || projectTheme === "dark"
      ? projectTheme
      : appearance.theme;

  const projectAccess = projectOverrideValue("agent.access_profile");
  const effectiveAccessProfile: AccessProfile =
    projectAccess === "read_only" || projectAccess === "supervised"
      ? "supervised"
      : projectAccess === "standard"
        ? "standard"
        : projectAccess === "full_access"
          ? "full_access"
          : autonomy.access.profile;

  const displayedFlagValues = useMemo(() => {
    const merged = { ...flagValues };
    for (const flag of FLAG_DEFS) {
      const override = resolvedEntries?.[`flags.${flag.name}`];
      if (
        override &&
        (override.source === "project" || override.source === "session")
      ) {
        merged[flag.name] = parseFlagValue(override.value);
      }
    }
    return merged;
  }, [flagValues, resolvedEntries]);

  const renderSection = (id: SettingsSectionId) => {
    switch (id) {
      case "appearance":
        return (
          <AppearanceSection
            key={id}
            appearance={appearance}
            locale={locale}
            onLocaleChange={onLocaleChange}
            effectiveTheme={effectiveTheme}
            onThemeChange={(theme) => void handleThemeChange(theme)}
            resolvedEntries={resolvedEntries}
          />
        );
      case "provider":
        return (
          <ProviderSection
            key={id}
            store={store}
            compatContextKey={compatContextKey}
            compatFormConfig={compatFormConfig}
            compatFormStatus={ownCompatForm ? store.compatStatus : null}
            compatConfigLoadProblem={compatConfigLoadProblem}
            onRetryCompatConfig={compatFormScope && store.retryCompatConfig
              ? () => store.retryCompatConfig?.(compatFormScope)
              : undefined}
            compatScopePending={Boolean(bindCompatSettingsForm) && !effectiveCompatScopeCurrent}
            providerScopeReadFailed={providerScopeReadFailed}
            providerScopeRetrying={currentReadProblem?.retrying}
            onRetryProviderScope={workspaceScopeKnown || onRetryWorkspaceScope ? retryProviderScope : undefined}
            selectedDefinition={selectedDefinition}
            selectedModels={selectedModels}
            effectiveModel={effectiveModel}
            customActive={customActive}
            customValue={customValue}
            onProviderChange={(name) => void handleProviderChange(name)}
            onModelSelect={handleModelSelect}
            onCustomDraftChange={setCustomDraft}
            onCustomCommit={commitCustom}
            saveScope={saveScope}
            hasProjectWorkspace={providerProjectScopeCurrent}
            resolvedEntries={resolvedEntries}
            onCapabilitySaved={() => void refreshResolvedSettings()}
            onScopeBlockedError={setScopedSaveError}
          />
        );
      case "agent":
        return (
          <Fragment key={id}>
            <AgentSection
              autonomy={autonomy}
              spendLimit={spendLimit}
              spendValue={spendValue}
              onSpendDraftChange={setSpendDraft}
              onSpendCommit={commitSpendLimit}
              accessWriteLocked={accessWriteScope !== null || autonomy.access.saving}
              accessFeedback={{
                scope: activeAccessScope,
                saving: accessWriteScope === activeAccessScope ||
                  (saveScope === "personal" && autonomy.access.saving),
                error: saveScope === "project"
                  ? projectAccessFeedback?.error ?? null
                  : autonomy.access.error,
                saved: accessSuccessVisible,
              }}
              effectiveAccessProfile={effectiveAccessProfile}
              onAccessProfileChange={(profile, options) =>
                handleAccessProfileChange(profile, options)
              }
              resolvedEntries={resolvedEntries}
              workspaceRoot={workspaceRoot}
              locale={locale}
            />
            <WebAccessSection
              resolvedEntries={resolvedEntries}
              onSettingsChanged={() => void refreshResolvedSettings()}
              saveScope={saveScope}
              persistProjectKey={persistProjectKey}
            />
          </Fragment>
        );
      case "workspace":
        return (
          <WorkspaceSection
            key={id}
            workspaceRoot={workspaceRoot}
            workspaceLoading={workspaceLoading}
            recentFolders={recentFolders}
          />
        );
      case "credentials":
        return (
          <CredentialsSection
            key={id}
            store={store}
            draftKeys={draftKeys}
            onDraftChange={(name, value) =>
              setDraftKeys((prev) => ({ ...prev, [name]: value }))
            }
            onConnect={(definition) => void handleConnect(definition)}
            onDisconnect={(definition) => void handleDisconnect(definition)}
          />
        );
      case "mcp":
        return (
          <McpSection
            key={id}
            resolvedEntry={resolvedEntries?.[MCP_SERVERS_KEY]}
          />
        );
      case "data":
        return (
          <DataSection
            key={id}
            clearing={clearing}
            clearError={clearError}
            onClearData={() => void handleClearData()}
            onOpenImport={onOpenImport}
            onExportActive={onExportActive}
          />
        );
      case "advanced":
        return (
          <AdvancedSection
            key={id}
            locale={locale}
            advancedValues={advancedValues}
            advancedError={advancedError}
            flagValues={displayedFlagValues}
            flagsSaving={flagsSaving}
            flagsError={flagsError}
            onFlagToggle={(name, next) => void handleFlagToggle(name, next)}
            resolvedEntries={resolvedEntries}
          />
        );
    }
  };

  const showScopeSelector = visibleSections.some((id) =>
    SCOPED_SECTIONS.has(id)
  );

  return (
    <div className="nex-settings">
      <div className="nex-settings-layout">
        <nav
          className="nex-settings-nav"
          aria-label={t("settings.sectionsAria")}
        >
          <h2 className="nex-settings-nav-title">{t("settings.title")}</h2>
          <div className="nex-settings-search" role="search">
            <div className="nex-settings-search-field">
              <SearchIcon size={16} className="nex-settings-search-icon" />
              <input
                className="nex-settings-search-input"
                type="search"
                value={query}
                placeholder={t("settings.searchPh")}
                aria-label={t("settings.searchAria")}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={handleSearchKeyDown}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="nex-settings-search-clear"
                  aria-label={t("dock.clearFilter")}
                  onClick={() => setQuery("")}
                >
                  <CloseIcon size={16} />
                </button>
              )}
            </div>
            {matches !== null && (
              <p className="nex-settings-result-count" role="status">
                {matches.length === 0
                  ? t("settings.noMatch")
                  : t("settings.matchCount", {
                      n: matches.length,
                      groups: tp(locale, "groups", matches.length),
                    })}
              </p>
            )}
          </div>
          <div className="nex-settings-nav-list">
            {SECTION_ORDER.map((id) => (
              <RailItem
                key={id}
                label={t(SECTION_TITLES[id])}
                icon={sectionIcon(id)}
                active={section === id && matches === null}
                aria-current={section === id && matches === null ? "page" : undefined}
                onClick={() => handleNavSelect(id)}
              >
                {t(SECTION_TITLES[id])}
              </RailItem>
            ))}
          </div>
        </nav>

        <div className="nex-settings-pane">
          <div className="nex-settings-pane-head">
            {showScopeSelector ? (
              <div className="nex-settings-pane-head-main">
                <div className="nex-settings-scope-row">
                  <span
                    className="nex-settings-scope-label"
                    id="save-scope-label"
                  >
                    {t("settings.saveScopeLabel")}
                  </span>
                  <SegmentedGroup
                    className="nex-settings-scope-seg h-7 rounded-[var(--radius-sm)] p-[var(--space-xxxs)] [&>button]:h-6 [&>button]:min-w-[84px] [&>button]:px-2 [&>button]:text-xs [&>button:disabled]:pointer-events-auto [&>button:disabled]:cursor-not-allowed [&>button:disabled]:opacity-45 [&>button:disabled]:hover:bg-transparent [&>button:disabled]:hover:text-muted-foreground"
                    labelledBy="save-scope-label"
                    value={saveScope}
                    onChange={handleScopeChange}
                    options={[
                      { value: "personal", label: t("settings.scopePersonal") },
                      {
                        value: "project",
                        label: t("settings.scopeProject"),
                        disabled: !hasProjectWorkspace,
                        title: !hasProjectWorkspace
                          ? t("settings.scopeWorkspaceRequired")
                          : undefined,
                      },
                    ]}
                  />
                </div>
                {!hasProjectWorkspace && (
                  <p className="nex-settings-scope-note">
                    {t("settings.scopeWorkspaceRequired")}
                  </p>
                )}
                {scopedSaveError && (
                  <p className="nex-settings-error nex-fade-in" role="alert">
                    {scopedSaveError}
                  </p>
                )}
              </div>
            ) : (
              <span className="nex-settings-pane-title">
                {t(SECTION_TITLES[section])}
              </span>
            )}
            <IconButton
              label={t("common.close")}
              size="sm"
              className="nex-settings-close-btn"
              tooltipSide="bottom"
              tooltipAlign="end"
              onClick={onClose}
            >
              <CloseIcon size={16} />
            </IconButton>
          </div>

          <div ref={contentRef} className="nex-settings-body">
            <div className="nex-settings-inner">
              {resolvedSettings &&
                (resolvedSettings.blocked.length > 0 ||
                  resolvedSettings.config_notice) && (
                  <div className="nex-settings-blocked-banner" role="status">
                    <strong className="nex-settings-label">
                      {t("settings.blockedBannerTitle")}
                    </strong>
                    {resolvedSettings.config_notice && (
                      <p className="nex-settings-hint">
                        {resolvedSettings.config_notice}
                      </p>
                    )}
                    {resolvedSettings.blocked.length > 0 && (
                      <>
                        <p className="nex-settings-hint">
                          {t("settings.blockedBannerHint", {
                            n: resolvedSettings.blocked.length,
                          })}
                        </p>
                        <ul className="nex-settings-blocked-list">
                          {resolvedSettings.blocked.map((item) => (
                            <li key={`${item.key}:${item.reason}`}>
                              <code>{item.key}</code>: {item.detail}
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              {store.error &&
                (visibleSections.includes("provider") ||
                  visibleSections.includes("credentials")) && (
                  <p
                    id="nex-settings-store-error"
                    className="nex-settings-error nex-fade-in"
                    role="alert"
                  >
                    {store.error.message}
                  </p>
                )}
              {visibleSections.length === 0 ? (
                <section
                  className="nex-settings-section"
                  aria-labelledby="search-empty-heading"
                >
                  <h3 id="search-empty-heading" className="nex-settings-heading">
                    {t("settings.searchEmptyTitle")}
                  </h3>
                  <p className="nex-settings-hint">
                    {t("settings.searchEmptyHint", { q: query.trim() })}
                  </p>
                </section>
              ) : (
                visibleSections.map((id) => renderSection(id))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
