//! Provider IPC area (AC-205): provider metadata and supported-model
//! definitions, the OpenAI-compatible endpoint configuration
//! (commands/compat.rs), and keyring credential presence probes
//! (commands/credentials.rs).

import { invoke } from "./core";
import type { SettingScope } from "./settings";

// ---- Providers -------------------------------------------------------
// Provider metadata (non-sensitive) and supported-provider/model definitions.

/** A configured provider row (`providers` table, DATABASE.md §7.5). */
export interface ProviderDef {
  id: number;
  name: string;
  display_name: string;
}

/** A build-supported provider with its hardcoded supported models
 * (DATABASE.md §7.5). Exposed by the backend so the UI never invents
 * providers or models. */
export interface SupportedProvider {
  name: string;
  display_name: string;
  models: string[];
}

/** List all configured providers (metadata only) via `list_providers`. */
export function listProviders(): Promise<ProviderDef[]> {
  return invoke<ProviderDef[]>("list_providers");
}

/** List the providers supported by this build, with their models. */
export function supportedProviders(): Promise<SupportedProvider[]> {
  return invoke<SupportedProvider[]>("supported_providers");
}

/** Register a new provider definition (FR-004). Backend rejects duplicates. */
export function createProvider(
  name: string,
  displayName: string
): Promise<number> {
  return invoke<number>("create_provider", { name, displayName });
}

/** Remove a provider definition by id (FR-004 / provider configuration). */
export function removeProvider(id: number): Promise<void> {
  return invoke<void>("remove_provider", { id });
}

/** Known local provider names with authoritative backend setup readiness. */
export function listReadyLocalProviders(): Promise<string[]> {
  return invoke("list_ready_local_providers");
}

/** Report whether a provider is configured and has stored credentials. */
export function isProviderAvailable(name: string): Promise<boolean> {
  return invoke<boolean>("is_provider_available", { name });
}

/** Local health verdict for one provider (`provider_health`, WS-A.5).
 * Local-only: no network probe — `healthy` means locally ready to serve. */
export type ProviderHealthStatus =
  "healthy" | "degraded" | "unreachable" | "unknown";

/** Local health snapshot for one provider. Metadata only — presence booleans
 * plus a `last_checked` Unix-seconds timestamp; never a credential value.
 * `last_checked` is `0` only when the backend clock was unavailable: render
 * it as "unknown", never as the epoch. */
export interface ProviderHealth {
  provider: string;
  status: ProviderHealthStatus;
  has_configuration: boolean;
  has_credential: boolean;
  last_checked: number; // seconds since unix epoch
}

/** Probe the local health of one provider via `provider_health`. */
export function providerHealth(name: string): Promise<ProviderHealth> {
  return invoke<ProviderHealth>("provider_health", { name });
}

// ---- OpenAI-compatible endpoint (custom base URL) ----------------------
// The endpoint metadata (base URL, model, organization, headers) is plain
// settings; the API key stays in the OS keyring under `openai_compat` and
// only its presence is ever exposed.

/** User configuration for the generic OpenAI-compatible endpoint
 * (`openai_compat`). Field names mirror the Rust struct (snake_case).
 * Carries no secret — the key is keyring-only. */
export interface CompatConfig {
  base_url: string;
  model: string;
  organization: string | null;
  headers: [string, string][];
  supports_tools: boolean;
}

/** UI-facing status of the OpenAI-compatible endpoint: presence booleans
 * plus readiness. Carries metadata only — never a secret value. */
export interface CompatStatus {
  has_base_url: boolean;
  base_url_valid: boolean;
  has_model: boolean;
  has_organization: boolean;
  header_count: number;
  has_credential: boolean;
  ready: boolean;
}

/** Read the stored OpenAI-compatible endpoint configuration. */
export function getCompatConfig(): Promise<CompatConfig> {
  return invoke<CompatConfig>("get_compat_config");
}

/** Persist the OpenAI-compatible endpoint configuration. The backend
 * validates it and rejects it unchanged on failure. */
export function setCompatConfig(config: CompatConfig): Promise<void> {
  return invoke<void>("set_compat_config", { config });
}

/** Report the UI-facing status (presence booleans + readiness) of the
 * OpenAI-compatible endpoint. */
export function compatStatus(): Promise<CompatStatus> {
  return invoke<CompatStatus>("compat_status");
}

// ---- Credentials -----------------------------------------------------
// Values stay in the OS secure keyring; only presence is ever exposed.

/** Whether `provider` has a stored keyring credential (never the value). */
export function hasProviderCredential(provider: string): Promise<boolean> {
  return invoke<boolean>("has_provider_credential", { provider });
}

