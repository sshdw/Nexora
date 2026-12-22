import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import App, { buildConnectionGroups, mergeConnectionModels } from "./App";
import { rememberSession } from "./lib/lastSession";
import { SETUP_READY_SHOWN_KEY } from "./lib/useSetupChecklist";
import type { CompatStatus, ConnectionModelCapabilities, ContextSelector, PromptSkill } from "./lib/tauri";
import type { ProviderStatus } from "./lib/useProviders";

const { mockInvoke, mockListen, state } = vi.hoisted(() => {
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
      {
        name: "openai_compat",
        display_name: "OpenAI-Compatible",
        models: [] as string[],
      },
    ],
    configured: [
      { id: 1, name: "openai", display_name: "OpenAI" },
      { id: 2, name: "anthropic", display_name: "Anthropic" },
      { id: 3, name: "openai_compat", display_name: "OpenAI-Compatible" },
    ],
    credentialed: new Set<string>(["openai", "anthropic", "openai_compat"]),
    settings: new Map<string, string | null>([
      ["provider.selected", "openai"],
      ["provider.model", "gpt-5.2"],
    ]),
    capabilities: [] as ConnectionModelCapabilities[],
    promptSkills: [] as PromptSkill[],
    pendingTurn: null as Promise<void> | null,
    pendingCompatStatus: null as Promise<CompatStatus> | null,
    workspaceConfigured: false,
    workspaceRegistryRead: null as null | (() => Promise<unknown>),
    onSetWorkspaceRoot: null as null | ((path: string) => string),
    resolvedWorkspaceRoot: undefined as string | undefined,
    workspaceRegistry: null as null | {
      active: string; configured: boolean; active_is_implicit: boolean;
      registry_complete: boolean; roots: string[];
    },
    pendingRevert: null as Promise<void> | null,
    undoFixture: false,
    splitSubagentsFixture: false,
    extraConversations: [] as Array<{
      id: number;
      title: string;
      status: string;
      created_at: number;
      updated_at: number;
      workspace_root: string | null;
    }>,
    nextConversationId: 100,
    onSaveClipboardImage: null as
      | ((args?: Record<string, unknown>) => Promise<string>)
      | null,
    onAttachFile: null as
      | ((args?: Record<string, unknown>) => Promise<unknown>)
      | null,
  };
  const mockListen = vi.fn(async () => () => {});
  const mockInvoke = vi.fn(
    async (command: string, args?: Record<string, unknown>) => {
      switch (command) {
        case "list_conversations":
          return [
            ...state.extraConversations,
            ...[2, 3].map((id) => ({
              id,
              title: id === 2 ? "Inactive session" : "Archived session",
              status: id === 3 ? "archived" : "active",
              created_at: 1_700_000_000,
              updated_at: 1_700_000_050,
              workspace_root:
                state.splitSubagentsFixture && id === 2 ? "D:/fixture/rebound" : null,
            })),
            {
              id: 1,
              title: "Test conversation",
              status: "active",
              created_at: 1_700_000_000,
              updated_at: 1_700_000_100,
              workspace_root: null,
            },
          ];
        case "create_conversation": {
          const id = state.nextConversationId++;
          state.extraConversations.unshift({
            id,
            title: String(args?.title ?? "New conversation"),
            status: "active",
            created_at: 1_700_000_200,
            updated_at: 1_700_000_200,
            workspace_root: null,
          });
          return id;
        }
        case "save_clipboard_image":
          return state.onSaveClipboardImage
            ? await state.onSaveClipboardImage(args)
            : "C:/app/pasted-images/paste-1.png";
        case "attach_file":
          return state.onAttachFile
            ? await state.onAttachFile(args)
            : {
                id: 501,
                conversation_id: Number(args?.conversationId ?? 1),
                message_id: null,
                file_name: String(args?.fileName ?? "file.txt"),
                file_path: String(args?.filePath ?? "D:/tmp/file.txt"),
                file_size_bytes: 12,
                mime_type: (args?.mimeType as string | null) ?? null,
              };
        case "supported_providers":
          return JSON.parse(JSON.stringify(state.supported));
        case "list_providers":
          return JSON.parse(JSON.stringify(state.configured));
        case "compat_status":
          return state.pendingCompatStatus;
        case "has_provider_credential":
          return state.credentialed.has(String(args?.provider ?? ""));
        case "get_setting":
          return state.settings.get(String(args?.key ?? "")) ?? null;
        case "set_setting": {
          const key = String(args?.key ?? "");
          const value = (args?.value as string | null | undefined) ?? null;
          if (value === null) state.settings.delete(key);
          else state.settings.set(key, value);
          return null;
        }
        case "list_model_capabilities":
          return JSON.parse(JSON.stringify(state.capabilities));
        case "get_model_capabilities": {
          const connectionId = String(args?.connectionId ?? "");
          const modelId = String(args?.modelId ?? "");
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
        case "request_confirmation":
          return "export-confirmation";
        case "export_conversation_via_dialog":
          return true;
        case "conversation_history":
          return [];
        case "list_agent_runs":
          if (!state.splitSubagentsFixture) return [];
          return [
            {
              id: 100 + Number(args?.conversationId),
              conversation_id: args?.conversationId,
              // An extra root from fixture data is not trusted run provenance.
              workspace_root: "D:/fixture/original",
              model: "gpt-5.2",
              mode: "semi_autonomous",
              status: "running",
              interrupted: false,
              started_at: 1_700_000_000,
              finished_at: null,
              total_steps: 0,
              final_content: null,
              error: null,
              spent_micro_usd: null,
              limit_micro_usd: null,
            },
          ];
        case "inspect_run_live":
          if (!state.splitSubagentsFixture) return null;
          return {
            run_id: 100 + Number(args?.conversationId),
            status: "running",
            parked_reason: "none",
            pending_approval: null,
            pending_question: null,
            started_at: 1_700_000_000,
            finished_at: null,
            current_step_seq: null,
            current_step_tool: null,
            subagents: [
              {
                subagent_id: "sub-1",
                title: args?.conversationId === 1 ? "Review sample" : "Check example",
                status: "running",
                model: "gpt-5.2",
                effort: null,
                access: "workspace_write",
                worktree_isolated: false,
                steps_taken: 0,
                max_turns: 8,
                started_at: 1_700_000_001,
                finished_at: null,
                result_summary: null,
                error: null,
                patch_applied: false,
                patch_conflict: false,
                steps: [{
                  seq: 1,
                  kind: "tool_call",
                  tool_name: "write_file",
                  target: "docs/notes#L42",
                  status: "succeeded",
                  observation: null,
                }],
              },
            ],
          };
        case "list_agent_steps":
          return [];
        case "list_conversation_runs":
        case "get_durable_run_events":
        case "list_workspace_recent":
        case "list_attachments":
        case "list_draft_attachments":
        case "list_prompts":
        case "list_tasks":
        case "list_permission_rules":
        case "list_run_checkpoints":
          return state.undoFixture && args?.runId === 77
            ? [{
                id: 1, run_id: 77, turn_index: 0, file_path: "sample.txt",
                pre_blob_sha256: "pre", post_blob_sha256: "post",
                created_at: 1_700_000_010, reverted_at: null,
              }]
            : [];
        case "revert_turn_checkpoints":
          await state.pendingRevert;
          return [];
        case "list_run_questions":
        case "list_work_queue":
        case "git_branches":
        case "git_stash_list":
          return [];
        case "list_prompt_skills":
          return state.promptSkills;
        case "git_info":
          return {
            branch: "main",
            files: [],
            files_overflow: 0,
            commits: [],
            conflicts: [],
            merge_in_progress: false,
          };
        case "preview_prompt_context": {
          if ((args?.selector as ContextSelector).kind === "diff") {
            return {
              reference: { selector: args?.selector, revision: "review-fixture" },
              label: "Tracked diff", text: "A changed line", omitted: false,
            };
          }
          const selector = args?.selector as Extract<ContextSelector, { kind: "file" | "folder" }>;
          return {
            reference: { selector, revision: selector.path }, label: selector.path,
            text: `Preview of ${selector.path}`, omitted: false,
          };
        }
        case "start_agent_run":
        case "send_message":
          await state.pendingTurn;
          return { run_id: 11 };
        case "list_conversation_run_events":
          if (state.undoFixture && args?.conversationId === 1 && (args?.afterEventId ?? 0) === 0) {
            return {
              events: [{
                event_id: 1, conversation_id: 1, run_id: 77, kind: "run_finished",
                step_id: null, schema_version: 1, created_at: 1_700_000_010,
                payload: null, step: null,
                terminal: {
                  id: 77, conversation_id: 1, model: "gpt-5.2", mode: "semi_autonomous",
                  status: "completed", started_at: 1_700_000_000, finished_at: 1_700_000_010,
                  total_steps: 1, final_content: "Done", error: null,
                  spent_micro_usd: 0, limit_micro_usd: null, interrupted: false,
                },
              }],
              next_cursor: 1,
              high_water_event_id: 1,
              has_more: false,
            };
          }
          return {
            events: [],
            next_cursor: 0,
            high_water_event_id: 0,
            has_more: false,
          };
        case "get_workspace_root":
          return "D:\\projects\\nx";
        case "set_workspace_root":
          return state.onSetWorkspaceRoot?.(String(args?.path));
        case "get_resolved_settings":
          return state.resolvedWorkspaceRoot === undefined ? null : {
            workspace_root: state.resolvedWorkspaceRoot, has_project_config: false, entries: {}, blocked: [], config_notice: null,
          };
        case "roots_list":
          return state.workspaceRegistryRead ? state.workspaceRegistryRead() : state.workspaceRegistry ?? {
            active: "D:\\projects\\nx",
            configured: state.workspaceConfigured,
            active_is_implicit: !state.workspaceConfigured,
            registry_complete: true,
            roots: ["D:\\projects\\nx"],
          };
        case "get_active_agent_run":
        case "get_compat_config":
          return null;
        case "get_access_profile":
          return "standard";
        case "conversation_context_stats":
          return {
            conversation_id: 1,
            estimated_tokens: 0,
            context_limit: 200_000,
            system_tokens: 0,
            message_tokens: 0,
            attachment_tokens: 0,
            tool_tokens: 0,
          };
        default:
          return null;
      }
    }
  );
  return { mockInvoke, mockListen, state };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => null),
  save: vi.fn(async () => null),
}));

