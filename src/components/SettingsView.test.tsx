//! Panel pins for `SettingsView` (AC-211 minimum set, review 03 §6.3 item 2
//! — "writes ~12 setting keys incl. credential add/remove and autonomy
//! default; the value-domain rejection UX is unverified").
//!
//! The panel is rendered with its REAL shared stores (`useProviders`,
//! `useSpendLimit`, `useAutonomy`, `useAppearance`) so the pins exercise the
//! true data flow with invoke mocked at `@tauri-apps/api/core`: the mount
//! loads every power key once, the credential add path registers the
//! provider and stores the key via the wrappers and then discards the typed
//! secret from component state (a failed connect keeps it for correction),
//! the autonomy default persists through its key, the spend-limit field
//! rejects off-domain values locally (no IPC) and accepts integers, the
//! clear-all danger path reports a cancelled native confirmation honestly
//! and deletes nothing, and the in-page search jumps sections on Enter.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CompatConfig } from "../lib/tauri";
import { useAppearance } from "../lib/useAppearance";
import { useAutonomy } from "../lib/useAutonomy";
import { LocaleProvider } from "../lib/useLocale";
import { useProviders } from "../lib/useProviders";
import { useWorkspace } from "../lib/useWorkspace";
import { SPEND_LIMIT_KEY, useSpendLimit } from "../lib/useSpendLimit";
import ModalShell from "./Modal";
import SettingsView from "./SettingsView";
import {
  FLAG_DEFS,
  MCP_SERVERS_KEY,
  PRESET_KEY,
  RECENT_KEY,
  ROUTING_AGENT_KEY,
  ROUTING_CHAT_KEY,
} from "./settings/model";

const { mockInvoke, failNext, confirmFail, state } = vi.hoisted(() => {
  const failNext = { command: "" };
  const confirmFail = { active: false };
  const state = {
    supported: [] as { name: string; display_name: string; models: string[] }[],
    configured: [] as { id: number; name: string; display_name: string }[],
    credentialed: new Set<string>(),
    webCreds: new Set<string>(),
    settings: new Map<string, string | null>(),
    projectSettings: new Map<string, string | null>(),
    blocked: [] as { key: string; reason: string; detail: string }[],
    configNotice: null as string | null,
    workspaceRootOverride: "/tmp/workspace" as string | null,
    workspaceRegistryRoot: null as string | null,
    capOverrides: new Map<
      string,
      {
        context_window?: number | null;
        max_output_tokens?: number | null;
        supported_efforts?: string[] | null;
        supports_thinking?: boolean | null;
        supports_attachments?: boolean | null;
        supports_tools?: boolean | null;
      }
    >(),
    nextProviderId: 7,
    nextCompatConfig: null as Promise<CompatConfig> | null,
    nextAccessWrite: null as Promise<void> | null,
    nextCompatSave: null as Promise<void> | null,
    nextResolvedRead: null as Promise<void> | null,
    nextOllamaProbe: null as Promise<void> | null,
    nextResolvedMissing: false,
  };
  const buildResolved = () => {
    const knownKeys = new Set<string>([
      "appearance.theme",
      "agent.access_profile",
      "agent.autonomy",
      "agent.spend_limit_micro_usd",
      "provider.selected",
      "provider.model",
      "provider.capability_overrides",
      ...state.settings.keys(),
      ...state.projectSettings.keys(),
      ...state.blocked.map((b) => b.key),
    ]);
    const entries: Record<
      string,
      {
        key: string;
        value: string | null;
        source: "session" | "project" | "personal" | "default";
        blocked_project_value: boolean;
        blocked_reason: string | null;
      }
    > = {};
    for (const key of knownKeys) {
      const blockedItem = state.blocked.find((b) => b.key === key);
      const hasProject = state.projectSettings.has(key) && !blockedItem;
      const hasPersonal = state.settings.has(key);
      const value = hasProject
        ? (state.projectSettings.get(key) ?? null)
        : hasPersonal
          ? (state.settings.get(key) ?? null)
          : null;
      const source = hasProject
        ? "project"
        : hasPersonal
          ? "personal"
          : "default";
      entries[key] = {
        key,
        value,
        source,
        blocked_project_value: Boolean(blockedItem),
        blocked_reason: blockedItem?.reason ?? null,
      };
    }
    return {
      workspace_root: state.workspaceRootOverride,
      has_project_config:
        state.projectSettings.size > 0 || state.blocked.length > 0,
      entries,
      blocked: [...state.blocked],
      config_notice: state.configNotice,
    };
  };
  const buildCap = (connectionId: string, modelId: string) => {
    const overrideSpec = state.capOverrides.get(`${connectionId}::${modelId}`);
    return {
      connection_id: connectionId,
      model_id: modelId,
      context_window: overrideSpec?.context_window ?? 128_000,
      max_output_tokens: overrideSpec?.max_output_tokens ?? 16_384,
      supported_efforts: overrideSpec?.supported_efforts ?? [
        "low",
        "medium",
        "high",
      ],
      supports_thinking: overrideSpec?.supports_thinking ?? true,
      supports_attachments: overrideSpec?.supports_attachments ?? false,
      supports_tools: overrideSpec?.supports_tools ?? true,
      provenance: overrideSpec ? "manual_override" : "built_in_catalog",
      has_manual_override: Boolean(overrideSpec),
    };
  };
  const mockInvoke = vi.fn(
    async (command: string, args?: Record<string, unknown>) => {
      if (failNext.command === command) {
        failNext.command = "";
        throw { kind: "db", message: "backend refused" };
      }
      if (command === "request_confirmation" && confirmFail.active) {
        // The user cancelled at the blocking native OS dialog.
        throw {
          kind: "confirmationRequired",
          message: "cancelled at the native prompt",
        };
      }
      switch (command) {
        case "supported_providers":
          return JSON.parse(JSON.stringify(state.supported));
        case "list_providers":
          return JSON.parse(JSON.stringify(state.configured));
        case "get_setting":
          return state.settings.get((args as { key: string }).key) ?? null;
        case "set_setting": {
          const { key, value } = args as { key: string; value: string | null };
          if (key === "agent.access_profile" && state.nextAccessWrite) {
            const pending = state.nextAccessWrite;
            state.nextAccessWrite = null;
            await pending;
          }
          if (value === null) state.settings.delete(key);
          else state.settings.set(key, value);
          return null;
        }
        case "delete_setting":
          state.settings.delete((args as { key: string }).key);
          return null;
        case "has_provider_credential":
          return state.credentialed.has(
            (args as { provider: string }).provider
          );
        case "create_provider":
          state.configured.push({
            id: state.nextProviderId,
            name: (args as { name: string }).name,
            display_name: (args as { displayName: string }).displayName,
          });
          state.nextProviderId += 1;
          return state.nextProviderId - 1;
        case "add_provider_credential":
        case "update_provider_credential":
          state.credentialed.add((args as { provider: string }).provider);
          return null;
        case "remove_provider_credential":
          state.credentialed.delete((args as { provider: string }).provider);
          return null;
        case "remove_provider":
          state.configured = state.configured.filter(
            (provider) => provider.id !== (args as { id: number }).id
          );
          return null;
        case "request_confirmation":
          return "confirm-id-1";
        case "clear_application_data":
          return null;
        case "get_compat_config": {
          const next = state.nextCompatConfig;
          if (next !== null) {
            state.nextCompatConfig = null;
            return next;
          }
          return {
            base_url: state.settings.get("openai_compat.base_url") ?? "",
            model: state.settings.get("openai_compat.model") ?? "",
            organization: state.settings.get("openai_compat.organization") ?? null,
            headers: [],
            supports_tools: true,
          };
        }
        case "set_compat_config": {
          const cfg = (args as {
            config: { base_url: string; model: string; organization: string | null };
          }).config;
          const next = state.nextCompatSave;
          if (next !== null) {
            state.nextCompatSave = null;
            await next;
          }
          state.settings.set("openai_compat.base_url", cfg.base_url);
          state.settings.set("openai_compat.model", cfg.model);
          if (cfg.organization) {
            state.settings.set("openai_compat.organization", cfg.organization);
          }
          return null;
        }
        case "compat_status": {
          const baseUrl = state.settings.get("openai_compat.base_url") ?? "";
          const model = state.settings.get("openai_compat.model") ?? "";
          return {
            has_base_url: baseUrl.length > 0,
            base_url_valid: baseUrl.startsWith("https://"),
            has_model: model.length > 0,
            has_organization: false,
            header_count: 0,
            supports_tools: true,
            has_credential: state.credentialed.has("openai_compat"),
            ready:
              baseUrl.startsWith("https://") &&
              model.length > 0 &&
              state.credentialed.has("openai_compat"),
          };
        }
        case "list_model_capabilities":
          return Array.from(state.capOverrides.keys()).map((key) => {
            const [conn, model] = key.split("::");
            return buildCap(conn, model);
          });
        case "get_model_capabilities": {
          const { connectionId, modelId } = args as {
            connectionId: string;
            modelId: string;
          };
          return buildCap(connectionId, modelId);
        }
        case "set_model_capability_override": {
          const { connectionId, modelId, overrideSpec, scope } = args as {
            connectionId: string;
            modelId: string;
            overrideSpec: {
              context_window?: number | null;
              supported_efforts?: string[] | null;
              supports_thinking?: boolean | null;
              supports_attachments?: boolean | null;
              supports_tools?: boolean | null;
            } | null;
            scope?: "personal" | "project" | null;
          };
          if (scope === "project" && !state.workspaceRootOverride) {
            throw { kind: "validation", message: "no workspace folder is open" };
          }
          const capKey = `${connectionId}::${modelId}`;
          if (overrideSpec === null) {
            state.capOverrides.delete(capKey);
            if (scope === "project") {
              state.projectSettings.delete("provider.capability_overrides");
            }
          } else {
            state.capOverrides.set(capKey, overrideSpec);
            const target =
              scope === "project" ? state.projectSettings : state.settings;
            target.set(
              "provider.capability_overrides",
              JSON.stringify(overrideSpec)
            );
          }
          return buildCap(connectionId, modelId);
        }
        case "clear_model_capability_override": {
          const { connectionId, modelId, scope } = args as {
            connectionId: string;
            modelId: string;
            scope?: "personal" | "project" | null;
          };
          const capKey = `${connectionId}::${modelId}`;
          state.capOverrides.delete(capKey);
          if (scope === "project") {
            state.projectSettings.delete("provider.capability_overrides");
          } else {
            state.settings.delete("provider.capability_overrides");
          }
          return buildCap(connectionId, modelId);
        }
        case "roots_list":
          return {
            active: state.workspaceRegistryRoot ?? "/app-data/workspace",
            configured: state.workspaceRegistryRoot !== null,
            roots: state.workspaceRegistryRoot ? [state.workspaceRegistryRoot] : [],
          };
        case "list_workspace_recent":
          return [];
        case "get_resolved_settings": {
          const snapshot = state.nextResolvedMissing ? null : buildResolved();
          state.nextResolvedMissing = false;
          const next = state.nextResolvedRead;
          if (next !== null) {
            state.nextResolvedRead = null;
            await next;
          }
          return snapshot;
        }
        case "chatgpt_oauth_status":
          return {
            connected: false,
            has_refresh_token: false,
            expires_at: null,
            connected_at: null,
            auth_mode: "none",
            problem: null,
            models: [],
          };
        case "save_scoped_setting": {
          const { scope, key, value } = args as {
            scope: "personal" | "project";
            key: string;
            value: string | null;
          };
          if (key === "agent.access_profile" && state.nextAccessWrite) {
            const pending = state.nextAccessWrite;
            state.nextAccessWrite = null;
            await pending;
          }
          if (scope === "project" && !state.workspaceRootOverride) {
            throw {
              kind: "validation",
              message: "no workspace folder is open",
            };
          }
          if (
            scope === "project" &&
            key === "agent.access_profile" &&
            value === "standard"
          ) {
            throw {
              kind: "permissionDenied",
              message:
                "project config cannot elevate access profile above personal ceiling",
            };
          }
          if (
            scope === "project" &&
            key === "agent.web.enabled" &&
            value === "true"
          ) {
            throw {
              kind: "permissionDenied",
              message: "project config can only restrict web access",
            };
          }
          const target =
            scope === "project" ? state.projectSettings : state.settings;
          if (value === null) target.delete(key);
          else target.set(key, value);
          return buildResolved();
        }
        case "refresh_provider_model_metadata": {
          const { connectionId } = args as { connectionId: string };
          if (connectionId === "ollama") {
            return [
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
            ];
          }
          return [];
        }
        case "test_provider_connection": {
          const { connectionId } = args as {
            connectionId: string;
            compatUrl?: string | null;
          };
          if (connectionId === "ollama") {
            const pending = state.nextOllamaProbe;
            state.nextOllamaProbe = null;
            if (pending) await pending;
            return {
              ok: true,
              latency_ms: 11,
              discovered_count: 1,
              category: "ok",
              hint: "Connected (1 local models discovered).",
            };
          }
          return {
            ok: false,
            latency_ms: 4,
            discovered_count: 0,
            category: "not_running",
            hint: "Local server not reachable — start the LM Studio local server and retry.",
          };
        }
        case "get_web_access_config":
          return {
            enabled: state.settings.get("agent.web.enabled") !== "false",
            search_backend:
              state.settings.get("agent.web.search_backend") ?? "ddg",
            searxng_url: state.settings.get("agent.web.searxng_url") ?? null,
            max_results: Number.parseInt(
              state.settings.get("agent.web.max_results") ?? "5",
              10
            ),
            max_chars: Number.parseInt(
              state.settings.get("agent.web.max_chars") ?? "20000",
              10
            ),
            has_tavily_key: state.webCreds.has("tavily"),
            has_brave_key: state.webCreds.has("brave"),
            has_exa_key: state.webCreds.has("exa"),
          };
        case "set_web_search_credential":
          state.webCreds.add((args as { backend: string }).backend);
          return null;
        case "remove_web_search_credential":
          state.webCreds.delete((args as { backend: string }).backend);
          return null;
        case "has_web_search_credential":
          return state.webCreds.has((args as { backend: string }).backend);
        default:
          throw new Error(`unexpected command ${command}`);
      }
    }
  );
  return { mockInvoke, failNext, confirmFail, state, buildResolved, buildCap };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

beforeEach(() => {
  mockInvoke.mockClear();
  failNext.command = "";
  confirmFail.active = false;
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
  state.configured = [];
  state.credentialed = new Set<string>();
  state.webCreds = new Set<string>();
  state.settings = new Map<string, string | null>();
  state.projectSettings = new Map<string, string | null>();
  state.blocked = [];
  state.configNotice = null;
  state.workspaceRootOverride = "/tmp/workspace";
  state.workspaceRegistryRoot = null;
  state.capOverrides = new Map();
  state.nextProviderId = 7;
  state.nextCompatConfig = null;
  state.nextCompatSave = null;
  state.nextAccessWrite = null;
  state.nextResolvedRead = null;
  state.nextOllamaProbe = null;
  state.nextResolvedMissing = false;
});

afterEach(() => {
  cleanup();
});

interface HarnessProps {
  workspaceRoot?: string | null;
  workspaceConfigured?: boolean;
  workspaceLoading?: boolean;
  workspaceScopeKnown?: boolean;
  onRetryWorkspaceScope?: () => Promise<void>;
  onAccessProfileApplied?: (profile: import("../lib/tauri").AccessProfile) => void;
}

function Harness({
  workspaceRoot = "/tmp/workspace",
  workspaceConfigured,
  workspaceLoading = false,
  workspaceScopeKnown,
  onRetryWorkspaceScope,
  onAccessProfileApplied,
}: HarnessProps) {
  const store = useProviders();
  const spendLimit = useSpendLimit();
  const autonomy = useAutonomy();
  const appearance = useAppearance();
  return (
    <SettingsView
      onClose={() => {}}
      store={store}
      appearance={appearance}
      locale="en"
      onLocaleChange={() => {}}
      workspaceRoot={workspaceRoot}
      workspaceConfigured={workspaceConfigured}
      workspaceScopeKnown={workspaceScopeKnown}
      onRetryWorkspaceScope={onRetryWorkspaceScope}
      workspaceLoading={workspaceLoading}
      spendLimit={spendLimit}
      autonomy={autonomy}
      onDataCleared={() => {}}
      onAccessProfileApplied={onAccessProfileApplied}
    />
  );
}

function WorkspaceBackedHarness() {
  const workspace = useWorkspace();
  return (
    <Harness
      workspaceRoot={workspace.root}
      workspaceConfigured={workspace.configured}
      workspaceLoading={workspace.loading}
      workspaceScopeKnown={Boolean(workspace.root)}
      onRetryWorkspaceScope={workspace.reload}
    />
  );
}

function renderSettings(props?: HarnessProps) {
  return render(
    <LocaleProvider>
      <Harness {...props} />
    </LocaleProvider>
  );
}

const railButton = (label: string) =>
  screen.getByRole("button", { name: label });

async function openAgentSection() {
  renderSettings();
  await waitFor(() =>
    expect(railButton("Agent & budgets")).toBeInTheDocument()
  );
  fireEvent.click(railButton("Agent & budgets"));
  await waitFor(() =>
    expect(
      screen.getByLabelText("Run cost limit (micro-USD)")
    ).toBeInTheDocument()
  );
}

describe("SettingsView — mount load", () => {
  it("loads every power key once on mount", async () => {
    renderSettings();
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("get_setting", {
        key: RECENT_KEY,
      })
    );
    for (const key of [
      RECENT_KEY,
      ROUTING_CHAT_KEY,
      ROUTING_AGENT_KEY,
      MCP_SERVERS_KEY,
      PRESET_KEY,
      ...FLAG_DEFS.map((flag) => `flags.${flag.name}`),
    ]) {
      expect(mockInvoke).toHaveBeenCalledWith("get_setting", { key });
    }
  });
});

describe("SettingsView — credential add/remove", () => {
  it("registers the provider, stores the key, and discards the typed secret", async () => {
    renderSettings();
    await waitFor(() => expect(railButton("Credentials")).toBeInTheDocument());
    fireEvent.click(railButton("Credentials"));
    const keyInput = screen.getByLabelText("OpenAI API key");
    fireEvent.change(keyInput, { target: { value: "sk-openai-test" } });
    // Both provider rows offer Connect; press the one in the OpenAI row.
    fireEvent.click(
      within(keyInput.closest("li") as HTMLElement).getByRole("button", {
        name: "Connect",
      })
    );

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("create_provider", {
        name: "openai",
        displayName: "OpenAI",
      })
    );
    expect(mockInvoke).toHaveBeenCalledWith("add_provider_credential", {
      provider: "openai",
      credential: "sk-openai-test",
    });
    // Success clears the draft: the secret never lingers in component state.
    await waitFor(() => expect(keyInput).toHaveValue(""));
    // The store reloaded, so the provider now reads as usable.
    await waitFor(() =>
      expect(screen.getAllByText("Connected").length).toBeGreaterThan(0)
    );
  });

  it("keeps the typed key for correction when the connect fails", async () => {
    renderSettings();
    await waitFor(() => expect(railButton("Credentials")).toBeInTheDocument());
    fireEvent.click(railButton("Credentials"));
    const keyInput = screen.getByLabelText("OpenAI API key");
    fireEvent.change(keyInput, { target: { value: "sk-openai-test" } });
    failNext.command = "add_provider_credential";
    fireEvent.click(
      within(keyInput.closest("li") as HTMLElement).getByRole("button", {
        name: "Connect",
      })
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("backend refused")
    );
    expect(keyInput).toHaveValue("sk-openai-test");
  });
});

