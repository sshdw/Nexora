//! AC-205 barrel-parity pin.
//!
//! `src/lib/tauri.ts` was split into per-area modules under `src/lib/ipc/`
//! and re-exported through the same barrel, so no consumer import changed.
//! The refactor is behavior-preserving only if the barrel's RUNTIME surface
//! is byte-for-byte the old one: every wrapper the monolith exported, under
//! the same name, and nothing else (the cross-module `OP_*` confirmation
//! literals and `core.invoke` stay internal). This test pins that parity
//! against a snapshot list of all 114 exported wrapper functions; a dropped,
//! renamed, or newly leaked export fails here instead of at a consumer.
//!
//! Type-only exports (`interface` / `type`, 96 of them) are erased at
//! runtime and are checked by `npx tsc` across the 53 importing files.

import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

import * as barrel from "../tauri";
import { invoke } from "@tauri-apps/api/core";

/** Snapshot of the pre-split `tauri.ts` runtime exports (`grep -oP
 * "^export (async )?function \K\w+" src/lib/tauri.ts | sort`, 114 names). */
const SNAPSHOT: readonly string[] = [
  "acquireTaskLock",
  "activityFeed",
  "addPermissionRule",
  "addProviderCredential",
  "agentSetMode",
  "answerRunQuestion",
  "archiveConversation",
  "attachFile",
  "cancelAgentRun",
  "cancelWorkQueueItem",
  "chatgptOAuthDisconnect",
  "chatgptOAuthRefresh",
  "chatgptOAuthStart",
  "chatgptOAuthStatus",
  "clarifyAgentRun",
  "clearApplicationData",
  "clearModelCapabilityOverride",
  "compactConversationContext",
  "compatStatus",
  "continueAgentRun",
  "conversationContextStats",
  "conversationHistory",
  "createConversation",
  "createDebtItem",
  "createIssueForFinding",
  "createPrompt",
  "createProvider",
  "createTask",
  "decideRunPlan",
  "deleteConversationPermanently",
  "deleteDebtItem",
  "deletePersonalProvider",
  "deletePrompt",
  "deleteSetting",
  "deleteTask",
  "depInventory",
  "diagnosticsBundle",
  "discoverProjectInstructions",
  "discoverProviderModels",
  "docsManifest",
  "enqueueWorkItem",
  "exportConversationViaDialog",
  "exportSetup",
  "exportSetupViaDialog",
  "extendAgentRun",
  "flagsStatus",
  "formatIpcError",
  "getAccessProfile",
  "getAgentStepObservation",
  "getCompatConfig",
  "getModelCapabilities",
  "getResolvedSettings",
  "getSetting",
  "getSandboxStatus",
  "getWebAccessConfig",
  "getWorkspaceRoot",
  "ghActionLog",
  "ghActions",
  "ghIssues",
  "ghPulls",
  "ghRunners",
  "gitAbortMerge",
  "gitBranchCreate",
  "gitBranchDelete",
  "gitBranchSwitch",
  "gitBranches",
  "gitCommit",
  "gitCommitDiff",
  "gitConflictDiff",
  "gitExplainCommit",
  "gitFetch",
  "gitFileDiff",
  "gitGenerateCommitMessage",
  "gitInfo",
  "gitPrepareReviewDiff",
  "gitPull",
  "gitPush",
  "gitResolveConflict",
  "gitStage",
  "gitStashList",
  "gitStashPop",
  "gitStashPush",
  "gitUnstage",
  "hasProviderCredential",
  "hasWebSearchCredential",
  "heartbeatTaskLock",
  "importConversation",
  "importDebtFromAudit",
  "importMcpServers",
  "importPersonalProvidersJson",
  "importSetup",
  "importVscodeSettings",
  "inspectRun",
  "inspectRunLive",
  "isProviderAvailable",
  "killSubagent",
  "listAgentRuns",
  "listAgentSteps",
  "listAttachments",
  "listConnectionDiscoveryStates",
  "listConversations",
  "listPromptSkills",
  "previewPersonalProviderEndpoint",
  "previewPromptContext",
  "updatePromptSkill",
  "viewPromptSkill",
  "listConversationRunEvents",
  "listDebtItems",
  "listModelCapabilities",
  "listPermissionRules",
  "listPersonalProviders",
  "listPrompts",
  "listProviders",
  "listReadyLocalProviders",
  "listRunCheckpoints",
  "listRunPlans",
  "listRunQuestions",
  "listTaskSteps",
  "listTasks",
  "listWorkQueue",
  "listWorkspaceFileTree",
  "listWorkspaceRecent",
  "mcpClearAuth",
  "mcpListServerTools",
  "mcpListServers",
  "mcpRefreshOAuth",
  "mcpRemoveServer",
  "mcpSetBearerToken",
  "mcpSetServerEnabled",
  "mcpStartOAuth",
  "mcpUpsertServer",
  "moveTask",
  "nexoraInit",
  // Post-split addition (02-SECURITY §4.2.3/§6.1): the external-open sink
  // wrapper (open_external_url, ipc/system.ts) joins the barrel surface.
  "openExternalUrl",
  "pauseAgentRun",
  "privacyExport",
  "privacyStatus",
  "privacyWipe",
  "providerHealth",
  "refactorApply",
  "onTerminalOutput",
  "onTerminalPtyExit",
  "onTerminalPtyOutput",
  "refreshProviderModelMetadata",
  "reloadPersonalProviders",
  "releaseStatus",
  "releaseTaskLock",
  "removeAttachment",
  "removePermissionRule",
  "removeProvider",
  "removeProviderCredential",
  "removeWebSearchCredential",
  "renameConversation",
  "reorderWorkQueue",
  "repoAudit",
  "requestConfirmation",
  "resolveAgentApproval",
  "restoreConversation",
  "resumeAgentRun",
  "revertFileCheckpoint",
  "revertTurnCheckpoints",
  "rootsAdd",
  "rootsList",
  "rootsRemove",
  "runNextWorkItem",
  "saveClipboardImage",
  "saveScopedSetting",
  "saveWorkspaceProfile",
  "search",
  "sendMessage",
  "setAccessProfile",
  "setCompatConfig",
  "setConversationWorkspace",
  "setModelCapabilityOverride",
  "setSetting",
  "setWebSearchCredential",
  "setWorkspaceRoot",
  "snapshotDatabase",
  "spendDashboard",
  "startAgentRun",
  "startTaskRun",
  "stopTaskRun",
  "supportedProviders",
  "terminalExplain",
  "terminalKill",
  "terminalPtyKill",
  "terminalPtyResize",
  "terminalPtySpawn",
  "terminalPtyWrite",
  "terminalRun",
  "testProviderConnection",
  "testgenDrafts",
  "updateCheck",
  "updateDebtItemStatus",
  "updatePrompt",
  "updateProviderCredential",
  "updateTask",
  "updateWorkQueueItem",
  "upsertPersonalProvider",
];

