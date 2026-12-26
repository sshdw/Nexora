//! Store tests for `useProviders` (AC-211 minimum set, review 03 §6.3 item 3
//! — one of the two core-flow hooks).
//!
//! Pins the documented contract: the load composes supported providers,
//! configured rows, credential presence (presence only — values never leave
//! the keyring), and the persisted selection, with stale or hand-edited
//! selection values falling back to no selection while a syntactically valid
//! custom model ID persists. Writes: `selectProvider` persists the provider
//! and drops a model the new provider cannot serve unless it is custom-ID
//! valid, `connect` registers the provider only when needed and picks
//! add vs update from credential presence, and `disconnect` clears the
//! selection it is removing before removing credential + provider row.
//! `isCustomModelId` mirrors the backend rule exactly.

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatGptOAuthStatus,
  CompatStatus,
  ConnectionDiscoveryOutcome,
  ConnectionDiscoveryStatus,
  ConnectionModelCapabilities,
  EndpointMode,
  PersonalProviderInput,
  PersonalProvidersSnapshot,
  PersonalProviderView,
} from "./tauri";

import {
  computeLocalEndpointPreview,
  connectionBlocked,
  formatLocalGroupName,
  isCustomModelId,
  isLocalProvider,
  mergeConnectionModels,
  providerStatusLabel,
  providerStatusTone,
  useProviders,
  validateCompatBaseUrl,
} from "./useProviders";
import { tr } from "./strings";

