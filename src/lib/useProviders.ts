//! Provider / model / credential data hook (Phase 10.3.2).
//!
//! Orchestrates loading the build-supported providers and their models, the
//! configured `providers` table rows, credential presence, and the persisted
//! provider/model selection (FR-004, FR-012, FR-014). The backend is the source
//! of truth for supported providers and models; this hook never invents them.
//!
//! Credential values are handled transiently by the UI and passed straight to
//! the OS keyring via the Tauri layer — never stored or returned here.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  type ChatGptOAuthStatus,
  type CommandError,
  type CompatConfig,
  type CompatStatus,
  type ConnectionDiscoverySnapshot,
  type ConnectionModelCapabilities,
  type ConnectionTestResult,
  type EndpointMode,
  type ModelCapabilityOverride,
  type PersonalConfigErrorInfo,
  type PersonalEndpointPreview,
  type PersonalProviderInput,
  type PersonalProvidersSnapshot,
  type PersonalProviderView,
  type ProviderDef,
  type SettingScope,
  type SupportedProvider,
  addProviderCredential,
  chatgptOAuthDisconnect,
  chatgptOAuthRefresh,
  chatgptOAuthStart,
  chatgptOAuthStatus,
  clearModelCapabilityOverride,
  compatStatus as fetchCompatStatus,
  createProvider,
  deletePersonalProvider as deletePersonalProviderIpc,
  getCompatConfig,
  getModelCapabilities,
  getSetting,
  hasProviderCredential,
  importPersonalProvidersJson as importPersonalProvidersJsonIpc,
  listModelCapabilities,
  listPersonalProviders,
  listProviders,
  listReadyLocalProviders,
  discoverProviderModels,
  listConnectionDiscoveryStates,
  previewPersonalProviderEndpoint as previewPersonalProviderEndpointIpc,
  reloadPersonalProviders as reloadPersonalProvidersIpc,
  removeProvider,
  removeProviderCredential,
  setCompatConfig as persistCompatConfig,
  setModelCapabilityOverride,
  setSetting,
  supportedProviders,
  testProviderConnection,
  updateProviderCredential,
  upsertPersonalProvider as upsertPersonalProviderIpc,
} from "./tauri";
import { getLocale, tr } from "./strings";

/** Setting keys backing the persisted selection (FR-012). */
const SELECTED_PROVIDER_KEY = "provider.selected";
const SELECTED_MODEL_KEY = "provider.model";
const SELECTED_EFFORT_KEY = "provider.effort";
const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const OPENAI_COMPAT_PROVIDER = "openai_compat";
export const CHATGPT_PLAN_PROVIDER = "chatgpt_subscription";

/** Dedicated local model runtime identities (Stage 12). */
export const LOCAL_PROVIDER_IDS = [
  "ollama",
  "lmstudio",
  "llama_cpp",
  "local_openai_compatible",
] as const;

export type LocalProviderId = (typeof LOCAL_PROVIDER_IDS)[number];

/** Default loopback endpoints for dedicated local runtimes. */
export const LOCAL_PROVIDER_DEFAULT_URLS: Readonly<
  Record<LocalProviderId, string>
> = {
  ollama: "http://127.0.0.1:11434",
  lmstudio: "http://127.0.0.1:1234",
  llama_cpp: "http://127.0.0.1:8080",
  local_openai_compatible: "",
};

/** True when `name` is one of the 4 dedicated keyless local provider identities. */
export function isLocalProvider(
  name: string | null | undefined
): name is LocalProviderId {
  return (
    typeof name === "string" &&
    (LOCAL_PROVIDER_IDS as readonly string[]).includes(name)
  );
}

/** Settings key storing the custom base URL for a local provider identity. */
export function localBaseUrlSettingKey(provider: LocalProviderId): string {
  return `local.${provider}.base_url`;
}

/** Format a local connection group heading cleanly (e.g. `"Local — Ollama"`). */
export function formatLocalGroupName(displayName: string): string {
  const trimmed = displayName.trim();
  const stripped = trimmed.replace(/^Local(?:\s+[—–-]\s+|\s+)/i, "");
  return `Local — ${stripped || trimmed}`;
}

export type CompatUrlErrorKey =
  | "settings.compatErrMissingUrl"
  | "settings.compatErrCredentials"
  | "settings.compatErrInsecureHttp"
  | "settings.compatErrInvalidUrl";

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || /\s/.test(value[i]!)) {
      return true;
    }
  }
  return false;
}

/** Mirror backend strict HTTPS endpoint validation for instant UI feedback. */
export function validateCompatBaseUrl(url: string): CompatUrlErrorKey | null {
  const trimmed = url.trim();
  if (!trimmed) return "settings.compatErrMissingUrl";
  if (hasControlOrWhitespace(trimmed)) return "settings.compatErrInvalidUrl";
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!match) return "settings.compatErrInvalidUrl";
  const scheme = match[1].toLowerCase();
  if (scheme !== "https" && scheme !== "http") {
    return "settings.compatErrInvalidUrl";
  }
  const afterScheme = trimmed.slice(match[0].length);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  if (!authority) return "settings.compatErrInvalidUrl";
  if (authority.includes("@")) return "settings.compatErrCredentials";

  let host = "";
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close <= 1) return "settings.compatErrInvalidUrl";
    host = authority.slice(1, close);
    const rest = authority.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":") || !isValidPort(rest.slice(1))) {
        return "settings.compatErrInvalidUrl";
      }
    }
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon !== -1) {
      const port = authority.slice(colon + 1);
      host = authority.slice(0, colon);
      if (!host || !isValidPort(port)) return "settings.compatErrInvalidUrl";
    } else {
      host = authority;
    }
  }
  if (!host) return "settings.compatErrInvalidUrl";
  const isLocalhost =
    host.toLowerCase() === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1";
  if (scheme === "http" && !isLocalhost) {
    return "settings.compatErrInsecureHttp";
  }
  return null;
}

function isValidPort(port: string): boolean {
  if (!/^\d{1,5}$/.test(port)) return false;
  const parsed = Number.parseInt(port, 10);
  return parsed >= 1 && parsed <= 65535;
}

/** Pure local preview matching Rust `personal::preview_endpoint` semantics:
 *  - `base_url`: appends `/chat/completions` exactly once, preserves proxy
 *    prefixes, and derives `/models` on the same prefix.
 *  - `full_url`: sends to the validated URL unchanged and derives `/models`
 *    ONLY when the URL ends with `/chat/completions` (never invents a host). */
export function computeLocalEndpointPreview(
  baseUrl: string,
  endpointMode: EndpointMode
): PersonalEndpointPreview {
  const trimmed = baseUrl.trim();
  const errKey = validateCompatBaseUrl(trimmed);
  if (errKey !== null) {
    return {
      valid: false,
      endpoint_mode: endpointMode,
      normalized_origin: null,
      effective_chat_url: null,
      effective_models_url: null,
      is_loopback: false,
      error: {
        code: errKey,
        field: "baseUrl",
        message: tr(getLocale(), errKey),
      },
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      endpoint_mode: endpointMode,
      normalized_origin: null,
      effective_chat_url: null,
      effective_models_url: null,
      is_loopback: false,
      error: {
        code: "settings.compatErrInvalidUrl",
        field: "baseUrl",
        message: tr(getLocale(), "settings.compatErrInvalidUrl"),
      },
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      valid: false,
      endpoint_mode: endpointMode,
      normalized_origin: null,
      effective_chat_url: null,
      effective_models_url: null,
      is_loopback: false,
      error: {
        code: "invalid_url",
        field: "baseUrl",
        message: tr(getLocale(), "settings.compatErrInvalidUrl"),
      },
    };
  }
  const hostLower = parsed.hostname.toLowerCase();
  const isLoopback =
    hostLower === "localhost" ||
    hostLower === "127.0.0.1" ||
    hostLower === "::1" ||
    hostLower === "[::1]";
  const normalizedOrigin = `${parsed.protocol}//${parsed.host}`.toLowerCase();
  const noSlash = trimmed.replace(/\/+$/, "");
  const effectiveChatUrl =
    endpointMode === "full_url"
      ? trimmed
      : noSlash.endsWith("/chat/completions")
        ? noSlash
        : `${noSlash}/chat/completions`;
  const effectiveModelsUrl =
    endpointMode === "base_url"
      ? `${(noSlash.endsWith("/chat/completions")
          ? noSlash.slice(0, -"/chat/completions".length)
          : noSlash
        ).replace(/\/+$/, "")}/models`
      : noSlash.endsWith("/chat/completions")
        ? `${noSlash
            .slice(0, -"/chat/completions".length)
            .replace(/\/+$/, "")}/models`
        : null;

  return {
    valid: true,
    endpoint_mode: endpointMode,
    normalized_origin: normalizedOrigin,
    effective_chat_url: effectiveChatUrl,
    effective_models_url: effectiveModelsUrl,
    is_loopback: isLoopback,
    error: null,
  };
}

/** Merge static provider models with metadata-discovered capability models.
 *  For `chatgpt_subscription`, the visible account catalog returned by the
 *  backend is the single source of truth — stale or capability-only slugs are
 *  never merged because the executor rejects them. */
export function mergeConnectionModels(
  staticModels: readonly string[],
  connectionId: string,
  capabilities: readonly ConnectionModelCapabilities[],
  extraModel?: string | null,
  discovery?: ConnectionDiscoverySnapshot
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (model: string | null | undefined) => {
    if (!model) return;
    const trimmed = model.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      merged.push(trimmed);
    }
  };
  // A previous complete list remains the baseline after interrupted pagination.
  // An explicit [] is meaningful and must never fall back to the shipped list.
  const listed = connectionId === CHATGPT_PLAN_PROVIDER ? null : discovery?.authoritative_models;
  for (const model of listed ?? staticModels) pushUnique(model);
  if (connectionId === CHATGPT_PLAN_PROVIDER) {
    return merged;
  }
  pushUnique(extraModel);
  for (const cap of capabilities) {
    if (cap.connection_id !== connectionId) continue;
    if (listed == null || cap.has_manual_override) pushUnique(cap.model_id);
  }
  return merged;
}

function capabilityKey(connectionId: string, modelId: string): string {
  return `${connectionId}::${modelId}`;
}

/** Mirror of the backend custom model ID rule (commands/settings.rs):
 * listed shortlist ID or 1..=200 chars of A-Za-z0-9._/:-+ without `..`. */