const realScrollIntoView = Element.prototype.scrollIntoView;
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  window.localStorage.removeItem("nexora.locale");
  mockInvoke.mockClear();
  mockListen.mockClear();
  state.pendingTurn = null;
  state.pendingCompatStatus = null;
  state.workspaceConfigured = false;
  state.workspaceRegistry = null;
  state.workspaceRegistryRead = null;
  state.onSetWorkspaceRoot = null;
  state.resolvedWorkspaceRoot = undefined;
  state.pendingRevert = null;
  state.promptSkills = [];
  state.undoFixture = false;
  state.splitSubagentsFixture = false;
  state.extraConversations = [];
  state.nextConversationId = 100;
  state.onSaveClipboardImage = null;
  state.onAttachFile = null;
  window.localStorage.setItem("nexora.onboarding.completed", "1");
  window.localStorage.removeItem("nexora.setup.dismissed");
  window.localStorage.removeItem("nexora.setup.collapsed");
  window.localStorage.removeItem("nexora.setup.workspaceChosen");
  window.localStorage.removeItem("nexora.setup.terminalOpened");
  window.localStorage.removeItem("nexora.setup.skillsViewed");
  window.localStorage.removeItem(SETUP_READY_SHOWN_KEY);
  rememberSession(1);
  state.settings = new Map<string, string | null>([
    ["provider.selected", "openai"],
    ["provider.model", "gpt-5.2"],
  ]);
  state.capabilities = [
    {
      connection_id: "openai_compat",
      model_id: "llama-3.3-70b",
      context_window: 131_072,
      max_output_tokens: 32_768,
      supported_efforts: [],
      supports_thinking: false,
      supports_attachments: false,
      supports_tools: true,
      provenance: "api_metadata",
      has_manual_override: false,
    },
    {
      connection_id: "openai",
      model_id: "gpt-5.2",
      context_window: 200_000,
      max_output_tokens: 64_000,
      supported_efforts: ["low", "medium", "high", "xhigh"],
      supports_thinking: true,
      supports_attachments: true,
      supports_tools: true,
      provenance: "built_in_catalog",
      has_manual_override: false,
    },
    {
      connection_id: "openai",
      model_id: "gpt-5.6-discovered",
      context_window: 400_000,
      max_output_tokens: 128_000,
      supported_efforts: ["low", "high"],
      supports_thinking: true,
      supports_attachments: true,
      supports_tools: true,
      provenance: "api_metadata",
      has_manual_override: false,
    },
  ];
});

afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = realScrollIntoView;
});