describe("tauri barrel parity (AC-205)", () => {
  it("re-exports exactly the historical runtime surface", () => {
    const keys = Object.keys(barrel).sort();
    expect(keys).toEqual([...SNAPSHOT].sort());
  });

  it("routes durable history with camelCase cursor arguments", async () => {
    await barrel.listConversationRunEvents(7, 23, 2);
    expect(invoke).toHaveBeenLastCalledWith("list_conversation_run_events", {
      conversationId: 7,
      afterEventId: 23,
      limit: 2,
    });
  });

  it("routes killSubagent with camelCase runId and subagentId", async () => {
    await barrel.killSubagent(7, "sub-1");
    expect(invoke).toHaveBeenLastCalledWith("kill_subagent", {
      runId: 7,
      subagentId: "sub-1",
    });
  });

  it("re-exports nothing undefined (every entry is the wrapper function)", () => {
    const exports = barrel as unknown as Record<string, unknown>;
    for (const key of SNAPSHOT) {
      const value = exports[key];
      expect(value, `barrel export "${key}" is undefined`).toBeDefined();
      expect(typeof value, `barrel export "${key}" is not a function`).toBe(
        "function"
      );
    }
  });
});

it("reads authoritative sandbox status without arguments", async () => {
  await barrel.getSandboxStatus();
  expect(invoke).toHaveBeenLastCalledWith("get_sandbox_status");
});

const promptReferences = {
  skills: [{ source_id: "skill-source", revision: "skill-revision" }],
  contexts: [
    {
      selector: { kind: "file", path: "README.md" },
      revision: "file-revision",
    },
  ],
  review: true,
} satisfies barrel.PromptReferences;