export function isCustomModelId(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  if (value.includes("..")) return false;
  return /^[A-Za-z0-9._/:+-]+$/.test(value);
}

/** Runtime status for one build-supported provider. */
export interface ProviderStatus {
  /** Build-supported provider definition. */
  supported: SupportedProvider;
  /** Optional display labels keyed by model slug (e.g. ChatGPT account catalog). */
  modelLabels?: Readonly<Record<string, string>>;
  /** Whether a `providers` row exists for this provider. */
  configured: boolean;
  /** Stored credential or connected OAuth presence (not the secret). */
  credentialed: boolean;
  /** Provider-store availability, including keyless and OAuth runtimes. */
  available: boolean;
  discovery?: ConnectionDiscoverySnapshot;
  checking?: boolean;
  /** Non-secret metadata when this connection comes from personal `providers.json`. */
  personalProvider?: PersonalProviderView;
}

/** Visual tone for connection auth/discovery status (never shows `verified`
 *  green dot for a merely saved key, public catalog, or stale snapshot). */
export type ConnectionStatusTone =
  | "verified"
  | "checking"
  | "saved"
  | "warn"
  | "error"
  | "none";

export function providerStatusTone(entry: ProviderStatus): ConnectionStatusTone {
  const snapshot = entry.discovery;
  if (entry.checking || snapshot?.status === "checking") return "checking";
  if (entry.supported.name === CHATGPT_PLAN_PROVIDER) {
    return entry.credentialed ? "verified" : "none";
  }
  const requiresReconnect = Boolean(
    entry.personalProvider?.requires_reconnect ||
      snapshot?.origin_requires_reconnect
  );
  if (
    requiresReconnect &&
    (entry.credentialed || isLocalProvider(entry.supported.name))
  ) {
    return "warn";
  }
  const denial = authorizationFailure(snapshot);
  if (denial === "rejected_credentials" || denial === "forbidden_scope") {
    return "error";
  }
  const status =
    snapshot?.status ?? (entry.credentialed ? "saved" : "no_credentials");
  if (status === "verified") {
    if (snapshot?.is_stale) return "warn";
    return entry.credentialed || isLocalProvider(entry.supported.name)
      ? "verified"
      : "saved";
  }
  if (status === "rate_limited") return "warn";
  if (status === "offline") return snapshot?.is_stale ? "warn" : "error";
  if (
    status === "saved" ||
    status === "catalog_reachable" ||
    status === "unsupported_discovery"
  ) {
    return snapshot?.is_stale ? "warn" : "saved";
  }
  return "none";
}

function authorizationFailure(snapshot?: ConnectionDiscoverySnapshot) {
  return snapshot?.authorization_failure ??
    (snapshot?.status === "rejected_credentials" || snapshot?.status === "forbidden_scope"
      ? snapshot.status : null);
}

export function connectionBlocked(snapshot?: ConnectionDiscoverySnapshot): boolean {
  return Boolean(snapshot?.origin_requires_reconnect || authorizationFailure(snapshot) ||
    (snapshot?.status === "no_credentials" && !isLocalProvider(snapshot.connection_id)));
}

function sameIdentity(a: ConnectionDiscoverySnapshot, b: ConnectionDiscoverySnapshot): boolean {
  return a.identity.credential_generation === b.identity.credential_generation &&
    a.identity.normalized_destination === b.identity.normalized_destination &&
    a.identity.account_scope === b.identity.account_scope &&
    a.identity.protocol === b.identity.protocol;
}

/** Local loopback can start without touching the keyring. Only inspect
 * retained credentials when the user opens the runtime editor. */
export function useLocalCredentialPresence(providers: readonly ProviderStatus[], working: boolean) {
  const [present, setPresent] = useState<ReadonlySet<string>>(new Set());
  const names = providers.filter((p) => isLocalProvider(p.supported.name))
    .map((p) => p.supported.name).join(",");
  useEffect(() => {
    if (!names || working) return;
    let current = true;
    void Promise.all(names.split(",").map(async (name) =>
      await hasProviderCredential(name).catch(() => false) ? name : null
    )).then((keys) => {
      if (current) setPresent(new Set(keys.filter((key) => key !== null)));
    });
    return () => { current = false; };
  }, [names, working]);
  return present;
}

export function providerStatusLabel(entry: ProviderStatus, t: import("./useLocale").Strings["t"]): string {
  const snapshot = entry.discovery;
  if (entry.checking) return t("settings.statusChecking");
  if (entry.supported.name === CHATGPT_PLAN_PROVIDER) {
    return t(entry.credentialed ? "settings.chatgptOAuthConnected" : "settings.chatgptOAuthNotConnected");
  }
  if (
    (entry.personalProvider?.requires_reconnect || snapshot?.origin_requires_reconnect) &&
    (entry.credentialed || isLocalProvider(entry.supported.name))
  ) {
    return t("settings.statusReconnectRequired");
  }
  const status = authorizationFailure(snapshot) ?? snapshot?.status ?? (entry.credentialed ? "saved" : "no_credentials");
  const labels = {
    no_credentials: "settings.statusNoCredentials",
    saved: "settings.statusSaved",
    checking: "settings.statusChecking",
    catalog_reachable: "settings.statusCatalogReachable",
    verified: "settings.statusVerified",
    rejected_credentials: "settings.statusRejected",
    forbidden_scope: "settings.statusForbidden",
    rate_limited: "settings.statusRateLimited",
    offline: "settings.statusOffline",
    unsupported_discovery: "settings.statusUnsupportedDiscovery",
  } as const;
  if (isLocalProvider(entry.supported.name) && status === "no_credentials") return t("settings.notConnected");
  return t(labels[status]) + (snapshot?.is_stale ? t("settings.statusStaleSuffix") : "");
}

/** Identity of one open Compat editor. Object identity separates incarnations. */
export interface CompatFormScope {
  updatesGlobalModel: boolean;
}

const GLOBAL_COMPAT_FORM: CompatFormScope = { updatesGlobalModel: true };

export type CompatConfigLoadProblem = "unavailable" | "invalidStoredData";

export interface ProvidersStore {
  /** Every build-supported provider with runtime status. */
  providers: ProviderStatus[];
  /** Internal name of the selected provider, if any. */
  selectedProvider: string | null;
  /** Selected model for the selected provider, if any. */
  selectedModel: string | null;
  /** Selected reasoning effort for the active model, if any. */
  selectedEffort: string | null;
  /** Resolved capabilities across `(connection_id, model_id)` pairs. */
  capabilities: ConnectionModelCapabilities[];
  /** Resolved capability record for `(selectedProvider, selectedModel)`, if known. */
  selectedCapabilities: ConnectionModelCapabilities | null;
  loading: boolean;
  error: CommandError | null;
  working: boolean;
  reload: () => Promise<void>;
  /** Persist the selected provider (FR-004). */
  selectProvider: (name: string) => Promise<void>;
  /** Persist the selected model for the current (or explicit) provider (FR-004). */
  selectModel: (model: string, providerId?: string) => Promise<void>;
  /** Persist both provider and model selection without stale closure reads. */
  selectProviderAndModel: (providerId: string, model: string) => Promise<void>;
  /** Persist or clear the selected reasoning effort. */
  selectEffort: (effort: string | null) => Promise<void>;
  /** Save or clear a manual capability override for `(connectionId, modelId)`. */
  setCapabilityOverride: (
    connectionId: string,
    modelId: string,
    overrideSpec: ModelCapabilityOverride | null,
    scope?: SettingScope
  ) => Promise<ConnectionModelCapabilities | null>;
  /** Clear a manual capability override for `(connectionId, modelId)` in `scope`. */
  clearCapabilityOverride?: (
    connectionId: string,
    modelId: string,
    scope?: SettingScope
  ) => Promise<ConnectionModelCapabilities | null>;
  /** Refresh zero-token `/models` metadata from the provider API. */
  refreshModelMetadata: (connectionId: string) => Promise<void>;
  /** Configured or default loopback endpoint URLs for local runtimes. */
  localEndpoints?: Readonly<Record<LocalProviderId, string>>;
  /** Persist a validated endpoint URL for a dedicated local provider identity. */
  saveLocalEndpoint?: (
    provider: LocalProviderId,
    url: string
  ) => Promise<boolean>;
  /** Run a secret-free local runtime connectivity probe and refresh capabilities on success. */
  testLocalConnection?: (
    provider: LocalProviderId,
    urlOverride?: string | null
  ) => Promise<ConnectionTestResult>;
  /** Configured `openai_compat` endpoint settings, when loaded. */
  compatConfig?: CompatConfig | null;
  /** The editor whose current configuration has hydrated. */
  compatConfigForm?: CompatFormScope | null;
  /** A failed read belongs only to the editor that requested the config. */
  compatConfigLoadError?: { form: CompatFormScope; problem: CompatConfigLoadProblem } | null;
  /** Retry the read without changing or replacing any endpoint fields. */
  retryCompatConfig?: (form: CompatFormScope) => void;
  /** Bind Settings to its effective provider, which may be a project override. */
  bindCompatSettingsForm?: (form: CompatFormScope | null) => () => void;
  /** Readiness & presence flags for `openai_compat`, when loaded. */
  compatStatus?: CompatStatus | null;
  /** Checklist-only readiness: null while the presence read is pending. */
  compatSetupReady?: boolean | null;
  readyLocalProviders?: readonly string[];
  /** True while saving `openai_compat` endpoint settings. */
  compatSaving?: boolean;
  /** Persist and validate `openai_compat` endpoint settings. */
  saveCompatConfig?: (config: CompatConfig) => Promise<boolean>;
  /** Register the provider definition (if needed) and store its credential.
   * Resolves `true` only when the operation succeeded, so the caller can
   * safely discard transient input; failures surface through `error`. */
  connect: (
    name: string,
    displayName: string,
    credential: string
  ) => Promise<boolean>;
  /** Remove the provider definition and its keyring credential. */
  disconnect: (name: string) => Promise<void>;
  /** Secret-free status of opt-in ChatGPT Plus/Pro OAuth (`S11-11a`). */
  chatgptOAuth?: ChatGptOAuthStatus | null;
  /** True while an opt-in ChatGPT OAuth flow/refresh/disconnect is running. */
  chatgptOAuthWorking?: boolean;
  /** Scoped error for ChatGPT OAuth actions (never leaks into general provider/settings errors). */
  chatgptOAuthError?: CommandError | null;
  /** Clear the scoped ChatGPT OAuth error (e.g. on tab/modal switch). */
  clearChatGptOAuthError?: () => void;
  /** Start interactive opt-in ChatGPT Plus/Pro OAuth 2.0 + PKCE sign-in. */
  startChatGptOAuth?: () => Promise<boolean>;
  /** Refresh stored opt-in ChatGPT OAuth tokens in the OS keyring. */
  refreshChatGptOAuth?: () => Promise<boolean>;
  /** Disconnect opt-in ChatGPT OAuth (removes OS keyring tokens). */
  disconnectChatGptOAuth?: () => Promise<void>;
  /** Active personal declarative custom connections (`providers.json`, Stage 16 PR 05). */
  personalProviders?: PersonalProviderView[];
  /** Optimistic revision token for `providers.json` writes. */
  personalProvidersRevision?: string | null;
  /** Secret-free load diagnostic if `providers.json` had a malformed edit. */
  personalProvidersLoadError?: PersonalConfigErrorInfo | null;
  /** True while writing/importing/deleting personal custom providers. */
  personalProvidersSaving?: boolean;
  /** Create or update one personal custom connection atomically. */
  upsertPersonalProvider?: (
    input: PersonalProviderInput
  ) => Promise<{
    ok: boolean;
    snapshot?: PersonalProvidersSnapshot;
    error?: CommandError;
  }>;
  /** Delete one personal custom connection by stable ID. */
  deletePersonalProvider?: (
    providerId: string
  ) => Promise<{
    ok: boolean;
    snapshot?: PersonalProvidersSnapshot;
    error?: CommandError;
  }>;
  /** Safely reload `providers.json` from disk without discarding last-known-good. */
  reloadPersonalProviders?: () => Promise<PersonalProvidersSnapshot | null>;
  /** Validate and atomically import a complete declarative `providers.json` document. */
  importPersonalProvidersJson?: (
    rawJson: string
  ) => Promise<{
    ok: boolean;
    snapshot?: PersonalProvidersSnapshot;
    error?: CommandError;
  }>;
  /** Preview effective chat and discovery URLs without network I/O or secrets. */
  previewPersonalProviderEndpoint?: (
    baseUrl: string,
    endpointMode: EndpointMode
  ) => Promise<PersonalEndpointPreview>;
}