/** Store a new keyring credential for `provider` (FR-014). */
export function addProviderCredential(
  provider: string,
  credential: string
): Promise<void> {
  return invoke<void>("add_provider_credential", { provider, credential });
}

/** Update the stored keyring credential for `provider` (FR-014). */
export function updateProviderCredential(
  provider: string,
  credential: string
): Promise<void> {
  return invoke<void>("update_provider_credential", { provider, credential });
}

/** Remove the stored keyring credential for `provider` (no-op if absent). */
export function removeProviderCredential(provider: string): Promise<void> {
  return invoke<void>("remove_provider_credential", { provider });
}

// ---- Opt-in ChatGPT Plus/Pro OAuth (`S11-11a`) -------------------------
// Tokens live strictly in the OS secure keyring; IPC only carries status.

/** Secret-free connection status for opt-in ChatGPT Plus/Pro OAuth. */
export interface ChatGptOAuthStatus {
  connected: boolean;
  has_refresh_token: boolean;
  expires_at: number | null;
  connected_at: number | null;
  auth_mode: "oauth" | "none";
  problem:
    | "cleanup_required"
    | "other_instance"
    | "reauthorization_required"
    | null;
  models: { slug: string; display_name: string }[];
}

/** Read secret-free ChatGPT OAuth status from the OS keyring. */
export function chatgptOAuthStatus(): Promise<ChatGptOAuthStatus> {
  return invoke<ChatGptOAuthStatus>("chatgpt_oauth_status");
}

/** Start interactive opt-in ChatGPT Plus/Pro OAuth 2.0 + PKCE sign-in. */
export function chatgptOAuthStart(): Promise<ChatGptOAuthStatus> {
  return invoke<ChatGptOAuthStatus>("chatgpt_oauth_start");
}

/** Refresh stored ChatGPT OAuth tokens in the OS keyring. */
export function chatgptOAuthRefresh(): Promise<ChatGptOAuthStatus> {
  return invoke<ChatGptOAuthStatus>("chatgpt_oauth_refresh");
}

/** Disconnect opt-in ChatGPT OAuth (removes keyring tokens; keeps API keys). */
export function chatgptOAuthDisconnect(): Promise<void> {
  return invoke<void>("chatgpt_oauth_disconnect");
}

// ---- (connection_id, model_id) Capability Catalog & Provenance --------

export type CapabilityProvenance =
  "manual_override" | "api_metadata" | "built_in_catalog" | "unknown";

export type ContextWindowSemantics = "combined" | "separate_input";

export interface CapabilityFieldProvenance {
  context_window: CapabilityProvenance;
  max_output_tokens: CapabilityProvenance;
  supported_efforts: CapabilityProvenance;
  supports_thinking: CapabilityProvenance;
  supports_attachments: CapabilityProvenance;
  supports_tools: CapabilityProvenance;
}

export interface HeuristicCapabilityHints {
  family: string;
  context_window: number;
  max_output_tokens: number;
  supported_efforts: string[];
  supports_thinking: boolean;
  supports_attachments: boolean;
  supports_tools: boolean;
}

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ConnectionModelCapabilities {
  connection_id: string;
  model_id: string;
  context_window: number | null;
  context_window_semantics?: ContextWindowSemantics | null;
  max_output_tokens: number | null;
  supported_efforts: string[];
  reported_effort_evidence?: string[];
  supports_thinking: boolean;
  supports_attachments: boolean;
  supports_tools: boolean;
  provenance: CapabilityProvenance;
  field_provenance?: CapabilityFieldProvenance;
  heuristic_hints?: HeuristicCapabilityHints | null;
  has_manual_override: boolean;
  /** Unix seconds when API metadata contributing to this model was fetched. */
  fetched_at?: number | null;
  /** True when cached API metadata survived a transient failure or exceeded TTL. */
  is_stale?: boolean;
}

/** Authentication mechanism category for a connection (kept distinct per PR 04). */
export type ConnectionAuthKind = "remote_api_key" | "oauth" | "local_server";

/** Complete ten-state connection & credential discovery status taxonomy. */
export type ConnectionDiscoveryStatus =
  | "no_credentials"
  | "saved"
  | "checking"
  | "catalog_reachable"
  | "verified"
  | "rejected_credentials"
  | "forbidden_scope"
  | "rate_limited"
  | "offline"
  | "unsupported_discovery";

/** Completeness of the latest discovery attempt for a connection identity. */
export type DiscoveryCompletenessState =
  | "none"
  | "complete"
  | "partial"
  | "unsupported";