function makeCap(
  connection_id: string,
  model_id: string,
  provenance: ConnectionModelCapabilities["provenance"] = "api_metadata"
): ConnectionModelCapabilities {
  return {
    connection_id,
    model_id,
    context_window: 128_000,
    max_output_tokens: 16_384,
    supported_efforts: ["low", "high"],
    supports_thinking: true,
    supports_attachments: false,
    supports_tools: true,
    provenance,
    has_manual_override: false,
  };
}

describe("App — buildConnectionGroups & mergeConnectionModels", () => {
  it("merges openai_compat configured/discovered models and deduplicates against static models", () => {
    const providers: ProviderStatus[] = [
      {
        supported: {
          name: "openai",
          display_name: "OpenAI",
          models: ["gpt-5.2", "gpt-5.2-mini"],
        },
        configured: true,
        credentialed: true,
        available: true,
      },
      {
        supported: {
          name: "openai_compat",
          display_name: "OpenAI-Compatible",
          models: [],
        },
        configured: true,
        credentialed: true,
        available: true,
      },
      {
        supported: {
          name: "gemini",
          display_name: "Gemini",
          models: ["gemini-3.6-flash"],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
    ];
    const capabilities: ConnectionModelCapabilities[] = [
      makeCap("openai", "gpt-5.2", "built_in_catalog"),
      makeCap("openai", "gpt-5.7-discovered", "api_metadata"),
      makeCap("openai_compat", "compat-configured-model", "unknown"),
      makeCap("openai_compat", "compat-discovered-v2", "api_metadata"),
      makeCap("openai_compat", "compat-configured-model", "api_metadata"),
      makeCap("gemini", "gemini-ignored-unavailable", "api_metadata"),
    ];

    const groups = buildConnectionGroups(providers, capabilities, "openai");
    expect(groups).toEqual([
      {
        connectionId: "openai",
        connectionName: "OpenAI",
        models: ["gpt-5.2", "gpt-5.2-mini", "gpt-5.7-discovered"],
      },
      {
        connectionId: "openai_compat",
        connectionName: "OpenAI-Compatible",
        models: ["compat-configured-model", "compat-discovered-v2"],
      },
    ]);
    expect(
      mergeConnectionModels(["a", "a", ""], "openai", [
        makeCap("openai", "a"),
        makeCap("openai", "b"),
        makeCap("anthropic", "c"),
      ])
    ).toEqual(["a", "b"]);
  });

  it("keeps the visible ChatGPT account catalog authoritative without merging capability-only slugs and passes display names", () => {
    const providers: ProviderStatus[] = [
      {
        supported: {
          name: "chatgpt_subscription",
          display_name: "ChatGPT subscription",
          models: ["gpt-5.4-visible"],
        },
        modelLabels: { "gpt-5.4-visible": "GPT-5.4" },
        configured: true,
        credentialed: true,
        available: true,
      },
    ];
    const capabilities: ConnectionModelCapabilities[] = [
      makeCap("chatgpt_subscription", "gpt-5.4-visible", "built_in_catalog"),
      makeCap("chatgpt_subscription", "stale-capability-only-slug", "manual_override"),
    ];

    expect(
      mergeConnectionModels(
        ["gpt-5.4-visible"],
        "chatgpt_subscription",
        capabilities,
        "extra-stale-slug"
      )
    ).toEqual(["gpt-5.4-visible"]);

    const groups = buildConnectionGroups(
      providers,
      capabilities,
      "chatgpt_subscription"
    );
    expect(groups).toEqual([
      {
        connectionId: "chatgpt_subscription",
        connectionName: "ChatGPT subscription",
        models: ["gpt-5.4-visible"],
        modelLabels: { "gpt-5.4-visible": "GPT-5.4" },
      },
    ]);
  });

  it("groups discovered local connections cleanly as Local — <Runtime> and omits empty unselected local runtimes", () => {
    const providers: ProviderStatus[] = [
      {
        supported: { name: "ollama", display_name: "Ollama", models: [] },
        configured: false,
        credentialed: false,
        available: false,
      },
      {
        supported: { name: "lmstudio", display_name: "LM Studio", models: [] },
        configured: false,
        credentialed: false,
        available: false,
      },
      {
        supported: {
          name: "local_openai_compatible",
          display_name: "Local OpenAI Compatible",
          models: [],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
    ];
    const capabilities: ConnectionModelCapabilities[] = [
      makeCap("ollama", "gemma4:latest", "api_metadata"),
      makeCap("ollama", "qwen2.5:7b", "api_metadata"),
      makeCap("local_openai_compatible", "custom-local", "unknown"),
    ];

    const groups = buildConnectionGroups(providers, capabilities, "openai");
    expect(groups).toEqual([
      {
        connectionId: "ollama",
        connectionName: "Local — Ollama",
        models: ["gemma4:latest", "qwen2.5:7b"],
      },
      {
        connectionId: "local_openai_compatible",
        connectionName: "Local — OpenAI Compatible",
        models: ["custom-local"],
      },
    ]);
  });
});

it("locks project registry writes until the current full read succeeds", async () => {
  const path = "/user/Retained";
  const active = "/app-data/agent_workspace";
  state.extraConversations.push({ id: 91, title: "Retained during failure", status: "active",
    created_at: 1_700_000_000, updated_at: 1_700_000_000, workspace_root: path });
  let reject!: (error: unknown) => void;
  state.workspaceRegistryRead = () => new Promise((_resolve, fail) => { reject = fail; });
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Sessions" }));
  const status = () => screen.getByRole("status", { name: "" });
  const add = () => screen.getByRole("button", { name: "Add project" });
  const assertReadOnly = () => {
    expect(screen.getByText("Retained during failure")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New conversation in Retained" })).toBeInTheDocument();
    expect(add()).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Actions for Retained" })).toBeNull();
  };
  await screen.findByText("Retained during failure");
  expect(status()).toHaveTextContent(/loading/i);
  assertReadOnly();
  await act(async () => { reject({ kind: "io", message: "Registry unavailable" }); });
  expect(status()).toHaveTextContent("The projects list couldn't be loaded.");
  assertReadOnly();

  const partial = { active, configured: false, registry_complete: false, active_is_implicit: false,
    roots: [active, path] };
  state.workspaceRegistryRead = async () => partial;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("The projects list is incomplete.");
  assertReadOnly();

  // A rejected retry must replace the partial status, not offer stale authority.
  state.workspaceRegistryRead = async () => { throw { kind: "io", message: "Registry unavailable" }; };
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("The projects list couldn't be loaded.");
  assertReadOnly();

  state.workspaceRegistryRead = async () => ({ ...partial, registry_complete: true, active_is_implicit: true });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(add()).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Actions for Retained" }));
  expect(screen.getByRole("menuitem", { name: "Set as active workspace" })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: "Remove project" })).toBeInTheDocument();
  expect(mockInvoke.mock.calls.filter(([command]) =>
    ["roots_add", "roots_remove", "set_workspace_root"].includes(command))).toHaveLength(0);
});

it("does not present or authorize a stale Settings workspace after a switch and failed reread", async () => {
  const alpha = "/fixture/Alpha";
  const beta = "/fixture/Beta";
  let active = alpha;
  let reading: "complete" | "unavailable" | "partial" = "complete";
  state.resolvedWorkspaceRoot = alpha;
  state.workspaceRegistryRead = async () => {
    if (reading === "unavailable") throw { kind: "io", message: "Fixture projection failed" };
    return { active, configured: true, active_is_implicit: false,
      registry_complete: reading === "complete", roots: [alpha, beta] };
  };
  state.onSetWorkspaceRoot = (path) => {
    active = path;
    state.resolvedWorkspaceRoot = path;
    reading = "unavailable";
    return path;
  };
  state.extraConversations.push({ id: 92, title: "Retained Alpha thread", status: "active",
    created_at: 1_700_000_000, updated_at: 1_700_000_000, workspace_root: alpha });
  render(<App />);

  async function settings() {
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    return screen.findByRole("dialog", { name: "Settings" });
  }
  async function currentRoot(dialog: HTMLElement) {
    fireEvent.click(within(dialog).getByRole("button", { name: "Workspace folder" }));
    return (await within(dialog).findByText("Current root")).closest(".nex-settings-row");
  }
  async function projectScope(dialog: HTMLElement) {
    fireEvent.click(within(dialog).getByRole("button", { name: "Appearance" }));
    return within(dialog).findByRole("radio", { name: "Project (.nexora)" });
  }
  async function close(dialog: HTMLElement) {
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  }

  fireEvent.click(await screen.findByRole("button", { name: "Sessions" }));
  await screen.findByRole("button", { name: "Actions for Beta" });
  let dialog = await settings();
  expect(await currentRoot(dialog)).toHaveTextContent(alpha);
  expect(await projectScope(dialog)).toBeEnabled();
  await close(dialog);
  fireEvent.click(screen.getByRole("button", { name: "Actions for Beta" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Set as active workspace" }));
  await screen.findByText("The projects list couldn't be loaded.");
  expect(active).toBe(beta);
  expect(screen.getByText("Retained Alpha thread")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "New conversation in Alpha" })).toBeEnabled();

  dialog = await settings();
  const unavailableRoot = await currentRoot(dialog);
  expect(unavailableRoot).toHaveTextContent("Unavailable");
  expect(unavailableRoot).not.toHaveTextContent(alpha);
  expect(await projectScope(dialog)).toBeDisabled();
  await close(dialog);
  reading = "partial"; // The registry can be incomplete while the current root is authoritative.
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("The projects list is incomplete.");
  dialog = await settings();
  expect(await currentRoot(dialog)).toHaveTextContent(beta);
  expect(await projectScope(dialog)).toBeEnabled();
  await close(dialog);
  reading = "complete";
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Add project" })).toBeEnabled());
  dialog = await settings();
  expect(await currentRoot(dialog)).toHaveTextContent(beta);
  expect(await projectScope(dialog)).toBeEnabled();
  expect(mockInvoke.mock.calls.filter(([name]) => name === "save_scoped_setting")).toHaveLength(0);
});

it("keeps partial project history read-only and retries the authoritative registry", async () => {
  const active = "/app-data/agent_workspace";
  const registered = "/user/agent_workspace";
  state.workspaceRegistry = { active, configured: false, active_is_implicit: false,
    registry_complete: false, roots: [active, registered] };
  state.extraConversations.push({
    id: 90, title: "Retained project thread", status: "active",
    created_at: 1_700_000_000, updated_at: 1_700_000_000, workspace_root: registered,
  });
  const { container } = render(<App />);
  const rows = () => Array.from(container.querySelectorAll("[data-project-path]"))
    .map((row) => row.getAttribute("data-project-path"));
  fireEvent.click(await screen.findByRole("button", { name: "Sessions" }));
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(retry.closest('[role="status"]')).toHaveTextContent(/projects list is incomplete/i);
  expect(rows()).toEqual([active, registered]);
  expect(screen.getByText("Retained project thread")).toBeInTheDocument();
  expect(screen.getByText("Inactive session")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add project" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /^Actions for agent_workspace/ })).toBeNull();

  mockInvoke.mockClear();
  state.workspaceRegistry = { ...state.workspaceRegistry, active_is_implicit: true, registry_complete: true };
  fireEvent.click(retry);
  await waitFor(() => expect(rows()).toEqual([registered]));
  expect(mockInvoke).toHaveBeenCalledWith("roots_list");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add project" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Actions for agent_workspace" }));
  expect(screen.getByRole("menuitem", { name: "Remove project" })).toBeInTheDocument();
  expect(screen.getByText("Inactive session")).toBeInTheDocument();
  expect(mockInvoke).not.toHaveBeenCalledWith("roots_remove", expect.anything());
});

describe("App — ModelPicker connectionGroups & selectConnectionModel integration", () => {
  beforeAll(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
    );
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("surfaces openai_compat and discovered models in ModelPicker and resolves capabilities with the new connectionId", async () => {
    render(<App />);

    const pickerTrigger = await screen.findByRole("button", {
      name: "Agent mode and model",
    });
    expect(pickerTrigger).toHaveTextContent("gpt-5.2");
    fireEvent.click(pickerTrigger);

    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "llama-3.3-70b" })
      ).toBeInTheDocument()
    );
    expect(
      screen.getByRole("option", { name: "gpt-5.6-discovered" })
    ).toBeInTheDocument();
    expect(screen.getByText("OpenAI-Compatible")).toBeInTheDocument();

    mockInvoke.mockClear();
    fireEvent.click(screen.getByRole("option", { name: "claude-sonnet-4" }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("get_model_capabilities", {
        connectionId: "anthropic",
        modelId: "claude-sonnet-4",
      })
    );
    expect(mockInvoke).not.toHaveBeenCalledWith("get_model_capabilities", {
      connectionId: "openai",
      modelId: "claude-sonnet-4",
    });
  });
});