const OAUTH_DISCONNECTED: ChatGptOAuthStatus = {
  connected: false, has_refresh_token: false, expires_at: null, connected_at: null,
  auth_mode: "none", problem: null, models: [],
};
const OAUTH_STATUS_UNAVAILABLE: ChatGptOAuthStatus = {
  ...OAUTH_DISCONNECTED,
  problem: "cleanup_required",
};

function visiblePlanModels(status: ChatGptOAuthStatus | null): ChatGptOAuthStatus["models"] {
  return status?.connected === true && Array.isArray(status.models) &&
    status.models.every((model) => typeof model?.slug === "string" && model.slug.trim() !== "" &&
      typeof model.display_name === "string")
    ? status.models
    : [];
}

function planModelEvidence(status: ChatGptOAuthStatus | null, model: string) {
  if (status?.connected === false && Array.isArray(status.models) && status.models.length === 0 &&
    (status.problem === "reauthorization_required" || status.problem === "cleanup_required" || status.problem === null)) {
    return "credentials";
  }
  const models = visiblePlanModels(status);
  if (models.length === 0) return "unknown";
  return models.some((entry) => entry.slug === model) ? "available" : "catalog";
}

interface OAuthModelCheck {
  action: number;
  selectionRequest: number;
  selection: { provider: string | null; model: string | null };
}

interface DeferredPlanPreference {
  model: string;
  selectionRequest: number;
}

interface OAuthReconciliation {
  check: OAuthModelCheck;
  kind: "start" | "refresh" | "disconnect";
  receipt: ChatGptOAuthStatus | null;
  candidate: DeferredPlanPreference | null;
  loadModelCapabilities: (provider: string, model: string) => Promise<unknown>;
}