describe("SettingsView — agent defaults", () => {
  it("renders Access profile without the removed legacy Autonomy mode row", async () => {
    await openAgentSection();

    expect(
      screen.getByRole("radiogroup", { name: "Access profile" })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("radiogroup", { name: "Autonomy mode" })
    ).toBeNull();
  });

  it("rejects an off-domain spend limit locally without any IPC", async () => {
    await openAgentSection();

    const spend = screen.getByLabelText("Run cost limit (micro-USD)");
    fireEvent.change(spend, { target: { value: "abc" } });
    fireEvent.blur(spend);

    await waitFor(() =>
      expect(
        screen.getByText("The spend limit must be a non-negative integer.")
      ).toBeInTheDocument()
    );
    expect(
      mockInvoke.mock.calls.some(
        ([command, args]) =>
          command === "set_setting" &&
          (args as { key: string }).key === SPEND_LIMIT_KEY
      )
    ).toBe(false);
    expect(
      mockInvoke.mock.calls.some(
        ([command, args]) =>
          command === "delete_setting" &&
          (args as { key: string }).key === SPEND_LIMIT_KEY
      )
    ).toBe(false);
    // The rejected draft stays on screen for correction.
    expect(spend).toHaveValue("abc");
  });

  it("persists an integer spend limit under the spend key", async () => {
    await openAgentSection();

    const spend = screen.getByLabelText("Run cost limit (micro-USD)");
    fireEvent.change(spend, { target: { value: "2500" } });
    fireEvent.keyDown(spend, { key: "Enter" });

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
        key: SPEND_LIMIT_KEY,
        value: "2500",
      })
    );
    // The draft clears and the field now mirrors the persisted value.
    await waitFor(() => expect(spend).toHaveValue("2500"));
  });
});