/** Strictly non-secret connection identity binding for discovery & cache entries. */
export interface ConnectionIdentity {
  connection_id: string;
  normalized_destination: string;
  credential_generation: number;
  protocol: string;
  account_scope: string;
}

/** Secret-free snapshot of a connection's discovery, freshness, and auth state. */
export interface ConnectionDiscoverySnapshot {
  connection_id: string;
  auth_kind: ConnectionAuthKind;
  identity: ConnectionIdentity;
  status: ConnectionDiscoveryStatus;
  authorization_failure?: "rejected_credentials" | "forbidden_scope" | null;
  completeness: DiscoveryCompletenessState;
  authoritative_models?: string[] | null;
  discovered_count: number;
  fetched_at?: number | null;
  is_stale: boolean;
  retry_after_secs?: number | null;
  origin_requires_reconnect: boolean;
  hint?: string | null;
}

/** Full result returned by `discover_provider_models` for atomic UI reconciliation. */
export interface ConnectionDiscoveryOutcome {
  snapshot: ConnectionDiscoverySnapshot;
  capabilities: ConnectionModelCapabilities[];
  discarded_stale: boolean;
}

export interface ModelCapabilityOverride {
  context_window?: number | null;
  max_output_tokens?: number | null;
  supported_efforts?: string[] | null;
  supports_thinking?: boolean | null;
  supports_attachments?: boolean | null;
  supports_tools?: boolean | null;
}

/** Resolve capabilities for `(connectionId, modelId)` using strict precedence:
 * `ManualOverride > ApiMetadata > BuiltInCatalog > Unknown`. */
export function getModelCapabilities(
  connectionId: string,
  modelId: string
): Promise<ConnectionModelCapabilities> {
  return invoke<ConnectionModelCapabilities>("get_model_capabilities", {
    connectionId,
    modelId,
  });
}

/** List resolved capabilities across all supported connections and models. */
export function listModelCapabilities(): Promise<
  ConnectionModelCapabilities[]
> {
  return invoke<ConnectionModelCapabilities[]>("list_model_capabilities");
}

/** Persist or clear a user manual capability override for `(connectionId, modelId)`. */
export function setModelCapabilityOverride(
  connectionId: string,
  modelId: string,
  overrideSpec: ModelCapabilityOverride | null,
  scope?: SettingScope
): Promise<ConnectionModelCapabilities> {
  return invoke<ConnectionModelCapabilities>("set_model_capability_override", {
    connectionId,
    modelId,
    overrideSpec,
    scope: scope ?? null,
  });
}

/** Clear a manual capability override for `(connectionId, modelId)` in `scope`. */
export function clearModelCapabilityOverride(
  connectionId: string,
  modelId: string,
  scope?: SettingScope
): Promise<ConnectionModelCapabilities> {
  return invoke<ConnectionModelCapabilities>(
    "clear_model_capability_override",
    {
      connectionId,
      modelId,
      scope: scope ?? null,
    }
  );
}

/** Refresh zero-token `/models` metadata from the provider API for `connectionId`. */
export function refreshProviderModelMetadata(
  connectionId: string
): Promise<ConnectionModelCapabilities[]> {
  return invoke<ConnectionModelCapabilities[]>(
    "refresh_provider_model_metadata",
    { connectionId }
  );
}

/** Return local-only (zero HTTP) connection discovery & credential status snapshots. */
export function listConnectionDiscoveryStates(): Promise<
  ConnectionDiscoverySnapshot[]
> {
  return invoke<ConnectionDiscoverySnapshot[]>(
    "list_connection_discovery_states"
  );
}

/** Run one bounded, cancellable, coalesced zero-token discovery for `connectionId`. */
export function discoverProviderModels(
  connectionId: string
): Promise<ConnectionDiscoveryOutcome> {
  return invoke<ConnectionDiscoveryOutcome>("discover_provider_models", {
    connectionId,
  });
}

/** Secret-free diagnostic category returned by `test_provider_connection`. */
export type ConnectionTestCategory =
  | "ok"
  | "auth_failed"
  | "timeout"
  | "dns_or_proxy"
  | "tls_error"
  | "not_running"
  | "http_error";

/** Secret-free diagnostic result returned by `test_provider_connection`. */
export interface ConnectionTestResult {
  ok: boolean;
  latency_ms: number;
  discovered_count: number;
  category: ConnectionTestCategory;
  hint: string;
  auth_status?: ConnectionDiscoveryStatus;
  completeness?: DiscoveryCompletenessState;
  is_stale?: boolean;
}