it("routes Agent attachments and prompt references with the same Plan and effort selection", async () => {
  await barrel.startAgentRun(
    7,
    "read these files",
    "openai",
    "gpt-4o",
    "high",
    true,
    [12, 13],
    promptReferences
  );
  expect(invoke).toHaveBeenLastCalledWith("start_agent_run", {
    conversationId: 7,
    content: "read these files",
    provider: "openai",
    model: "gpt-4o",
    effort: "high",
    isPlan: true,
    attachmentIds: [12, 13],
    promptReferences,
  });
});

it("sends empty Agent attachments and null prompt references when callers omit them", async () => {
  await barrel.startAgentRun(7, "plain request", "openai", "gpt-4o");
  expect(invoke).toHaveBeenLastCalledWith("start_agent_run", {
    conversationId: 7,
    content: "plain request",
    provider: "openai",
    model: "gpt-4o",
    effort: null,
    isPlan: null,
    attachmentIds: [],
    promptReferences: null,
  });
});

it.each([
  {
    state: "provided",
    references: promptReferences,
    expected: promptReferences,
  },
  { state: "omitted", references: undefined, expected: null },
])("routes $state Chat prompt references", async ({ references, expected }) => {
  await barrel.sendMessage(
    7,
    "read these files",
    "openai",
    "gpt-4o",
    [12],
    "high",
    references
  );
  expect(invoke).toHaveBeenLastCalledWith("send_message", {
    conversationId: 7,
    content: "read these files",
    provider: "openai",
    model: "gpt-4o",
    attachmentIds: [12],
    effort: "high",
    promptReferences: expected,
  });
});

it("routes the ChatGPT OAuth IPC wrappers", async () => {
  await barrel.chatgptOAuthStatus();
  expect(invoke).toHaveBeenLastCalledWith("chatgpt_oauth_status");

  await barrel.chatgptOAuthStart();
  expect(invoke).toHaveBeenLastCalledWith("chatgpt_oauth_start");

  await barrel.chatgptOAuthRefresh();
  expect(invoke).toHaveBeenLastCalledWith("chatgpt_oauth_refresh");

  await barrel.chatgptOAuthDisconnect();
  expect(invoke).toHaveBeenLastCalledWith("chatgpt_oauth_disconnect");
});

it("routes the interactive PTY terminal IPC wrappers with camelCase args", async () => {
  await barrel.terminalPtySpawn(100, 30);
  expect(invoke).toHaveBeenLastCalledWith("terminal_pty_spawn", {
    cols: 100,
    rows: 30,
  });

  await barrel.terminalPtyWrite("sess-1", "ls\r");
  expect(invoke).toHaveBeenLastCalledWith("terminal_pty_write", {
    sessionId: "sess-1",
    data: "ls\r",
  });

  await barrel.terminalPtyResize("sess-1", 120, 40);
  expect(invoke).toHaveBeenLastCalledWith("terminal_pty_resize", {
    sessionId: "sess-1",
    cols: 120,
    rows: 40,
  });

  await barrel.terminalPtyKill("sess-1");
  expect(invoke).toHaveBeenLastCalledWith("terminal_pty_kill", {
    sessionId: "sess-1",
  });
});

it("routes testProviderConnection with camelCase connectionId and compatUrl", async () => {
  await barrel.testProviderConnection("openai");
  expect(invoke).toHaveBeenLastCalledWith("test_provider_connection", {
    connectionId: "openai",
    compatUrl: null,
  });

  await barrel.testProviderConnection(
    "openai_compat",
    "https://proxy.example.com/v1"
  );
  expect(invoke).toHaveBeenLastCalledWith("test_provider_connection", {
    connectionId: "openai_compat",
    compatUrl: "https://proxy.example.com/v1",
  });
});

it("routes connection discovery IPC wrappers with camelCase arguments", async () => {
  await barrel.listConnectionDiscoveryStates();
  expect(invoke).toHaveBeenLastCalledWith("list_connection_discovery_states");

  await barrel.discoverProviderModels("nvidia");
  expect(invoke).toHaveBeenLastCalledWith("discover_provider_models", {
    connectionId: "nvidia",
  });
});

it("routes Web Access IPC wrappers with camelCase arguments", async () => {
  await barrel.getWebAccessConfig();
  expect(invoke).toHaveBeenLastCalledWith("get_web_access_config");

  await barrel.setWebSearchCredential("tavily", "tvly-test-key");
  expect(invoke).toHaveBeenLastCalledWith("set_web_search_credential", {
    backend: "tavily",
    apiKey: "tvly-test-key",
  });

  await barrel.hasWebSearchCredential("brave");
  expect(invoke).toHaveBeenLastCalledWith("has_web_search_credential", {
    backend: "brave",
  });

  await barrel.removeWebSearchCredential("exa");
  expect(invoke).toHaveBeenLastCalledWith("remove_web_search_credential", {
    backend: "exa",
  });
});