const { mockInvoke, failNext, state } = vi.hoisted(() => {
  const failNext = { command: "" };
  const state = {
    supported: [
      {
        name: "openai",
        display_name: "OpenAI",
        models: ["gpt-5.2", "gpt-5.2-mini"],
      },
      {
        name: "anthropic",
        display_name: "Anthropic",
        models: ["claude-sonnet-4"],
      },
    ],
    configured: [{ id: 7, name: "openai", display_name: "OpenAI" }],
    credentialed: new Set<string>(["openai"]),
    settings: new Map<string, string | null>([
      ["provider.selected", "openai"],
      ["provider.model", "gpt-5.2"],
    ]),
    capabilities: [] as {
      connection_id: string;
      model_id: string;
      context_window: number | null;
      max_output_tokens: number | null;
      supported_efforts: string[];
      supports_thinking: boolean;
      supports_attachments: boolean;
      supports_tools: boolean;
      provenance: string;
      has_manual_override: boolean;
    }[],
    chatgptOAuth: {
      connected: false,
      has_refresh_token: false,
      expires_at: null as number | null,
      connected_at: null as number | null,
      auth_mode: "none" as "oauth" | "none",
      problem: null as
        | "cleanup_required"
        | "other_instance"
        | "reauthorization_required"
        | null,
      models: [] as { slug: string; display_name: string }[],
    },
    nextOAuthStart: null as Promise<void> | null,
    nextOAuthStatus: null as ChatGptOAuthStatus | null,
    nextOAuthStatusRead: null as Promise<void> | null,
    nextCredentialAdd: null as Promise<void> | null,
    nextOAuthRefreshFailure: null as (() => never) | null,
    nextOAuthDisconnectFailure: null as (() => never) | null,
    readyLocalProviders: [] as string[],
    nextCompatStatus: null as Promise<CompatStatus | null> | null,
    queuedCompatStatuses: [] as (CompatStatus | null | Promise<CompatStatus | null>)[],
    nextCompatWrite: null as Promise<void> | null,
    nextProviderListRead: null as Promise<void> | null,
    nextSupportedRead: null as Promise<void> | null,
    nextSelectedProviderRead: null as Promise<string | null> | null,
    nextSelectedProviderWrite: null as Promise<void> | null,
    nextSelectedModelWrite: null as Promise<void> | null,
    localConnectionFails: false,
    personalSnapshot: {
      version: 1,
      revision: "rev-0",
      providers: [] as PersonalProviderView[],
      load_error: null,
    } as PersonalProvidersSnapshot,
    snapshots: [] as ConnectionDiscoveryOutcome["snapshot"][],
    nextSnapshotRead: null as Promise<void> | null,
    discoveries: [] as Promise<ConnectionDiscoveryOutcome>[],
    refreshedByConnection: new Map<
      string,
      {
        connection_id: string;
        model_id: string;
        context_window: number | null;
        max_output_tokens: number | null;
        supported_efforts: string[];
        supports_thinking: boolean;
        supports_attachments: boolean;
        supports_tools: boolean;
        provenance: string;
        has_manual_override: boolean;
      }[]
    >(),
  };
  const mockInvoke = vi.fn(
    async (command: string, args?: Record<string, unknown>) => {
      if (failNext.command === command) {
        failNext.command = "";
        throw { kind: "db", message: "backend refused" };
      }
      switch (command) {
        case "supported_providers": {
          const next = state.nextSupportedRead;
          if (next) {
            state.nextSupportedRead = null;
            await next;
          }
          return JSON.parse(JSON.stringify(state.supported));
        }
        case "list_providers": {
          const snapshot = JSON.parse(JSON.stringify(state.configured));
          const next = state.nextProviderListRead;
          if (next) {
            state.nextProviderListRead = null;
            await next;
          }
          return snapshot;
        }
        case "list_ready_local_providers":
          return [...state.readyLocalProviders];
        case "get_setting": {
          const { key } = args as { key: string };
          if (key === "provider.selected" && state.nextSelectedProviderRead) {
            const pending = state.nextSelectedProviderRead;
            state.nextSelectedProviderRead = null;
            return pending;
          }
          return state.settings.get(key) ?? null;
        }
        case "set_setting": {
          const { key, value } = args as { key: string; value: string | null };
          if (key === "provider.selected" && state.nextSelectedProviderWrite) {
            const pending = state.nextSelectedProviderWrite;
            state.nextSelectedProviderWrite = null;
            await pending;
          }
          if (key === "provider.model" && state.nextSelectedModelWrite) {
            const pending = state.nextSelectedModelWrite;
            state.nextSelectedModelWrite = null;
            await pending;
          }
          if (value === null) state.settings.delete(key);
          else state.settings.set(key, value);
          return null;
        }
        case "has_provider_credential":
          return state.credentialed.has(
            (args as { provider: string }).provider
          );
        case "create_provider":
          state.configured.push({
            id: state.configured.length + 7,
            name: (args as { name: string }).name,
            display_name: (args as { displayName: string }).displayName,
          });
          return state.configured.length + 6;
        case "add_provider_credential":
        case "update_provider_credential": {
          const pending = state.nextCredentialAdd;
          state.nextCredentialAdd = null;
          if (pending) await pending;
          state.credentialed.add((args as { provider: string }).provider);
          return null;
        }
        case "remove_provider_credential":
          state.credentialed.delete((args as { provider: string }).provider);
          return null;
        case "remove_provider":
          state.configured = state.configured.filter(
            (provider) => provider.id !== (args as { id: number }).id
          );
          return null;
        case "chatgpt_oauth_status": {
          const status = JSON.parse(JSON.stringify(state.nextOAuthStatus ?? state.chatgptOAuth));
          const pending = state.nextOAuthStatusRead;
          state.nextOAuthStatus = null;
          state.nextOAuthStatusRead = null;
          if (pending) await pending;
          return status;
        }
        case "chatgpt_oauth_refresh": {
          const fail = state.nextOAuthRefreshFailure;
          state.nextOAuthRefreshFailure = null;
          if (fail) fail();
          return JSON.parse(JSON.stringify(state.chatgptOAuth));
        }
        case "chatgpt_oauth_start": {
          const pending = state.nextOAuthStart;
          state.nextOAuthStart = null;
          if (pending !== null) await pending;
          return JSON.parse(JSON.stringify(state.chatgptOAuth));
        }
        case "chatgpt_oauth_disconnect": {
          const fail = state.nextOAuthDisconnectFailure;
          state.nextOAuthDisconnectFailure = null;
          if (fail) fail();
          state.chatgptOAuth = {
            connected: false,
            has_refresh_token: false,
            expires_at: null,
            connected_at: null,
            auth_mode: "none",
            problem: null,
            models: [],
          };
          return null;
        }
        case "list_model_capabilities":
          return JSON.parse(JSON.stringify(state.capabilities));
        case "get_model_capabilities": {
          const { connectionId, modelId } = args as {
            connectionId: string;
            modelId: string;
          };
          return (
            state.capabilities.find(
              (c) => c.connection_id === connectionId && c.model_id === modelId
            ) ?? {
              connection_id: connectionId,
              model_id: modelId,
              context_window: 200_000,
              max_output_tokens: 64_000,
              supported_efforts: ["low", "medium", "high"],
              supports_thinking: true,
              supports_attachments: true,
              supports_tools: true,
              provenance: "built_in_catalog",
              has_manual_override: false,
            }
          );
        }
        case "list_connection_discovery_states": {
          const pending = state.nextSnapshotRead;
          if (pending) {
            state.nextSnapshotRead = null;
            await pending;
          }
          if (state.snapshots.length) return state.snapshots;
          return state.supported.map(({ name }) =>
            discoveryOutcome(name, [], state.credentialed.has(name) ? "saved" : "no_credentials").snapshot);
        }
        case "discover_provider_models": {
          const { connectionId } = args as { connectionId: string };
          return state.discoveries.shift() ?? discoveryOutcome(connectionId,
            (state.refreshedByConnection.get(connectionId) ?? []) as ConnectionModelCapabilities[]);
        }
        case "test_provider_connection": {
          if (state.localConnectionFails) {
            return {
              ok: false,
              latency_ms: 14,
              discovered_count: 0,
              category: "auth_failed",
              hint: "Local test failed",
            };
          }
          const { connectionId } = args as {
            connectionId: string;
            compatUrl?: string | null;
          };
          const discovered = state.refreshedByConnection.get(connectionId) ?? [];
          state.capabilities = [
            ...state.capabilities.filter((c) => c.connection_id !== connectionId),
            ...discovered,
          ];
          return {
            ok: true,
            latency_ms: 14,
            discovered_count: discovered.length,
            category: "ok",
            hint: `Connected (${discovered.length} local models discovered).`,
          };
        }
        case "list_personal_providers":
        case "reload_personal_providers":
          return JSON.parse(JSON.stringify(state.personalSnapshot));
        case "preview_personal_provider_endpoint": {
          const { baseUrl, endpointMode } = args as {
            baseUrl: string;
            endpointMode: EndpointMode;
          };
          return computeLocalEndpointPreview(baseUrl, endpointMode);
        }
        case "upsert_personal_provider": {
          const { provider } = args as {
            provider: PersonalProviderInput;
            expectedRevision: string | null;
          };
          const preview = computeLocalEndpointPreview(
            provider.base_url,
            provider.endpoint_mode ?? "base_url"
          );
          if (!preview.valid) {
            throw {
              kind: "invalidInput",
              message: preview.error?.message ?? "invalid endpoint",
            };
          }
          const view: PersonalProviderView = {
            id: provider.id,
            name: provider.name,
            protocol: "openai-chat",
            endpoint_mode: provider.endpoint_mode ?? "base_url",
            base_url: provider.base_url,
            effective_chat_url: preview.effective_chat_url ?? provider.base_url,
            effective_models_url: preview.effective_models_url ?? null,
            models: provider.models ?? [],
            supports_tools: provider.supports_tools ?? true,
            organization: provider.organization ?? null,
            has_credential: state.credentialed.has(provider.id),
            requires_reconnect: false,
          };
          const idx = state.personalSnapshot.providers.findIndex(
            (p) => p.id === view.id
          );
          if (idx >= 0) state.personalSnapshot.providers[idx] = view;
          else state.personalSnapshot.providers.push(view);
          state.personalSnapshot.revision = `rev-${state.personalSnapshot.providers.length + 1}`;
          if (!state.supported.some((p) => p.name === view.id)) {
            state.supported.push({
              name: view.id,
              display_name: view.name,
              models: view.models.map((m) => m.id),
            });
          } else {
            state.supported = state.supported.map((p) =>
              p.name === view.id
                ? { ...p, display_name: view.name, models: view.models.map((m) => m.id) }
                : p
            );
          }
          if (!state.configured.some((p) => p.name === view.id)) {
            state.configured.push({
              id: state.configured.length + 20,
              name: view.id,
              display_name: view.name,
            });
          }
          return JSON.parse(JSON.stringify(state.personalSnapshot));
        }
        case "delete_personal_provider": {
          const { providerId } = args as { providerId: string };
          state.personalSnapshot.providers =
            state.personalSnapshot.providers.filter((p) => p.id !== providerId);
          state.supported = state.supported.filter((p) => p.name !== providerId);
          state.configured = state.configured.filter((p) => p.name !== providerId);
          state.credentialed.delete(providerId);
          state.personalSnapshot.revision = "rev-deleted";
          return JSON.parse(JSON.stringify(state.personalSnapshot));
        }
        case "import_personal_providers_json": {
          const { rawJson } = args as { rawJson: string };
          const parsed = JSON.parse(rawJson) as {
            version: number;
            providers: PersonalProviderInput[];
          };
          state.personalSnapshot.providers = parsed.providers.map((item) => {
            const preview = computeLocalEndpointPreview(
              item.base_url,
              item.endpoint_mode ?? "base_url"
            );
            return {
              id: item.id,
              name: item.name,
              protocol: "openai-chat",
              endpoint_mode: item.endpoint_mode ?? "base_url",
              base_url: item.base_url,
              effective_chat_url: preview.effective_chat_url ?? item.base_url,
              effective_models_url: preview.effective_models_url ?? null,
              models: item.models ?? [],
              supports_tools: item.supports_tools ?? true,
              organization: item.organization ?? null,
              has_credential: state.credentialed.has(item.id),
              requires_reconnect: false,
            };
          });
          state.personalSnapshot.revision = "rev-imported";
          return JSON.parse(JSON.stringify(state.personalSnapshot));
        }
        case "get_compat_config":
          return {
            base_url: state.settings.get("openai_compat.base_url") ?? "",
            model: state.settings.get("openai_compat.model") ?? "",
            organization:
              state.settings.get("openai_compat.organization") ?? null,
            headers: [],
            supports_tools:
              (state.settings.get("openai_compat.supports_tools") ?? "true") !==
              "false",
          };
        case "set_compat_config": {
          const cfg = (
            args as {
              config: {
                base_url: string;
                model: string;
                organization: string | null;
                supports_tools: boolean;
              };
            }
          ).config;
          const next = state.nextCompatWrite;
          if (next) {
            state.nextCompatWrite = null;
            await next;
          }
          state.settings.set("openai_compat.base_url", cfg.base_url);
          state.settings.set("openai_compat.model", cfg.model);
          if (cfg.organization) {
            state.settings.set("openai_compat.organization", cfg.organization);
          } else {
            state.settings.delete("openai_compat.organization");
          }
          state.settings.set(
            "openai_compat.supports_tools",
            String(cfg.supports_tools)
          );
          return null;
        }
        case "compat_status": {
          if (state.nextCompatStatus) {
            const next = state.nextCompatStatus;
            state.nextCompatStatus = null;
            return next;
          }
          if (state.queuedCompatStatuses.length > 0) {
            return state.queuedCompatStatuses.shift();
          }
          const baseUrl = state.settings.get("openai_compat.base_url") ?? "";
          const model = state.settings.get("openai_compat.model") ?? "";
          const baseValid = validateCompatBaseUrl(baseUrl) === null;
          const hasCred = state.credentialed.has("openai_compat");
          return {
            has_base_url: baseUrl.length > 0,
            base_url_valid: baseValid,
            has_model: model.length > 0,
            has_organization: Boolean(
              state.settings.get("openai_compat.organization")
            ),
            header_count: 0,
            supports_tools:
              (state.settings.get("openai_compat.supports_tools") ?? "true") !==
              "false",
            has_credential: hasCred,
            ready: baseValid && model.length > 0 && hasCred,
          };
        }
        default:
          throw new Error(`unexpected command ${command}`);
      }
    }
  );
  return { mockInvoke, failNext, state };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

function discoveryOutcome(id: string, rows: ConnectionModelCapabilities[],
  status: ConnectionDiscoveryStatus = "verified", generation = 0): ConnectionDiscoveryOutcome {
  const success = status === "verified" || status === "catalog_reachable";
  return {
    snapshot: {
      connection_id: id, auth_kind: "remote_api_key",
      identity: { connection_id: id, protocol: "openai", account_scope: "default",
        credential_generation: generation, normalized_destination: "https://models.example/v1/models" },
      status, completeness: success ? "complete" : "none",
      authoritative_models: success ? rows.map((row) => row.model_id) : null,
      discovered_count: rows.length, is_stale: false, origin_requires_reconnect: false,
    },
    capabilities: rows, discarded_stale: false,
  };
}

function apiRow(id: string, model: string, window = 4096): ConnectionModelCapabilities {
  return {
    connection_id: id, model_id: model, context_window: window, max_output_tokens: null,
    supports_tools: true, supports_thinking: false, supports_attachments: false,
    supported_efforts: [], has_manual_override: false, provenance: "api_metadata",
    fetched_at: Math.floor(Date.now() / 1000),
  };
}

beforeEach(() => {
  mockInvoke.mockClear();
  failNext.command = "";
  state.supported = [
    {
      name: "openai",
      display_name: "OpenAI",
      models: ["gpt-5.2", "gpt-5.2-mini"],
    },
    {
      name: "anthropic",
      display_name: "Anthropic",
      models: ["claude-sonnet-4"],
    },
  ];
  state.configured = [{ id: 7, name: "openai", display_name: "OpenAI" }];
  state.credentialed = new Set<string>(["openai"]);
  state.settings = new Map<string, string | null>([
    ["provider.selected", "openai"],
    ["provider.model", "gpt-5.2"],
  ]);
  state.capabilities = [];
  state.chatgptOAuth = {
    connected: false,
    has_refresh_token: false,
    expires_at: null,
    connected_at: null,
    auth_mode: "none",
    problem: null,
    models: [],
  };
  state.refreshedByConnection = new Map();
  state.discoveries = [];
  state.snapshots = [];
  state.nextSnapshotRead = null;
  state.nextOAuthStart = null;
  state.nextOAuthStatus = null;
  state.nextOAuthStatusRead = null;
  state.nextCredentialAdd = null;
  state.nextOAuthRefreshFailure = null;
  state.nextOAuthDisconnectFailure = null;
  state.readyLocalProviders = [];
  state.nextCompatStatus = null;
  state.queuedCompatStatuses = [];
  state.nextCompatWrite = null;
  state.nextProviderListRead = null;
  state.nextSupportedRead = null;
  state.nextSelectedProviderRead = null;
  state.nextSelectedProviderWrite = null;
  state.nextSelectedModelWrite = null;
  state.localConnectionFails = false;
});

describe("useProviders — isCustomModelId (backend rule mirror)", () => {
  it("accepts listed-shape ids within 1..=200 chars", () => {
    expect(isCustomModelId("team/custom-model:v2+beta")).toBe(true);
    expect(isCustomModelId("a")).toBe(true);
    expect(isCustomModelId("a".repeat(200))).toBe(true);
  });

  it("rejects empty, oversized, path-traversal, and off-vocabulary ids", () => {
    expect(isCustomModelId("")).toBe(false);
    expect(isCustomModelId("a".repeat(201))).toBe(false);
    expect(isCustomModelId("bad..id")).toBe(false);
    expect(isCustomModelId("has space")).toBe(false);
  });
});

describe("useProviders — load", () => {
  it("composes supported, configured, credentialed, and the persisted selection", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(mockInvoke).toHaveBeenCalledWith("supported_providers");
    expect(mockInvoke).toHaveBeenCalledWith("list_providers");
    expect(mockInvoke).toHaveBeenCalledWith("get_setting", {
      key: "provider.selected",
    });
    expect(mockInvoke).toHaveBeenCalledWith("get_setting", {
      key: "provider.model",
    });
    expect(mockInvoke).toHaveBeenCalledWith("has_provider_credential", {
      provider: "openai",
    });
    expect(mockInvoke).toHaveBeenCalledWith("has_provider_credential", {
      provider: "anthropic",
    });

    expect(result.current.providers).toHaveLength(2);
    expect(result.current.providers[0]).toMatchObject({
      configured: true,
      credentialed: true,
      available: true,
    });
    expect(result.current.providers[1]).toMatchObject({
      configured: false,
      credentialed: false,
      available: false,
    });
    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.selectedModel).toBe("gpt-5.2");
    expect(result.current.error).toBeNull();
  });

  it("hydrates persisted max effort and still drops unknown effort strings", async () => {
    state.settings.set("provider.effort", "max");
    const { result, unmount } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedEffort).toBe("max");
    unmount();

    state.settings.set("provider.effort", "vendor_turbo");
    const unknown = renderHook(useProviders);
    await waitFor(() => expect(unknown.result.current.loading).toBe(false));
    expect(unknown.result.current.selectedEffort).toBeNull();
  });

  it("retries initial Composer hydration after an overlapping OAuth setup write", async () => {
    state.settings.set("provider.effort", "medium");
    const capability = {
      connection_id: "openai", model_id: "gpt-5.2", context_window: 123_000,
      max_output_tokens: 16_000, supported_efforts: ["medium"], supports_thinking: true,
      supports_attachments: false, supports_tools: true, provenance: "built_in_catalog",
      has_manual_override: false,
    };
    state.capabilities = [capability];
    let finishInitial!: (provider: string) => void;
    state.nextSelectedProviderRead = new Promise((resolve) => { finishInitial = resolve; });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(state.nextSelectedProviderRead).toBeNull());
    expect(result.current.loading).toBe(true);

    await act(async () => {
      expect(await result.current.startChatGptOAuth?.()).toBe(true);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.selectedModel).toBe("gpt-5.2");
    expect(result.current.selectedEffort).toBe("medium");
    expect(result.current.selectedCapabilities).toEqual(capability);

    await act(async () => finishInitial("anthropic"));
    expect(result.current.selectedProvider).toBe("openai");
    mockInvoke.mockClear();
    await act(async () => {
      expect(await result.current.startChatGptOAuth?.()).toBe(true);
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("get_setting", { key: "provider.selected" });
    expect(mockInvoke).not.toHaveBeenCalledWith("list_model_capabilities");
  });

  it("hydrates initially selected Compat, then fills its missing badge from late global status", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("provider.model", "stored-default");
    state.settings.set("openai_compat.base_url", "https://configured.example/v1");
    state.settings.set("openai_compat.model", "stored-default");
    let finishGlobalStatus!: (status: CompatStatus) => void;
    let failFormStatus!: (reason: unknown) => void;
    state.nextCompatStatus = new Promise((resolve) => { finishGlobalStatus = resolve; });
    state.queuedCompatStatuses = [new Promise((_resolve, reject) => { failFormStatus = reject; })];

    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.compatConfig?.model).toBe("stored-default"));
    expect(result.current.loading).toBe(false);
    expect(result.current.selectedProvider).toBe("openai_compat");
    expect(result.current.selectedModel).toBe("stored-default");
    expect(result.current.selectedCapabilities?.model_id).toBe("stored-default");
    expect(result.current.compatSetupReady).toBeNull();
    expect(result.current.compatStatus).toBeNull();

    const ready: CompatStatus = {
      has_base_url: true, base_url_valid: true, has_model: true,
      has_organization: false, header_count: 0, has_credential: true, ready: true,
    };
    await act(async () => failFormStatus({ kind: "request", message: "Status unavailable" }));
    expect(result.current.compatStatus).toBeNull();
    await act(async () => finishGlobalStatus(ready));
    expect(result.current.compatSetupReady).toBe(true);
    expect(result.current.compatStatus?.ready).toBe(true);
    expect(result.current.compatConfig?.model).toBe("stored-default");
  });

  it("settles a setup write and hydrates its new bound form without waiting for Compat status", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(result.current.compatConfig).not.toBeNull());

    let finishWrite!: () => void;
    let saving!: Promise<boolean> | undefined;
    state.nextCompatWrite = new Promise((resolve) => { finishWrite = resolve; });
    act(() => { saving = result.current.saveCompatConfig?.({
      base_url: "https://configured.example/v1", model: "saved-model",
      organization: null, headers: [], supports_tools: true,
    }); });
    await waitFor(() => expect(state.nextCompatWrite).toBeNull());
    const newForm = { updatesGlobalModel: false };
    act(() => { result.current.bindCompatSettingsForm?.(newForm); });
    expect(result.current.compatConfig).toBeNull();

    let finishGlobalStatus!: () => void;
    let finishFormStatus!: () => void;
    state.nextCompatStatus = new Promise((resolve) => { finishGlobalStatus = () => resolve(null); });
    state.queuedCompatStatuses = [new Promise((resolve) => { finishFormStatus = () => resolve(null); })];
    await act(async () => { finishWrite(); expect(await saving).toBe(true); });
    expect(result.current.compatSaving).toBe(false);
    expect(result.current.compatConfigForm).toBe(newForm);
    expect(result.current.compatConfig?.model).toBe("saved-model");
    expect(result.current.compatSetupReady).toBeNull();
    expect(result.current.compatStatus).toBeNull();

    await act(async () => { finishGlobalStatus(); finishFormStatus(); });
    expect(result.current.compatSetupReady).toBe(false);
  });

  it.each(["configuration", "credential"] as const)(
    "does not retain stale Compat ready after a %s change and failed status reconciliation",
    async (mutation) => {
      state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
      state.settings.set("provider.selected", "openai_compat");
      state.settings.set("provider.model", "stored-default");
      state.settings.set("openai_compat.base_url", "https://configured.example/v1");
      state.settings.set("openai_compat.model", "stored-default");
      state.credentialed.add("openai_compat");
      const { result } = renderHook(useProviders);
      await waitFor(() => expect(result.current.compatStatus?.ready).toBe(true));
      const form = result.current.compatConfigForm;
      expect(form).not.toBeNull();

      failNext.command = "compat_status";
      await act(async () => {
        const changed = mutation === "configuration"
          ? await result.current.saveCompatConfig?.({
              base_url: "https://new.example/v1", model: "new-default",
              organization: null, headers: [], supports_tools: true,
            })
          : await result.current.connect("openai_compat", "Compatible", "test-credential");
        expect(changed).toBe(true);
      });

      expect(failNext.command).toBe("");
      expect(result.current.compatSetupReady).toBe(false);
      expect(result.current.compatStatus).toBeNull();
      expect(result.current.compatConfigForm).toBe(form);
      expect(result.current.compatConfig?.model).toBe(
        mutation === "configuration" ? "new-default" : "stored-default"
      );
    }
  );

  it("hydrates the editable Compat config without waiting for optional status", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    state.settings.set("openai_compat.base_url", "https://configured.example/v1");
    state.settings.set("openai_compat.model", "stored-default");
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    let finishStatus!: () => void;
    state.nextCompatStatus = new Promise((resolve) => { finishStatus = () => resolve(null); });

    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(state.nextCompatStatus).toBeNull());
    expect(result.current.compatConfig).toMatchObject({
      base_url: "https://configured.example/v1", model: "stored-default",
    });
    expect(result.current.compatStatus).toBeNull();

    await act(async () => finishStatus());
  });

  it("keeps initial hydration retryable after a hard startup rejection", async () => {
    state.settings.set("provider.effort", "high");
    let rejectInitial!: (reason: unknown) => void;
    const startupError = { kind: "db", message: "initial provider read failed" };
    state.nextSupportedRead = new Promise((_resolve, reject) => { rejectInitial = reject; });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(state.nextSupportedRead).toBeNull());
    await act(async () => rejectInitial(startupError));
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toEqual(startupError);
    expect(result.current.selectedProvider).toBeNull();

    let finishRecovery!: () => void;
    state.nextSupportedRead = new Promise((resolve) => { finishRecovery = resolve; });
    let setup: Promise<boolean> | undefined;
    act(() => { setup = result.current.startChatGptOAuth?.(); });
    await waitFor(() => expect(state.nextSupportedRead).toBeNull());
    expect(result.current.error).toEqual(startupError);
    await act(async () => {
      finishRecovery();
      expect(await setup).toBe(true);
    });

    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.selectedModel).toBe("gpt-5.2");
    expect(result.current.selectedEffort).toBe("high");
    expect(result.current.selectedCapabilities).toMatchObject({ connection_id: "openai", model_id: "gpt-5.2" });
    expect(result.current.error).toBeNull();
  });

  it("does not restore an older provider/model over a pending explicit pick during startup recovery", async () => {
    state.settings.set("provider.effort", "medium");
    let finishInitial!: (provider: string) => void;
    state.nextSelectedProviderRead = new Promise((resolve) => { finishInitial = resolve; });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(state.nextSelectedProviderRead).toBeNull());

    let finishProviderWrite!: () => void;
    state.nextSelectedProviderWrite = new Promise((resolve) => { finishProviderWrite = resolve; });
    let picking!: Promise<void>;
    act(() => {
      picking = result.current.selectProviderAndModel("anthropic", "claude-sonnet-4");
    });
    await waitFor(() => expect(state.nextSelectedProviderWrite).toBeNull());

    await act(async () => {
      expect(await result.current.startChatGptOAuth?.()).toBe(true);
    });
    expect(result.current.selectedProvider).toBeNull();
    expect(result.current.selectedModel).toBeNull();
    expect(result.current.selectedEffort).toBe("medium");

    await act(async () => {
      finishProviderWrite();
      await picking;
      finishInitial("openai");
    });
    expect(result.current.selectedProvider).toBe("anthropic");
    expect(result.current.selectedModel).toBe("claude-sonnet-4");
    expect(result.current.selectedEffort).toBe("medium");
  });

  it("falls back to no selection when the persisted model is stale or hand-edited", async () => {
    state.settings.set("provider.model", "removed model");
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.selectedModel).toBeNull();
  });

  it("keeps a syntactically valid custom model id that no shortlist lists", async () => {
    state.settings.set("provider.model", "team/custom-model:v2");
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedModel).toBe("team/custom-model:v2");
  });

  it("falls back to an unknown provider name being ignored", async () => {
    state.settings.set("provider.selected", "not-a-provider");
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedProvider).toBeNull();
  });

  it("surfaces a failed load and leaves the selection unset", async () => {
    failNext.command = "supported_providers";
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toEqual({
      kind: "db",
      message: "backend refused",
    });
    expect(result.current.providers).toEqual([]);
    expect(result.current.selectedProvider).toBeNull();
  });
});