describe("SettingsView — clear-all data", () => {
  it("reports a cancelled native confirmation and deletes nothing", async () => {
    renderSettings();
    await waitFor(() =>
      expect(railButton("Data management")).toBeInTheDocument()
    );

    fireEvent.click(railButton("Data management"));
    confirmFail.active = true;
    fireEvent.click(screen.getByRole("button", { name: "Clear all data…" }));

    await waitFor(() =>
      expect(
        screen.getByText(
          "Cancelled at the system confirmation prompt — no data was deleted."
        )
      ).toBeInTheDocument()
    );
    expect(
      mockInvoke.mock.calls.some(
        ([command]) => command === "clear_application_data"
      )
    ).toBe(false);
  });
});

describe("SettingsView — in-page search", () => {
  it("jumps to the best-matching section on Enter", async () => {
    renderSettings();
    await waitFor(() =>
      expect(railButton("Agent & budgets")).toBeInTheDocument()
    );

    const search = screen.getByLabelText("Search settings");
    fireEvent.change(search, { target: { value: "spend" } });
    expect(within(screen.getByRole("search")).getByRole("status")).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Agent & budgets" })
      ).toBeInTheDocument()
    );
  });
});

describe("SettingsView — 15 active provider presets & openai_compat endpoint validation", () => {
  it("lists all 15 active connections (excluding deprecated xkiro) and enforces strict HTTPS endpoint validation for openai_compat", async () => {
    state.supported = [
      { name: "openai", display_name: "OpenAI", models: ["gpt-5", "gpt-4o"] },
      { name: "anthropic", display_name: "Anthropic", models: ["claude-sonnet-4-20250514"] },
      { name: "gemini", display_name: "Gemini", models: ["gemini-2.5-flash"] },
      { name: "openrouter", display_name: "OpenRouter", models: ["inclusionai/ling-3.0-flash-fin:free"] },
      { name: "nvidia", display_name: "NVIDIA NIM", models: ["nvidia/nemotron-3-super-120b-a12b"] },
      { name: "opencode_zen", display_name: "OpenCode Zen", models: ["ling-3.0-flash-fin-free"] },
      { name: "deepseek", display_name: "DeepSeek", models: ["deepseek-flash", "deepseek-v4-pro"] },
      { name: "qwen", display_name: "Alibaba / Qwen", models: ["qwen-max"] },
      { name: "zai", display_name: "ZAI", models: ["glm-4.5"] },
      { name: "minimax", display_name: "MiniMax", models: ["MiniMax-M1"] },
      { name: "moonshot", display_name: "Moonshot / Kimi", models: ["kimi-k2-0711-preview"] },
      { name: "groq", display_name: "Groq", models: ["llama-3.3-70b-versatile"] },
      { name: "xai", display_name: "xAI", models: ["grok-3"] },
      { name: "mistral", display_name: "Mistral", models: ["mistral-large-latest"] },
      { name: "openai_compat", display_name: "OpenAI Compatible", models: [] },
    ];

    renderSettings();
    await waitFor(() =>
      expect(railButton("Provider & model")).toBeInTheDocument()
    );
    fireEvent.click(railButton("Provider & model"));
    await waitFor(() =>
      expect(screen.getByLabelText("Provider")).toBeInTheDocument()
    );

    const providerSelect = screen.getByLabelText("Provider");
    fireEvent.click(providerSelect);
    const options = screen.getAllByRole("option");
    // 1 placeholder + 15 active connections (xkiro deprecated/hidden) = 16 options.
    expect(options.length).toBe(16);
    expect(options.some((opt) => opt.textContent?.includes("xKiro"))).toBe(false);
    for (const label of [
      "DeepSeek",
      "Alibaba / Qwen",
      "ZAI",
      "MiniMax",
      "Moonshot / Kimi",
      "Groq",
      "xAI",
      "Mistral",
      "OpenAI Compatible",
    ]) {
      expect(options.some((opt) => opt.textContent?.includes(label))).toBe(
        true
      );
    }

    const compatOption = options.find((opt) =>
      opt.textContent?.includes("OpenAI Compatible")
    );
    expect(compatOption).toBeDefined();
    fireEvent.click(compatOption!);
    await waitFor(() =>
      expect(
        screen.getByText("Configure a valid URL, model ID, and API key.")
      ).toBeInTheDocument()
    );

    // Remote http:// is rejected inline before any IPC write.
    const urlInput = screen.getByLabelText("Endpoint URL") as HTMLInputElement;
    fireEvent.change(urlInput, {
      target: { value: "http://remote.example.com/v1/chat/completions" },
    });
    expect(urlInput.value).toBe("http://remote.example.com/v1/chat/completions");
    fireEvent.change(screen.getByLabelText("Default model ID"), {
      target: { value: "custom-model" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save endpoint" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Remote endpoints must use https://"
    );
    expect(
      mockInvoke.mock.calls.some(([cmd]) => cmd === "set_compat_config")
    ).toBe(false);

    // Valid https:// saves through set_compat_config and unlocks model selector.
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "https://proxy.example.com/v1/chat/completions" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save endpoint" }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_compat_config", {
        config: {
          base_url: "https://proxy.example.com/v1/chat/completions",
          model: "custom-model",
          organization: null,
          headers: [],
          supports_tools: true,
        },
      })
    );
  });

  it("enables Compat drafts only once the workspace scope is known, and keeps them through config hydration", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    let finishScope!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishScope = resolve; });
    let finishConfig!: (config: CompatConfig) => void;
    state.nextCompatConfig = new Promise((resolve) => { finishConfig = resolve; });
    renderSettings({ workspaceRoot: "/tmp/workspace" });
    fireEvent.click(await screen.findByRole("button", { name: "Provider & model" }));

    const tentativeUrl = await screen.findByLabelText("Endpoint URL");
    expect(tentativeUrl).toBeDisabled();
    expect(screen.getByLabelText("Default model ID")).toBeDisabled();
    expect(screen.getByLabelText("Organization ID (optional)")).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Endpoint supports tool / function calls" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    fireEvent.change(tentativeUrl, { target: { value: "https://unbound.example/v1" } });
    expect(tentativeUrl).toHaveValue("");
    expect(mockInvoke).not.toHaveBeenCalledWith("get_compat_config");

    await act(async () => finishScope());
    await waitFor(() => expect(state.nextCompatConfig).toBeNull());
    const url = screen.getByLabelText("Endpoint URL");
    const model = screen.getByLabelText("Default model ID");
    expect(url).toBeEnabled();
    expect(model).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeDisabled();
    fireEvent.change(url, { target: { value: "https://bound.example/v1" } });
    fireEvent.change(model, { target: { value: "draft-model" } });

    await act(async () => finishConfig({
      base_url: "https://saved.example/v1", model: "stored-model",
      organization: null, headers: [], supports_tools: true,
    }));
    expect(url).toHaveValue("https://bound.example/v1");
    expect(model).toHaveValue("draft-model");
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled();
  });

  it("keeps local runtime drafts and connection checks across Compat scope changes", async () => {
    state.supported.push(
      { name: "openai_compat", display_name: "OpenAI Compatible", models: [] },
      { name: "ollama", display_name: "Ollama", models: [] },
      { name: "lmstudio", display_name: "LM Studio", models: [] },
    );
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("openai_compat.base_url", "https://stored.example/v1");
    state.settings.set("openai_compat.model", "stored-model");
    let finishScope!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishScope = resolve; });
    let finishProbe!: () => void;
    state.nextOllamaProbe = new Promise((resolve) => { finishProbe = resolve; });

    renderSettings();
    fireEvent.click(railButton("Provider & model"));
    expect(await screen.findByLabelText("Endpoint URL")).toBeDisabled();

    const card = await screen.findByRole("region", { name: "Local runtimes" });
    const ollama = within(card).getByText("Ollama").closest("li")!;
    const testButton = within(ollama).getByRole("button", { name: "Test connection" });
    fireEvent.change(within(card).getByLabelText("LM Studio endpoint URL"), {
      target: { value: "http://127.0.0.1:4321" },
    });
    fireEvent.click(testButton);
    await waitFor(() => expect(state.nextOllamaProbe).toBeNull());
    expect(testButton).toBeDisabled();

    await act(async () => finishScope());
    await waitFor(() => expect(screen.getByLabelText("Endpoint URL")).toBeEnabled());
    const currentCard = screen.getByRole("region", { name: "Local runtimes" });
    const currentOllama = within(currentCard).getByText("Ollama").closest("li")!;
    const currentTestButton = within(currentOllama).getByRole("button", { name: "Test connection" });
    expect(within(currentCard).getByLabelText("LM Studio endpoint URL")).toHaveValue("http://127.0.0.1:4321");
    expect(currentTestButton).toBeDisabled();
    expect(within(currentOllama).queryByRole("status")).not.toBeInTheDocument();

    const personalEndpoint = screen.getByLabelText("Endpoint URL");
    expect(personalEndpoint).toHaveValue("");
    fireEvent.change(personalEndpoint, { target: { value: "https://personal-draft.example/v1" } });
    expect(personalEndpoint).toHaveValue("https://personal-draft.example/v1");
    const projectScope = screen.getByRole("radio", { name: "Project (.nexora)" });
    fireEvent.click(projectScope);
    expect(projectScope).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("Endpoint URL")).toHaveValue("");
    expect(currentCard).toBeInTheDocument();
    expect(currentTestButton).toBeDisabled();

    await act(async () => finishProbe());
    expect(await within(currentOllama).findByRole("status")).toHaveTextContent(
      "Connected (1 local models discovered).",
    );
    expect(currentTestButton).toBeEnabled();
    await waitFor(() => expect(screen.getByLabelText("Endpoint URL")).toHaveValue("https://stored.example/v1"));
    expect(within(currentCard).getByLabelText("LM Studio endpoint URL")).toHaveValue("http://127.0.0.1:4321");
  });

  it("confirms a known fallback before allowing a personal Compat draft", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    state.workspaceRootOverride = null;
    let rejectScope!: (error: unknown) => void;
    state.nextResolvedRead = new Promise((_resolve, reject) => { rejectScope = reject; });
    renderSettings({ workspaceRoot: "/app-data/fallback", workspaceConfigured: false });
    fireEvent.click(await screen.findByRole("button", { name: "Provider & model" }));
    expect(await screen.findByLabelText("Endpoint URL")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeDisabled();
    expect(mockInvoke).not.toHaveBeenCalledWith("get_compat_config");

    await act(async () => rejectScope({ kind: "db", message: "fixture scope error" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load provider settings for this workspace.");
    expect(screen.getByLabelText("Endpoint URL")).toBeDisabled();
    let finishConfig!: (config: CompatConfig) => void;
    state.nextCompatConfig = new Promise((resolve) => { finishConfig = resolve; });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(state.nextCompatConfig).toBeNull());

    const url = screen.getByLabelText("Endpoint URL");
    expect(url).toBeEnabled();
    fireEvent.change(url, { target: { value: "https://draft.example/v1" } });
    await act(async () => finishConfig({
      base_url: "https://saved.example/v1", model: "stored-model",
      organization: null, headers: [], supports_tools: true,
    }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(url).toHaveValue("https://draft.example/v1");
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled();
  });

  it("keeps a bound Compat draft when config loading fails, then retries without replacing hidden fields", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    let rejectConfig!: (error: unknown) => void;
    state.nextCompatConfig = new Promise((_resolve, reject) => { rejectConfig = reject; });
    renderSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Provider & model" }));
    await waitFor(() => expect(state.nextCompatConfig).toBeNull());

    const url = screen.getByLabelText("Endpoint URL");
    const model = screen.getByLabelText("Default model ID");
    const save = screen.getByRole("button", { name: "Save endpoint" });
    fireEvent.change(url, { target: { value: "https://draft.example/v1" } });
    fireEvent.change(model, { target: { value: "draft-model" } });
    await act(async () => rejectConfig({ kind: "invalidInput", message: "raw fixture issue" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Stored endpoint configuration is invalid.");
    expect(screen.queryByText("raw fixture issue")).not.toBeInTheDocument();
    expect(url).toHaveValue("https://draft.example/v1");
    expect(model).toHaveValue("draft-model");
    expect(save).toBeDisabled();
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_compat_config")).toBe(false);

    let finishRetry!: (config: CompatConfig) => void;
    state.nextCompatConfig = new Promise((resolve) => { finishRetry = resolve; });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(state.nextCompatConfig).toBeNull());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(url).toHaveValue("https://draft.example/v1");
    expect(model).toHaveValue("draft-model");
    expect(save).toBeDisabled();

    const savedConfig: CompatConfig = {
      base_url: "https://saved.example/v1", model: "saved-model",
      organization: "stored-org", headers: [["X-Example", "stored"]], supports_tools: false,
    };
    await act(async () => finishRetry(savedConfig));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(url).toHaveValue("https://draft.example/v1");
    expect(model).toHaveValue("draft-model");
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("set_compat_config", {
      config: { ...savedConfig, base_url: "https://draft.example/v1", model: "draft-model" },
    }));
  });

  it("keeps early Compat edits, custom fields, and the later active-model choice", async () => {
    state.supported.push({
      name: "openai_compat", display_name: "OpenAI Compatible", models: ["newer-model"],
    });
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("provider.model", "stored-model");
    let finishConfig!: (config: CompatConfig) => void;
    state.nextCompatConfig = new Promise((resolve) => { finishConfig = resolve; });
    renderSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Provider & model" }));
    const input = await screen.findByLabelText("Endpoint URL");
    const model = screen.getByLabelText("Default model ID");
    const save = screen.getByRole("button", { name: "Save endpoint" });
    await waitFor(() => expect(state.nextCompatConfig).toBeNull());

    fireEvent.change(input, { target: { value: "https://draft.example/v1" } });
    fireEvent.change(model, { target: { value: "draft-model" } });
    expect(input).toHaveValue("https://draft.example/v1");
    expect(model).toHaveValue("draft-model");
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_compat_config")).toBe(false);

    const currentConfig: CompatConfig = {
      base_url: "https://stored.example/v1",
      model: "stored-model",
      organization: "stored-org",
      headers: [["X-Example", "stored-header"]],
      supports_tools: false,
    };
    await act(async () => finishConfig(currentConfig));

    expect(input).toHaveValue("https://draft.example/v1");
    expect(model).toHaveValue("draft-model");
    expect(save).toBeEnabled();
    let completeSave!: () => void;
    state.nextCompatSave = new Promise((resolve) => { completeSave = resolve; });
    fireEvent.click(save);
    await waitFor(() => expect(state.nextCompatSave).toBeNull());
    expect(mockInvoke).toHaveBeenCalledWith("set_compat_config", {
      config: { ...currentConfig, base_url: "https://draft.example/v1", model: "draft-model" },
    });

    // The active model selection is independent of the endpoint's default.
    // Changing it does not replace or invalidate the still-open form.
    const activeModel = screen.getByLabelText("Model");
    expect(activeModel).toHaveTextContent("stored-model");
    fireEvent.click(activeModel);
    fireEvent.click(screen.getByRole("option", { name: "newer-model" }));
    await waitFor(() => expect(state.settings.get("provider.model")).toBe("newer-model"));
    await act(async () => completeSave());
    await waitFor(() => expect(save).toBeEnabled());

    expect(state.settings.get("openai_compat.base_url")).toBe("https://draft.example/v1");
    expect(state.settings.get("openai_compat.model")).toBe("draft-model");
    expect(state.settings.get("provider.model")).toBe("newer-model");
    expect(activeModel).toHaveTextContent("newer-model");
    expect(input).toHaveValue("https://draft.example/v1");
    expect(model).toHaveValue("draft-model");
  });


  it("hydrates and saves effective project Compat without changing global OpenAI", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai");
    state.settings.set("provider.model", "gpt-5.2");
    state.projectSettings.set("provider.selected", "openai_compat");
    state.projectSettings.set("provider.model", "project-model");
    let finishConfig!: (config: CompatConfig) => void;
    state.nextCompatConfig = new Promise((resolve) => { finishConfig = resolve; });
    renderSettings({ workspaceRoot: "/tmp/workspace" });
    fireEvent.click(await screen.findByRole("radio", { name: "Project (.nexora)" }));
    fireEvent.click(screen.getByRole("button", { name: "Provider & model" }));

    const input = await screen.findByLabelText("Endpoint URL");
    const model = screen.getByLabelText("Default model ID");
    const save = screen.getByRole("button", { name: "Save endpoint" });
    await waitFor(() => expect(state.nextCompatConfig).toBeNull());
    expect(save).toBeDisabled();
    const config: CompatConfig = {
      base_url: "https://stored.example/v1", model: "stored-model",
      organization: "project-org", headers: [["X-Example", "stored"]], supports_tools: false,
    };
    await act(async () => finishConfig(config));
    expect(input).toHaveValue("https://stored.example/v1");
    expect(model).toHaveValue("stored-model");

    fireEvent.change(input, { target: { value: "https://edited.example/v1" } });
    fireEvent.change(model, { target: { value: "edited-default" } });
    fireEvent.click(save);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("set_compat_config", {
      config: { ...config, base_url: "https://edited.example/v1", model: "edited-default" },
    }));
    await waitFor(() => expect(save).toBeEnabled());
    expect(input).toHaveValue("https://edited.example/v1");
    expect(model).toHaveValue("edited-default");
    expect(state.settings.get("provider.selected")).toBe("openai");
    expect(state.settings.get("provider.model")).toBe("gpt-5.2");
    expect(state.projectSettings.get("provider.model")).toBe("project-model");
    expect(mockInvoke).not.toHaveBeenCalledWith("set_setting", {
      key: "provider.model", value: "edited-default",
    });
  });


  it("hydrates the Compat editor in Settings search and discards a hidden draft", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("openai_compat.base_url", "https://initial.example/v1");
    state.settings.set("openai_compat.model", "stored-model");
    renderSettings();
    const search = screen.getByLabelText("Search settings");
    expect(screen.queryByLabelText("Endpoint URL")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "OpenAI Compatible" } });
    const oldEditor = await screen.findByLabelText("Endpoint URL");
    await waitFor(() => expect(oldEditor).toHaveValue("https://initial.example/v1"));
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled();
    fireEvent.change(oldEditor, { target: { value: "https://discarded.example/v1" } });

    fireEvent.change(search, { target: { value: "zzzzzzzzzz" } });
    expect(screen.queryByLabelText("Endpoint URL")).not.toBeInTheDocument();
    state.settings.set("openai_compat.base_url", "https://current.example/v1");
    fireEvent.change(search, { target: { value: "OpenAI Compatible" } });
    const currentEditor = await screen.findByLabelText("Endpoint URL");
    await waitFor(() => expect(currentEditor).toHaveValue("https://current.example/v1"));
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled();
    expect(mockInvoke.mock.calls.some(([command]) => command === "set_compat_config")).toBe(false);
  });

  it.each(["rejected", "wrong root", "missing"] as const)(
    "retries a %s workspace settings read before binding the scoped Compat editor",
    async (failure) => {
      state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
      state.settings.set("provider.selected", "openai");
      state.settings.set("provider.model", "gpt-5.2");
      state.projectSettings.set("provider.selected", "openai_compat");
      if (failure === "wrong root") state.workspaceRootOverride = "/tmp/other-workspace";
      if (failure === "missing") state.nextResolvedMissing = true;

      let finishInitial!: () => void;
      let rejectInitial!: (reason: unknown) => void;
      state.nextResolvedRead = new Promise((resolve, reject) => {
        finishInitial = resolve;
        rejectInitial = reject;
      });
      renderSettings();
      await waitFor(() => expect(state.nextResolvedRead).toBeNull());
      fireEvent.click(railButton("Provider & model"));
      state.workspaceRootOverride = "/tmp/workspace";
      await act(async () => {
        if (failure === "rejected") rejectInitial({ kind: "db", message: "raw fixture issue" });
        else finishInitial();
      });
      expect(screen.getByRole("alert")).toHaveTextContent("Could not load provider settings for this workspace.");
      expect(screen.queryByText("raw fixture issue")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Endpoint URL")).not.toBeInTheDocument();
      expect(mockInvoke).not.toHaveBeenCalledWith("get_compat_config");

      let finishConfig!: (config: CompatConfig) => void;
      state.nextCompatConfig = new Promise((resolve) => { finishConfig = resolve; });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(state.nextCompatConfig).toBeNull());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      const url = screen.getByLabelText("Endpoint URL");
      expect(url).toBeEnabled();
      fireEvent.change(url, { target: { value: "https://draft.example/v1" } });
      await act(async () => finishConfig({
        base_url: "https://stored.example/v1", model: "stored-model",
        organization: null, headers: [], supports_tools: true,
      }));
      expect(url).toHaveValue("https://draft.example/v1");
      expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled();
      expect(state.settings.get("provider.selected")).toBe("openai");
      expect(state.settings.get("provider.model")).toBe("gpt-5.2");
      expect(mockInvoke.mock.calls.some(([command]) => command === "set_compat_config")).toBe(false);
    }
  );

  it.each(["changed registry", "unchanged registry"] as const)(
    "refreshes a stale cached workspace before retrying provider scope: %s",
    async (scenario) => {
      state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
      state.settings.set("provider.selected", "openai");
      state.settings.set("openai_compat.base_url", "https://scoped.example/v1");
      state.settings.set("openai_compat.model", "project-default");
      state.projectSettings.set("provider.selected", "openai_compat");
      state.workspaceRegistryRoot = "/tmp/cached";
      state.workspaceRootOverride = "/tmp/current";
      render(<LocaleProvider><WorkspaceBackedHarness /></LocaleProvider>);
      fireEvent.click(railButton("Provider & model"));

      expect(await screen.findByRole("alert")).toHaveTextContent("Could not load provider settings for this workspace.");
      expect(screen.queryByLabelText("Endpoint URL")).not.toBeInTheDocument();
      expect(mockInvoke.mock.calls.filter(([command]) => command === "roots_list")).toHaveLength(1);

      if (scenario === "changed registry") state.workspaceRegistryRoot = "/tmp/current";
      else state.workspaceRootOverride = "/tmp/cached";
      mockInvoke.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));

      const url = await screen.findByLabelText("Endpoint URL");
      await waitFor(() => expect(url).toHaveValue("https://scoped.example/v1"));
      expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mockInvoke.mock.calls.map(([command]) => command).filter((command) =>
        command === "roots_list" || command === "get_resolved_settings"
      )).toEqual(["roots_list", "get_resolved_settings"]);
      expect(mockInvoke.mock.calls.some(([command]) =>
        ["set_workspace_root", "save_scoped_setting", "set_compat_config"].includes(command)
      )).toBe(false);
    }
  );

  it("keeps a failed workspace registry read distinct from known personal Settings", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    const reloadRegistry = vi.fn(async () => {});
    renderSettings({ workspaceRoot: null, workspaceScopeKnown: false, onRetryWorkspaceScope: reloadRegistry });
    fireEvent.click(railButton("Provider & model"));

    expect(await screen.findByLabelText("Endpoint URL")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load provider settings for this workspace.");
    expect(mockInvoke).not.toHaveBeenCalledWith("get_compat_config");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reloadRegistry).toHaveBeenCalledOnce();
    expect(mockInvoke).not.toHaveBeenCalledWith("get_compat_config");
  });

  it("waits for current project resolution and discards a late prior workspace reply", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("provider.model", "global-model");
    state.settings.set("openai_compat.base_url", "https://stored.example/v1");
    state.settings.set("openai_compat.model", "stored-default");
    state.workspaceRootOverride = "/tmp/workspace-a";
    state.projectSettings.set("provider.selected", "openai");
    let finishA!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishA = resolve; });
    const view = renderSettings({ workspaceRoot: "/tmp/workspace-a" });
    await waitFor(() => expect(state.nextResolvedRead).toBeNull());
    fireEvent.click(railButton("Provider & model"));
    expect(await screen.findByRole("button", { name: "Save endpoint" })).toBeDisabled();

    state.workspaceRootOverride = "/tmp/workspace-b";
    state.projectSettings.set("provider.selected", "openai_compat");
    state.projectSettings.set("provider.model", "project-model");
    let finishB!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishB = resolve; });
    view.rerender(<LocaleProvider><Harness workspaceRoot="/tmp/workspace-b" /></LocaleProvider>);
    await waitFor(() => expect(state.nextResolvedRead).toBeNull());
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeDisabled();

    await act(async () => finishB());
    await waitFor(() => expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled());
    await act(async () => finishA());
    const endpoint = screen.getByLabelText("Endpoint URL");
    expect(endpoint).toHaveValue("https://stored.example/v1");
    fireEvent.change(endpoint, { target: { value: "https://edited-b.example/v1" } });
    fireEvent.change(screen.getByLabelText("Default model ID"), { target: { value: "default-b" } });
    fireEvent.click(screen.getByRole("button", { name: "Save endpoint" }));
    await waitFor(() => expect(state.settings.get("openai_compat.model")).toBe("default-b"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled());
    expect(endpoint).toHaveValue("https://edited-b.example/v1");
    expect(state.settings.get("provider.model")).toBe("global-model");
    expect(state.projectSettings.get("provider.model")).toBe("project-model");
  });


  it("finishes an authorized Compat save without changing the global model after a workspace switch", async () => {
    state.supported.push({ name: "openai_compat", display_name: "OpenAI Compatible", models: [] });
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("provider.model", "global-model");
    state.settings.set("openai_compat.base_url", "https://stored.example/v1");
    state.settings.set("openai_compat.model", "stored-default");
    state.workspaceRootOverride = "/tmp/workspace-a";
    const view = renderSettings({ workspaceRoot: "/tmp/workspace-a" });
    fireEvent.click(railButton("Provider & model"));
    const save = await screen.findByRole("button", { name: "Save endpoint" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Default model ID"), { target: { value: "saved-default" } });
    let finishSave!: () => void;
    state.nextCompatSave = new Promise((resolve) => { finishSave = resolve; });
    fireEvent.click(save);
    await waitFor(() => expect(state.nextCompatSave).toBeNull());

    state.workspaceRootOverride = "/tmp/workspace-b";
    state.projectSettings.set("provider.selected", "openai_compat");
    state.projectSettings.set("provider.model", "project-model");
    let finishB!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishB = resolve; });
    view.rerender(<LocaleProvider><Harness workspaceRoot="/tmp/workspace-b" /></LocaleProvider>);
    await waitFor(() => expect(state.nextResolvedRead).toBeNull());
    await act(async () => finishB());
    await act(async () => finishSave());

    await waitFor(() => expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled());
    expect(state.settings.get("openai_compat.model")).toBe("saved-default");
    expect(state.settings.get("provider.model")).toBe("global-model");
    expect(state.projectSettings.get("provider.model")).toBe("project-model");
    expect(mockInvoke).not.toHaveBeenCalledWith("set_setting", {
      key: "provider.model", value: "saved-default",
    });
  });

  it("refreshes the authoritative Compat scope after the first Project write rejects", async () => {
    state.supported.push({
      name: "openai_compat", display_name: "OpenAI Compatible", models: ["prior-model", "newer-model"],
    });
    state.settings.set("provider.selected", "openai_compat");
    state.settings.set("provider.model", "prior-model");
    state.settings.set("openai_compat.base_url", "https://stored.example/v1");
    state.settings.set("openai_compat.model", "stored-default");
    let finishInitial!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishInitial = resolve; });
    renderSettings();
    await waitFor(() => expect(state.nextResolvedRead).toBeNull());
    fireEvent.click(screen.getByRole("radio", { name: "Project (.nexora)" }));
    fireEvent.click(railButton("Provider & model"));
    expect(await screen.findByRole("button", { name: "Save endpoint" })).toBeDisabled();

    fireEvent.click(screen.getByLabelText("Model"));
    fireEvent.click(screen.getByRole("option", { name: "newer-model" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load provider settings for this workspace.");
    expect(mockInvoke.mock.calls.some(([command]) => command === "save_scoped_setting")).toBe(false);

    // An unrelated Project setting still exercises initial-read recovery.
    fireEvent.click(railButton("Appearance"));
    let finishRecovery!: () => void;
    state.nextResolvedRead = new Promise((resolve) => { finishRecovery = resolve; });
    failNext.command = "save_scoped_setting";
    fireEvent.click(screen.getByRole("radio", { name: "Light" }));
    expect(await screen.findByText("backend refused")).toBeInTheDocument();
    fireEvent.click(railButton("Provider & model"));
    await waitFor(() => expect(state.nextResolvedRead).toBeNull());
    await act(async () => finishInitial());
    expect(screen.getByRole("button", { name: "Save endpoint" })).toBeDisabled();

    await act(async () => finishRecovery());
    await waitFor(() => expect(screen.getByRole("button", { name: "Save endpoint" })).toBeEnabled());
    expect(screen.getByLabelText("Endpoint URL")).toHaveValue("https://stored.example/v1");
    expect(screen.getByText("backend refused")).toBeInTheDocument();
    expect(state.projectSettings.has("provider.model")).toBe(false);
    expect(state.projectSettings.has("appearance.theme")).toBe(false);
    expect(state.settings.get("provider.model")).toBe("prior-model");
    expect(mockInvoke.mock.calls.filter(([command]) => command === "save_scoped_setting")).toHaveLength(1);
  });

});