it("routes saveClipboardImage with byte array and camelCase mimeType", async () => {
  await barrel.saveClipboardImage(new Uint8Array([137, 80, 78, 71]), "image/png");
  expect(invoke).toHaveBeenLastCalledWith("save_clipboard_image", {
    bytes: [137, 80, 78, 71],
    mimeType: "image/png",
  });
});

it("routes setConversationWorkspace and createConversation with camelCase workspaceRoot", async () => {
  await barrel.setConversationWorkspace(7, "D:\\projects\\nx");
  expect(invoke).toHaveBeenLastCalledWith("set_conversation_workspace", {
    conversationId: 7,
    workspaceRoot: "D:\\projects\\nx",
  });

  await barrel.setConversationWorkspace(7, null);
  expect(invoke).toHaveBeenLastCalledWith("set_conversation_workspace", {
    conversationId: 7,
    workspaceRoot: null,
  });

  await barrel.createConversation("Scoped chat", "D:\\projects\\nx");
  expect(invoke).toHaveBeenLastCalledWith("create_conversation", {
    title: "Scoped chat",
    workspaceRoot: "D:\\projects\\nx",
  });

  await barrel.createConversation("Default chat");
  expect(invoke).toHaveBeenLastCalledWith("create_conversation", {
    title: "Default chat",
  });
});

it("lists workspace files through IPC with camelCase identity arguments", async () => {
  await barrel.listWorkspaceFileTree("/workspace/source");
  expect(invoke).toHaveBeenCalledWith("list_workspace_file_tree", {
    workspaceRoot: "/workspace/source",
  });
});

it("requests local setup readiness without sending credential material", async () => {
  await barrel.listReadyLocalProviders();
  expect(invoke).toHaveBeenCalledWith("list_ready_local_providers");
});

it("keeps legacy prompt previews unchanged and scopes inspector previews by identity", async () => {
  const selector = { kind: "file", path: "sample.txt" } as const;
  await barrel.previewPromptContext(1, selector);
  expect(invoke).toHaveBeenLastCalledWith("preview_prompt_context", {
    conversationId: 1,
    selector,
  });
  await barrel.previewPromptContext(1, selector, "/workspace/source");
  expect(invoke).toHaveBeenLastCalledWith("preview_prompt_context", {
    conversationId: 1,
    selector,
    workspaceRoot: "/workspace/source",
  });
});

it("routes personal custom provider IPC wrappers with camelCase arguments", async () => {
  await barrel.listPersonalProviders();
  expect(invoke).toHaveBeenLastCalledWith("list_personal_providers");

  const provider: barrel.PersonalProviderInput = {
    id: "personal-lab",
    name: "Lab gateway",
    protocol: "openai-chat",
    endpoint_mode: "base_url",
    base_url: "https://gateway.example.com/v1",
    models: [{ id: "example-chat", name: "Lab chat" }],
    supports_tools: true,
    organization: null,
  };
  await barrel.upsertPersonalProvider(provider, "rev-1");
  expect(invoke).toHaveBeenLastCalledWith("upsert_personal_provider", {
    provider,
    expectedRevision: "rev-1",
  });

  await barrel.deletePersonalProvider("personal-lab");
  expect(invoke).toHaveBeenLastCalledWith("delete_personal_provider", {
    providerId: "personal-lab",
    expectedRevision: null,
  });

  await barrel.reloadPersonalProviders();
  expect(invoke).toHaveBeenLastCalledWith("reload_personal_providers");

  await barrel.importPersonalProvidersJson('{"version":1,"providers":[]}', "rev-2");
  expect(invoke).toHaveBeenLastCalledWith("import_personal_providers_json", {
    rawJson: '{"version":1,"providers":[]}',
    expectedRevision: "rev-2",
  });

  await barrel.previewPersonalProviderEndpoint(
    "https://gateway.example.com/v1",
    "base_url"
  );
  expect(invoke).toHaveBeenLastCalledWith("preview_personal_provider_endpoint", {
    baseUrl: "https://gateway.example.com/v1",
    endpointMode: "base_url",
  });
});