describe("useProviders — select", () => {
  it("persists the selected provider and keeps a custom-valid model", async () => {
    state.settings.set("provider.model", "team/custom-model:v2");
    const { result } = renderHook(() => useProviders());
    await waitFor(() =>
      expect(result.current.selectedModel).toBe("team/custom-model:v2")
    );

    await act(async () => {
      await result.current.selectProvider("anthropic");
    });
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.selected",
      value: "anthropic",
    });
    // The custom id is provider-independent: never dropped by a switch.
    expect(
      mockInvoke.mock.calls.some(
        ([command, args]) =>
          command === "set_setting" &&
          (args as { key: string }).key === "provider.model"
      )
    ).toBe(false);
    expect(result.current.selectedProvider).toBe("anthropic");
    expect(result.current.selectedModel).toBe("team/custom-model:v2");
  });

  it("drops a model the newly selected provider cannot serve", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Force a non-custom-valid model into state (selectModel persists raw).
    await act(async () => {
      await result.current.selectModel("not a valid id");
    });
    expect(result.current.selectedModel).toBe("not a valid id");

    await act(async () => {
      await result.current.selectProvider("anthropic");
    });
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.model",
      value: null,
    });
    expect(result.current.selectedModel).toBeNull();
    expect(result.current.selectedProvider).toBe("anthropic");
  });

  it("persists an explicit model selection", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.selectModel("gpt-5.2-mini");
    });
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.model",
      value: "gpt-5.2-mini",
    });
    expect(result.current.selectedModel).toBe("gpt-5.2-mini");
  });

  it("queries getModelCapabilities with the new connectionId in selectProviderAndModel", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    mockInvoke.mockClear();

    await act(async () => {
      await result.current.selectProviderAndModel(
        "anthropic",
        "claude-sonnet-4"
      );
    });

    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.selected",
      value: "anthropic",
    });
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.model",
      value: "claude-sonnet-4",
    });
    expect(mockInvoke).toHaveBeenCalledWith("get_model_capabilities", {
      connectionId: "anthropic",
      modelId: "claude-sonnet-4",
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("get_model_capabilities", {
      connectionId: "openai",
      modelId: "claude-sonnet-4",
    });
    expect(result.current.selectedProvider).toBe("anthropic");
    expect(result.current.selectedModel).toBe("claude-sonnet-4");
    expect(result.current.selectedCapabilities).toMatchObject({
      connection_id: "anthropic",
      model_id: "claude-sonnet-4",
    });
  });

  it("uses explicit providerId on selectModel even when called right after selectProvider in the same closure", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    mockInvoke.mockClear();

    const preRenderStore = result.current;
    await act(async () => {
      await preRenderStore.selectProvider("anthropic");
      await preRenderStore.selectModel("claude-sonnet-4", "anthropic");
    });

    expect(mockInvoke).toHaveBeenCalledWith("get_model_capabilities", {
      connectionId: "anthropic",
      modelId: "claude-sonnet-4",
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("get_model_capabilities", {
      connectionId: "openai",
      modelId: "claude-sonnet-4",
    });
    expect(result.current.selectedProvider).toBe("anthropic");
    expect(result.current.selectedModel).toBe("claude-sonnet-4");
  });

  it("merges discovered models into capabilities on refreshModelMetadata", async () => {
    state.refreshedByConnection.set("openai_compat", [
      {
        connection_id: "openai_compat",
        model_id: "discovered-llama-3.3",
        context_window: 131_072,
        max_output_tokens: 32_768,
        supported_efforts: ["low", "high"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
    ]);
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.refreshModelMetadata("openai_compat");
    });

    expect(mockInvoke).toHaveBeenCalledWith("discover_provider_models", {
      connectionId: "openai_compat",
    });
    expect(
      result.current.capabilities.some(
        (c) =>
          c.connection_id === "openai_compat" &&
          c.model_id === "discovered-llama-3.3"
      )
    ).toBe(true);
  });
});