/** Probe a provider connection with a 10s timeout and return secret-free diagnostics. */
export function testProviderConnection(
  connectionId: string,
  compatUrl?: string | null
): Promise<ConnectionTestResult> {
  return invoke<ConnectionTestResult>("test_provider_connection", {
    connectionId,
    compatUrl: compatUrl ?? null,
  });
}

// ---- Personal Declarative Multi-Provider Connections (Stage 16 PR 05) --
// Non-secret declarative configuration persisted in `<app_data>/providers.json`.
// API keys remain exclusively in the OS keyring keyed by stable connection ID.

/** Wire protocol supported by personal declarative custom connections. */
export type PersonalProviderProtocol = "openai-chat";

/** Explicit URL resolution mode for personal custom provider endpoints. */
export type EndpointMode = "base_url" | "full_url";

/** One manually declared model on a personal custom connection. */
export interface PersonalModelSpec {
  id: string;
  name?: string | null;
}

/** Input payload for creating or updating one personal custom connection. */
export interface PersonalProviderInput {
  id: string;
  name: string;
  protocol?: PersonalProviderProtocol;
  endpoint_mode?: EndpointMode;
  base_url: string;
  models?: PersonalModelSpec[];
  supports_tools?: boolean;
  organization?: string | null;
}

/** Secret-free view of one personal custom connection. */
export interface PersonalProviderView {
  id: string;
  name: string;
  protocol: PersonalProviderProtocol;
  endpoint_mode: EndpointMode;
  base_url: string;
  effective_chat_url: string;
  effective_models_url?: string | null;
  models: PersonalModelSpec[];
  supports_tools: boolean;
  organization?: string | null;
  has_credential: boolean;
  requires_reconnect: boolean;
}

/** Secret-free field-level validation or reload diagnostic. */
export interface PersonalConfigErrorInfo {
  code: string;
  field?: string | null;
  message: string;
}

/** Secret-free snapshot of the active personal custom provider registry. */
export interface PersonalProvidersSnapshot {
  version: number;
  revision: string;
  providers: PersonalProviderView[];
  load_error?: PersonalConfigErrorInfo | null;
}

/** Secret-free preview of the effective chat and discovery endpoints. */
export interface PersonalEndpointPreview {
  valid: boolean;
  endpoint_mode: EndpointMode;
  normalized_origin?: string | null;
  effective_chat_url?: string | null;
  effective_models_url?: string | null;
  is_loopback: boolean;
  error?: PersonalConfigErrorInfo | null;
}

/** List all active personal custom provider connections and any load diagnostic. */
export function listPersonalProviders(): Promise<PersonalProvidersSnapshot> {
  return invoke<PersonalProvidersSnapshot>("list_personal_providers");
}

/** Validate and atomically create or update a personal custom provider connection. */
export function upsertPersonalProvider(
  provider: PersonalProviderInput,
  expectedRevision?: string | null
): Promise<PersonalProvidersSnapshot> {
  return invoke<PersonalProvidersSnapshot>("upsert_personal_provider", {
    provider,
    expectedRevision: expectedRevision ?? null,
  });
}

/** Atomically delete a personal custom provider connection by stable ID. */
export function deletePersonalProvider(
  providerId: string,
  expectedRevision?: string | null
): Promise<PersonalProvidersSnapshot> {
  return invoke<PersonalProvidersSnapshot>("delete_personal_provider", {
    providerId,
    expectedRevision: expectedRevision ?? null,
  });
}

/** Safely reload `providers.json` from disk, preserving last-known-good on error. */
export function reloadPersonalProviders(): Promise<PersonalProvidersSnapshot> {
  return invoke<PersonalProvidersSnapshot>("reload_personal_providers");
}

/** Validate and atomically import a complete declarative `providers.json` document. */
export function importPersonalProvidersJson(
  rawJson: string,
  expectedRevision?: string | null
): Promise<PersonalProvidersSnapshot> {
  return invoke<PersonalProvidersSnapshot>("import_personal_providers_json", {
    rawJson,
    expectedRevision: expectedRevision ?? null,
  });
}

/** Preview the effective chat and discovery URLs for a candidate endpoint without network I/O. */
export function previewPersonalProviderEndpoint(
  baseUrl: string,
  endpointMode: EndpointMode
): Promise<PersonalEndpointPreview> {
  return invoke<PersonalEndpointPreview>(
    "preview_personal_provider_endpoint",
    {
      baseUrl,
      endpointMode,
    }
  );
}