export function useProviders(): ProvidersStore {
  const [supported, setSupported] = useState<SupportedProvider[]>([]);
  const [configuredProviders, setConfiguredProviders] = useState<ProviderDef[]>(
    []
  );
  const [credentialedNames, setCredentialedNames] = useState<Set<string>>(
    new Set()
  );
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const committedSelection = useRef({ provider: selectedProvider, model: selectedModel });
  useLayoutEffect(() => {
    committedSelection.current = { provider: selectedProvider, model: selectedModel };
  }, [selectedProvider, selectedModel]);
  const [selectedEffort, setSelectedEffort] = useState<string | null>(null);
  const committedEffort = useRef<string | null>(selectedEffort);
  useLayoutEffect(() => {
    committedEffort.current = selectedEffort;
  }, [selectedEffort]);
  const [capabilities, setCapabilities] = useState<
    ConnectionModelCapabilities[]
  >([]);
  const latestCapabilities = useRef(capabilities);
  useLayoutEffect(() => {
    latestCapabilities.current = capabilities;
  }, [capabilities]);
  const capabilityRequests = useRef(new Map<string, number>());
  const [discovery, setDiscovery] = useState<Record<string, ConnectionDiscoverySnapshot>>({});
  const latestDiscovery = useRef(discovery);
  useLayoutEffect(() => { latestDiscovery.current = discovery; }, [discovery]);
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  // Each connection owns its requests. A later key write, logout, or metadata
  // publication supersedes reads already in progress for that connection only.
  const revisions = useRef(new Map<string, number>());
  const pendingDiscovery = useRef(new Set<string>());
  const advance = useCallback((id: string) => {
    const revision = (revisions.current.get(id) ?? 0) + 1;
    revisions.current.set(id, revision);
    return revision;
  }, []);
  const invalidateDiscovery = useCallback((id: string, preserveDenial = false) => {
    advance(id);
    pendingDiscovery.current.delete(id);
    setChecking(new Set(pendingDiscovery.current));
    setDiscovery((old) => {
      const current = old[id];
      const denial = preserveDenial ? authorizationFailure(current) : null;
      if (current && denial) {
        return {
          ...old,
          [id]: {
            ...current,
            status: denial,
            authorization_failure: denial,
            completeness: "none",
            authoritative_models: null,
            discovered_count: 0,
            fetched_at: null,
            is_stale: false,
            retry_after_secs: null,
          },
        };
      }
      const next = { ...old };
      delete next[id];
      return next;
    });
    setCapabilities((old) => old.filter((cap) => cap.connection_id !== id ||
      (cap.fetched_at == null && cap.provenance !== "api_metadata")));
  }, [advance]);

  // Expire even when the user keeps Settings open across the backend's 1h TTL.
  useEffect(() => {
    const fresh = Object.values(discovery).filter((s) => s.fetched_at != null && !s.is_stale);
    if (!fresh.length) return;
    const expires = Math.min(...fresh.map((s) => (s.fetched_at! + 3600) * 1000));
    const timer = window.setTimeout(() => {
      const expired = (s: { fetched_at?: number | null }) =>
        s.fetched_at != null && (s.fetched_at + 3600) * 1000 <= Date.now();
      setDiscovery((old) => Object.fromEntries(Object.entries(old).map(([id, s]) =>
        [id, expired(s) ? { ...s, is_stale: true } : s])));
      setCapabilities((old) => old.map((c) => expired(c) ? { ...c, is_stale: true } : c));
    }, Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [discovery]);

  const [compatConfig, setCompatConfig] = useState<CompatConfig | null>(null);
  const [compatConfigForm, setCompatConfigForm] = useState<CompatFormScope | null>(null);
  const [compatConfigLoadError, setCompatConfigLoadError] = useState<{
    form: CompatFormScope;
    problem: CompatConfigLoadProblem;
  } | null>(null);
  const [compatSettingsBinding, setCompatSettingsBinding] = useState<{
    form: CompatFormScope | null;
  } | null>(null);
  const compatForm = compatSettingsBinding !== null
    ? compatSettingsBinding.form
    : selectedProvider === OPENAI_COMPAT_PROVIDER ? GLOBAL_COMPAT_FORM : null;
  const bindCompatSettingsForm = useCallback((form: CompatFormScope | null) => {
    const binding = { form };
    setCompatSettingsBinding(binding);
    return () => {
      setCompatSettingsBinding((current) => current === binding ? null : current);
    };
  }, []);
  const [compatStatus, setCompatStatus] = useState<CompatStatus | null>(null);
  const [compatSetupReady, setCompatSetupReady] = useState<boolean | null>(null);
  const [readyLocalProviders, setReadyLocalProviders] = useState<string[]>([]);
  const localSetupSequence = useRef(0);
  const [compatSaving, setCompatSaving] = useState<boolean>(false);
  const reloadSequence = useRef(0);
  const startupHydrationPending = useRef(true);
  const deferredPlanPreference = useRef<DeferredPlanPreference | null>(null);
  const startupHydrationError = useRef<CommandError | null>(null);
  const coherentCompatStatus = useRef<{ request: number; status: CompatStatus } | null>(null);
  const setupWrites = useRef(0);
  const selectedModelWrite = useRef(Promise.resolve());
  const compatFormSequence = useRef(0);
  const activeCompatForm = useRef<CompatFormScope | null>(null);
  const compatFormHydrated = useRef(false);
  const providerSelectionSequence = useRef(0);
  const effortSelectionSequence = useRef(0);
  const compatWritePending = useRef(false);
  const [localEndpoints, setLocalEndpoints] = useState<
    Record<LocalProviderId, string>
  >(() => ({ ...LOCAL_PROVIDER_DEFAULT_URLS }));
  const [chatgptOAuth, setChatGptOAuth] = useState<ChatGptOAuthStatus | null>(
    null
  );
  const oauthActionSequence = useRef(0);
  const oauthCommandStatus = useRef<ChatGptOAuthStatus | null>(null);
  const publishChatGptOAuthStatus = useCallback((status: ChatGptOAuthStatus | null) => {
    const models = visiblePlanModels(status);
    const presentation = status && status.models !== models ? { ...status, models } : status;
    setChatGptOAuth(presentation);
  }, []);
  const pendingOAuthReconciliation = useRef<OAuthReconciliation | null>(null);
  const [chatgptOAuthWorking, setChatGptOAuthWorking] =
    useState<boolean>(false);
  const [chatgptOAuthError, setChatGptOAuthError] =
    useState<CommandError | null>(null);
  const clearChatGptOAuthError = useCallback(() => {
    setChatGptOAuthError(null);
  }, []);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<CommandError | null>(null);
  const [working, setWorking] = useState<boolean>(false);
  const [personalProviders, setPersonalProviders] = useState<
    PersonalProviderView[]
  >([]);
  const [personalProvidersRevision, setPersonalProvidersRevision] = useState<
    string | null
  >(null);
  const personalRevisionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    personalRevisionRef.current = personalProvidersRevision;
  }, [personalProvidersRevision]);
  const [personalProvidersLoadError, setPersonalProvidersLoadError] =
    useState<PersonalConfigErrorInfo | null>(null);
  const [personalProvidersSaving, setPersonalProvidersSaving] =
    useState<boolean>(false);

  const publishPersonalSnapshot = useCallback(
    (snapshot: PersonalProvidersSnapshot | null | undefined) => {
      if (!snapshot || !Array.isArray(snapshot.providers)) return;
      setPersonalProviders(snapshot.providers);
      setPersonalProvidersRevision(snapshot.revision ?? null);
      personalRevisionRef.current = snapshot.revision ?? null;
      setPersonalProvidersLoadError(snapshot.load_error ?? null);
    },
    []
  );

  const refreshLocalSetup = useCallback(async (): Promise<void> => {
    if (setupWrites.current !== 0) return;
    const seq = ++localSetupSequence.current;
    const ready = await listReadyLocalProviders().catch(() => []);
    if (localSetupSequence.current === seq && setupWrites.current === 0) {
      setReadyLocalProviders(ready ?? []);
    }
  }, []);

  const loadCompatState = useCallback(async (): Promise<void> => {
    const form = activeCompatForm.current;
    if (!form || compatFormHydrated.current || setupWrites.current !== 0) {
      return;
    }
    const request = ++compatFormSequence.current;
    const reloadAtStart = reloadSequence.current;
    const isCurrent = () => request === compatFormSequence.current &&
      activeCompatForm.current === form && setupWrites.current === 0;
    setCompatConfigLoadError(null);
    const config = getCompatConfig();
    const statusRead = fetchCompatStatus().catch(() => null);
    let cfg: CompatConfig | null;
    try {
      cfg = await config;
    } catch (error) {
      if (isCurrent()) {
        const problem = toCommandError(error).kind === "invalidInput" ? "invalidStoredData" : "unavailable";
        setCompatConfigLoadError({ form, problem });
      }
      return;
    }
    if (!cfg) {
      if (isCurrent()) setCompatConfigLoadError({ form, problem: "unavailable" });
      return;
    }
    if (!isCurrent()) return;
    compatFormHydrated.current = true;
    setCompatConfig(cfg);
    setCompatConfigForm(form);
    void statusRead.then((status) => {
      if (!isCurrent()) return;
      // A successful coherent read may have arrived before the form existed.
      // It can supply metadata if the form request missed status, but never
      // cross a newer reload or mutation generation.
      const coherent = coherentCompatStatus.current;
      const metadata = (reloadAtStart === reloadSequence.current ? status : null)
        ?? (coherent?.request === reloadSequence.current ? coherent.status : null);
      if (metadata !== null) setCompatStatus(metadata);
    });
  }, []);

  const retryCompatConfig = useCallback((form: CompatFormScope) => {
    if (activeCompatForm.current === form) void loadCompatState();
  }, [loadCompatState]);

  const ownsOAuthPlanSelection = useCallback((check: OAuthModelCheck): boolean => (
    check.action === oauthActionSequence.current &&
    check.selection === committedSelection.current &&
    check.selectionRequest === providerSelectionSequence.current &&
    check.selection.provider === CHATGPT_PLAN_PROVIDER
  ), []);

  const reconcilePlanModel = useCallback((
    check: OAuthModelCheck,
    status: ChatGptOAuthStatus | null,
    action: OAuthReconciliation | null,
  ) => {
    if (!ownsOAuthPlanSelection(check)) return;
    const { selection, selectionRequest } = check;
    if (selection.model === null) {
      const candidate = action?.candidate;
      if (
        action?.kind === "start" && candidate && deferredPlanPreference.current === candidate &&
        candidate.selectionRequest === selectionRequest &&
        planModelEvidence(action.receipt, candidate.model) === "available" &&
        planModelEvidence(status, candidate.model) === "available"
      ) {
        deferredPlanPreference.current = null;
        setSelectedModel((current) => current ?? candidate.model);
        void action.loadModelCapabilities(CHATGPT_PLAN_PROVIDER, candidate.model);
      }
      return;
    }
    const observed = planModelEvidence(status, selection.model);
    const evidence = observed === "unknown" ? planModelEvidence(action?.receipt ?? null, selection.model) : observed;
    if (evidence !== "credentials" && evidence !== "catalog") return;
    // A different catalog rejects the model. Only involuntary credential
    // loss can suspend a still-owned choice for later sign-in.
    deferredPlanPreference.current = evidence === "credentials" && action?.kind !== "disconnect"
      ? { model: selection.model, selectionRequest }
      : null;
    setSelectedModel((model) => model === selection.model ? null : model);
  }, [ownsOAuthPlanSelection]);

  const reloadProviderState = useCallback(async (mode: "startup" | "manual" | "readiness"): Promise<void> => {
    if (setupWrites.current !== 0) return;
    const initialRevisions = new Map(revisions.current);
    const readinessOnly = mode === "readiness";
    const startup = mode === "startup" || (mode === "manual" && startupHydrationPending.current);
    const request = ++reloadSequence.current;
    const localRequest = ++localSetupSequence.current;
    const formRequest = compatFormSequence.current;
    const selectionRequest = providerSelectionSequence.current;
    const effortRequest = effortSelectionSequence.current;
    const isCurrent = () => request === reloadSequence.current && setupWrites.current === 0;
    // A follow-up read belongs to the OAuth action's original selection,
    // even if it starts after a newer Composer choice. Other reads own only
    // the selection they started with.
    const pendingOAuth = pendingOAuthReconciliation.current;
    const oauthCheck = pendingOAuth?.check ?? {
      action: oauthActionSequence.current,
      selectionRequest,
      selection: committedSelection.current,
    };
    const reconcileOAuth = (status: ChatGptOAuthStatus | null, hydratesSelection = false) => {
      if (pendingOAuth) {
        if (pendingOAuth !== pendingOAuthReconciliation.current) return;
        pendingOAuthReconciliation.current = null;
      }
      if (!hydratesSelection) reconcilePlanModel(oauthCheck, status, pendingOAuth);
    };
    setLoading(true);
    setCompatSetupReady(null);
    if (mode === "manual" && !startup) setError(null);
    try {
      // A manual refresh can wait for writes. Startup recovery can restore
      // only untouched choices and does not need to wait for explicit picks.
      if (mode === "manual" && !startup) await selectedModelWrite.current;
      if (!isCurrent()) return;
      // A keyring account change revokes its cache during status projection.
      // Read capabilities only after that invalidation, still without network I/O.
      const snapshotRead = listConnectionDiscoveryStates().catch(() => null);
      const [
        defs,
        configured,
        providerSetting,
        modelSetting,
        effortSetting,
        capList,
        snapshots,
        oauthRead,
        personalSnapshot,
      ] = await Promise.all([
        supportedProviders(),
        listProviders(),
        readinessOnly ? null : getSetting(SELECTED_PROVIDER_KEY),
        readinessOnly ? null : getSetting(SELECTED_MODEL_KEY),
        readinessOnly ? null : getSetting(SELECTED_EFFORT_KEY).catch(() => null),
        readinessOnly ? [] : snapshotRead.then(() => listModelCapabilities()).catch(
          () => [] as ConnectionModelCapabilities[]
        ),
        snapshotRead,
        chatgptOAuthStatus().then(
          (status) => ({ status, failed: false }),
          () => ({ status: null, failed: true }),
        ),
        listPersonalProviders().catch(() => null),
      ]);
      if (!isCurrent()) return;
      const observedOAuth = typeof oauthRead.status?.connected === "boolean" ? oauthRead.status : null;
      const oauthEvidence = observedOAuth ?? oauthCommandStatus.current;
      // Unknown IPC still presents the cleanup controls. That fallback is
      // not evidence that the native credentials are blocked.
      const oauthStatus = oauthEvidence ?? (oauthRead.failed ? OAUTH_STATUS_UNAVAILABLE : null);
      // The optional Compat presence read never holds up mandatory hydration.
      const readyStatusRead = defs.some((provider) => provider.name === OPENAI_COMPAT_PROVIDER)
        ? fetchCompatStatus().catch(() => null)
        : null;
      const hasLocalProvider = defs.some((provider) => isLocalProvider(provider.name));
      const loadedEndpoints = hasLocalProvider
        ? await Promise.all(
            LOCAL_PROVIDER_IDS.map(async (id) => {
              const raw = await getSetting(localBaseUrlSettingKey(id)).catch(() => null);
              return [id, raw?.trim() || LOCAL_PROVIDER_DEFAULT_URLS[id]] as const;
            })
          )
        : null;
      const localReady = hasLocalProvider
        ? await listReadyLocalProviders().catch(() => [])
        : [];
      if (!isCurrent()) return;

      // Only credential presence is requested. OAuth and the compatible
      // endpoint have their own status projections. The backend owns local
      // readiness and only checks the keyring for matching verified endpoints.
      const credentialed = new Set<string>();
      await Promise.all(
        defs.map(async (provider) => {
          const { name } = provider;
          if (name === CHATGPT_PLAN_PROVIDER || isLocalProvider(name)) return;
          if (await hasProviderCredential(name).catch(() => false)) {
            credentialed.add(name);
          }
        })
      );
      if (!isCurrent()) return;

      // FR-012: a persisted selection only becomes active state if it still
      // belongs to the supported provider/model domains; anything else (a
      // stale or hand-edited value) falls back to the default (no selection).
      // For `chatgpt_subscription`, ONLY models present in the live visible
      // account catalog are valid; custom/stale slugs are rejected.
      const validProvider = defs.some(
        (provider) => provider.name === providerSetting
      )
        ? providerSetting
        : null;
      const planStatus = observedOAuth ?? pendingOAuth?.receipt ?? null;
      const savedPlanModel = validProvider === CHATGPT_PLAN_PROVIDER ? modelSetting : null;
      const savedPlanEvidence = savedPlanModel === null
        ? "unknown"
        : planModelEvidence(startup ? oauthEvidence : planStatus, savedPlanModel);
      const activeSavedPlan = !startup && committedSelection.current.provider === CHATGPT_PLAN_PROVIDER &&
        committedSelection.current.model === savedPlanModel;
      const validModel =
        modelSetting === null
          ? null
          : validProvider === CHATGPT_PLAN_PROVIDER
            ? savedPlanEvidence === "available" || (savedPlanEvidence === "unknown" && activeSavedPlan)
              ? modelSetting
              : null
            : defs.some((provider) => provider.models.includes(modelSetting)) ||
                isCustomModelId(modelSetting)
              ? modelSetting
              : null;
      const validEffort =
        effortSetting !== null &&
        VALID_EFFORTS.includes(effortSetting as (typeof VALID_EFFORTS)[number])
          ? effortSetting
          : null;

      let nextCaps = capList;
      if (
        validProvider &&
        validModel &&
        !capList.some(
          (c) => c.connection_id === validProvider && c.model_id === validModel
        )
      ) {
        const single = await getModelCapabilities(
          validProvider,
          validModel
        ).catch(() => null);
        if (single) nextCaps = [...capList, single];
      }
      if (!isCurrent()) return;
      setSupported(defs);
      setConfiguredProviders(configured);
      publishPersonalSnapshot(personalSnapshot);
      if (observedOAuth) oauthCommandStatus.current = null;
      publishChatGptOAuthStatus(oauthStatus);
      const ownsSavedSelection = !readinessOnly &&
        providerSelectionSequence.current === (startup ? 0 : selectionRequest);
      reconcileOAuth(planStatus, ownsSavedSelection);
      coherentCompatStatus.current = null;
      if (!readyStatusRead) {
        setCompatSetupReady(false);
      } else {
        void readyStatusRead.then((status) => {
          if (!isCurrent()) return;
          setCompatSetupReady(status?.ready === true);
          if (!status) return;
          coherentCompatStatus.current = { request, status };
          if (activeCompatForm.current !== null && compatFormHydrated.current) {
            if (formRequest === compatFormSequence.current) {
              setCompatStatus(status);
            } else {
              // This current global snapshot is also a fallback for a newer
              // bound form whose independent status read missed. Preserve
              // that form's own metadata when it has already arrived.
              setCompatStatus((current) => current ?? status);
            }
          }
        });
      }
      if (loadedEndpoints !== null) {
        setLocalEndpoints(
          Object.fromEntries(loadedEndpoints) as Record<LocalProviderId, string>
        );
      }
      if (localRequest === localSetupSequence.current) {
        setReadyLocalProviders(localReady ?? []);
      }
      setCredentialedNames(credentialed);
      const changed = new Set([...revisions.current].filter(([id, value]) =>
        initialRevisions.get(id) !== value || pendingDiscovery.current.has(id)).map(([id]) => id));
      if (Array.isArray(snapshots)) {
        const accepted = snapshots.filter(({ connection_id: id, identity }) =>
          !changed.has(id) && identity.connection_id === id && id !== CHATGPT_PLAN_PROVIDER);
        const revoked = new Set<string>();
        for (const snapshot of accepted) {
          const id = snapshot.connection_id;
          const previous = latestDiscovery.current[id];
          if ((previous && !sameIdentity(previous, snapshot)) || connectionBlocked(snapshot)) {
            advance(id);
            revoked.add(id);
          }
        }
        if (revoked.size) {
          setCapabilities((rows) => rows.filter((row) => !revoked.has(row.connection_id) ||
            (row.fetched_at == null && row.provenance !== "api_metadata")));
        }
        setDiscovery((old) => ({
          ...old,
          ...Object.fromEntries(accepted.map((snapshot) => [snapshot.connection_id, snapshot])),
        }));
      }
      if (!readinessOnly) {
        if (ownsSavedSelection) {
          // Startup may hide a saved choice while the catalog is unavailable;
          // a manual coherent read may also observe loss of current credentials.
          const deferred = validModel === null && savedPlanEvidence !== "catalog" && pendingOAuth?.kind !== "disconnect"
            ? savedPlanModel
            : null;
          if (deferred !== null && (startup || (activeSavedPlan && savedPlanEvidence === "credentials"))) {
            deferredPlanPreference.current = { model: deferred, selectionRequest };
          } else if (
            deferredPlanPreference.current?.model !== deferred ||
            deferredPlanPreference.current?.selectionRequest !== selectionRequest
          ) {
            deferredPlanPreference.current = null;
          }
          setSelectedProvider(validProvider);
          setSelectedModel(validModel);
        }
        if (
          (startup || ownsSavedSelection) &&
          effortSelectionSequence.current === (startup ? 0 : effortRequest)
        ) {
          setSelectedEffort(validEffort);
        }
        if (startup) {
          setCapabilities((current) => {
            // An explicit pick or metadata action may already have populated
            // some entries while startup was pending. Keep those newer values.
            const byKey = new Map(nextCaps.filter((c) => !changed.has(c.connection_id)).map((c) => [capabilityKey(c.connection_id, c.model_id), c]));
            for (const c of current) byKey.set(capabilityKey(c.connection_id, c.model_id), c);
            return [...byKey.values()];
          });
        } else {
          setCapabilities((current) => {
            const base = [
              ...nextCaps.filter((c) => !changed.has(c.connection_id)),
              ...current.filter((c) => changed.has(c.connection_id)),
            ];
            if (!ownsSavedSelection) {
              // Preserve capability rows fetched for a newer mid-reload selection
              // so its Effort row and Context Ring revision are not dropped.
              const present = new Set(
                base.map((c) => capabilityKey(c.connection_id, c.model_id))
              );
              for (const c of current) {
                const key = capabilityKey(c.connection_id, c.model_id);
                if (!present.has(key)) {
                  base.push(c);
                  present.add(key);
                }
              }
            }
            return base;
          });
        }
        // Only a coherent publication satisfies startup hydration. Retry
        // after a failed or superseded read without clearing an action error.
        startupHydrationPending.current = false;
        const previousStartupError = startupHydrationError.current;
        startupHydrationError.current = null;
        if (previousStartupError) {
          setError((previous) => previous === previousStartupError ? null : previous);
        }
      }
    } catch (e) {
      if (isCurrent()) {
        setCompatSetupReady(false);
        const nextError = toCommandError(e);
        const previousStartupError = startupHydrationError.current;
        if (startup) startupHydrationError.current = nextError;
        setError((previous) =>
          (mode === "manual" && !startup) || !previous || (startup && previous === previousStartupError)
            ? nextError
            : previous
        );
      }
    } finally {
      if (isCurrent()) {
        if (pendingOAuth && pendingOAuth === pendingOAuthReconciliation.current) {
          // The broader read failed. A published receipt from this action can
          // still settle its own model, but unknown native state cannot.
          reconcileOAuth(pendingOAuth.receipt);
        }
        setLoading(false);
      }
    }
  }, [advance, publishChatGptOAuthStatus, reconcilePlanModel]);

  const reload = useCallback(() => reloadProviderState("manual"), [reloadProviderState]);

  // Inputs are published from one snapshot only after the last overlapping
  // provider change. Never let an earlier reload settle a newer loading state.
  const beginSetupWrite = useCallback((changesCompat = false) => {
    setupWrites.current += 1;
    reloadSequence.current += 1;
    localSetupSequence.current += 1;
    setLoading(true);
    setCompatSetupReady(null);
    if (changesCompat) setCompatStatus(null);
  }, []);
  const finishSetupWrite = useCallback(async (): Promise<void> => {
    setupWrites.current -= 1;
    if (setupWrites.current === 0) {
      // A setup action can invalidate the mount read before it publishes.
      // Resume it once, then keep setup reconciliation readiness-only.
      await reloadProviderState(startupHydrationPending.current ? "startup" : "readiness");
      // Switching back during a write may have deferred the form's first
      // read. Only hydrate the current uninitialized form; never refill a draft.
      await loadCompatState();
    }
  }, [loadCompatState, reloadProviderState]);

  // Later explicit selections stay last even if a compatible-save write has
  // already been sent. Pending writes may be skipped if their selection moved.
  const persistSelectedModel = useCallback(
    (
      model: string | null,
      expectedSelection?: number,
      stillAllowed?: () => boolean
    ): Promise<boolean> => {
      const write = selectedModelWrite.current.then(async () => {
        if (
          (expectedSelection !== undefined &&
            expectedSelection !== providerSelectionSequence.current) ||
          (stillAllowed && !stillAllowed())
        ) return false;
        await setSetting(SELECTED_MODEL_KEY, model);
        return true;
      });
      selectedModelWrite.current = write.then(() => undefined, () => undefined);
      return write;
    },
    []
  );

  useEffect(() => {
    void reloadProviderState("startup");
  }, [reloadProviderState]);

  useLayoutEffect(() => {
    if (!compatForm) return;
    activeCompatForm.current = compatForm;
    void loadCompatState();
    return () => {
      activeCompatForm.current = null;
      compatFormHydrated.current = false;
      compatFormSequence.current += 1;
      setCompatConfig(null);
      setCompatConfigForm(null);
      setCompatConfigLoadError(null);
      setCompatStatus(null);
    };
  }, [compatForm, loadCompatState]);

  const planCatalogSlugs = useMemo(
    () => visiblePlanModels(chatgptOAuth).map((model) => model.slug),
    [chatgptOAuth]
  );

  const loadModelCapabilitiesIfMissing = useCallback(
    async (
      connectionId: string,
      model: string
    ): Promise<ConnectionModelCapabilities | null> => {
      if (!connectionId) return null;
      const existing = latestCapabilities.current.find(
        (c) => c.connection_id === connectionId && c.model_id === model
      );
      if (existing) return existing;
      const key = capabilityKey(connectionId, model);
      const reqId = (capabilityRequests.current.get(key) ?? 0) + 1;
      capabilityRequests.current.set(key, reqId);
      const revision = revisions.current.get(connectionId);
      const single = await getModelCapabilities(connectionId, model).catch(
        () => null
      );
      if (
        single?.connection_id === connectionId &&
        single.model_id === model &&
        revision === revisions.current.get(connectionId) &&
        reqId === capabilityRequests.current.get(key)
      ) {
        setCapabilities((prev) => {
          const filtered = prev.filter(
            (c) =>
              capabilityKey(c.connection_id, c.model_id) !==
              capabilityKey(single.connection_id, single.model_id)
          );
          return [...filtered, single];
        });
        return single;
      }
      return null;
    },
    []
  );

  const reconcileEffortForCapabilities = useCallback(
    async (
      resolvedCap: ConnectionModelCapabilities | null,
      selectionRequest: number,
      effortRequest: number
    ): Promise<void> => {
      const currentEffort = committedEffort.current;
      if (
        !currentEffort ||
        !resolvedCap ||
        selectionRequest !== providerSelectionSequence.current ||
        effortRequest !== effortSelectionSequence.current
      ) {
        return;
      }
      if (resolvedCap.supported_efforts.includes(currentEffort)) {
        return;
      }
      const nextEffortSeq = ++effortSelectionSequence.current;
      try {
        await setSetting(SELECTED_EFFORT_KEY, null);
        if (
          nextEffortSeq === effortSelectionSequence.current &&
          selectionRequest === providerSelectionSequence.current
        ) {
          effortSelectionSequence.current += 1;
          setSelectedEffort(null);
        }
      } catch {
        // Keep UI effectiveEffort safely defaulting to null even if persistence fails.
      }
    },
    []
  );

  const selectProvider = useCallback(
    async (name: string): Promise<void> => {
      const selectionRequest = ++providerSelectionSequence.current;
      const effortRequest = effortSelectionSequence.current;
      setError(null);
      try {
        // Keep the persisted model valid: clear it when the newly selected
        // provider does not support the previously selected model — except a
        // valid custom model ID on non-plan providers. For ChatGPT
        // subscription, only the visible account catalog is authoritative.
        const currentModel = committedSelection.current.model;
        const def = supported.find((provider) => provider.name === name);
        const allowedModels =
          name === CHATGPT_PLAN_PROVIDER
            ? planCatalogSlugs
            : (def?.models ?? []);
        const nextModel =
          def &&
          currentModel &&
          (allowedModels.includes(currentModel) ||
            (name !== CHATGPT_PLAN_PROVIDER && isCustomModelId(currentModel)))
            ? currentModel
            : null;
        if (nextModel !== currentModel) {
          const persisted = await persistSelectedModel(
            nextModel,
            selectionRequest
          );
          if (
            !persisted ||
            selectionRequest !== providerSelectionSequence.current
          ) {
            return;
          }
        }
        await setSetting(SELECTED_PROVIDER_KEY, name);
        if (selectionRequest !== providerSelectionSequence.current) {
          return;
        }
        setSelectedProvider(name);
        if (nextModel !== currentModel) {
          setSelectedModel(nextModel);
        }
        if (nextModel !== null) {
          const resolvedCap = await loadModelCapabilitiesIfMissing(
            name,
            nextModel
          );
          await reconcileEffortForCapabilities(
            resolvedCap,
            selectionRequest,
            effortRequest
          );
        }
      } catch (e) {
        if (selectionRequest === providerSelectionSequence.current) {
          setError(toCommandError(e));
        }
      }
    },
    [
      supported,
      planCatalogSlugs,
      persistSelectedModel,
      loadModelCapabilitiesIfMissing,
      reconcileEffortForCapabilities,
    ]
  );

  const selectModel = useCallback(
    async (model: string, providerId?: string): Promise<void> => {
      const selectionRequest = ++providerSelectionSequence.current;
      const effortRequest = effortSelectionSequence.current;
      setError(null);
      try {
        const targetProvider = providerId ?? committedSelection.current.provider;
        if (
          targetProvider === CHATGPT_PLAN_PROVIDER &&
          !planCatalogSlugs.includes(model)
        ) {
          return;
        }
        const persisted = await persistSelectedModel(model, selectionRequest);
        if (!persisted || selectionRequest !== providerSelectionSequence.current) {
          return;
        }
        setSelectedModel(model);
        if (targetProvider) {
          const resolvedCap = await loadModelCapabilitiesIfMissing(
            targetProvider,
            model
          );
          await reconcileEffortForCapabilities(
            resolvedCap,
            selectionRequest,
            effortRequest
          );
        }
      } catch (e) {
        if (selectionRequest === providerSelectionSequence.current) {
          setError(toCommandError(e));
        }
      }
    },
    [
      planCatalogSlugs,
      loadModelCapabilitiesIfMissing,
      persistSelectedModel,
      reconcileEffortForCapabilities,
    ]
  );

  const selectProviderAndModel = useCallback(
    async (providerId: string, model: string): Promise<void> => {
      const selectionRequest = ++providerSelectionSequence.current;
      const effortRequest = effortSelectionSequence.current;
      setError(null);
      try {
        if (
          providerId === CHATGPT_PLAN_PROVIDER &&
          !planCatalogSlugs.includes(model)
        ) {
          return;
        }
        if (providerId !== committedSelection.current.provider) {
          await setSetting(SELECTED_PROVIDER_KEY, providerId);
          if (selectionRequest !== providerSelectionSequence.current) {
            return;
          }
        }
        const persisted = await persistSelectedModel(model, selectionRequest);
        if (!persisted || selectionRequest !== providerSelectionSequence.current) {
          return;
        }
        // Commit provider and model atomically in one React batch so downstream
        // surfaces (ModelPicker, ContextRing, ContextTab) never observe a split pair.
        setSelectedProvider(providerId);
        setSelectedModel(model);
        const resolvedCap = await loadModelCapabilitiesIfMissing(
          providerId,
          model
        );
        await reconcileEffortForCapabilities(
          resolvedCap,
          selectionRequest,
          effortRequest
        );
      } catch (e) {
        if (selectionRequest === providerSelectionSequence.current) {
          setError(toCommandError(e));
        }
      }
    },
    [
      planCatalogSlugs,
      loadModelCapabilitiesIfMissing,
      persistSelectedModel,
      reconcileEffortForCapabilities,
    ]
  );

  const selectEffort = useCallback(
    async (effort: string | null): Promise<void> => {
      const request = ++effortSelectionSequence.current;
      setError(null);
      try {
        await setSetting(SELECTED_EFFORT_KEY, effort);
        if (request === effortSelectionSequence.current) {
          // Also supersede reads that began while this setting write was pending.
          effortSelectionSequence.current += 1;
          setSelectedEffort(effort);
        }
      } catch (e) {
        setError(toCommandError(e));
      }
    },
    []
  );

  const setCapabilityOverride = useCallback(
    async (
      connectionId: string,
      modelId: string,
      overrideSpec: ModelCapabilityOverride | null,
      scope?: SettingScope
    ): Promise<ConnectionModelCapabilities | null> => {
      setError(null);
      try {
        const revision = revisions.current.get(connectionId);
        const updated =
          overrideSpec === null
            ? await clearModelCapabilityOverride(connectionId, modelId, scope)
            : await setModelCapabilityOverride(
                connectionId,
                modelId,
                overrideSpec,
                scope
              );
        if (revision !== revisions.current.get(connectionId) || updated.connection_id !== connectionId || updated.model_id !== modelId) return null;
        setCapabilities((prev) => {
          const key = capabilityKey(updated.connection_id, updated.model_id);
          const filtered = prev.filter(
            (c) => capabilityKey(c.connection_id, c.model_id) !== key
          );
          return [...filtered, updated];
        });
        return updated;
      } catch (e) {
        setError(toCommandError(e));
        return null;
      }
    },
    []
  );

  const clearCapabilityOverride = useCallback(
    async (
      connectionId: string,
      modelId: string,
      scope?: SettingScope
    ): Promise<ConnectionModelCapabilities | null> =>
      setCapabilityOverride(connectionId, modelId, null, scope),
    [setCapabilityOverride]
  );

  const refreshModelMetadata = useCallback(
    async (id: string): Promise<void> => {
      if (pendingDiscovery.current.has(id) || id === CHATGPT_PLAN_PROVIDER) return;
      const revision = advance(id);
      pendingDiscovery.current.add(id);
      setChecking(new Set(pendingDiscovery.current));
      setError(null);
      try {
        const result = await discoverProviderModels(id);
        if (revision !== revisions.current.get(id)) return;
        if (result.discarded_stale) {
          // Revoke before awaiting IPC. A discarded response may be the only
          // notification that an account changed outside this application.
          invalidateDiscovery(id);
          await reloadProviderState("readiness");
          return;
        }
        const { snapshot, capabilities: rows } = result;
        if (snapshot.connection_id !== id || snapshot.identity.connection_id !== id ||
          rows.some((row) => row.connection_id !== id)) return;
        // The native outcome is the whole reconciled connection, including
        // overrides and same-identity stale rows. Publish in one React batch.
        setDiscovery((old) => ({ ...old, [id]: snapshot }));
        setCapabilities((old) => [...old.filter((row) => row.connection_id !== id), ...rows]);
      } catch {
        if (revision !== revisions.current.get(id)) return;
        setDiscovery((old) => old[id] ? {
          ...old, [id]: { ...old[id], authorization_failure: authorizationFailure(old[id]), status: "offline", is_stale: old[id].fetched_at != null },
        } : old);
        setCapabilities((old) => old.map((row) => row.connection_id === id && row.fetched_at != null
          ? { ...row, is_stale: true } : row));
        setError({ kind: "unknown", message: tr(getLocale(), "common.backendUnreachable") });
      } finally {
        if (revision === revisions.current.get(id)) {
          advance(id);
          pendingDiscovery.current.delete(id);
          setChecking(new Set(pendingDiscovery.current));
          if (isLocalProvider(id)) await refreshLocalSetup();
        }
      }
    }, [advance, invalidateDiscovery, refreshLocalSetup, reloadProviderState]
  );

  const saveLocalEndpoint = useCallback(
    async (provider: LocalProviderId, url: string): Promise<boolean> => {
      beginSetupWrite();
      setError(null);
      const trimmed = url.trim();
      try {
        await setSetting(
          localBaseUrlSettingKey(provider),
          trimmed === "" ? null : trimmed
        );
        invalidateDiscovery(provider);
        // Discard the old receipt immediately once the settings write succeeds.
        localSetupSequence.current += 1;
        setReadyLocalProviders((prev) => prev.filter((name) => name !== provider));
        const def = supported.find((p) => p.name === provider);
        const isConfigured = configuredProviders.some(
          (p) => p.name === provider
        );
        if (def && !isConfigured) {
          await createProvider(def.name, def.display_name).catch(() => null);
        }
        const endpoint = trimmed || LOCAL_PROVIDER_DEFAULT_URLS[provider];
        setLocalEndpoints((prev) => ({ ...prev, [provider]: endpoint }));
        return true;
      } catch (e) {
        setError(toCommandError(e));
        return false;
      } finally {
        await finishSetupWrite();
      }
    },
    [supported, configuredProviders, beginSetupWrite, finishSetupWrite, invalidateDiscovery]
  );

  const testLocalConnection = useCallback(
    async (
      provider: LocalProviderId,
      urlOverride?: string | null
    ): Promise<ConnectionTestResult> => {
      beginSetupWrite();
      setError(null);
      const trimmedOverride = urlOverride?.trim() || null;
      try {
        const revision = revisions.current.get(provider);
        const result = await testProviderConnection(provider, trimmedOverride);
        if (revision !== revisions.current.get(provider)) return result;
        if (result.ok) {
          const def = supported.find((p) => p.name === provider);
          const isConfigured = configuredProviders.some(
            (p) => p.name === provider
          );
          if (def && !isConfigured) {
            await createProvider(def.name, def.display_name).catch(() => null);
          }
        }
        const refreshedCaps = await listModelCapabilities().catch(() => null);
        if (refreshedCaps && revision === revisions.current.get(provider)) {
          setCapabilities((old) => [...old.filter((c) => c.connection_id !== provider),
            ...refreshedCaps.filter((c) => c.connection_id === provider)]);
        }
        return result;
      } finally {
        await finishSetupWrite();
      }
    },
    [supported, configuredProviders, beginSetupWrite, finishSetupWrite]
  );

  const saveCompatConfig = useCallback(
    async (config: CompatConfig): Promise<boolean> => {
      if (compatWritePending.current) return false;
      compatWritePending.current = true;
      beginSetupWrite(true);
      const selectionRequest = providerSelectionSequence.current;
      const form = activeCompatForm.current;
      const formRequest = ++compatFormSequence.current;
      const ownsForm = () => form !== null &&
        activeCompatForm.current === form &&
        formRequest === compatFormSequence.current;
      const canApplyGlobalModel = () => form?.updatesGlobalModel === true &&
        ownsForm() && selectionRequest === providerSelectionSequence.current;
      setCompatSaving(true);
      setError(null);
      try {
        await persistCompatConfig(config);
        // Model/tool-support edits keep the same endpoint identity natively, so
        // retain any active authorization denial until a coherent snapshot arrives.
        invalidateDiscovery(OPENAI_COMPAT_PROVIDER, true);
        const revision = revisions.current.get(OPENAI_COMPAT_PROVIDER);
        const savedCfg = await getCompatConfig().catch(() => config);
        // A model pick does not replace the open Settings form. Publish
        // saved configuration to that same form, independent of Composer.
        if (ownsForm()) {
          compatFormHydrated.current = true;
          setCompatConfig(savedCfg);
          setCompatConfigForm(form);
        }
        const nextModel = config.model.trim();
        if (
          nextModel &&
          selectedProvider === OPENAI_COMPAT_PROVIDER &&
          canApplyGlobalModel()
        ) {
          const persisted = await persistSelectedModel(nextModel, selectionRequest, canApplyGlobalModel);
          // Once dispatched, a successful write belongs to the active
          // Composer selection even if its initiating form has since closed.
          if (!persisted || selectionRequest !== providerSelectionSequence.current) return true;
          setSelectedModel(nextModel);
          const single = await getModelCapabilities(
            OPENAI_COMPAT_PROVIDER,
            nextModel
          ).catch(() => null);
          if (single?.connection_id === OPENAI_COMPAT_PROVIDER && single.model_id === nextModel && revision === revisions.current.get(OPENAI_COMPAT_PROVIDER)) {
            setCapabilities((prev) => {
              const byKey = new Map(
                prev.map((c) => [capabilityKey(c.connection_id, c.model_id), c])
              );
              byKey.set(
                capabilityKey(single.connection_id, single.model_id),
                single
              );
              return Array.from(byKey.values());
            });
          }
        }
        return true;
      } catch (e) {
        setError(toCommandError(e));
        return false;
      } finally {
        compatWritePending.current = false;
        await finishSetupWrite();
        setCompatSaving(false);
      }
    },
    [selectedProvider, beginSetupWrite, finishSetupWrite, persistSelectedModel, invalidateDiscovery]
  );
  const connect = useCallback(
    async (
      name: string,
      displayName: string,
      credential: string
    ): Promise<boolean> => {
      beginSetupWrite(name === OPENAI_COMPAT_PROVIDER);
      setWorking(true);
      setError(null);
      try {
        const configured = configuredProviders.some(
          (provider) => provider.name === name
        );
        if (!configured) {
          await createProvider(name, displayName);
        }
        if (credentialedNames.has(name)) {
          await updateProviderCredential(name, credential);
        } else {
          await addProviderCredential(name, credential);
        }
        invalidateDiscovery(name);
        void refreshModelMetadata(name);
        return true;
      } catch (e) {
        setError(toCommandError(e));
        return false;
      } finally {
        await finishSetupWrite();
        setWorking(false);
      }
    },
    [configuredProviders, credentialedNames, beginSetupWrite, finishSetupWrite, invalidateDiscovery, refreshModelMetadata]
  );

  const clearDisconnectedSelection = useCallback(async (name: string, request: number) => {
    if (selectedProvider !== name || request !== providerSelectionSequence.current) return;
    await setSetting(SELECTED_PROVIDER_KEY, null);
    const persisted = await persistSelectedModel(null, request);
    if (persisted && request === providerSelectionSequence.current) {
      setSelectedProvider(null);
      setSelectedModel(null);
    }
  }, [selectedProvider, persistSelectedModel]);

  const disconnect = useCallback(
    async (name: string): Promise<void> => {
      beginSetupWrite(name === OPENAI_COMPAT_PROVIDER);
      setWorking(true);
      setError(null);
      try {
        if (isLocalProvider(name)) {
          // Removing a retained key leaves the local endpoint and selection intact.
          await removeProviderCredential(name);
          invalidateDiscovery(name);
          return;
        }
        // Clear the persisted selection first so it never points at a removed
        // provider (a selection is only valid while the provider is usable).
        await clearDisconnectedSelection(name, providerSelectionSequence.current);
        await removeProviderCredential(name);
        invalidateDiscovery(name);
        const def = configuredProviders.find(
          (provider) => provider.name === name
        );
        if (def) {
          await removeProvider(def.id);
        }
      } catch (e) {
        setError(toCommandError(e));
      } finally {
        await finishSetupWrite();
        setWorking(false);
      }
    },
    [configuredProviders, beginSetupWrite, finishSetupWrite, clearDisconnectedSelection, invalidateDiscovery]
  );

  const beginOAuthAction = useCallback((kind: OAuthReconciliation["kind"]): OAuthModelCheck => {
    beginSetupWrite();
    const check = {
      action: ++oauthActionSequence.current,
      selectionRequest: providerSelectionSequence.current,
      selection: committedSelection.current,
    };
    pendingOAuthReconciliation.current = {
      check, kind, receipt: null,
      candidate: kind === "start" ? deferredPlanPreference.current : null,
      loadModelCapabilities: loadModelCapabilitiesIfMissing,
    };
    setChatGptOAuthWorking(true);
    setChatGptOAuthError(null);
    return check;
  }, [beginSetupWrite, loadModelCapabilitiesIfMissing]);

  const publishOAuthAction = useCallback((action: number, status: ChatGptOAuthStatus): boolean => {
    if (action !== oauthActionSequence.current || typeof status?.connected !== "boolean") return false;
    oauthCommandStatus.current = status;
    const pending = pendingOAuthReconciliation.current;
    if (pending?.check.action === action) pending.receipt = status;
    publishChatGptOAuthStatus(status);
    return true;
  }, [publishChatGptOAuthStatus]);

  const finishOAuthAction = useCallback(async (action: number) => {
    await finishSetupWrite();
    if (action === oauthActionSequence.current) setChatGptOAuthWorking(false);
  }, [finishSetupWrite]);

  const authorizeChatGpt = useCallback(async (
    authorize: () => Promise<ChatGptOAuthStatus>,
    kind: "start" | "refresh",
  ): Promise<boolean> => {
    const { action } = beginOAuthAction(kind);
    try {
      const status = await authorize();
      publishOAuthAction(action, status);
      return true;
    } catch (error) {
      if (action === oauthActionSequence.current) setChatGptOAuthError(toCommandError(error));
      return false;
    } finally {
      await finishOAuthAction(action);
    }
  }, [beginOAuthAction, publishOAuthAction, finishOAuthAction]);

  const startChatGptOAuth = useCallback(() => authorizeChatGpt(chatgptOAuthStart, "start"), [authorizeChatGpt]);
  const refreshChatGptOAuth = useCallback(() => authorizeChatGpt(chatgptOAuthRefresh, "refresh"), [authorizeChatGpt]);

  const disconnectChatGptOAuth = useCallback(async (): Promise<void> => {
    const { action, selectionRequest } = beginOAuthAction("disconnect");
    deferredPlanPreference.current = null;
    try {
      await chatgptOAuthDisconnect();
      publishOAuthAction(action, OAUTH_DISCONNECTED);
      if (action === oauthActionSequence.current) {
        await clearDisconnectedSelection(CHATGPT_PLAN_PROVIDER, selectionRequest);
      }
    } catch (error) {
      if (action === oauthActionSequence.current) setChatGptOAuthError(toCommandError(error));
    } finally {
      await finishOAuthAction(action);
    }
  }, [clearDisconnectedSelection, beginOAuthAction, publishOAuthAction, finishOAuthAction]);

  const upsertPersonalProvider = useCallback(
    async (
      input: PersonalProviderInput
    ): Promise<{
      ok: boolean;
      snapshot?: PersonalProvidersSnapshot;
      error?: CommandError;
    }> => {
      beginSetupWrite();
      setPersonalProvidersSaving(true);
      setError(null);
      const previous = personalProviders.find((p) => p.id === input.id);
      try {
        const snapshot = await upsertPersonalProviderIpc(
          input,
          personalRevisionRef.current
        );
        publishPersonalSnapshot(snapshot);
        const updated = snapshot.providers.find((p) => p.id === input.id);
        if (
          !previous ||
          previous.effective_chat_url !== updated?.effective_chat_url ||
          previous.endpoint_mode !== updated?.endpoint_mode
        ) {
          invalidateDiscovery(input.id);
        }
        return { ok: true, snapshot };
      } catch (e) {
        return { ok: false, error: toCommandError(e) };
      } finally {
        await finishSetupWrite();
        setPersonalProvidersSaving(false);
      }
    },
    [
      beginSetupWrite,
      finishSetupWrite,
      invalidateDiscovery,
      personalProviders,
      publishPersonalSnapshot,
    ]
  );

  const deletePersonalProvider = useCallback(
    async (
      providerId: string
    ): Promise<{
      ok: boolean;
      snapshot?: PersonalProvidersSnapshot;
      error?: CommandError;
    }> => {
      beginSetupWrite();
      setPersonalProvidersSaving(true);
      setError(null);
      try {
        await clearDisconnectedSelection(
          providerId,
          providerSelectionSequence.current
        );
        const snapshot = await deletePersonalProviderIpc(
          providerId,
          personalRevisionRef.current
        );
        publishPersonalSnapshot(snapshot);
        invalidateDiscovery(providerId);
        return { ok: true, snapshot };
      } catch (e) {
        return { ok: false, error: toCommandError(e) };
      } finally {
        await finishSetupWrite();
        setPersonalProvidersSaving(false);
      }
    },
    [
      beginSetupWrite,
      clearDisconnectedSelection,
      finishSetupWrite,
      invalidateDiscovery,
      publishPersonalSnapshot,
    ]
  );

  const reloadPersonalProviders =
    useCallback(async (): Promise<PersonalProvidersSnapshot | null> => {
      beginSetupWrite();
      setPersonalProvidersSaving(true);
      setError(null);
      try {
        const snapshot = await reloadPersonalProvidersIpc();
        publishPersonalSnapshot(snapshot);
        return snapshot;
      } catch (e) {
        setError(toCommandError(e));
        return null;
      } finally {
        await finishSetupWrite();
        setPersonalProvidersSaving(false);
      }
    }, [beginSetupWrite, finishSetupWrite, publishPersonalSnapshot]);

  const importPersonalProvidersJson = useCallback(
    async (
      rawJson: string
    ): Promise<{
      ok: boolean;
      snapshot?: PersonalProvidersSnapshot;
      error?: CommandError;
    }> => {
      beginSetupWrite();
      setPersonalProvidersSaving(true);
      setError(null);
      const previousById = new Map(
        personalProviders.map((p) => [p.id, p.effective_chat_url])
      );
      try {
        const snapshot = await importPersonalProvidersJsonIpc(
          rawJson,
          personalRevisionRef.current
        );
        publishPersonalSnapshot(snapshot);
        const nextById = new Map(
          snapshot.providers.map((p) => [p.id, p.effective_chat_url])
        );
        for (const [id, url] of previousById) {
          if (!nextById.has(id) || nextById.get(id) !== url) {
            invalidateDiscovery(id);
          }
        }
        return { ok: true, snapshot };
      } catch (e) {
        return { ok: false, error: toCommandError(e) };
      } finally {
        await finishSetupWrite();
        setPersonalProvidersSaving(false);
      }
    },
    [
      beginSetupWrite,
      finishSetupWrite,
      invalidateDiscovery,
      personalProviders,
      publishPersonalSnapshot,
    ]
  );

  const previewPersonalProviderEndpoint = useCallback(
    async (
      baseUrl: string,
      endpointMode: EndpointMode
    ): Promise<PersonalEndpointPreview> => {
      try {
        const preview = await previewPersonalProviderEndpointIpc(
          baseUrl,
          endpointMode
        );
        if (preview && typeof preview.valid === "boolean") {
          return preview;
        }
      } catch {
        // Graceful fallback when running against minimal unit-test mocks.
      }
      return computeLocalEndpointPreview(baseUrl, endpointMode);
    },
    []
  );

  const personalById = useMemo(
    () => new Map(personalProviders.map((item) => [item.id, item])),
    [personalProviders]
  );

  // Memoized derivation (NEX-FE-002 audit): without this the `providers`
  // array — and therefore the whole store — is a fresh reference every
  // render, defeating the store memo below.
  const providers: ProviderStatus[] = useMemo(
    () =>
      supported.map((definition) => {
        const personalProvider = personalById.get(definition.name);
        const isConfigured = configuredProviders.some(
          (provider) => provider.name === definition.name
        );
        const credentialed =
          definition.name === CHATGPT_PLAN_PROVIDER
            ? Boolean(chatgptOAuth?.connected)
            : personalProvider
              ? personalProvider.has_credential ||
                credentialedNames.has(definition.name)
              : credentialedNames.has(definition.name);
        const effectivePlanModels =
          definition.name === CHATGPT_PLAN_PROVIDER ? visiblePlanModels(chatgptOAuth) : [];
        const models =
          definition.name === CHATGPT_PLAN_PROVIDER
            ? effectivePlanModels.map((model) => model.slug)
            : definition.models;
        const modelLabels =
          definition.name === CHATGPT_PLAN_PROVIDER &&
          effectivePlanModels.length > 0
            ? Object.fromEntries(
                effectivePlanModels.map((model) => [
                  model.slug,
                  model.display_name,
                ])
              )
            : personalProvider && personalProvider.models.length > 0
              ? Object.fromEntries(
                  personalProvider.models
                    .filter((m) => m.name)
                    .map((m) => [m.id, m.name!])
                )
              : undefined;
        const local = isLocalProvider(definition.name);
        const listed = discovery[definition.name]?.authoritative_models;
        const hasLocalModels =
          local &&
          capabilities.some((c) => c.connection_id === definition.name);
        const hasLocalEndpoint =
          isLocalProvider(definition.name) &&
          Boolean((localEndpoints[definition.name] ?? "").trim());
        const requiresReconnect = Boolean(personalProvider?.requires_reconnect);
        return {
          supported:
            definition.name === CHATGPT_PLAN_PROVIDER
              ? { ...definition, models }
              : listed != null
                ? { ...definition, models: listed }
                : definition,
          modelLabels,
          discovery: discovery[definition.name],
          checking: checking.has(definition.name),
          configured: isConfigured,
          credentialed,
          personalProvider,
          available:
            requiresReconnect || connectionBlocked(discovery[definition.name])
              ? false
              : local
                ? hasLocalModels || (isConfigured && hasLocalEndpoint)
                : isConfigured &&
                  credentialed &&
                  (definition.name !== CHATGPT_PLAN_PROVIDER ||
                    models.length > 0),
        };
      }),
    [
      supported,
      personalById,
      discovery,
      checking,
      configuredProviders,
      credentialedNames,
      chatgptOAuth,
      capabilities,
      localEndpoints,
    ]
  );

  const selectedCapabilities = useMemo(() => {
    if (!selectedProvider || !selectedModel) return null;
    return (
      capabilities.find(
        (c) =>
          c.connection_id === selectedProvider && c.model_id === selectedModel
      ) ?? null
    );
  }, [capabilities, selectedProvider, selectedModel]);

  // Memoized store identity (NEX-FE-002 audit).
  return useMemo(
    () => ({
      providers,
      selectedProvider,
      selectedModel,
      selectedEffort,
      capabilities,
      selectedCapabilities,
      localEndpoints,
      compatConfig,
      compatConfigForm,
      compatConfigLoadError,
      retryCompatConfig,
      bindCompatSettingsForm,
      compatStatus,
      compatSetupReady,
      readyLocalProviders,
      compatSaving,
      chatgptOAuth,
      chatgptOAuthWorking,
      chatgptOAuthError,
      clearChatGptOAuthError,
      personalProviders,
      personalProvidersRevision,
      personalProvidersLoadError,
      personalProvidersSaving,
      loading,
      error,
      working,
      reload,
      selectProvider,
      selectModel,
      selectProviderAndModel,
      selectEffort,
      setCapabilityOverride,
      clearCapabilityOverride,
      refreshModelMetadata,
      saveLocalEndpoint,
      testLocalConnection,
      saveCompatConfig,
      connect,
      disconnect,
      startChatGptOAuth,
      refreshChatGptOAuth,
      disconnectChatGptOAuth,
      upsertPersonalProvider,
      deletePersonalProvider,
      reloadPersonalProviders,
      importPersonalProvidersJson,
      previewPersonalProviderEndpoint,
    }),
    [
      providers,
      selectedProvider,
      selectedModel,
      selectedEffort,
      capabilities,
      selectedCapabilities,
      localEndpoints,
      compatConfig,
      compatConfigForm,
      compatConfigLoadError,
      retryCompatConfig,
      bindCompatSettingsForm,
      compatStatus,
      compatSetupReady,
      readyLocalProviders,
      compatSaving,
      chatgptOAuth,
      chatgptOAuthWorking,
      chatgptOAuthError,
      clearChatGptOAuthError,
      personalProviders,
      personalProvidersRevision,
      personalProvidersLoadError,
      personalProvidersSaving,
      loading,
      error,
      working,
      reload,
      selectProvider,
      selectModel,
      selectProviderAndModel,
      selectEffort,
      setCapabilityOverride,
      clearCapabilityOverride,
      refreshModelMetadata,
      saveLocalEndpoint,
      testLocalConnection,
      saveCompatConfig,
      connect,
      disconnect,
      startChatGptOAuth,
      refreshChatGptOAuth,
      disconnectChatGptOAuth,
      upsertPersonalProvider,
      deletePersonalProvider,
      reloadPersonalProviders,
      importPersonalProvidersJson,
      previewPersonalProviderEndpoint,
    ]
  );
}

function toCommandError(error: unknown): CommandError {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as CommandError).kind === "string" &&
    typeof (error as CommandError).message === "string"
  ) {
    return {
      kind: (error as CommandError).kind,
      message: (error as CommandError).message,
    };
  }
  if (typeof error === "string") return { kind: "unknown", message: error };
  if (error instanceof Error)
    return { kind: "unknown", message: error.message };
  return { kind: "unknown", message: tr(getLocale(), "common.dbUnreachable") };
}