describe("useProviders — connect / disconnect (credential lifecycle)", () => {
  it("registers an unconfigured provider then adds its first credential", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    let ok = false;
    await act(async () => {
      ok = await result.current.connect(
        "anthropic",
        "Anthropic",
        "sk-anthropic"
      );
    });
    expect(ok).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("create_provider", {
      name: "anthropic",
      displayName: "Anthropic",
    });
    expect(mockInvoke).toHaveBeenCalledWith("add_provider_credential", {
      provider: "anthropic",
      credential: "sk-anthropic",
    });
    // The store reloads, so the new provider reads as usable.
    await waitFor(() =>
      expect(result.current.providers[1]).toMatchObject({ available: true })
    );
    expect(result.current.working).toBe(false);
  });

  it("updates in place when a credential already exists", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    let ok = false;
    await act(async () => {
      ok = await result.current.connect("openai", "OpenAI", "sk-rotated");
    });
    expect(ok).toBe(true);
    // Already configured and credentialed: no create, no add.
    expect(
      mockInvoke.mock.calls.some(([command]) => command === "create_provider")
    ).toBe(false);
    expect(mockInvoke).toHaveBeenCalledWith("update_provider_credential", {
      provider: "openai",
      credential: "sk-rotated",
    });
    expect(
      mockInvoke.mock.calls.some(
        ([command]) => command === "add_provider_credential"
      )
    ).toBe(false);
  });

  it("keeps working=false and surfaces the error when the credential write fails", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    failNext.command = "add_provider_credential";

    let ok = true;
    await act(async () => {
      ok = await result.current.connect(
        "anthropic",
        "Anthropic",
        "sk-anthropic"
      );
    });
    expect(ok).toBe(false);
    expect(result.current.error).toEqual({
      kind: "db",
      message: "backend refused",
    });
    expect(result.current.working).toBe(false);
  });

  it("disconnect clears the selection it removes, then credential and row", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.disconnect("openai");
    });
    // Selection cleared first so it never points at a removed provider.
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.selected",
      value: null,
    });
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "provider.model",
      value: null,
    });
    expect(mockInvoke).toHaveBeenCalledWith("remove_provider_credential", {
      provider: "openai",
    });
    expect(mockInvoke).toHaveBeenCalledWith("remove_provider", { id: 7 });
    expect(result.current.selectedProvider).toBeNull();
    await waitFor(() =>
      expect(result.current.providers[0]).toMatchObject({ available: false })
    );
  });

  it("disconnect of an unselected provider leaves the selection alone", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.disconnect("anthropic");
    });
    expect(
      mockInvoke.mock.calls.some(
        ([command, args]) =>
          command === "set_setting" &&
          (args as { key: string }).key === "provider.selected"
      )
    ).toBe(false);
    expect(result.current.selectedProvider).toBe("openai");
  });

  it("disconnects ChatGPT without removing the OpenAI API key, row, or selection", async () => {
    state.chatgptOAuth = {
      connected: true,
      has_refresh_token: true,
      expires_at: 1_900_000_000,
      connected_at: 1_899_996_400,
      auth_mode: "oauth",
      problem: null,
      models: [],
    };
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    mockInvoke.mockClear();

    await act(async () => {
      await result.current.disconnectChatGptOAuth?.();
    });

    expect(mockInvoke).toHaveBeenCalledWith("chatgpt_oauth_disconnect");
    expect(
      mockInvoke.mock.calls.some(
        ([command]) => command === "remove_provider_credential"
      )
    ).toBe(false);
    expect(
      mockInvoke.mock.calls.some(([command]) => command === "remove_provider")
    ).toBe(false);
    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.providers[0]).toMatchObject({ available: true });
    expect(result.current.chatgptOAuth?.connected).toBe(false);
  });

  it("clears the selected ChatGPT subscription on explicit disconnect", async () => {
    state.supported.push({
      name: "chatgpt_subscription", display_name: "ChatGPT", models: [],
    });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "visible-model");
    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.models = [{ slug: "visible-model", display_name: "Visible model" }];

    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe("visible-model"));
    await act(async () => result.current.disconnectChatGptOAuth?.());

    expect(result.current.selectedProvider).toBeNull();
    expect(result.current.selectedModel).toBeNull();
    expect(state.settings.has("provider.selected")).toBe(false);
    expect(state.settings.has("provider.model")).toBe(false);
    expect(result.current.chatgptOAuth?.connected).toBe(false);
  });

  it.each([
    { scenario: "owned cleanup", cleanup: true, newer: false },
    { scenario: "cleanup older than a new pick", cleanup: true, newer: true },
    { scenario: "rejected status IPC", cleanup: false, newer: false },
  ])("reconciles a failed explicit Disconnect without erasing saved settings: $scenario", async ({
    cleanup, newer,
  }) => {
    const savedModel = "saved-plan-model";
    const newerModel = "newer-plan-model";
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", savedModel);
    const signedIn = {
      ...state.chatgptOAuth, connected: true, auth_mode: "oauth" as const,
      models: [savedModel, newerModel].map((slug) => ({ slug, display_name: slug })),
    };
    state.chatgptOAuth = signedIn;
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe(savedModel));

    const error = { kind: "request", message: "Native cleanup could not finish" };
    state.nextOAuthDisconnectFailure = () => {
      if (cleanup) {
        state.chatgptOAuth = {
          ...signedIn, connected: false, auth_mode: "none", problem: "cleanup_required", models: [],
        };
      } else {
        failNext.command = "chatgpt_oauth_status";
      }
      throw error;
    };
    mockInvoke.mockClear();

    if (newer) {
      let finishStatus!: () => void;
      state.nextOAuthStatusRead = new Promise((resolve) => { finishStatus = resolve; });
      let disconnect: Promise<void> | undefined;
      act(() => { disconnect = result.current.disconnectChatGptOAuth?.(); });
      await waitFor(() => expect(state.nextOAuthStatusRead).toBeNull());
      await act(async () => result.current.selectModel(newerModel));
      await act(async () => { finishStatus(); await disconnect; });
    } else {
      await act(async () => result.current.disconnectChatGptOAuth?.());
    }

    expect(result.current.chatgptOAuth).toMatchObject({ connected: false, problem: "cleanup_required" });
    expect(result.current.chatgptOAuthError).toEqual(error);
    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    expect(result.current.selectedModel).toBe(newer ? newerModel : cleanup ? null : savedModel);
    expect(state.settings.get("provider.selected")).toBe("chatgpt_subscription");
    expect(state.settings.get("provider.model")).toBe(newer ? newerModel : savedModel);
    expect(mockInvoke.mock.calls.filter(([command]) => command === "set_setting")).toEqual(
      newer ? [["set_setting", { key: "provider.model", value: newerModel }]] : [],
    );

    if (cleanup && !newer) {
      state.chatgptOAuth = signedIn;
      await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });
      expect(result.current.selectedModel).toBeNull();
      expect(state.settings.get("provider.model")).toBe(savedModel);
    }
  });

  it.each([
    { scenario: "disconnected startup", problem: null, catalog: ["saved-plan-model"], expected: "saved-plan-model" },
    { scenario: "reauth at startup", problem: "reauthorization_required", catalog: ["saved-plan-model"], expected: "saved-plan-model" },
    { scenario: "a different Start catalog", problem: null, catalog: ["another-account-model"], expected: null },
    { scenario: "an empty Start catalog", problem: null, catalog: [], expected: null },
    {
      scenario: "a newer different catalog", problem: null, catalog: ["saved-plan-model"],
      observedCatalog: ["another-account-model"], expected: null,
    },
  ] as const)("restores a saved startup Plan model only when the current Start confirms it ($scenario)", async ({
    problem, catalog, expected, ...options
  }) => {
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "saved-plan-model");
    state.chatgptOAuth.problem = problem;
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.chatgptOAuth).toMatchObject({ connected: false, problem });
    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    expect(result.current.selectedModel).toBeNull();
    mockInvoke.mockClear();

    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.problem = null;
    state.chatgptOAuth.models = catalog.map((slug) => ({ slug, display_name: slug }));
    if (options.observedCatalog !== undefined) {
      state.nextOAuthStatus = {
        ...state.chatgptOAuth,
        models: options.observedCatalog.map((slug) => ({ slug, display_name: slug })),
      };
    }
    await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });

    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    expect(result.current.selectedModel).toBe(expected);
    if (expected) {
      await waitFor(() => expect(result.current.selectedCapabilities).toMatchObject({
        connection_id: "chatgpt_subscription", model_id: expected,
      }));
    }
    expect(state.settings.get("provider.model")).toBe("saved-plan-model");
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);
  });

  it("does not revive the startup Plan model after a newer provider choice returns to Plan", async () => {
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "saved-plan-model");
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedModel).toBeNull();

    let finishStart!: () => void;
    state.nextOAuthStart = new Promise((resolve) => { finishStart = resolve; });
    let start: Promise<boolean> | undefined;
    act(() => { start = result.current.startChatGptOAuth?.(); });
    await act(async () => result.current.selectProvider("anthropic"));
    expect(result.current.selectedProvider).toBe("anthropic");
    await act(async () => result.current.selectProvider("chatgpt_subscription"));
    expect(result.current.selectedProvider).toBe("chatgpt_subscription");

    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.models = [{ slug: "saved-plan-model", display_name: "Saved Plan model" }];
    await act(async () => { finishStart(); expect(await start).toBe(true); });

    expect(result.current.selectedModel).toBeNull();
    expect(state.settings.get("provider.model")).toBe("saved-plan-model");
  });

  it.each([
    { action: "startChatGptOAuth", name: "a different catalog", slugs: ["new-model"], expected: null },
    { action: "refreshChatGptOAuth", name: "a refreshed catalog", slugs: ["new-model"], expected: null },
    { action: "startChatGptOAuth", name: "an unknown catalog", slugs: [], expected: "previous-model" },
  ] as const)("revalidates the current ChatGPT model after $action with $name", async ({ action, slugs, expected }) => {
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "previous-model");
    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.models = [{ slug: "previous-model", display_name: "Previous model" }];
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe("previous-model"));
    mockInvoke.mockClear();

    state.chatgptOAuth.models = slugs.map((slug) => ({ slug, display_name: slug }));
    await act(async () => { expect(await result.current[action]?.()).toBe(true); });

    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    expect(result.current.selectedModel).toBe(expected);
    expect(state.settings.get("provider.model")).toBe("previous-model");
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalledWith("get_setting", { key: "provider.model" });
  });

  it.each([true, false])(
    "invalidates a failed Refresh only on observed reauthorization state (%s)",
    async (terminal) => {
      state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
      state.settings.set("provider.selected", "chatgpt_subscription");
      state.settings.set("provider.model", "previous-model");
      state.chatgptOAuth.connected = true;
      state.chatgptOAuth.auth_mode = "oauth";
      state.chatgptOAuth.models = [{ slug: "previous-model", display_name: "Previous model" }];
      const { result } = renderHook(useProviders);
      await waitFor(() => expect(result.current.selectedModel).toBe("previous-model"));
      mockInvoke.mockClear();

      const message = terminal
        ? "ChatGPT OAuth authorization expired or was revoked; please sign in again"
        : "ChatGPT OAuth token refresh failed temporarily; please try again";
      state.nextOAuthRefreshFailure = () => {
        if (terminal) {
          state.chatgptOAuth = {
            connected: false, has_refresh_token: false, expires_at: null, connected_at: null,
            auth_mode: "none", problem: "reauthorization_required", models: [],
          };
        } else {
          failNext.command = "chatgpt_oauth_status";
        }
        throw { kind: "request", message };
      };
      await act(async () => { expect(await result.current.refreshChatGptOAuth?.()).toBe(false); });

      expect(mockInvoke).toHaveBeenCalledWith("chatgpt_oauth_status");
      expect(result.current.chatgptOAuthError).toEqual({ kind: "request", message });
      expect(result.current.selectedProvider).toBe("chatgpt_subscription");
      expect(result.current.selectedModel).toBe(terminal ? null : "previous-model");
      expect(state.settings.get("provider.model")).toBe("previous-model");
      expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);
      expect(mockInvoke).not.toHaveBeenCalledWith("get_setting", { key: "provider.model" });
    }
  );

  it.each([
    { problem: "reauthorization_required", disconnect: false },
    { problem: null, disconnect: false },
    { problem: "cleanup_required", disconnect: false },
    { problem: "reauthorization_required", disconnect: true },
  ] as const)("recovers a credential-gated Plan model after $problem unless explicitly disconnected ($disconnect)", async ({
    problem, disconnect,
  }) => {
    const savedModel = "saved-plan-model";
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", savedModel);
    const signedIn = {
      ...state.chatgptOAuth,
      connected: true,
      auth_mode: "oauth" as const,
      models: [{ slug: savedModel, display_name: "Saved Plan model" }],
    };
    state.chatgptOAuth = signedIn;
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe(savedModel));

    state.nextOAuthRefreshFailure = () => {
      state.chatgptOAuth = {
        ...signedIn, connected: false, auth_mode: "none", problem, models: [],
      };
      throw { kind: "request", message: "Sign in again" };
    };
    await act(async () => { expect(await result.current.refreshChatGptOAuth?.()).toBe(false); });
    expect(result.current.chatgptOAuth).toMatchObject({ connected: false, problem });
    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    expect(result.current.selectedModel).toBeNull();
    expect(state.settings.get("provider.model")).toBe(savedModel);

    if (disconnect) {
      await act(async () => result.current.disconnectChatGptOAuth?.());
      expect(state.settings.has("provider.selected")).toBe(false);
      expect(state.settings.has("provider.model")).toBe(false);
    }
    mockInvoke.mockClear();
    state.chatgptOAuth = signedIn;
    await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });

    expect(result.current.selectedProvider).toBe(disconnect ? null : "chatgpt_subscription");
    expect(result.current.selectedModel).toBe(disconnect ? null : savedModel);
    expect(state.settings.get("provider.model")).toBe(disconnect ? undefined : savedModel);
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);
  });

  it("does not park a model displaced by an authoritative different Plan catalog", async () => {
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "previous-model");
    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.models = [{ slug: "previous-model", display_name: "Previous model" }];
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe("previous-model"));

    state.chatgptOAuth.models = [{ slug: "different-model", display_name: "Different model" }];
    await act(async () => { expect(await result.current.refreshChatGptOAuth?.()).toBe(true); });
    expect(result.current.selectedModel).toBeNull();

    state.chatgptOAuth.models = [{ slug: "previous-model", display_name: "Previous model" }];
    await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });
    expect(result.current.selectedModel).toBeNull();
    expect(state.settings.get("provider.model")).toBe("previous-model");
  });

  it.each(["credential loss", "cleanup required", "different catalog", "empty catalog", "malformed catalog", "status failure"] as const)(
    "reconciles only authoritative Plan evidence after unrelated credential setup: %s",
    async (observation) => {
      const savedModel = "saved-plan-model";
      state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
      state.settings.set("provider.selected", "chatgpt_subscription");
      state.settings.set("provider.model", savedModel);
      const signedIn = {
        ...state.chatgptOAuth, connected: true, auth_mode: "oauth" as const,
        models: [{ slug: savedModel, display_name: "Saved Plan model" }],
      };
      state.chatgptOAuth = signedIn;
      const { result } = renderHook(useProviders);
      await waitFor(() => expect(result.current.selectedModel).toBe(savedModel));
      mockInvoke.mockClear();

      switch (observation) {
        case "credential loss":
        case "cleanup required":
          state.chatgptOAuth = {
            ...signedIn, connected: false, auth_mode: "none",
            problem: observation === "cleanup required" ? "cleanup_required" : "reauthorization_required",
            models: [],
          };
          break;
        case "different catalog":
          state.chatgptOAuth = {
            ...signedIn, models: [{ slug: "other-model", display_name: "Other model" }],
          };
          break;
        case "empty catalog":
          state.chatgptOAuth = { ...signedIn, models: [] };
          break;
        case "malformed catalog":
          state.nextOAuthStatus = { ...signedIn, models: [null] as unknown as ChatGptOAuthStatus["models"] };
          break;
        case "status failure":
          failNext.command = "chatgpt_oauth_status";
          break;
      }
      await act(async () => { expect(await result.current.connect("anthropic", "Anthropic", "fixture")).toBe(true); });
      const lostModel = observation === "credential loss" || observation === "cleanup required" ||
        observation === "different catalog";
      expect(result.current.selectedProvider).toBe("chatgpt_subscription");
      expect(result.current.selectedModel).toBe(lostModel ? null : savedModel);
      expect(state.settings.get("provider.model")).toBe(savedModel);
      expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);

      state.chatgptOAuth = signedIn;
      await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });
      expect(result.current.selectedModel).toBe(observation === "different catalog" ? null : savedModel);
      expect(state.settings.get("provider.model")).toBe(savedModel);
      expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);
    },
  );

  it("recovers the owned Plan model after Check again finds terminal credentials", async () => {
    const savedModel = "saved-plan-model";
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", savedModel);
    const signedIn = {
      ...state.chatgptOAuth, connected: true, auth_mode: "oauth" as const,
      models: [{ slug: savedModel, display_name: "Saved Plan model" }],
    };
    state.chatgptOAuth = signedIn;
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe(savedModel));

    state.chatgptOAuth = { ...signedIn, connected: false, auth_mode: "none", problem: "other_instance", models: [] };
    await act(async () => { expect(await result.current.connect("anthropic", "Anthropic", "fixture")).toBe(true); });
    expect(result.current.chatgptOAuth?.problem).toBe("other_instance");
    expect(result.current.selectedModel).toBe(savedModel);

    // Only the other-instance credential state exposes Check again.
    state.chatgptOAuth.problem = "reauthorization_required";
    await act(async () => result.current.reload());
    expect(result.current.selectedModel).toBeNull();
    state.chatgptOAuth = signedIn;
    await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });
    expect(result.current.selectedModel).toBe(savedModel);
    expect(state.settings.get("provider.model")).toBe(savedModel);
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_setting")).toBe(false);
  });

  it("does not let an older credential-setup status read hide a newer explicit Plan model", async () => {
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "prior-model");
    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.models = [
      { slug: "prior-model", display_name: "Prior model" },
      { slug: "newer-model", display_name: "Newer model" },
    ];
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe("prior-model"));

    let releaseStatus!: () => void;
    state.nextOAuthStatusRead = new Promise((resolve) => { releaseStatus = resolve; });
    state.nextOAuthStatus = {
      ...state.chatgptOAuth, connected: false, auth_mode: "none",
      problem: "reauthorization_required", models: [],
    };
    let connect: Promise<boolean> | undefined;
    act(() => { connect = result.current.connect("anthropic", "Anthropic", "fixture"); });
    await waitFor(() => expect(state.nextOAuthStatusRead).toBeNull());
    await act(async () => result.current.selectModel("newer-model"));
    await act(async () => { releaseStatus(); expect(await connect).toBe(true); });

    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    expect(result.current.selectedModel).toBe("newer-model");
    expect(state.settings.get("provider.model")).toBe("newer-model");
  });

  it.each([true, false])("waits for shared setup reconciliation before restoring a signed-in model (%s)", async (matches) => {
    const savedModel = "saved-plan-model";
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", savedModel);
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedModel).toBeNull();

    let finishCredential!: () => void;
    state.nextCredentialAdd = new Promise((resolve) => { finishCredential = resolve; });
    let connect: Promise<boolean> | undefined;
    act(() => { connect = result.current.connect("anthropic", "Anthropic", "fixture"); });
    await waitFor(() => expect(state.nextCredentialAdd).toBeNull());

    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.models = [{ slug: savedModel, display_name: "Saved Plan model" }];
    await act(async () => { expect(await result.current.startChatGptOAuth?.()).toBe(true); });
    expect(result.current.selectedModel).toBeNull();

    if (!matches) state.chatgptOAuth.models = [{ slug: "other-model", display_name: "Other model" }];
    await act(async () => { finishCredential(); expect(await connect).toBe(true); });
    expect(result.current.selectedModel).toBe(matches ? savedModel : null);
    expect(state.settings.get("provider.model")).toBe(savedModel);
  });

  it("does not let a pending OAuth action clear a newer explicit Composer model", async () => {
    state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "previous-model");
    state.chatgptOAuth.connected = true;
    state.chatgptOAuth.auth_mode = "oauth";
    state.chatgptOAuth.models = [
      { slug: "previous-model", display_name: "Previous model" },
      { slug: "chosen-model", display_name: "Chosen model" },
    ];
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.selectedModel).toBe("previous-model"));
    let finishOAuth!: () => void;
    state.nextOAuthStart = new Promise((resolve) => { finishOAuth = resolve; });
    let reauth: Promise<boolean> | undefined;
    act(() => { reauth = result.current.startChatGptOAuth?.(); });
    expect(result.current.chatgptOAuthWorking).toBe(true);
    await act(async () => result.current.selectModel("chosen-model"));

    state.chatgptOAuth.models = [{ slug: "new-model", display_name: "New account model" }];
    await act(async () => { finishOAuth(); expect(await reauth).toBe(true); });

    expect(result.current.selectedModel).toBe("chosen-model");
    expect(state.settings.get("provider.model")).toBe("chosen-model");
  });

  it.each(["supported_providers", "chatgpt_oauth_status"] as const)(
    "keeps successful OAuth command status if %s fails during reconciliation",
    async (failedCommand) => {
      state.supported.push({ name: "chatgpt_subscription", display_name: "ChatGPT", models: [] });
      const { result } = renderHook(useProviders);
      await waitFor(() => expect(result.current.loading).toBe(false));
      state.chatgptOAuth.connected = true;
      state.chatgptOAuth.auth_mode = "oauth";
      state.chatgptOAuth.models = [{ slug: "visible-model", display_name: "Visible model" }];
      failNext.command = failedCommand;

      await act(async () => {
        expect(await result.current.startChatGptOAuth?.()).toBe(true);
      });
      expect(result.current.chatgptOAuth).toMatchObject({
        connected: true, models: [{ slug: "visible-model" }],
      });
      expect(result.current.chatgptOAuthWorking).toBe(false);
      expect(result.current.providers.find((p) => p.supported.name === "anthropic")?.available).toBe(false);
    },
  );

  it("keeps cleanup available when connection status cannot be read", async () => {
    failNext.command = "chatgpt_oauth_status";
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.chatgptOAuth).toMatchObject({
      connected: false,
      problem: "cleanup_required" as const,
    });
    expect(result.current.providers[0]).toMatchObject({ available: true });
  });

  it("rejects stale persisted ChatGPT subscription slugs and exposes returned display names", async () => {
    state.supported.push({
      name: "chatgpt_subscription",
      display_name: "ChatGPT subscription",
      models: [],
    });
    state.configured.push({
      id: 99,
      name: "chatgpt_subscription",
      display_name: "ChatGPT subscription",
    });
    state.chatgptOAuth = {
      connected: true,
      has_refresh_token: true,
      expires_at: 1_900_000_000,
      connected_at: 1_899_996_400,
      auth_mode: "oauth",
      problem: null,
      models: [{ slug: "gpt-5.4-plan", display_name: "GPT-5.4" }],
    };
    state.settings.set("provider.selected", "chatgpt_subscription");
    state.settings.set("provider.model", "stale-retired-slug");

    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.selectedProvider).toBe("chatgpt_subscription");
    // Stale persisted slug not in the live visible catalog must be rejected.
    expect(result.current.selectedModel).toBeNull();
    const planProvider = result.current.providers.find(
      (p) => p.supported.name === "chatgpt_subscription"
    );
    expect(planProvider?.supported.models).toEqual(["gpt-5.4-plan"]);
    expect(planProvider?.modelLabels).toEqual({ "gpt-5.4-plan": "GPT-5.4" });

    // Attempting to select a slug outside the visible catalog is rejected.
    mockInvoke.mockClear();
    await act(async () => {
      await result.current.selectModel("unlisted-capability-slug");
    });
    expect(result.current.selectedModel).toBeNull();
    expect(mockInvoke).not.toHaveBeenCalledWith("set_setting", {
      key: "provider.model",
      value: "unlisted-capability-slug",
    });

    // Selecting a slug present in the visible catalog succeeds.
    await act(async () => {
      await result.current.selectModel("gpt-5.4-plan");
    });
    expect(result.current.selectedModel).toBe("gpt-5.4-plan");
  });
});