// Include the pointerdown observed by DockPanel before the subsequent click.
function clickWithPointer(target: HTMLElement) {
  fireEvent.pointerDown(target);
  target.focus();
  fireEvent.pointerUp(target);
  fireEvent.click(target);
}

describe("App — Stage5 PR5A shell integration", () => {
  beforeAll(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });
  afterAll(() => vi.unstubAllGlobals());

  it.each([
    { mode: "Agent", command: "start_agent_run", edit: false },
    { mode: "Chat", command: "send_message", edit: false },
    { mode: "Agent", command: "start_agent_run", edit: true },
    { mode: "Chat", command: "send_message", edit: true },
  ])("reconciles accepted $mode draft after unmount (concurrent edit: $edit)", async ({ mode, command, edit }) => {
    const sentSkill: PromptSkill = {
      name: "sent-skill",
      description: "Sent skill",
      scope: "personal",
      path: "sent-skill/SKILL.md",
      reference: { source_id: "sent-skill-id", revision: "sent-rev" },
      sha256: "hash-sent",
      commit: null,
      enabled: true,
      trusted: true,
      auto_select: false,
    };
    const newSkill: PromptSkill = {
      name: "new-skill",
      description: "New skill",
      scope: "personal",
      path: "new-skill/SKILL.md",
      reference: { source_id: "new-skill-id", revision: "new-rev" },
      sha256: "hash-new",
      commit: null,
      enabled: true,
      trusted: true,
      auto_select: false,
    };
    state.promptSkills = [sentSkill, newSkill];
    let accept!: () => void;
    state.pendingTurn = new Promise((resolve) => { accept = resolve; });
    const { container } = render(<App />);
    const firstField = await screen.findByRole("textbox", { name: "Message" });
    if (mode === "Chat") {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
      fireEvent.click(screen.getByRole("option", { name: /\/chat/ }));
    }

    async function stageSkill(field: HTMLElement, skillName: string, text: string) {
      fireEvent.change(field, { target: { value: `${text} /${skillName}` } });
      await screen.findByRole("option", { name: new RegExp(`/${skillName}`) });
      fireEvent.keyDown(field, { key: "Enter" });
    }

    await stageSkill(firstField, "sent-skill", "Submitted");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(command,
      expect.objectContaining({ promptReferences: expect.objectContaining({ skills: [
        sentSkill.reference,
      ] }) })));
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    fireEvent.click(await screen.findByText("Inactive session"));
    await waitFor(() => expect(firstField).not.toBeInTheDocument());

    const originalTab = screen.getByRole("tab", { name: "Test conversation" });
    if (edit) {
      fireEvent.click(originalTab);
      const nextField = await screen.findByRole("textbox", { name: "Message" });
      await stageSkill(nextField, "new-skill", "Revised");
    }
    await act(async () => { accept(); });
    if (!edit) fireEvent.click(originalTab);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(edit ? "Revised /new-skill " : "");
    expect(container.querySelector('[data-token-canonical="/sent-skill"]')).toBeNull();
    if (edit) {
      expect(container.querySelector('[data-token-canonical="/new-skill"]')).not.toBeNull();
      state.pendingTurn = null;
      mockInvoke.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
        "start_agent_run",
        expect.objectContaining({ promptReferences: expect.objectContaining({ skills: [
          newSkill.reference,
        ] }) })));
    }
  });

  it("keeps a pending review send with its tab across conversation remounts", async () => {
    let accept!: () => void;
    state.pendingTurn = new Promise((resolve) => { accept = resolve; });
    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    fireEvent.click(await screen.findByText("Inactive session"));
    fireEvent.click(screen.getByRole("tab", { name: "Test conversation" }));
    const originalField = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(originalField, { target: { value: "/review" } });
    fireEvent.keyDown(originalField, { key: "Enter" });
    const changedLine = await screen.findByText("A changed line");
    fireEvent.click(within(changedLine.closest('[role="dialog"]') as HTMLElement)
      .getByRole("button", { name: "Send for review" }));

    fireEvent.keyDown(window, { key: "PageDown", ctrlKey: true });
    await waitFor(() => expect(originalField).not.toBeInTheDocument());
    fireEvent.keyDown(window, { key: "PageDown", ctrlKey: true });
    const returnedField = screen.getByRole("textbox", { name: "Message" });
    expect(returnedField).toHaveValue("/review");
    expect(returnedField).toHaveAttribute("aria-disabled", "true");
    expect(returnedField).toHaveAttribute("contenteditable", "false");
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    expect(mockInvoke.mock.calls.filter(([command]) => command === "send_message")).toHaveLength(1);
    await act(async () => { accept(); });
    expect(returnedField).not.toHaveAttribute("aria-disabled", "true");
    expect(returnedField).toHaveAttribute("contenteditable", "true");
    expect(returnedField).toHaveValue("");
  });

  it("preserves an edited tab draft when a pending /undo revert finishes after cycling tabs", async () => {
    let finishRevert!: () => void;
    state.undoFixture = true;
    state.pendingRevert = new Promise((resolve) => { finishRevert = resolve; });
    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    fireEvent.click(await screen.findByText("Inactive session"));
    fireEvent.click(screen.getByRole("tab", { name: "Test conversation" }));
    const originalField = await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
      "list_conversation_run_events",
      expect.objectContaining({ conversationId: 1 })
    ));
    fireEvent.change(originalField, { target: { value: "/undo" } });
    fireEvent.keyDown(originalField, { key: "Enter" });
    const confirmDialog = await screen.findByRole("dialog", { name: "Revert the latest saved turn?" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Revert turn" }));
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
      "revert_turn_checkpoints",
      expect.objectContaining({ runId: 77, turnIndex: 0 })
    ));

    fireEvent.keyDown(window, { key: "PageDown", ctrlKey: true });
    await waitFor(() => expect(originalField).not.toBeInTheDocument());
    fireEvent.keyDown(window, { key: "PageDown", ctrlKey: true });
    const returnedField = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(returnedField, { target: { value: "Edited draft while undo ran" } });
    await act(async () => { finishRevert(); });
    expect(returnedField).toHaveValue("Edited draft while undo ran");
  });

  it.each([
    [2, "Inactive session"],
    [3, "Archived session"],
  ] as const)(
    "exports exact Sessions row %i through the existing dialog and IPC route",
    async (id, title) => {
      render(<App />);
      await screen.findByRole("textbox", { name: "Message" });
      fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
      if (id === 3) {
        fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
      }
      const actions = await screen.findByRole("toolbar", {
        name: `Actions for ${title}`,
      });
      const exportButton = within(actions).getByRole("button", {
        name: "Export conversation",
      });
      exportButton.focus();
      mockInvoke.mockClear();
      clickWithPointer(exportButton);
      const dialog = await screen.findByRole("dialog", {
        name: "Export conversation",
      });
      expect(dialog).toHaveTextContent(`Saves “${title}”`);
      expect(
        screen.getByRole("tab", { name: "Test conversation" })
      ).toHaveAttribute("aria-selected", "true");
      expect(screen.getAllByRole("tab")).toHaveLength(1);
      clickWithPointer(
        within(dialog).getByRole("button", { name: "Choose location" })
      );
      expect(exportButton.isConnected).toBe(true);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "export_conversation_via_dialog",
          {
            conversationId: id,
            suggestedName: `${title}.json`,
          }
        )
      );
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "request_confirmation")
      ).toBe(false);
      expect(
        mockInvoke.mock.calls.some(([cmd]) =>
          /^(create|rename|archive|restore|delete)_conversation$/.test(cmd)
        )
      ).toBe(false);
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "conversation_history")
      ).toBe(false);
      clickWithPointer(within(dialog).getByRole("button", { name: "Done" }));
      await waitFor(() => expect(exportButton).toHaveFocus());
      expect(
        within(actions).getByRole("button", { name: "Export conversation" })
      ).toBe(exportButton);
    }
  );

  it.each([
    [2, "Inactive session"],
    [3, "Archived session"],
  ] as const)(
    "restores the exact row %i export invoker after pointer cancellation",
    async (id, title) => {
      render(<App />);
      await screen.findByRole("textbox", { name: "Message" });
      clickWithPointer(screen.getByRole("button", { name: "Sessions" }));
      if (id === 3) {
        clickWithPointer(screen.getByRole("button", { name: "Archived (1)" }));
      }
      const actions = await screen.findByRole("toolbar", {
        name: `Actions for ${title}`,
      });
      const exportButton = within(actions).getByRole("button", {
        name: "Export conversation",
      });
      clickWithPointer(exportButton);
      const dialog = await screen.findByRole("dialog", {
        name: "Export conversation",
      });
      mockInvoke.mockClear();
      clickWithPointer(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(exportButton.isConnected).toBe(true);
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Export conversation" })
        ).toBeNull()
      );
      expect(exportButton).toHaveFocus();
      expect(
        within(actions).getByRole("button", { name: "Export conversation" })
      ).toBe(exportButton);
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "export_conversation_via_dialog",
        expect.anything()
      );
      // Modal ownership is temporary: normal outside pointer dismissal resumes.
      const sidebar = screen.getByRole("complementary", { name: "Dock" });
      expect(sidebar).toHaveAttribute("data-sidebar-state", "overlay");
      clickWithPointer(screen.getByRole("textbox", { name: "Message" }));
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "collapsed");
    }
  );

  it("keeps the same Split control and opens a ready draft Composer after closing the last open session", async () => {
    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });
    const split = screen.getByRole("button", { name: "Split" });
    fireEvent.click(
      screen.getByRole("button", { name: "Close Test conversation" })
    );
    expect(screen.getByRole("button", { name: "Split" })).toBe(split);
    expect(split).toBeDisabled();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    const draftBox = screen.getByRole("textbox", { name: "Message" });
    expect(draftBox).toBeInTheDocument();
    expect(document.activeElement).toBe(draftBox);
  });

  it("reaches the existing active export command after the palette closes", async () => {
    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByRole("combobox", {
      name: "Type a command",
    });
    fireEvent.change(input, {
      target: { value: "Export active conversation" },
    });
    expect(
      screen.getAllByRole("option", { name: "Export active conversation" })
    ).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("option", { name: "Export active conversation" })
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Export conversation",
    });
    expect(dialog).toHaveTextContent("Test conversation");
    expect(
      screen.queryByRole("combobox", { name: "Type a command" })
    ).toBeNull();
  });

  it("keeps separate drafts and archived pane identity through Alt+S and split close", async () => {
    render(<App />);
    const primary = await screen.findByRole("textbox", { name: "Message" });
    expect(screen.getByRole("button", { name: "Split" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "s", altKey: true });
    expect(document.querySelector(".nex-split")).toBeNull();
    fireEvent.change(primary, { target: { value: "Primary draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Archived session/ })
    );
    const archived = await screen.findByRole("textbox", { name: "Message" });
    expect(archived).toHaveValue("");
    fireEvent.change(archived, { target: { value: "Archived draft" } });
    const split = screen.getByRole("button", { name: "Split" });
    expect(split).toBeEnabled();
    fireEvent.keyDown(window, { key: "s", altKey: true });
    const messages = screen.getAllByRole("textbox", { name: "Message" });
    expect(
      messages.map((field) => (field as HTMLTextAreaElement).value)
    ).toEqual(["Archived draft", "Primary draft"]);
    expect(document.querySelectorAll(".nex-pane-title-badge")).toHaveLength(2);
    expect(
      screen.getByRole("region", { name: "Archived session (archived)" })
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Close split" })).toHaveLength(
      1
    );
    fireEvent.click(screen.getByRole("button", { name: "Close split" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(
      "Archived draft"
    );
    expect(document.querySelectorAll(".nex-pane-title-badge")).toHaveLength(0);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    fireEvent.click(screen.getByRole("tab", { name: "Test conversation" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(
      "Primary draft"
    );
  });

  it("routes only the primary split subagent to the Inspector and keeps secondary controls inline", async () => {
    state.splitSubagentsFixture = true;
    render(<App />);
    await screen.findByRole(
      "button",
      { name: "Inspect subagent Review sample" },
      { timeout: 5000 }
    );
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Inactive session/ })
    );
    fireEvent.click(screen.getByRole("button", { name: "Split" }));

    const secondary = within(
      screen.getByRole("region", { name: "Split: Test conversation" })
    );
    const toggle = await secondary.findByRole("button", { name: /^Review sample/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("tab", { name: "Subagents" })).not.toBeInTheDocument();
    fireEvent.click(
      secondary.getByRole("button", { name: "Stop subagent Review sample" })
    );
    expect(mockInvoke).toHaveBeenCalledWith("kill_subagent", {
      runId: 101,
      subagentId: "sub-1",
    });

    const primary = within(screen.getByRole("region", { name: "Inactive session" }));
    fireEvent.click(
      await primary.findByRole("button", { name: "Inspect subagent Check example" })
    );
    const inspector = within(await screen.findByRole("tabpanel", { name: "Subagents" }));
    expect(inspector.getByRole("heading", { name: "Check example" })).toBeInTheDocument();
    expect(inspector.queryByRole("button", { name: /Review sample/ })).not.toBeInTheDocument();
    fireEvent.click(inspector.getByRole("button", { name: "Stop" }));
    expect(mockInvoke).toHaveBeenCalledWith("kill_subagent", {
      runId: 102,
      subagentId: "sub-1",
    });

    const changedFiles = within(
      inspector.getByRole("heading", { name: "Changed files (1)" }).closest("section")!
    );
    expect(changedFiles.queryByRole("button")).not.toBeInTheDocument();
    expect(changedFiles.queryByRole("link")).not.toBeInTheDocument();
    mockInvoke.mockClear();
    fireEvent.click(changedFiles.getByText("docs/notes#L42"));
    expect(screen.getByRole("tabpanel", { name: "Subagents" })).toBeInTheDocument();
    expect(screen.queryByRole("tabpanel", { name: "Files" })).not.toBeInTheDocument();
    expect(
      mockInvoke.mock.calls.some(([command]) => command === "preview_prompt_context")
    ).toBe(false);
  });

  it("toggles unified left sidebar with Ctrl+B and persists nexora.sidebarExpanded at >= 1180px", async () => {
    const prevWidth = window.innerWidth;
    window.localStorage.removeItem("nexora.sidebarExpanded");
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1440,
    });
    try {
      render(<App />);
      await screen.findByRole("textbox", { name: "Message" });
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "expanded");

      fireEvent.keyDown(window, { key: "b", ctrlKey: true });
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "collapsed");
      expect(window.localStorage.getItem("nexora.sidebarExpanded")).toBe(
        "false"
      );

      fireEvent.keyDown(window, { key: "b", ctrlKey: true });
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "expanded");
      expect(window.localStorage.getItem("nexora.sidebarExpanded")).toBe(
        "true"
      );
    } finally {
      window.localStorage.removeItem("nexora.sidebarExpanded");
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: prevWidth,
      });
    }
  });

  it("defaults collapsed below 1180px, expands as overlay, and auto-collapses on conversation select", async () => {
    const prevWidth = window.innerWidth;
    window.localStorage.setItem("nexora.sidebarExpanded", "true");
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 960,
    });
    try {
      render(<App />);
      await screen.findByRole("textbox", { name: "Message" });
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "collapsed");

      fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "overlay");

      fireEvent.click(await screen.findByText("Inactive session"));
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "collapsed");
    } finally {
      window.localStorage.removeItem("nexora.sidebarExpanded");
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: prevWidth,
      });
    }
  });

  it("blocks Enter submit on the draft thread while a clipboard image paste is in flight", async () => {
    let resolvePaste!: (path: string) => void;
    state.onSaveClipboardImage = () =>
      new Promise<string>((resolve) => {
        resolvePaste = resolve;
      });

    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });
    fireEvent.click(
      screen.getByRole("button", { name: "Close Test conversation" })
    );
    const draftBox = screen.getByRole("textbox", { name: "Message" });

    const shot = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    fireEvent.paste(draftBox, {
      clipboardData: { files: [shot], items: [], getData: () => "" },
    });
    fireEvent.change(draftBox, { target: { value: "Explain this screenshot" } });

    await waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "save_clipboard_image")
      ).toBe(true);
    });

    // Pressing Enter while save_clipboard_image is still in flight must NOT
    // create a conversation or send without the pasted image.
    fireEvent.keyDown(draftBox, { key: "Enter" });
    await act(async () => {});
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "create_conversation")
    ).toHaveLength(0);

    // Once the paste finishes, pressing Enter creates the conversation and
    // attaches the saved clipboard image before sending.
    await act(async () => {
      resolvePaste("C:/app/pasted-images/paste-draft.png");
    });
    await screen.findByText("paste-draft.png");

    fireEvent.keyDown(draftBox, { key: "Enter" });
    await waitFor(() => {
      expect(
        mockInvoke.mock.calls.filter(([cmd]) => cmd === "create_conversation")
      ).toHaveLength(1);
    });
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        "attach_file",
        expect.objectContaining({
          conversationId: 100,
          fileName: "paste-draft.png",
          filePath: "C:/app/pasted-images/paste-draft.png",
        })
      );
    });
  });

  it("surfaces attachFile errors on draft submit and reuses the created conversation id across retries without duplicating admitted files", async () => {
    const attachedCalls: Array<{ conversationId: number; fileName: string }> =
      [];
    state.onAttachFile = async (args) => {
      const conversationId = Number(args?.conversationId ?? 0);
      const fileName = String(args?.fileName ?? "");
      attachedCalls.push({ conversationId, fileName });
      if (fileName === "bad.exe") {
        throw {
          kind: "invalid_input",
          message: "Unsupported file type: bad.exe",
        };
      }
      return {
        id: 701,
        conversation_id: conversationId,
        message_id: null,
        file_name: fileName,
        file_path: String(args?.filePath ?? ""),
        file_size_bytes: 24,
        mime_type: "text/plain",
      };
    };

    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });
    fireEvent.click(
      screen.getByRole("button", { name: "Close Test conversation" })
    );
    const draftBox = screen.getByRole("textbox", { name: "Message" });

    const goodFile = new File(["ok"], "good.txt", { type: "text/plain" });
    Object.defineProperty(goodFile, "path", { value: "D:/tmp/good.txt" });
    const badFile = new File(["nope"], "bad.exe", {
      type: "application/octet-stream",
    });
    Object.defineProperty(badFile, "path", { value: "D:/tmp/bad.exe" });

    fireEvent.paste(draftBox, {
      clipboardData: { files: [goodFile, badFile], items: [], getData: () => "" },
    });
    await screen.findByText("good.txt");
    await screen.findByText("bad.exe");

    fireEvent.change(draftBox, { target: { value: "Check these files" } });
    fireEvent.keyDown(draftBox, { key: "Enter" });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unsupported file type: bad.exe");
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "create_conversation")
    ).toHaveLength(1);
    expect(attachedCalls).toEqual([
      { conversationId: 100, fileName: "good.txt" },
      { conversationId: 100, fileName: "bad.exe" },
    ]);
    // Already-admitted good.txt was removed from the staged list; bad.exe remains.
    expect(screen.queryByText("good.txt")).toBeNull();
    expect(screen.getByText("bad.exe")).toBeInTheDocument();

    // Retry before removing bad.exe: must reuse conversation 100 (no orphan
    // conversation created) and must NOT re-attach good.txt.
    fireEvent.keyDown(draftBox, { key: "Enter" });
    await waitFor(() => {
      expect(attachedCalls).toHaveLength(3);
    });
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "create_conversation")
    ).toHaveLength(1);
    expect(attachedCalls[2]).toEqual({
      conversationId: 100,
      fileName: "bad.exe",
    });

    // Remove bad.exe and retry: still reuses conversation 100 and forwards the
    // already-admitted attachment id [701] to the initial prompt send.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove bad.exe" })
    );
    expect(screen.queryByText("bad.exe")).toBeNull();

    fireEvent.keyDown(draftBox, { key: "Enter" });
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        "start_agent_run",
        expect.objectContaining({
          conversationId: 100,
          content: "Check these files",
          attachmentIds: [701],
        })
      );
    });
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "create_conversation")
    ).toHaveLength(1);
  });

  it("toggles RightOverviewPanel via Overview button / Ctrl+Alt+O and coordinates with LeftSidebar across breakpoints", async () => {
    const prevWidth = window.innerWidth;
    window.localStorage.removeItem("nexora.sidebarExpanded");
    window.localStorage.removeItem("nexora.inspectorWidth");

    // 1. Medium-wide (1280px): opening Inspector auto-collapses Left Sidebar to 52px.
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    try {
      const view = render(<App />);
      await screen.findByRole("textbox", { name: "Message" });
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "expanded");

      const overviewBtn = screen.getByRole("button", { name: "Overview" });
      fireEvent.click(overviewBtn);

      const panel = await screen.findByLabelText("Overview panel");
      expect(panel).toHaveAttribute("data-mode", "docked");
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "collapsed");

      // Ctrl+Alt+O closes the inspector.
      fireEvent.keyDown(window, { key: "o", ctrlKey: true, altKey: true });
      await waitFor(() =>
        expect(screen.queryByLabelText("Overview panel")).toBeNull()
      );
      view.unmount();

      // 2. Narrow (< 1180px): opening Inspector renders overlay drawer and closes Left overlay.
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 960,
      });
      render(<App />);
      await screen.findByRole("textbox", { name: "Message" });
      fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "overlay");

      fireEvent.click(screen.getByRole("button", { name: "Overview" }));
      const overlayPanel = await screen.findByLabelText("Overview panel");
      expect(overlayPanel).toHaveAttribute("data-mode", "overlay");
      expect(
        screen.getByRole("complementary", { name: "Dock" })
      ).toHaveAttribute("data-sidebar-state", "collapsed");
    } finally {
      window.localStorage.removeItem("nexora.sidebarExpanded");
      window.localStorage.removeItem("nexora.inspectorWidth");
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: prevWidth,
      });
    }
  });

  it("renders Settings inside a centered modal while keeping Dock, Tabs, and conversation mounted underneath", async () => {
    render(<App />);
    await screen.findByRole("textbox", { name: "Message" });

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));

    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(dialog).toHaveAttribute("data-size", "settings");
    expect(within(dialog).getByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "Back to conversations" })
    ).toBeNull();

    // Dock, ConversationTabs, and the active conversation remain mounted underneath (not hidden/unmounted).
    expect(document.querySelector(".nex-sidebar")).not.toBeNull();
    expect(document.querySelector(".nex-tabstrip")).not.toBeNull();
    expect(document.querySelector(".nex-main-hidden")).toBeNull();

    // Clicking the pinned top-right Close button dismisses the Settings modal.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
    });
  });

  it("keeps a returning workspace checklist hidden until its only provider finishes readiness", async () => {
    const previousWidth = window.innerWidth;
    const previousCredentials = state.credentialed;
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");
      state.workspaceConfigured = true;
      state.credentialed = new Set(["openai_compat"]);
      state.settings.set("provider.selected", "openai_compat");
      state.settings.set("provider.model", "llama-3.3-70b");
      let finishStatus!: (status: CompatStatus) => void;
      state.pendingCompatStatus = new Promise((resolve) => { finishStatus = resolve; });
      const checklistName = /Setup your workspace|Workspace ready/i;

      render(<App />);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Agent mode and model" }))
          .toHaveTextContent("llama-3.3-70b");
        expect(mockInvoke).toHaveBeenCalledWith("git_info", { limit: 1 });
        expect(mockInvoke).toHaveBeenCalledWith("compat_status");
      });
      expect(screen.queryByRole("button", { name: checklistName })).toBeNull();
      expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

      await act(async () => finishStatus({
        has_base_url: true, base_url_valid: true, has_model: true, has_organization: false,
        header_count: 0, has_credential: true, ready: true,
      }));
      expect(screen.queryByRole("button", { name: checklistName })).toBeNull();
      expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");
    } finally {
      state.credentialed = previousCredentials;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
    }
  });

  it("renders Setup your workspace checklist above Settings, persists dismissal separately from onboarding, and reopens via palette", async () => {
    const prevWidth = window.innerWidth;
    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1440,
      });
      render(<App />);
      await screen.findByRole("textbox", { name: "Message" });

      // Visible even though nexora.onboarding.completed === "1".
      const setupToggle = await screen.findByRole("button", {
        name: /Setup your workspace/i,
      });
      expect(setupToggle).toBeInTheDocument();
      // Provider is available and git_info resolves, but workspace was not explicitly picked -> 2/3.
      await waitFor(() => {
        expect(within(setupToggle).getByText("2/3")).toBeInTheDocument();
      });

      // Default open when incomplete: checklist rows are immediately visible.
      expect(screen.getByText("Connect a provider")).toBeInTheDocument();
      expect(screen.getByText("Choose a workspace")).toBeInTheDocument();
      expect(screen.getByText("Git repository ready")).toBeInTheDocument();
      expect(screen.getByText("Optional")).toBeInTheDocument();
      expect(screen.getByText("Open the terminal")).toBeInTheDocument();
      expect(screen.getByText("Browse skills")).toBeInTheDocument();

      // Toggling collapses the card body while keeping the header + progress bar.
      fireEvent.click(setupToggle);
      expect(screen.queryByText("Choose a workspace")).toBeNull();
      expect(
        screen.getByRole("progressbar", { name: "Setup your workspace" })
      ).toBeInTheDocument();

      // Dismissing writes nexora.setup.dismissed and hides the entry.
      const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" });
      fireEvent.click(dismissButtons[dismissButtons.length - 1]);
      expect(window.localStorage.getItem("nexora.setup.dismissed")).toBe("1");
      expect(
        screen.queryByRole("button", { name: /Setup your workspace/i })
      ).toBeNull();

      // Command palette "Setup your workspace" re-opens and expands the sidebar checklist.
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      const paletteInput = await screen.findByPlaceholderText(
        /Type a command/i
      );
      fireEvent.change(paletteInput, {
        target: { value: "Setup your workspace" },
      });
      fireEvent.keyDown(paletteInput, { key: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Choose a workspace")).toBeInTheDocument();
      });
      expect(window.localStorage.getItem("nexora.setup.dismissed")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: prevWidth,
      });
    }
  });
});