describe("SettingsView — Stage 4 provenance, scope & capability overrides", () => {
  it("renders source badges and blocked untrusted-repo diagnostics banner", async () => {
    state.settings.set("appearance.theme", "light");
    state.projectSettings.set("agent.spend_limit_micro_usd", "9000");
    state.blocked = [
      {
        key: "agent.access_profile",
        reason: "elevation_blocked",
        detail: "project config cannot elevate access profile above personal",
      },
    ];
    state.configNotice = "stripped raw credential field in .nexora/config.json";

    renderSettings();
    await waitFor(() =>
      expect(screen.getByText("Blocked untrusted project overrides")).toBeInTheDocument()
    );
    expect(
      screen.getByText("stripped raw credential field in .nexora/config.json")
    ).toBeInTheDocument();
    expect(screen.getByText("agent.access_profile")).toBeInTheDocument();

    // Theme came from Personal; quiet provenance (#48) omits Personal/Default badges.
    const appearanceSection = screen
      .getByRole("heading", { name: "Appearance" })
      .closest("section") as HTMLElement;
    expect(within(appearanceSection).queryByText("Personal")).toBeNull();
    expect(within(appearanceSection).queryByText("Default")).toBeNull();

    // Agent section shows Project for spend limit and Blocked for access profile.
    fireEvent.click(railButton("Agent & budgets"));
    await waitFor(() =>
      expect(
        screen.getByLabelText("Run cost limit (micro-USD)")
      ).toBeInTheDocument()
    );
    const agentSection = screen
      .getByRole("heading", { name: "Agent & budgets" })
      .closest("section") as HTMLElement;
    expect(within(agentSection).getByText("Project")).toBeInTheDocument();
    expect(within(agentSection).getByText("Blocked")).toBeInTheDocument();
  });

  it("enforces workspace guard on Project (.nexora) scope and routes scoped writes", async () => {
    state.workspaceRootOverride = null;
    renderSettings({ workspaceRoot: null });

    await waitFor(() =>
      expect(
        screen.getByText(
          "Open a project workspace folder to save Project (.nexora) overrides."
        )
      ).toBeInTheDocument()
    );
    const scopeGroup = screen.getByRole("radiogroup", { name: "Save to" });
    const projectRadio = within(scopeGroup).getByRole("radio", {
      name: "Project (.nexora)",
    });
    expect(projectRadio).toBeDisabled();
    fireEvent.click(projectRadio);
    expect(projectRadio).toHaveAttribute("aria-checked", "false");

    cleanup();

    // With an active workspace, switching to Project (.nexora) persists via save_scoped_setting.
    state.workspaceRootOverride = "/tmp/workspace";
    state.settings.set("agent.access_profile", "read_only");
    renderSettings({ workspaceRoot: "/tmp/workspace" });

    await waitFor(() =>
      expect(railButton("Agent & budgets")).toBeInTheDocument()
    );
    const activeScopeGroup = screen.getByRole("radiogroup", {
      name: "Save to",
    });
    const activeProjectRadio = within(activeScopeGroup).getByRole("radio", {
      name: "Project (.nexora)",
    });
    fireEvent.click(activeProjectRadio);
    expect(activeProjectRadio).toHaveAttribute("aria-checked", "true");

    fireEvent.click(railButton("Agent & budgets"));
    await waitFor(() =>
      expect(
        screen.getByRole("radiogroup", { name: "Access profile" })
      ).toBeInTheDocument()
    );

    // Attempting to elevate access profile in Project scope surfaces the backend denial.
    let release!: () => void;
    state.nextAccessWrite = new Promise<void>((resolve) => { release = resolve; });
    const field = screen.getByRole("radiogroup", { name: "Access profile" })
      .closest(".nex-settings-field") as HTMLElement;
    const status = within(field).getByRole("status");
    const ask = within(field).getByRole("radio", { name: "Ask permissions" });
    const auto = within(field).getByRole("radio", { name: "Auto-approve safe" });
    ask.focus();
    fireEvent.keyDown(ask, { key: "ArrowRight" });
    await waitFor(() => expect(status).toHaveTextContent("Saving access profile"));
    expect(auto).toHaveFocus();
    expect(auto).not.toBeDisabled();
    expect(auto).toHaveAttribute("aria-disabled", "true");
    for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End", "Enter", " "]) {
      expect(fireEvent.keyDown(auto, { key })).toBe(false);
      expect(auto).toHaveFocus();
    }
    expect(fireEvent.keyDown(auto, { key: "Tab" })).toBe(true);
    fireEvent.click(within(field).getByRole("radio", { name: "Full access" }));
    expect(screen.queryByRole("dialog", { name: "Enable Full access?" })).toBeNull();
    expect(mockInvoke.mock.calls.filter(([command]) => command === "save_scoped_setting"))
      .toHaveLength(1);
    await act(async () => release());
    await waitFor(() =>
      expect(within(field).getByRole("alert")).toHaveTextContent(
        "project config cannot elevate access profile"
      )
    );
    expect(auto).toHaveFocus();
    expect(within(field).getByRole("status")).toBe(status);
    expect(status).toBeEmptyDOMElement();
    expect(within(field).getByRole("radio", { name: "Ask permissions" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it.each(["Personal", "Project (.nexora)"])(
    "keeps feedback with %s during and after a held failed access save",
    async (ownScope) => {
      renderSettings({ workspaceRoot: "/tmp/workspace" });
      fireEvent.click(railButton("Agent & budgets"));
      const scopes = screen.getByRole("radiogroup", { name: "Save to" });
      const personal = within(scopes).getByRole("radio", { name: "Personal" });
      const project = within(scopes).getByRole("radio", { name: "Project (.nexora)" });
      await waitFor(() => expect(project).toBeEnabled());
      const own = ownScope === "Personal" ? personal : project;
      const other = own === personal ? project : personal;
      fireEvent.click(own);
      const group = screen.getByRole("radiogroup", { name: "Access profile" });
      const field = group.closest(".nex-settings-field") as HTMLElement;
      const status = within(field).getByRole("status");
      const ask = within(group).getByRole("radio", { name: "Ask permissions" });
      await waitFor(() => expect(ask).toBeEnabled());
      let deny!: (error: Error) => void;
      state.nextAccessWrite = new Promise<void>((_, reject) => { deny = reject; });
      fireEvent.click(ask);
      await waitFor(() => expect(status).toHaveTextContent("Saving access profile"));

      fireEvent.click(other);
      expect(status).toBeEmptyDOMElement();
      expect(ask).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(within(group).getByRole("radio", { name: "Full access" }));
      expect(screen.queryByRole("dialog", { name: "Enable Full access?" })).toBeNull();
      expect(mockInvoke.mock.calls.filter(([command, args]) =>
        (command === "set_setting" || command === "save_scoped_setting") &&
        (args as { key?: string }).key === "agent.access_profile"
      )).toHaveLength(1);
      await act(async () => deny(new Error("Denied by fixture")));
      expect(within(field).queryByRole("alert")).toBeNull();
      expect(ask).not.toHaveAttribute("aria-disabled");

      fireEvent.click(own);
      expect(within(field).getByRole("alert")).toBeInTheDocument();
      expect(status).toBeEmptyDOMElement();
      expect(within(group).getByRole("radio", { name: "Auto-approve safe" }))
        .toHaveAttribute("aria-checked", "true");
    }
  );

  it.each([
    ["Personal", false],
    ["Personal", true],
    ["Project (.nexora)", false],
    ["Project (.nexora)", true],
  ] as const)(
    "announces a successful %s access save once (settles away: %s)",
    async (ownScope, settleAway) => {
      renderSettings({ workspaceRoot: "/tmp/workspace" });
      fireEvent.click(railButton("Agent & budgets"));
      const scopes = screen.getByRole("radiogroup", { name: "Save to" });
      const personal = within(scopes).getByRole("radio", { name: "Personal" });
      const project = within(scopes).getByRole("radio", { name: "Project (.nexora)" });
      await waitFor(() => expect(project).toBeEnabled());
      const own = ownScope === "Personal" ? personal : project;
      const other = own === personal ? project : personal;
      fireEvent.click(own);

      const group = screen.getByRole("radiogroup", { name: "Access profile" });
      const field = group.closest(".nex-settings-field") as HTMLElement;
      const status = within(field).getByRole("status");
      const ask = within(group).getByRole("radio", { name: "Ask permissions" });
      await waitFor(() => expect(ask).toBeEnabled());
      let release!: () => void;
      state.nextAccessWrite = new Promise<void>((resolve) => { release = resolve; });
      ask.focus();
      fireEvent.click(ask);
      await waitFor(() => expect(status).toHaveTextContent("Saving access profile"));
      expect(group).toHaveAttribute("aria-busy", "true");
      expect(status.closest('[aria-busy="true"]')).toBeNull();
      expect(ask).toHaveFocus();
      expect(fireEvent.keyDown(ask, { key: "Tab" })).toBe(true);

      fireEvent.click(other);
      expect(status).toBeEmptyDOMElement();
      expect(group).not.toHaveAttribute("aria-busy");
      expect(ask).toHaveAttribute("aria-disabled", "true");
      if (!settleAway) fireEvent.click(own);
      await act(async () => release());
      expect(group).not.toHaveAttribute("aria-busy");
      expect(ask).not.toHaveAttribute("aria-disabled");
      if (settleAway) {
        expect(status).toBeEmptyDOMElement();
        fireEvent.click(own);
      }
      await waitFor(() => expect(status).toHaveTextContent("Access profile saved."));
      expect(within(field).getByRole("status")).toBe(status);
      expect(within(field).queryByRole("alert")).toBeNull();
      expect(ask).toHaveAttribute("aria-checked", "true");
      fireEvent.click(other);
      fireEvent.click(own);
      expect(status).toBeEmptyDOMElement();
      expect(mockInvoke.mock.calls.filter(([command, args]) =>
        (command === "set_setting" || command === "save_scoped_setting") &&
        (args as { key?: string }).key === "agent.access_profile"
      )).toHaveLength(1);
    }
  );

  it.each(["Personal", "Project (.nexora)"])(
    "cancelled Full access confirmation in %s writes and announces nothing",
    async (ownScope) => {
      renderSettings({ workspaceRoot: "/tmp/workspace" });
      fireEvent.click(railButton("Agent & budgets"));
      const scopes = screen.getByRole("radiogroup", { name: "Save to" });
      const own = within(scopes).getByRole("radio", { name: ownScope });
      await waitFor(() => expect(own).toBeEnabled());
      fireEvent.click(own);
      const group = screen.getByRole("radiogroup", { name: "Access profile" });
      const full = within(group).getByRole("radio", { name: "Full access" });
      await waitFor(() => expect(full).toBeEnabled());
      full.focus();
      fireEvent.click(full);
      const dialog = screen.getByRole("dialog", { name: "Enable Full access?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(full).toHaveFocus();
      expect(group).not.toHaveAttribute("aria-busy");
      expect(within(group.closest(".nex-settings-field") as HTMLElement).getByRole("status"))
        .toBeEmptyDOMElement();
      expect(mockInvoke.mock.calls.filter(([command, args]) =>
        (command === "set_setting" || command === "save_scoped_setting") &&
        String((args as { key?: string }).key).startsWith("agent.access_profile")
      )).toHaveLength(0);
    }
  );

  it.each(["Personal", "Project (.nexora)"])(
    "does not announce an earlier %s save again after repeated Full access cancellation",
    async (ownScope) => {
      renderSettings({ workspaceRoot: "/tmp/workspace" });
      fireEvent.click(railButton("Agent & budgets"));
      const scope = within(screen.getByRole("radiogroup", { name: "Save to" }))
        .getByRole("radio", { name: ownScope });
      await waitFor(() => expect(scope).toBeEnabled());
      fireEvent.click(scope);
      const group = screen.getByRole("radiogroup", { name: "Access profile" });
      const field = group.closest(".nex-settings-field") as HTMLElement;
      const status = within(field).getByRole("status");
      const full = within(group).getByRole("radio", { name: "Full access" });
      const ask = within(group).getByRole("radio", { name: "Ask permissions" });
      await waitFor(() => expect(ask).toBeEnabled());
      const success = "Access profile saved.";
      const updates: string[] = [];
      const observer = new MutationObserver(() => updates.push(status.textContent ?? ""));
      observer.observe(status, { childList: true, characterData: true, subtree: true });
      try {
        let release!: () => void;
        state.nextAccessWrite = new Promise<void>((resolve) => { release = resolve; });
        fireEvent.click(ask);
        await waitFor(() => expect(status).toHaveTextContent("Saving access profile"));
        await act(async () => release());
        await waitFor(() => expect(status).toHaveTextContent(success));
        await waitFor(() => expect(updates.filter((entry) => entry === success)).toHaveLength(1));

        for (let attempt = 0; attempt < 2; attempt += 1) {
          full.focus();
          fireEvent.click(full);
          const dialog = screen.getByRole("dialog", { name: "Enable Full access?" });
          fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
          await waitFor(() => expect(dialog).not.toBeInTheDocument());
          expect(full).toHaveFocus();
        }
        expect(updates.filter((entry) => entry === success)).toHaveLength(1);
        expect(within(field).getByRole("status")).toBe(status);
        expect(mockInvoke.mock.calls.filter(([command, args]) =>
          (command === "set_setting" || command === "save_scoped_setting") &&
          ["agent.access_profile", "agent.full_access_acknowledged"].includes(
            String((args as { key?: string }).key)
          )
        )).toHaveLength(1);
      } finally {
        observer.disconnect();
      }
    }
  );

  it.each(["Personal", "Project (.nexora)"])(
    "announces a refused Full access save inside the %s dialog and supports explicit recovery",
    async (ownScope) => {
      renderSettings({ workspaceRoot: "/tmp/workspace" });
      fireEvent.click(railButton("Agent & budgets"));
      const scopes = screen.getByRole("radiogroup", { name: "Save to" });
      const own = within(scopes).getByRole("radio", { name: ownScope });
      await waitFor(() => expect(own).toBeEnabled());
      fireEvent.click(own);
      const group = screen.getByRole("radiogroup", { name: "Access profile" });
      const field = group.closest(".nex-settings-field") as HTMLElement;
      const full = within(group).getByRole("radio", { name: "Full access" });
      await waitFor(() => expect(full).toBeEnabled());
      full.focus();
      fireEvent.click(full);
      const dialog = screen.getByRole("dialog", { name: "Enable Full access?" });
      const confirm = within(dialog).getByRole("button", { name: "Enable Full Access" });

      let deny!: (error: Error) => void;
      state.nextAccessWrite = new Promise<void>((_, reject) => { deny = reject; });
      fireEvent.click(confirm);
      await waitFor(() => expect(confirm).toHaveAttribute("aria-busy", "true"));
      await act(async () => deny(new Error("Full access denied by fixture")));
      const error = await within(dialog).findByRole("alert");
      expect(error).not.toBeEmptyDOMElement();
      expect(within(field).queryByRole("alert")).toBeNull();
      expect(confirm).toBeEnabled();

      if (ownScope === "Personal") {
        let release!: () => void;
        state.nextAccessWrite = new Promise<void>((resolve) => { release = resolve; });
        fireEvent.click(confirm);
        await waitFor(() => expect(confirm).toHaveAttribute("aria-busy", "true"));
        expect(within(dialog).queryByRole("alert")).toBeNull();
        await act(async () => release());
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        expect(within(field).getByRole("status")).toHaveTextContent("Access profile saved.");
        expect(full).toHaveAttribute("aria-checked", "true");
      } else {
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        expect(within(field).queryByRole("alert")).toBeNull();
        expect(within(field).getByRole("status")).toBeEmptyDOMElement();
        expect(full).toHaveAttribute("aria-checked", "false");
        fireEvent.click(full);
        const reopened = screen.getByRole("dialog", { name: "Enable Full access?" });
        expect(within(reopened).queryByRole("alert")).toBeNull();
        fireEvent.click(within(reopened).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(reopened).not.toBeInTheDocument());
        expect(within(field).queryByRole("alert")).toBeNull();
      }
      expect(full).toHaveFocus();
    }
  );

  it.each(["Personal", "Project (.nexora)"])(
    "retires a dismissed %s Full denial across pane re-entry without losing a later direct denial",
    async (ownScope) => {
      renderSettings({ workspaceRoot: "/tmp/workspace" });
      const enterAgent = () => fireEvent.click(railButton("Agent & budgets"));
      enterAgent();
      const scope = within(screen.getByRole("radiogroup", { name: "Save to" }))
        .getByRole("radio", { name: ownScope });
      await waitFor(() => expect(scope).toBeEnabled());
      fireEvent.click(scope);
      const accessGroup = () => screen.getByRole("radiogroup", { name: "Access profile" });
      const accessField = () => within(accessGroup().closest(".nex-settings-field") as HTMLElement);
      const full = within(accessGroup()).getByRole("radio", { name: "Full access" });
      await waitFor(() => expect(full).toBeEnabled());
      full.focus();
      fireEvent.click(full);
      const dialog = screen.getByRole("dialog", { name: "Enable Full access?" });
      const denyWrite = () => {
        let deny!: (error: Error) => void;
        state.nextAccessWrite = new Promise<void>((_, reject) => { deny = reject; });
        return () => act(async () => deny(new Error("Same denial for distinct attempts")));
      };
      let reject = denyWrite();
      const confirm = within(dialog).getByRole("button", { name: "Enable Full Access" });
      fireEvent.click(confirm);
      await waitFor(() => expect(confirm).toHaveAttribute("aria-busy", "true"));
      await waitFor(() => expect(state.nextAccessWrite).toBeNull());
      await reject();
      const original = (await within(dialog).findByRole("alert")).textContent;
      expect(original).toBeTruthy();
      expect(accessField().queryByRole("alert")).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(full).toHaveFocus();
      expect(accessField().queryByRole("alert")).toBeNull();
      const profileWrites = () => mockInvoke.mock.calls.filter(([command, args]) =>
        (command === "set_setting" || command === "save_scoped_setting") &&
        (args as { key?: string }).key === "agent.access_profile"
      );
      expect(profileWrites()).toHaveLength(1);

      fireEvent.click(railButton("Appearance"));
      enterAgent();
      expect(accessField().queryByRole("alert")).toBeNull();
      expect(profileWrites()).toHaveLength(1);
      reject = denyWrite();
      fireEvent.click(within(accessGroup()).getByRole("radio", { name: "Ask permissions" }));
      await reject();
      expect(await accessField().findByRole("alert")).toHaveTextContent(original!);
      expect(profileWrites()).toHaveLength(2);

      fireEvent.click(railButton("Appearance"));
      enterAgent();
      expect(await accessField().findByRole("alert")).toHaveTextContent(original!);
      expect(profileWrites()).toHaveLength(2);
    }
  );

  it("saves and clears manual model capability overrides in active scope", async () => {
    state.configured = [{ id: 1, name: "openai", display_name: "OpenAI" }];
    state.credentialed = new Set(["openai"]);
    state.settings.set("provider.selected", "openai");
    state.settings.set("provider.model", "gpt-5.2");

    renderSettings({ workspaceRoot: "/tmp/workspace" });
    await waitFor(() =>
      expect(railButton("Provider & model")).toBeInTheDocument()
    );
    fireEvent.click(railButton("Provider & model"));
    await waitFor(() =>
      expect(
        screen.getByText("Model capabilities & overrides")
      ).toBeInTheDocument()
    );

    // Switch scope to Project (.nexora) before saving capability override.
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Save to" })).getByRole(
        "radio",
        { name: "Project (.nexora)" }
      )
    );

    fireEvent.click(screen.getByText("Model capabilities & overrides"));
    const ctxInput = await screen.findByLabelText("Context window (tokens)");
    fireEvent.change(ctxInput, { target: { value: "256000" } });
    fireEvent.click(screen.getByLabelText("xhigh"));
    fireEvent.click(screen.getByLabelText("Attachments"));
    fireEvent.click(screen.getByRole("button", { name: "Save override" }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_model_capability_override", {
        connectionId: "openai",
        modelId: "gpt-5.2",
        overrideSpec: {
          context_window: 256000,
          supported_efforts: ["low", "medium", "high", "xhigh"],
          supports_thinking: true,
          supports_tools: true,
          supports_attachments: true,
        },
        scope: "project",
      })
    );
    await waitFor(() =>
      expect(screen.getByText("Source: Manual")).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole("button", { name: "Reset to detected" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        "clear_model_capability_override",
        {
          connectionId: "openai",
          modelId: "gpt-5.2",
          scope: "project",
        }
      )
    );
    await waitFor(() =>
      expect(screen.getByText("Source: Catalog")).toBeInTheDocument()
    );
  });

  it("does not advertise deferred External CLI adapters in Settings search", async () => {
    renderSettings();
    const search = await screen.findByRole("searchbox", {
      name: /Search settings/i,
    });
    fireEvent.change(search, { target: { value: "External CLI adapters" } });
    expect(screen.getByText(/No settings match/i)).toBeInTheDocument();
  });

  it("scopes ChatGPT OAuth errors to Credentials and clears them on tab switch", async () => {
    renderSettings();
    await waitFor(() =>
      expect(railButton("Credentials")).toBeInTheDocument()
    );
    fireEvent.click(railButton("Credentials"));

    failNext.command = "chatgpt_oauth_start";
    const ackCheckbox = await screen.findByRole("checkbox");
    fireEvent.click(ackCheckbox);
    fireEvent.click(
      screen.getByRole("button", { name: "Sign in with ChatGPT" })
    );

    const alert = await screen.findByRole("alert");
    expect(alert.id).toBe("nex-chatgpt-oauth-error");
    const errText = alert.textContent ?? "";
    expect(errText.length).toBeGreaterThan(0);

    // Switching to Data management or Advanced must never show the OAuth error.
    fireEvent.click(railButton("Data management"));
    expect(screen.queryByText(errText)).toBeNull();

    fireEvent.click(railButton("Advanced"));
    expect(screen.queryByText(errText)).toBeNull();

    // Returning to Credentials keeps the error cleared after tab switch.
    fireEvent.click(railButton("Credentials"));
    expect(screen.queryByText(errText)).toBeNull();
  });

  it("manages Web Access toggle, backend selection, and OS-keyring search keys in Agent settings", async () => {
    renderSettings();
    await waitFor(() =>
      expect(railButton("Agent & budgets")).toBeInTheDocument()
    );
    fireEvent.click(railButton("Agent & budgets"));

    const toggle = await screen.findByRole("switch", {
      name: /Web access/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
        key: "agent.web.enabled",
        value: "false",
      })
    );

    const backendSelect = screen.getByRole("combobox", {
      name: /Search backend/i,
    });
    fireEvent.click(backendSelect);
    fireEvent.click(screen.getByRole("option", { name: /Tavily/i }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
        key: "agent.web.search_backend",
        value: "tavily",
      })
    );

    const keyInput = await screen.findByLabelText(/Search backend API key/i);
    fireEvent.change(keyInput, { target: { value: "tvly-secret-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_web_search_credential", {
        backend: "tavily",
        apiKey: "tvly-secret-123",
      })
    );
    // Secret must be cleared from the input state after saving.
    await waitFor(() => expect(keyInput).toHaveValue(""));
    expect(screen.getByText("Credential saved")).toBeInTheDocument();
  });

  it("renders Local runtimes card for the 4 local identities with Test connection & Refresh models and no API-key input", async () => {
    state.supported.push(
      { name: "ollama", display_name: "Ollama", models: [] },
      { name: "lmstudio", display_name: "LM Studio", models: [] },
      { name: "llama_cpp", display_name: "llama.cpp", models: [] },
      {
        name: "local_openai_compatible",
        display_name: "Local OpenAI Compatible",
        models: [],
      }
    );

    renderSettings();
    await waitFor(() =>
      expect(railButton("Provider & model")).toBeInTheDocument()
    );
    fireEvent.click(railButton("Provider & model"));

    const card = await screen.findByRole("region", { name: "Local runtimes" });
    expect(within(card).getByText("No API key required")).toBeInTheDocument();
    // No password/API-key input exists anywhere in the Local runtimes card.
    expect(card.querySelectorAll('input[type="password"]')).toHaveLength(0);

    // All 4 local runtime rows are present with endpoint URL inputs.
    const ollamaInput = within(card).getByLabelText("Ollama endpoint URL");
    const lmstudioInput = within(card).getByLabelText("LM Studio endpoint URL");
    const llamacppInput = within(card).getByLabelText("llama.cpp endpoint URL");
    const genericInput = within(card).getByLabelText(
      "Local OpenAI Compatible endpoint URL"
    );
    expect(ollamaInput).toHaveValue("http://127.0.0.1:11434");
    expect(lmstudioInput).toHaveValue("http://127.0.0.1:1234");
    expect(llamacppInput).toHaveValue("http://127.0.0.1:8080");
    expect(genericInput).toHaveValue("");

    // Test connection on Ollama shows latency, discovered count, and hint.
    const ollamaRow = card.querySelector(
      '[data-local-provider="ollama"]'
    ) as HTMLElement;
    fireEvent.click(
      within(ollamaRow).getByRole("button", { name: "Test connection" })
    );
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("test_provider_connection", {
        connectionId: "ollama",
        compatUrl: "http://127.0.0.1:11434",
      })
    );
    expect(
      await within(ollamaRow).findByText(/11 ms · 1 models/)
    ).toBeInTheDocument();
    expect(
      within(ollamaRow).getByText(/Connected \(1 local models discovered\)\./)
    ).toBeInTheDocument();

    // Test connection on LM Studio shows actionable not_running hint.
    const lmsRow = card.querySelector(
      '[data-local-provider="lmstudio"]'
    ) as HTMLElement;
    fireEvent.click(
      within(lmsRow).getByRole("button", { name: "Test connection" })
    );
    expect(
      await within(lmsRow).findByText(
        /start the LM Studio local server and retry/i
      )
    ).toBeInTheDocument();

    // Refresh models triggers refresh_provider_model_metadata for Ollama.
    fireEvent.click(
      within(ollamaRow).getByRole("button", { name: "Refresh models" })
    );
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        "refresh_provider_model_metadata",
        { connectionId: "ollama" }
      )
    );

    // Credentials section MUST NOT render API-key inputs for any local provider.
    fireEvent.click(railButton("Credentials"));
    await waitFor(() =>
      expect(screen.getByText("Provider credentials")).toBeInTheDocument()
    );
    expect(screen.queryByLabelText("Ollama API key")).toBeNull();
    expect(screen.queryByLabelText("LM Studio API key")).toBeNull();
    expect(screen.queryByLabelText("llama.cpp API key")).toBeNull();
    expect(
      screen.queryByLabelText("Local OpenAI Compatible API key")
    ).toBeNull();
  });

  it("omits Back to conversations bar, hides Save to scope on Credentials/Data, and omits Not connected pills", async () => {
    const onClose = vi.fn();
    function CloseHarness() {
      const store = useProviders();
      const appearance = useAppearance();
      const spendLimit = useSpendLimit();
      const autonomy = useAutonomy();
      return (
        <SettingsView
          onClose={onClose}
          store={store}
          appearance={appearance}
          locale="en"
          onLocaleChange={vi.fn()}
          workspaceRoot="/tmp/workspace"
          workspaceLoading={false}
          spendLimit={spendLimit}
          autonomy={autonomy}
          onDataCleared={vi.fn()}
        />
      );
    }
    render(
      <LocaleProvider>
        <CloseHarness />
      </LocaleProvider>
    );

    // No "Back to conversations" header button; top-right Close icon button calls onClose.
    expect(screen.queryByRole("button", { name: "Back to conversations" })).toBeNull();
    // Appearance supports .nexora overrides -> Save to scope selector is shown.
    expect(
      await screen.findByRole("radiogroup", { name: "Save to" })
    ).toBeInTheDocument();

    // Credentials hides Save to scope selector and omits repeated "Not connected" pills.
    fireEvent.click(railButton("Credentials"));
    await waitFor(() =>
      expect(screen.getByText("Provider credentials")).toBeInTheDocument()
    );
    expect(screen.queryByRole("radiogroup", { name: "Save to" })).toBeNull();
    expect(screen.queryByText("Not connected")).toBeNull();

    // Data also hides Save to scope selector.
    fireEvent.click(railButton("Data management"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Data management" })).toBeInTheDocument()
    );
    expect(screen.queryByRole("radiogroup", { name: "Save to" })).toBeNull();

    // Top-right Close button closes Settings.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("uses Clear filter aria-label and stops Escape propagation on non-empty search and open Select inside ModalShell", async () => {
    const onClose = vi.fn();
    function ModalSettingsHarness() {
      const store = useProviders();
      const appearance = useAppearance();
      const spendLimit = useSpendLimit();
      const autonomy = useAutonomy();
      return (
        <ModalShell title="Settings" size="settings" hideTitle onClose={onClose}>
          <SettingsView
            onClose={onClose}
            store={store}
            appearance={appearance}
            locale="en"
            onLocaleChange={vi.fn()}
            workspaceRoot="/tmp/workspace"
            workspaceLoading={false}
            spendLimit={spendLimit}
            autonomy={autonomy}
            onDataCleared={vi.fn()}
          />
        </ModalShell>
      );
    }
    render(
      <LocaleProvider>
        <ModalSettingsHarness />
      </LocaleProvider>
    );

    const search = await screen.findByRole("searchbox", {
      name: "Search settings",
    });
    fireEvent.change(search, { target: { value: "theme" } });

    // Search-clear button uses "Clear filter", never colliding with the modal's "Close" button.
    expect(
      screen.getByRole("button", { name: "Clear filter" })
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1);

    // First Escape clears non-empty query without dismissing the wrapping ModalShell.
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(onClose).not.toHaveBeenCalled();

    // Opening Select in Provider & model and pressing Escape closes only the listbox.
    fireEvent.click(railButton("Provider & model"));
    const providerCombo = await screen.findByRole("combobox", {
      name: "Provider",
    });
    fireEvent.click(providerCombo);
    expect(providerCombo).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(providerCombo, { key: "Escape" });
    expect(providerCombo).toHaveAttribute("aria-expanded", "false");
    expect(onClose).not.toHaveBeenCalled();

    // Stage 14 PR 4 (#39): Replay onboarding rail item is removed from Settings.
    expect(screen.queryByText("Replay onboarding")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Replay onboarding/i })
    ).toBeNull();
  });

  it("pins Save to scope in sticky pane header and flattens Advanced subsections", async () => {
    renderSettings({ workspaceRoot: "/tmp/workspace" });

    const scopeGroup = await screen.findByRole("radiogroup", {
      name: "Save to",
    });
    expect(scopeGroup.closest(".nex-settings-pane-head")).not.toBeNull();
    expect(scopeGroup.closest(".nex-settings-body")).toBeNull();

    fireEvent.click(railButton("Advanced"));
    const advHeading = await screen.findByRole("heading", { name: "Advanced" });
    const advSection = advHeading.closest("section") as HTMLElement;
    expect(advSection.querySelectorAll("details")).toHaveLength(0);
    expect(
      within(advSection).getByRole("heading", { name: "Routing profiles" })
    ).toBeInTheDocument();
    expect(
      within(advSection).queryByRole("heading", { name: "MCP servers" })
    ).toBeNull();
    expect(
      within(advSection).getByRole("heading", { name: "Agent preset" })
    ).toBeInTheDocument();

    // Every feature flag row places its status label to the left of the switch
    // so all switches align flush on the right vertical axis.
    const flagControls = advSection.querySelectorAll(".nex-flag-control");
    expect(flagControls).toHaveLength(FLAG_DEFS.length);
    for (const control of flagControls) {
      const children = Array.from(control.children);
      expect(children).toHaveLength(2);
      expect(children[0]).toHaveClass("nex-flag-status");
      expect(children[1]).toHaveAttribute("role", "switch");
    }
  });

  it("honors Project scope in Web access while keeping SearXNG URL personal-only (E5)", async () => {
    state.workspaceRootOverride = "/tmp/workspace";
    state.settings.set("agent.web.search_backend", "searxng");
    renderSettings({ workspaceRoot: "/tmp/workspace" });
    const scopeGroup = await screen.findByRole("radiogroup", {
      name: "Save to",
    });
    fireEvent.click(
      within(scopeGroup).getByRole("radio", { name: "Project (.nexora)" })
    );
    fireEvent.click(railButton("Agent & budgets"));

    expect(
      await screen.findByText(
        "This URL is always saved to your personal settings."
      )
    ).toBeInTheDocument();

    const searxngInput = screen.getByLabelText("SearXNG base URL");
    fireEvent.change(searxngInput, {
      target: { value: "http://127.0.0.1:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_setting", {
        key: "agent.web.searxng_url",
        value: "http://127.0.0.1:8080",
      })
    );

    const backendSelect = screen.getByRole("combobox", {
      name: /Search backend/i,
    });
    fireEvent.click(backendSelect);
    fireEvent.click(screen.getByRole("option", { name: /Tavily/i }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("save_scoped_setting", {
        scope: "project",
        key: "agent.web.search_backend",
        value: "tavily",
        sessionOverrides: null,
      })
    );
  });

  it("shows a single clear alert when enabling web access in Project scope is denied (restrict-only)", async () => {
    state.workspaceRootOverride = "/tmp/workspace";
    state.settings.set("agent.web.enabled", "false");
    renderSettings({ workspaceRoot: "/tmp/workspace" });
    const scopeGroup = await screen.findByRole("radiogroup", {
      name: "Save to",
    });
    fireEvent.click(
      within(scopeGroup).getByRole("radio", { name: "Project (.nexora)" })
    );
    fireEvent.click(railButton("Agent & budgets"));

    const webToggle = await screen.findByRole("switch", {
      name: "Web access",
    });
    await waitFor(() => expect(webToggle).not.toBeDisabled());
    fireEvent.click(webToggle);

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("save_scoped_setting", {
        scope: "project",
        key: "agent.web.enabled",
        value: "true",
        sessionOverrides: null,
      })
    );

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toHaveTextContent(
        "A project can turn web access off, but only your personal settings can turn it on."
      );
      expect(alerts[0].closest(".nex-settings-pane-head")).toBeNull();
    });
  });

  it("calls onAccessProfileApplied on personal-scope profile save but not on project-scope save", async () => {
    const onAccessProfileApplied = vi.fn();
    renderSettings({
      workspaceRoot: "/tmp/workspace",
      onAccessProfileApplied,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Agent & budgets" }));

    const profileGroup = await screen.findByRole("radiogroup", {
      name: "Access profile",
    });
    fireEvent.click(
      within(profileGroup).getByRole("radio", { name: "Ask permissions" })
    );
    await waitFor(() =>
      expect(onAccessProfileApplied).toHaveBeenCalledWith("supervised")
    );

    onAccessProfileApplied.mockClear();

    const scopeGroup = screen.getByRole("radiogroup", { name: "Save to" });
    fireEvent.click(
      within(scopeGroup).getByRole("radio", { name: "Project (.nexora)" })
    );
    fireEvent.click(
      within(profileGroup).getByRole("radio", { name: "Ask permissions" })
    );
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("save_scoped_setting", {
        scope: "project",
        key: "agent.access_profile",
        value: "supervised",
        sessionOverrides: null,
      })
    );
    expect(onAccessProfileApplied).not.toHaveBeenCalled();
  });
});