describe("useProviders — OpenAI-compatible validation & config", () => {
  it("enforces strict HTTPS except explicit localhost and rejects embedded credentials", () => {
    expect(
      validateCompatBaseUrl("https://api.deepseek.com/v1/chat/completions")
    ).toBeNull();
    expect(
      validateCompatBaseUrl("http://localhost:11434/v1/chat/completions")
    ).toBeNull();
    expect(
      validateCompatBaseUrl("http://127.0.0.1:8080/v1/chat/completions")
    ).toBeNull();
    expect(
      validateCompatBaseUrl("http://[::1]:8080/v1/chat/completions")
    ).toBeNull();

    expect(validateCompatBaseUrl("")).toBe("settings.compatErrMissingUrl");
    expect(validateCompatBaseUrl("http://remote.example.com/v1")).toBe(
      "settings.compatErrInsecureHttp"
    );
    expect(
      validateCompatBaseUrl("https://user:pass@remote.example.com/v1")
    ).toBe("settings.compatErrCredentials");
    expect(validateCompatBaseUrl("ftp://remote.example.com/v1")).toBe(
      "settings.compatErrInvalidUrl"
    );
  });

  it("loads and saves openai_compat config, updates readiness, and selects its model", async () => {
    state.supported.push({
      name: "openai_compat",
      display_name: "OpenAI Compatible",
      models: [],
    });
    state.credentialed.add("openai_compat");
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.compatStatus).toBeNull();
    expect(result.current.compatSetupReady).toBe(false);
    expect(mockInvoke).toHaveBeenCalledWith("compat_status");
    expect(mockInvoke.mock.calls.some(([command]) => command === "get_compat_config")).toBe(false);

    await act(async () => {
      await result.current.selectProvider("openai_compat");
    });

    await waitFor(() => expect(result.current.compatStatus?.ready).toBe(false));

    let saved = false;
    await act(async () => {
      saved =
        (await result.current.saveCompatConfig?.({
          base_url: "https://proxy.example.com/v1/chat/completions",
          model: "custom-deepseek-v4",
          organization: "org-1",
          headers: [],
          supports_tools: true,
        })) ?? false;
    });

    expect(saved).toBe(true);
    expect(result.current.compatConfig?.model).toBe("custom-deepseek-v4");
    expect(result.current.compatStatus?.ready).toBe(true);
    expect(result.current.selectedModel).toBe("custom-deepseek-v4");
  });

  it("ignores compatible status from a previous selection or before a save", async () => {
    state.supported.push({
      name: "openai_compat",
      display_name: "OpenAI Compatible",
      models: [],
    });
    state.credentialed.add("openai_compat");
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const initial: CompatStatus = {
      has_base_url: false,
      base_url_valid: false,
      has_model: false,
      has_organization: false,
      header_count: 0,
      has_credential: true,
      ready: false,
    };
    let finishOld!: (status: CompatStatus) => void;
    state.nextCompatStatus = new Promise((resolve) => { finishOld = resolve; });
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(state.nextCompatStatus).toBeNull());
    await act(async () => result.current.selectProvider("openai"));
    await act(async () => finishOld({ ...initial, ready: true }));
    expect(result.current.compatSetupReady).toBe(false);
    expect(result.current.compatStatus).toBeNull();

    state.nextCompatStatus = new Promise((resolve) => { finishOld = resolve; });
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(state.nextCompatStatus).toBeNull());
    await act(async () => {
      expect(await result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1",
        model: "configured-model",
        organization: null,
        headers: [],
        supports_tools: true,
      })).toBe(true);
    });
    await act(async () => finishOld({ ...initial, ready: false }));
    expect(result.current.compatStatus?.ready).toBe(true);
    expect(result.current.compatConfig?.model).toBe("configured-model");
    expect(result.current.compatSetupReady).toBe(true);

    // A global checklist reload must finish even if Settings switches away.
    state.nextCompatStatus = new Promise((resolve) => { finishOld = resolve; });
    let reloading!: Promise<void>;
    act(() => { reloading = result.current.reload(); });
    await waitFor(() => expect(state.nextCompatStatus).toBeNull());
    await act(async () => result.current.selectProvider("openai"));
    await act(async () => {
      finishOld({ ...initial, has_credential: false });
      await reloading;
    });
    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.compatSetupReady).toBe(false);
  });

  it("ignores an older whole reload and keeps loading until the current credential snapshot arrives", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    state.settings.set("openai_compat.base_url", "https://configured.example/v1");
    state.settings.set("openai_compat.model", "configured");
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    let finishOld!: () => void;
    let old!: Promise<void>;
    state.nextProviderListRead = new Promise((resolve) => { finishOld = resolve; });
    act(() => { old = result.current.reload(); });
    await waitFor(() => expect(state.nextProviderListRead).toBeNull());

    let finishNew!: () => void;
    let connect!: Promise<boolean>;
    state.nextProviderListRead = new Promise((resolve) => { finishNew = resolve; });
    act(() => { connect = result.current.connect("openai_compat", "Compatible", "fixture"); });
    await waitFor(() => expect(state.nextProviderListRead).toBeNull());
    await act(async () => { finishOld(); await old; });
    expect(result.current.loading).toBe(true);

    await act(async () => {
      finishNew();
      expect(await connect).toBe(true);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.compatSetupReady).toBe(true);
    expect(result.current.providers.find((entry) =>
      entry.supported.name === "openai_compat"
    )?.configured).toBe(true);
  });

  it("reconciles once after an overlapping compatible config save and credential write", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(result.current.compatStatus?.ready).toBe(false));
    let finishSaveWrite!: () => void;
    let saving!: Promise<boolean> | undefined;
    state.nextCompatWrite = new Promise((resolve) => { finishSaveWrite = resolve; });
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1",
        model: "configured",
        organization: null,
        headers: [],
        supports_tools: true,
      });
    });
    await waitFor(() => expect(state.nextCompatWrite).toBeNull());
    mockInvoke.mockClear();
    await act(async () => {
      expect(await result.current.connect("openai_compat", "Compatible", "fixture")).toBe(true);
    });
    expect(result.current.loading).toBe(true);
    expect(mockInvoke).not.toHaveBeenCalledWith("list_providers");
    await act(async () => {
      finishSaveWrite();
      expect(await saving).toBe(true);
    });
    expect(result.current.compatSetupReady).toBe(true);
    expect(result.current.compatStatus?.ready).toBe(true);
    expect(result.current.compatConfig?.base_url).toBe("https://configured.example/v1");
    expect(mockInvoke.mock.calls.filter(([name]) => name === "list_providers")).toHaveLength(1);
  });

  it("keeps a newer explicit model selection after a compatible-save write is already in flight", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.selectProvider("openai_compat"));
    let release!: () => void;
    let saving!: Promise<boolean> | undefined;
    state.nextSelectedModelWrite = new Promise((resolve) => { release = resolve; });
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1",
        model: "compatible-model",
        organization: null,
        headers: [],
        supports_tools: true,
      });
    });
    await waitFor(() => expect(state.nextSelectedModelWrite).toBeNull());
    let selecting!: Promise<void>;
    act(() => { selecting = result.current.selectProviderAndModel("openai", "gpt-5.2"); });
    await act(async () => {
      release();
      expect(await saving).toBe(true);
      await selecting;
    });
    expect(result.current.selectedProvider).toBe("openai");
    expect(result.current.selectedModel).toBe("gpt-5.2");
    expect(state.settings.get("provider.model")).toBe("gpt-5.2");
  });

  it("publishes an authorized model write that finishes after the Compat form closes", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(result.current.compatConfig).not.toBeNull());

    let finishDispatchedModel!: () => void;
    state.nextSelectedModelWrite = new Promise((resolve) => { finishDispatchedModel = resolve; });
    let saving!: Promise<boolean> | undefined;
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1", model: "saved-default",
        organization: null, headers: [], supports_tools: true,
      });
    });
    await waitFor(() => expect(state.nextSelectedModelWrite).toBeNull());
    act(() => { result.current.bindCompatSettingsForm?.(null); });
    expect(result.current.compatConfig).toBeNull();
    await act(async () => {
      finishDispatchedModel();
      expect(await saving).toBe(true);
    });

    expect(state.settings.get("provider.model")).toBe("saved-default");
    expect(result.current.selectedModel).toBe("saved-default");
    expect(result.current.compatConfig).toBeNull();
  });

  it("skips a queued default-model write when the Compat form scope changes", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(result.current.compatConfig).not.toBeNull());

    let finishExplicitModel!: () => void;
    state.nextSelectedModelWrite = new Promise((resolve) => { finishExplicitModel = resolve; });
    let selecting!: Promise<void>;
    act(() => { selecting = result.current.selectModel("explicit-model"); });
    await waitFor(() => expect(state.nextSelectedModelWrite).toBeNull());

    let saving!: Promise<boolean> | undefined;
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1", model: "saved-default",
        organization: null, headers: [], supports_tools: true,
      });
    });
    // The endpoint has saved and the default-model write is now queued behind
    // the earlier explicit selection.
    await waitFor(() => expect(result.current.compatConfig?.model).toBe("saved-default"));
    act(() => { result.current.bindCompatSettingsForm?.({ updatesGlobalModel: false }); });
    expect(result.current.compatConfig).toBeNull();
    await act(async () => {
      finishExplicitModel();
      await selecting;
      expect(await saving).toBe(true);
    });

    expect(state.settings.get("provider.model")).toBe("explicit-model");
    expect(result.current.selectedModel).toBe("explicit-model");
    expect(mockInvoke).not.toHaveBeenCalledWith("set_setting", {
      key: "provider.model", value: "saved-default",
    });
  });

  it("reconciles setup without restoring an older provider and model selection", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    const status: CompatStatus = {
      has_base_url: true, base_url_valid: true, has_model: true,
      has_organization: false, header_count: 0, has_credential: false, ready: false,
    };
    let finishSaveWrite!: () => void;
    let saving!: Promise<boolean> | undefined;
    state.nextCompatWrite = new Promise((resolve) => { finishSaveWrite = resolve; });
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1", model: "compatible-model",
        organization: null, headers: [], supports_tools: true,
      });
    });
    await waitFor(() => expect(state.nextCompatWrite).toBeNull());

    let finishProviderWrite!: () => void;
    let selecting!: Promise<void>;
    state.nextSelectedProviderWrite = new Promise((resolve) => { finishProviderWrite = resolve; });
    act(() => {
      selecting = result.current.selectProviderAndModel("anthropic", "claude-sonnet-4");
    });
    await waitFor(() => expect(state.nextSelectedProviderWrite).toBeNull());

    mockInvoke.mockClear();
    let finishReadiness!: (value: CompatStatus) => void;
    state.nextCompatStatus = new Promise((resolve) => { finishReadiness = resolve; });
    act(() => { finishSaveWrite(); });
    await waitFor(() => expect(state.nextCompatStatus).toBeNull());
    await act(async () => {
      finishProviderWrite();
      await selecting;
    });
    await act(async () => {
      finishReadiness(status);
      expect(await saving).toBe(true);
    });

    expect(result.current.selectedProvider).toBe("anthropic");
    expect(result.current.selectedModel).toBe("claude-sonnet-4");
    expect(state.settings.get("provider.selected")).toBe("anthropic");
    expect(state.settings.get("provider.model")).toBe("claude-sonnet-4");
    for (const key of ["provider.selected", "provider.model", "provider.effort"]) {
      expect(mockInvoke).not.toHaveBeenCalledWith("get_setting", { key });
    }
  });

  it("hydrates only the current Compat form after returning during a pending save", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    state.credentialed.add("openai_compat");
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => result.current.selectProvider("openai_compat"));
    await waitFor(() => expect(result.current.compatStatus?.ready).toBe(false));

    let finishSaveWrite!: () => void;
    let saving!: Promise<boolean> | undefined;
    state.nextCompatWrite = new Promise((resolve) => { finishSaveWrite = resolve; });
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1", model: "configured",
        organization: null, headers: [], supports_tools: true,
      });
    });
    await waitFor(() => expect(state.nextCompatWrite).toBeNull());
    await act(async () => result.current.selectProvider("openai"));
    await act(async () => result.current.selectProvider("openai_compat"));
    expect(result.current.compatStatus).toBeNull();
    expect(result.current.compatConfig).toBeNull();

    const ready: CompatStatus = {
      has_base_url: true, base_url_valid: true, has_model: true,
      has_organization: false, header_count: 0, has_credential: true, ready: true,
    };
    // The global status lands before form hydration, whose independent
    // status request then fails transiently. The ready global result must
    // still reach the newly hydrated form without changing its fields.
    state.queuedCompatStatuses = [ready, null];
    await act(async () => {
      finishSaveWrite();
      expect(await saving).toBe(true);
    });
    expect(state.queuedCompatStatuses).toEqual([]);
    expect(result.current.compatSetupReady).toBe(true);
    expect(result.current.compatStatus?.ready).toBe(true);
    expect(result.current.compatConfig?.base_url).toBe("https://configured.example/v1");
    expect(result.current.compatConfig?.model).toBe("configured");

    // Presence failure is conservative for setup, not a reason to destroy
    // hydrated form state or fetch its editable config again.
    mockInvoke.mockClear();
    state.nextCompatStatus = Promise.resolve(null);
    await act(async () => result.current.reload());
    expect(result.current.compatSetupReady).toBe(false);
    expect(result.current.compatStatus?.ready).toBe(true);
    await act(async () => result.current.reload());
    expect(result.current.compatSetupReady).toBe(true);
    expect(mockInvoke).not.toHaveBeenCalledWith("get_compat_config");
  });

  it("preserves a newer effort choice during post-save provider reconciliation", async () => {
    state.supported.push({ name: "openai_compat", display_name: "Compatible", models: [] });
    state.credentialed.add("openai_compat");
    state.settings.set("provider.effort", "low");
    const { result } = renderHook(useProviders);
    await waitFor(() => expect(result.current.loading).toBe(false));

    let finishSaveWrite!: () => void;
    let finishReloadStatus!: (value: CompatStatus) => void;
    let saving!: Promise<boolean> | undefined;
    state.nextCompatWrite = new Promise((resolve) => { finishSaveWrite = resolve; });
    act(() => {
      saving = result.current.saveCompatConfig?.({
        base_url: "https://configured.example/v1", model: "configured",
        organization: null, headers: [], supports_tools: true,
      });
    });
    await waitFor(() => expect(state.nextCompatWrite).toBeNull());
    const ready: CompatStatus = {
      has_base_url: true, base_url_valid: true, has_model: true,
      has_organization: false, header_count: 0, has_credential: true, ready: true,
    };
    state.nextCompatStatus = new Promise((resolve) => { finishReloadStatus = resolve; });
    await act(async () => finishSaveWrite());
    await waitFor(() => expect(state.nextCompatStatus).toBeNull());
    await act(async () => result.current.selectEffort("high"));
    await act(async () => {
      finishReloadStatus(ready);
      expect(await saving).toBe(true);
    });
    expect(result.current.selectedEffort).toBe("high");
    expect(state.settings.get("provider.effort")).toBe("high");
  });
});

describe("useProviders — dedicated local runtimes (Stage 12)", () => {
  it("identifies local providers and formats clean Local — <Runtime> group names", () => {
    expect(isLocalProvider("ollama")).toBe(true);
    expect(isLocalProvider("lmstudio")).toBe(true);
    expect(isLocalProvider("llama_cpp")).toBe(true);
    expect(isLocalProvider("local_openai_compatible")).toBe(true);
    expect(isLocalProvider("openai_compat")).toBe(false);
    expect(isLocalProvider("openai")).toBe(false);

    expect(formatLocalGroupName("Ollama")).toBe("Local — Ollama");
    expect(formatLocalGroupName("LM Studio")).toBe("Local — LM Studio");
    expect(formatLocalGroupName("llama.cpp")).toBe("Local — llama.cpp");
    expect(formatLocalGroupName("Local OpenAI Compatible")).toBe(
      "Local — OpenAI Compatible"
    );
  });

  it("loads local endpoints keyless, tests connection, merges discovered models, and prunes removed models on refresh", async () => {
    state.supported.push(
      { name: "ollama", display_name: "Ollama", models: [] },
      { name: "lmstudio", display_name: "LM Studio", models: [] }
    );
    state.refreshedByConnection.set("ollama", [
      {
        connection_id: "ollama",
        model_id: "gemma4:latest",
        context_window: 8192,
        max_output_tokens: null,
        supported_efforts: ["low", "medium", "high"],
        supports_thinking: true,
        supports_attachments: true,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
      {
        connection_id: "ollama",
        model_id: "qwen2.5:7b",
        context_window: 32768,
        max_output_tokens: null,
        supported_efforts: [],
        supports_thinking: false,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
    ]);

    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Must NEVER probe keyring for keyless local providers.
    expect(mockInvoke).not.toHaveBeenCalledWith("has_provider_credential", {
      provider: "ollama",
    });
    expect(result.current.localEndpoints?.ollama).toBe(
      "http://127.0.0.1:11434"
    );

    // Save custom endpoint URL without any API key.
    await act(async () => {
      const ok = await result.current.saveLocalEndpoint?.(
        "ollama",
        "http://127.0.0.1:11435"
      );
      expect(ok).toBe(true);
    });
    expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
      key: "local.ollama.base_url",
      value: "http://127.0.0.1:11435",
    });

    expect(result.current.readyLocalProviders).toEqual([]);

    // Explicit native verification changes readiness, after which the hook
    // refreshes the backend projection rather than inferring from the URL.
    state.readyLocalProviders = ["ollama"];
    await act(async () => {
      const res = await result.current.testLocalConnection?.(
        "ollama",
        "http://127.0.0.1:11435"
      );
      expect(res?.ok).toBe(true);
      expect(res?.discovered_count).toBe(2);
    });
    expect(
      mergeConnectionModels([], "ollama", result.current.capabilities)
    ).toEqual(["gemma4:latest", "qwen2.5:7b"]);
    expect(result.current.readyLocalProviders).toEqual(["ollama"]);
    expect(
      result.current.providers.find((p) => p.supported.name === "ollama")
        ?.available
    ).toBe(true);

    // Refresh after deleting `qwen2.5:7b` prunes it from local capabilities.
    state.refreshedByConnection.set("ollama", [
      state.refreshedByConnection.get("ollama")![0]!,
    ]);
    await act(async () => {
      await result.current.refreshModelMetadata("ollama");
    });
    expect(
      mergeConnectionModels([], "ollama", result.current.capabilities)
    ).toEqual(["gemma4:latest"]);

    state.readyLocalProviders = [];
    await act(async () => {
      await result.current.saveLocalEndpoint?.("ollama", "https://changed.example");
    });
    expect(result.current.readyLocalProviders).toEqual([]);
    expect(mockInvoke).not.toHaveBeenCalledWith("has_provider_credential", {
      provider: "ollama",
    });

    state.readyLocalProviders = ["ollama"];
    await act(async () => result.current.reload());
    expect(result.current.readyLocalProviders).toEqual(["ollama"]);
    state.localConnectionFails = true;
    state.readyLocalProviders = [];
    await act(async () => {
      expect((await result.current.testLocalConnection?.("ollama"))?.ok).toBe(false);
    });
    expect(result.current.readyLocalProviders).toEqual([]);
  });
});

describe("connection-scoped discovery", () => {
  it.each(["discarded", "readiness"])("revokes populated account rows during %s reconciliation", async (mode) => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const first = discoveryOutcome("openai", [apiRow("openai", "old-account")], "verified", 1);
    state.discoveries.push(Promise.resolve(first));
    await act(async () => result.current.refreshModelMetadata("openai"));
    expect(result.current.providers[0].supported.models).toEqual(["old-account"]);
    state.snapshots = [discoveryOutcome("openai", [], "saved", 2).snapshot];
    if (mode === "discarded") {
      state.discoveries.push(Promise.resolve({ ...first, discarded_stale: true }));
      await act(async () => result.current.refreshModelMetadata("openai"));
    } else {
      await act(async () => { await result.current.disconnect("anthropic"); });
    }
    expect(result.current.providers[0].discovery?.status).toBe("saved");
    expect(result.current.capabilities.some((row) => row.model_id === "old-account")).toBe(false);
    expect(result.current.selectedModel).toBe("gpt-5.2");
  });

  it.each([
    ["rejected_credentials", "offline"],
    ["forbidden_scope", "rate_limited"],
  ] as const)("retains %s after %s until success or replacement", async (denial, retry) => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const failed = discoveryOutcome("openai", [], retry);
    failed.snapshot.authorization_failure = denial;
    state.discoveries.push(Promise.resolve(discoveryOutcome("openai", [], denial)),
      Promise.resolve(failed), Promise.resolve(discoveryOutcome("openai", [])),
      Promise.resolve(failed), Promise.resolve(discoveryOutcome("openai", [], "offline", 1)));
    const refresh = () => act(async () => result.current.refreshModelMetadata("openai"));
    await refresh();
    expect(result.current.providers[0].available).toBe(false);
    await refresh();
    expect(result.current.providers[0].available).toBe(false);
    expect(result.current.selectedModel).toBe("gpt-5.2");
    await refresh();
    expect(result.current.providers[0].available).toBe(true);
    await refresh();
    expect(result.current.providers[0].available).toBe(false);
    await act(async () => { await result.current.connect("openai", "OpenAI", "fixture-new"); });
    expect(result.current.providers[0].available).toBe(true);
  });

  it("does no network discovery on clean install or with retained keyring data", async () => {
    state.credentialed.clear();
    state.configured = [];
    const clean = renderHook(() => useProviders());
    await waitFor(() => expect(clean.result.current.loading).toBe(false));
    expect(clean.result.current.providers[0].discovery?.status).toBe("no_credentials");
    clean.unmount();
    state.credentialed.add("openai");
    const upgrade = renderHook(() => useProviders());
    await waitFor(() => expect(upgrade.result.current.loading).toBe(false));
    expect(upgrade.result.current.providers[0]).toMatchObject({
      credentialed: true, available: false, discovery: { status: "saved" },
    });
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "discover_provider_models")).toHaveLength(0);
  });

  it("does not block Connect, ignores late key and disconnect responses, and never sends keys to discovery", async () => {
    let complete!: (value: ConnectionDiscoveryOutcome) => void;
    state.discoveries.push(new Promise((resolve) => { complete = resolve; }));
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { expect(await result.current.connect("openai", "OpenAI", "fixture-A")).toBe(true); });
    expect(result.current.providers[0].checking).toBe(true);
    const row = apiRow("openai", "gpt-5.2", 16000);
    state.discoveries.push(Promise.resolve(discoveryOutcome("openai", [row], "verified", 2)));
    await act(async () => { await result.current.connect("openai", "OpenAI", "fixture-B"); });
    await act(async () => complete(discoveryOutcome("openai", [apiRow("openai", "retired")], "verified", 1)));
    expect(result.current.selectedCapabilities?.context_window).toBe(16000);
    expect(result.current.providers[0].supported.models).toEqual(["gpt-5.2"]);
    expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "discover_provider_models"))
      .toEqual(Array(2).fill(["discover_provider_models", { connectionId: "openai" }]));
    state.discoveries.push(new Promise((resolve) => { complete = resolve; }));
    await act(async () => { await result.current.connect("openai", "OpenAI", "fixture-C"); });
    await act(async () => { await result.current.disconnect("openai"); });
    await act(async () => complete(discoveryOutcome("openai", [row], "verified", 3)));
    expect(result.current.providers[0].discovery?.status).toBe("no_credentials");
    expect(result.current.capabilities.some((c) => c.model_id === row.model_id)).toBe(false);
  });

  it("keeps stale rows, rejects foreign rows, honors complete empty listings and preserves the saved selection", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const row = apiRow("openai", "gpt-5.2");
    const stale = discoveryOutcome("openai", [{ ...row, is_stale: true }], "offline");
    stale.snapshot.is_stale = true;
    stale.snapshot.authoritative_models = [row.model_id];
    state.discoveries.push(Promise.resolve(stale),
      Promise.resolve(discoveryOutcome("openai", [apiRow("anthropic", "gpt-5.2", 1)])),
      Promise.resolve(discoveryOutcome("openai", [])));
    await act(async () => result.current.refreshModelMetadata("openai"));
    expect(result.current.selectedCapabilities?.is_stale).toBe(true);
    await act(async () => result.current.refreshModelMetadata("openai"));
    expect(result.current.selectedCapabilities?.context_window).toBe(4096);
    await act(async () => result.current.refreshModelMetadata("openai"));
    expect(result.current.providers[0].supported.models).toEqual([]);
    expect(result.current.selectedModel).toBe("gpt-5.2");
    expect(state.settings.get("provider.model")).toBe("gpt-5.2");
  });

  it("never revives removed static IDs on partial-after-complete responses, retaining manual models", () => {
    const snapshot = discoveryOutcome("openai", [apiRow("openai", "current")]).snapshot;
    snapshot.completeness = "partial";
    const rows = [apiRow("openai", "retired"), { ...apiRow("openai", "manual"), has_manual_override: true },
      apiRow("anthropic", "foreign")];
    expect(mergeConnectionModels(["retired"], "openai", rows, "custom", snapshot)).toEqual(["current", "custom", "manual"]);
  });

  it("keeps a denied selected openai_compat connection blocked across delayed reconciliation after a model-only save", async () => {
    state.supported = [
      ...state.supported,
      { name: "openai_compat", display_name: "OpenAI-Compatible", models: [] },
    ];
    state.configured = [{ id: 9, name: "openai_compat", display_name: "OpenAI-Compatible" }];
    state.credentialed = new Set<string>(["openai_compat"]);
    state.settings = new Map<string, string | null>([
      ["provider.selected", "openai_compat"],
      ["provider.model", "old-model"],
      ["openai_compat.base_url", "https://compat.example/v1"],
      ["openai_compat.model", "old-model"],
      ["openai_compat.supports_tools", "true"],
    ]);
    const discoveredRow = apiRow("openai_compat", "discovered-model", 32768);
    const denied = discoveryOutcome("openai_compat", [discoveredRow], "catalog_reachable", 1).snapshot;
    denied.authorization_failure = "rejected_credentials";
    state.capabilities = [discoveredRow];
    state.snapshots = [denied];

    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const compat = () => result.current.providers.find((p) => p.supported.name === "openai_compat")!;
    expect(result.current.selectedProvider).toBe("openai_compat");
    expect(compat().available).toBe(false);
    expect(connectionBlocked(compat().discovery)).toBe(true);

    let releaseSnapshots!: () => void;
    state.nextSnapshotRead = new Promise<void>((resolve) => { releaseSnapshots = resolve; });
    let savePromise!: Promise<boolean>;
    act(() => {
      savePromise = result.current.saveCompatConfig!({
        base_url: "https://compat.example/v1",
        model: "new-model",
        organization: null,
        headers: [],
        supports_tools: false,
      });
    });

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_compat_config", expect.anything());
      expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "list_connection_discovery_states").length).toBeGreaterThanOrEqual(2);
    });
    // While reconciliation is delayed, the connection stays blocked and old API metadata is discarded.
    expect(compat().available).toBe(false);
    expect(connectionBlocked(compat().discovery)).toBe(true);
    expect(compat().discovery?.authorization_failure).toBe("rejected_credentials");
    expect(compat().discovery?.authoritative_models).toBeNull();
    expect(result.current.capabilities.some((row) => row.model_id === "discovered-model")).toBe(false);

    await act(async () => {
      releaseSnapshots();
      expect(await savePromise).toBe(true);
    });
    expect(compat().available).toBe(false);
    expect(connectionBlocked(compat().discovery)).toBe(true);
    expect(compat().discovery?.authorization_failure).toBe("rejected_credentials");

    // Once a coherent replacement snapshot arrives for a rotated/changed identity, it unblocks.
    state.snapshots = [discoveryOutcome("openai_compat", [], "saved", 2).snapshot];
    await act(async () => {
      expect(await result.current.saveCompatConfig!({
        base_url: "https://compat.example/v1",
        model: "new-model",
        organization: "org-rotated",
        headers: [],
        supports_tools: false,
      })).toBe(true);
    });
    expect(compat().available).toBe(true);
    expect(connectionBlocked(compat().discovery)).toBe(false);
  });

  it.each(["rejected_credentials", "forbidden_scope"] as const)(
    "preserves %s on a selected openai_compat connection when reconciliation rejects after a model-only save",
    async (denial) => {
      state.supported = [
        ...state.supported,
        { name: "openai_compat", display_name: "OpenAI-Compatible", models: [] },
      ];
      state.configured = [{ id: 9, name: "openai_compat", display_name: "OpenAI-Compatible" }];
      state.credentialed = new Set<string>(["openai_compat"]);
      state.settings = new Map<string, string | null>([
        ["provider.selected", "openai_compat"],
        ["provider.model", "old-model"],
        ["openai_compat.base_url", "https://compat.example/v1"],
        ["openai_compat.model", "old-model"],
        ["openai_compat.supports_tools", "true"],
      ]);
      const denied = discoveryOutcome("openai_compat", [], denial, 1).snapshot;
      denied.authorization_failure = denial;
      state.snapshots = [denied];

      const { result } = renderHook(() => useProviders());
      await waitFor(() => expect(result.current.loading).toBe(false));
      const compat = () => result.current.providers.find((p) => p.supported.name === "openai_compat")!;
      expect(compat().available).toBe(false);
      expect(connectionBlocked(compat().discovery)).toBe(true);

      failNext.command = "list_connection_discovery_states";
      await act(async () => {
        expect(await result.current.saveCompatConfig!({
          base_url: "https://compat.example/v1",
          model: "new-model",
          organization: null,
          headers: [],
          supports_tools: false,
        })).toBe(true);
      });

      expect(result.current.compatSaving).toBe(false);
      expect(result.current.loading).toBe(false);
      expect(result.current.selectedProvider).toBe("openai_compat");
      expect(compat().available).toBe(false);
      expect(connectionBlocked(compat().discovery)).toBe(true);
      expect(compat().discovery?.authorization_failure).toBe(denial);
    }
  );
});

describe("Stage 16 PR 06 — personal providers, endpoint preview & status tones", () => {
  beforeEach(() => {
    state.personalSnapshot = {
      version: 1,
      revision: "rev-0",
      providers: [],
      load_error: null,
    };
  });

  it("computes exact base_url vs full_url endpoint previews without doubling /chat/completions or inventing hosts", () => {
    const baseProxy = computeLocalEndpointPreview(
      "https://proxy.example.com/corp/v1/",
      "base_url"
    );
    expect(baseProxy.valid).toBe(true);
    expect(baseProxy.effective_chat_url).toBe(
      "https://proxy.example.com/corp/v1/chat/completions"
    );
    expect(baseProxy.effective_models_url).toBe(
      "https://proxy.example.com/corp/v1/models"
    );

    const alreadyChat = computeLocalEndpointPreview(
      "https://proxy.example.com/corp/v1/chat/completions",
      "base_url"
    );
    expect(alreadyChat.valid).toBe(true);
    expect(alreadyChat.effective_chat_url).toBe(
      "https://proxy.example.com/corp/v1/chat/completions"
    );

    const fullCustom = computeLocalEndpointPreview(
      "https://proxy.example.com/gateway/invoke",
      "full_url"
    );
    expect(fullCustom.valid).toBe(true);
    expect(fullCustom.effective_chat_url).toBe(
      "https://proxy.example.com/gateway/invoke"
    );
    expect(fullCustom.effective_models_url).toBeNull();

    const insecure = computeLocalEndpointPreview(
      "http://remote.example.com/v1",
      "base_url"
    );
    expect(insecure.valid).toBe(false);
    expect(insecure.effective_chat_url).toBeNull();

    const loopback = computeLocalEndpointPreview(
      "http://127.0.0.1:8080/v1",
      "base_url"
    );
    expect(loopback.valid).toBe(true);
    expect(loopback.is_loopback).toBe(true);
  });

  it("never maps a merely saved key, public catalog, or stale snapshot to verified tone", () => {
    const base = {
      supported: { name: "nvidia", display_name: "NVIDIA NIM", models: [] },
      configured: true,
      credentialed: true,
      available: false,
    };
    expect(providerStatusTone(base)).toBe("saved");
    expect(
      providerStatusTone({
        ...base,
        discovery: {
          connection_id: "nvidia",
          auth_kind: "remote_api_key",
          identity: {
            connection_id: "nvidia",
            normalized_destination: "https://integrate.api.nvidia.com/v1",
            credential_generation: 1,
            protocol: "openai-chat",
            account_scope: "default",
          },
          status: "catalog_reachable",
          completeness: "complete",
          discovered_count: 5,
          is_stale: false,
          origin_requires_reconnect: false,
        },
      })
    ).toBe("saved");
    expect(
      providerStatusTone({
        ...base,
        discovery: {
          connection_id: "nvidia",
          auth_kind: "remote_api_key",
          identity: {
            connection_id: "nvidia",
            normalized_destination: "https://integrate.api.nvidia.com/v1",
            credential_generation: 1,
            protocol: "openai-chat",
            account_scope: "default",
          },
          status: "verified",
          completeness: "complete",
          discovered_count: 5,
          is_stale: false,
          origin_requires_reconnect: false,
        },
      })
    ).toBe("verified");
    expect(
      providerStatusTone({
        ...base,
        discovery: {
          connection_id: "nvidia",
          auth_kind: "remote_api_key",
          identity: {
            connection_id: "nvidia",
            normalized_destination: "https://integrate.api.nvidia.com/v1",
            credential_generation: 1,
            protocol: "openai-chat",
            account_scope: "default",
          },
          status: "verified",
          completeness: "complete",
          discovered_count: 5,
          is_stale: true,
          origin_requires_reconnect: false,
        },
      })
    ).toBe("warn");
  });

  it("round-trips personal providers through upsert, reload, delete, and blocks availability when requires_reconnect is set", async () => {
    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      const res = await result.current.upsertPersonalProvider!({
        id: "lab-a",
        name: "Lab A",
        protocol: "openai-chat",
        endpoint_mode: "base_url",
        base_url: "https://lab-a.example.com/v1",
        models: [{ id: "shared-model" }],
        supports_tools: true,
      });
      expect(res.ok).toBe(true);
    });

    expect(result.current.personalProviders).toHaveLength(1);
    expect(result.current.personalProviders![0]!.effective_chat_url).toBe(
      "https://lab-a.example.com/v1/chat/completions"
    );
    expect(
      result.current.providers.some((p) => p.supported.name === "lab-a")
    ).toBe(true);

    // Simulate external edit causing requires_reconnect = true while keyring entry exists.
    state.credentialed.add("lab-a");
    state.personalSnapshot.providers[0]!.has_credential = true;
    state.personalSnapshot.providers[0]!.requires_reconnect = true;
    await act(async () => {
      await result.current.reloadPersonalProviders!();
    });

    const labEntry = result.current.providers.find(
      (p) => p.supported.name === "lab-a"
    )!;
    expect(labEntry.available).toBe(false);
    expect(providerStatusTone(labEntry)).toBe("warn");

    // Delete removes personal provider cleanly.
    await act(async () => {
      const del = await result.current.deletePersonalProvider!("lab-a");
      expect(del.ok).toBe(true);
    });
    expect(result.current.personalProviders).toHaveLength(0);
    expect(
      result.current.providers.some((p) => p.supported.name === "lab-a")
    ).toBe(false);
  });

  it("switches between identical model IDs across two connections, resets unsupported saved effort, and discards stale out-of-order switches", async () => {
    state.supported = [
      { name: "gateway-a", display_name: "Gateway A", models: ["example-chat"] },
      { name: "gateway-b", display_name: "Gateway B", models: ["example-chat"] },
    ];
    state.configured = [
      { id: 1, name: "gateway-a", display_name: "Gateway A" },
      { id: 2, name: "gateway-b", display_name: "Gateway B" },
    ];
    state.credentialed = new Set(["gateway-a", "gateway-b"]);
    state.settings.set("provider.selected", "gateway-a");
    state.settings.set("provider.model", "example-chat");
    state.settings.set("provider.effort", "max");
    state.capabilities = [
      {
        connection_id: "gateway-a",
        model_id: "example-chat",
        context_window: 128_000,
        max_output_tokens: 16_000,
        supported_efforts: ["low", "high", "max"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
      {
        connection_id: "gateway-b",
        model_id: "example-chat",
        context_window: null,
        max_output_tokens: null,
        supported_efforts: ["low", "medium"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
    ];

    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedProvider).toBe("gateway-a");
    expect(result.current.selectedModel).toBe("example-chat");
    expect(result.current.selectedEffort).toBe("max");
    expect(result.current.selectedCapabilities?.context_window).toBe(128_000);

    // Switching to gateway-b::example-chat updates connection + capabilities atomically
    // and cleanly resets unsupported saved effort ("max") to Default (null).
    await act(async () => {
      await result.current.selectProviderAndModel("gateway-b", "example-chat");
    });
    expect(result.current.selectedProvider).toBe("gateway-b");
    expect(result.current.selectedModel).toBe("example-chat");
    expect(result.current.selectedCapabilities?.connection_id).toBe("gateway-b");
    expect(result.current.selectedCapabilities?.context_window).toBeNull();
    expect(result.current.selectedEffort).toBeNull();
    expect(state.settings.get("provider.effort")).toBeUndefined();

    // Out-of-order slow switch back to gateway-a superseded by immediate gateway-b pick:
    // the late gateway-a write must NOT overwrite gateway-b.
    let releaseSlowSwitch!: () => void;
    state.nextSelectedProviderWrite = new Promise<void>((resolve) => {
      releaseSlowSwitch = resolve;
    });
    let slowSwitch!: Promise<void>;
    act(() => {
      slowSwitch = result.current.selectProviderAndModel("gateway-a", "example-chat");
    });
    await waitFor(() => expect(state.nextSelectedProviderWrite).toBeNull());

    await act(async () => {
      await result.current.selectProviderAndModel("gateway-b", "example-chat");
    });
    await act(async () => {
      releaseSlowSwitch();
      await slowSwitch;
    });

    expect(result.current.selectedProvider).toBe("gateway-b");
    expect(result.current.selectedModel).toBe("example-chat");
    expect(result.current.selectedCapabilities?.connection_id).toBe("gateway-b");
  });

  it("reports Reconnect required for local providers with origin_requires_reconnect even when credentialed is false", () => {
    const entry = {
      supported: { name: "ollama", display_name: "Ollama", models: [] },
      configured: true,
      credentialed: false,
      available: false,
      discovery: {
        connection_id: "ollama",
        auth_kind: "local_server" as const,
        identity: {
          connection_id: "ollama",
          normalized_destination: "http://127.0.0.1:11434/api/tags",
          credential_generation: 1,
          protocol: "ollama",
          account_scope: "default",
        },
        status: "saved" as const,
        completeness: "none" as const,
        discovered_count: 0,
        is_stale: false,
        origin_requires_reconnect: true,
      },
    };
    const t = ((key: Parameters<typeof tr>[1]) =>
      tr("en", key)) as import("./useLocale").Strings["t"];
    expect(providerStatusTone(entry)).toBe("warn");
    expect(providerStatusLabel(entry, t)).toBe("Reconnect required");
  });

  it("preserves a mid-reload selection's capabilities when a non-startup reload finishes", async () => {
    state.supported = [
      { name: "gateway-a", display_name: "Gateway A", models: ["example-chat"] },
      { name: "gateway-b", display_name: "Gateway B", models: ["example-chat"] },
    ];
    state.configured = [
      { id: 1, name: "gateway-a", display_name: "Gateway A" },
      { id: 2, name: "gateway-b", display_name: "Gateway B" },
    ];
    state.credentialed = new Set(["gateway-a", "gateway-b"]);
    state.settings.set("provider.selected", "gateway-a");
    state.settings.set("provider.model", "example-chat");
    state.capabilities = [
      {
        connection_id: "gateway-a",
        model_id: "example-chat",
        context_window: 128_000,
        max_output_tokens: 16_000,
        supported_efforts: ["low"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
    ];

    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Start a manual reload that pauses on supported_providers, while the user
    // picks gateway-b::example-chat (whose capabilities come from getModelCapabilities).
    let finishReload!: () => void;
    state.nextSupportedRead = new Promise<void>((resolve) => {
      finishReload = resolve;
    });
    let reloadPromise!: Promise<void>;
    act(() => {
      reloadPromise = result.current.reload();
    });
    await waitFor(() => expect(state.nextSupportedRead).toBeNull());

    await act(async () => {
      await result.current.selectProviderAndModel("gateway-b", "example-chat");
    });
    expect(result.current.selectedProvider).toBe("gateway-b");
    expect(result.current.selectedCapabilities?.connection_id).toBe("gateway-b");

    await act(async () => {
      finishReload();
      await reloadPromise;
    });

    // Reload must NOT wipe out gateway-b::example-chat capabilities.
    expect(result.current.selectedProvider).toBe("gateway-b");
    expect(result.current.selectedModel).toBe("example-chat");
    expect(result.current.selectedCapabilities?.connection_id).toBe("gateway-b");
    expect(result.current.selectedCapabilities?.model_id).toBe("example-chat");
  });

  it("loads capabilities, resets unsupported effort, and guards stale writes in selectProvider when a model is retained", async () => {
    state.supported = [
      { name: "gateway-a", display_name: "Gateway A", models: ["example-chat"] },
      { name: "gateway-b", display_name: "Gateway B", models: ["example-chat"] },
    ];
    state.configured = [
      { id: 1, name: "gateway-a", display_name: "Gateway A" },
      { id: 2, name: "gateway-b", display_name: "Gateway B" },
    ];
    state.credentialed = new Set(["gateway-a", "gateway-b"]);
    state.settings.set("provider.selected", "gateway-a");
    state.settings.set("provider.model", "example-chat");
    state.settings.set("provider.effort", "max");
    state.capabilities = [
      {
        connection_id: "gateway-a",
        model_id: "example-chat",
        context_window: 128_000,
        max_output_tokens: 16_000,
        supported_efforts: ["low", "high", "max"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
      {
        connection_id: "gateway-b",
        model_id: "example-chat",
        context_window: 32_000,
        max_output_tokens: 8_000,
        supported_efforts: ["low"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
    ];

    const { result } = renderHook(() => useProviders());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedEffort).toBe("max");

    // Switching via selectProvider retains "example-chat", switches capabilities
    // to gateway-b, and resets unsupported saved effort ("max") to Default (null).
    await act(async () => {
      await result.current.selectProvider("gateway-b");
    });
    expect(result.current.selectedProvider).toBe("gateway-b");
    expect(result.current.selectedModel).toBe("example-chat");
    expect(result.current.selectedCapabilities?.connection_id).toBe("gateway-b");
    expect(result.current.selectedCapabilities?.context_window).toBe(32_000);
    expect(result.current.selectedEffort).toBeNull();
    expect(state.settings.get("provider.effort")).toBeUndefined();

    // Superseded selectProvider write must not clobber a newer pick.
    let releaseSlow!: () => void;
    state.nextSelectedProviderWrite = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowPick!: Promise<void>;
    act(() => {
      slowPick = result.current.selectProvider("gateway-a");
    });
    await waitFor(() => expect(state.nextSelectedProviderWrite).toBeNull());

    await act(async () => {
      await result.current.selectProvider("gateway-b");
    });
    await act(async () => {
      releaseSlow();
      await slowPick;
    });
    expect(result.current.selectedProvider).toBe("gateway-b");
  });
});
