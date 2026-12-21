//! Stage 16 Checkpoint A / PR 02 (#79): immediate persisted user turn
//! visibility on accepted agent start, causal ordering with equal-second
//! timestamps and duplicate text, refresh-failure isolation, failed-start
//! reconciliation, Stop + reopen, scroll preservation, and clarification/queue
//! paths.
//!
//! Uses real `ConversationView`, `useConversation`, `useAgentRun`,
//! `useAttachments`, and `useWorkQueue` wired to a synthetic Tauri `invoke` +
//! `listen` harness with deferred run completion.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";

import type {
  AgentRun,
  AgentRunEventPayload,
  Attachment,
  Message,
  WorkQueueItem,
} from "../lib/tauri";
import type { AutonomyStore } from "../lib/useAutonomy";
import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import type { WorkspaceStore } from "../lib/useWorkspace";
import ConversationView, { mergeThreadItems } from "./ConversationView";

type EventHandler = (event: { payload: unknown }) => void;

const { mockInvoke, mockListen, listenersByEvent, emitEvent } = vi.hoisted(
  () => {
    const listenersByEvent = new Map<string, EventHandler[]>();
    const mockInvoke = vi.fn();
    const mockListen = vi.fn(
      async (
        eventName: string,
        handler: EventHandler
      ): Promise<() => void> => {
        const list = listenersByEvent.get(eventName) ?? [];
        list.push(handler);
        listenersByEvent.set(eventName, list);
        return () => {
          const current = listenersByEvent.get(eventName);
          if (!current) return;
          const idx = current.indexOf(handler);
          if (idx >= 0) current.splice(idx, 1);
        };
      }
    );
    const emitEvent = (eventName: string, payload: unknown): void => {
      const list = listenersByEvent.get(eventName) ?? [];
      for (const handler of [...list]) {
        handler({ payload });
      }
    };
    return { mockInvoke, mockListen, listenersByEvent, emitEvent };
  }
);

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));

interface SyntheticBackend {
  messages: Message[];
  runs: AgentRun[];
  attachments: Attachment[];
  queue: WorkQueueItem[];
  nextMessageId: number;
  nextRunId: number;
  nextQueueId: number;
  nextEventId: number;
  nowTs: number;
  failNextHistoryReads: number;
  failStartAfterPersist: boolean;
  failClarifyAfterPersist: boolean;
  emitDurableOnStart: boolean;
  eventLog: string[];
}

function createBackend(nowTs = 1_700_000_000): SyntheticBackend {
  return {
    messages: [],
    runs: [],
    attachments: [],
    queue: [],
    nextMessageId: 1,
    nextRunId: 100,
    nextQueueId: 1,
    nextEventId: 1,
    nowTs,
    failNextHistoryReads: 0,
    failStartAfterPersist: false,
    failClarifyAfterPersist: false,
    emitDurableOnStart: true,
    eventLog: [],
  };
}

function wireBackend(db: SyntheticBackend): void {
  mockInvoke.mockImplementation(
    async (cmd: string, args: Record<string, unknown> = {}) => {
      switch (cmd) {
        case "conversation_history": {
          const convId = Number(args.conversationId);
          db.eventLog.push(`conversation_history:${convId}`);
          if (db.failNextHistoryReads > 0) {
            db.failNextHistoryReads -= 1;
            throw { kind: "database", message: "transient history read failure" };
          }
          return db.messages
            .filter((m) => m.conversation_id === convId)
            .sort((a, b) => a.created_at - b.created_at || a.id - b.id)
            .map((m) => ({
              ...m,
              attachments: m.attachments ? [...m.attachments] : undefined,
            }));
        }
        case "list_attachments": {
          const convId = Number(args.conversationId);
          return db.attachments.filter(
            (a) => a.conversation_id === convId && a.message_id === null
          );
        }
        case "list_agent_runs": {
          const convId = Number(args.conversationId);
          return db.runs
            .filter((r) => r.conversation_id === convId)
            .sort((a, b) => b.started_at - a.started_at || b.id - a.id)
            .map((r) => ({ ...r }));
        }
        case "list_conversation_run_events": {
          return {
            events: [],
            next_cursor: Number(args.afterEventId ?? 0),
            high_water_event_id: db.nextEventId,
            has_more: false,
          };
        }
        case "inspect_run_live": {
          const convId = Number(args.conversationId);
          const active = db.runs.find(
            (r) => r.conversation_id === convId && r.status === "running"
          );
          if (!active) return null;
          return {
            run_id: active.id,
            conversation_id: convId,
            status: active.status,
            parked_reason: null,
            pending_approval: null,
            pending_question: null,
            subagents: [],
          };
        }
        case "list_agent_steps":
        case "list_run_plans":
        case "list_run_questions":
        case "list_prompt_skills":
        case "list_workspace_files":
          return [];
        case "list_work_queue": {
          const convId = Number(args.conversationId);
          return db.queue
            .filter((item) => item.conversation_id === convId)
            .map((item) => ({ ...item }));
        }
        case "enqueue_work_item": {
          const convId = Number(args.conversationId);
          const item: WorkQueueItem = {
            id: db.nextQueueId++,
            conversation_id: convId,
            position: db.queue.length + 1,
            status: "queued",
            content: String(args.content),
            provider: String(args.provider),
            model: String(args.model),
            effort: (args.effort as string | null) ?? null,
            created_at: db.nowTs,
            updated_at: db.nowTs,
          };
          db.queue.push(item);
          emitEvent("work-queue-updated", { conversation_id: convId });
          return item;
        }
        case "run_next_work_item": {
          const convId = Number(args.conversationId);
          const next = db.queue.shift();
          if (!next) return null;
          const userMsg: Message = {
            id: db.nextMessageId++,
            conversation_id: convId,
            role: "user",
            content: next.content,
            provider_id: null,
            model_name: null,
            created_at: db.nowTs,
          };
          db.messages.push(userMsg);
          const runId = db.nextRunId++;
          db.runs.push({
            id: runId,
            conversation_id: convId,
            model: next.model,
            mode: "semi_autonomous",
            status: "running",
            interrupted: false,
            started_at: db.nowTs,
            finished_at: null,
            total_steps: 0,
            final_content: null,
            error: null,
            spent_micro_usd: null,
            limit_micro_usd: null,
          });
          emitEvent("work-queue-updated", { conversation_id: convId });
          if (db.emitDurableOnStart) {
            emitEvent("agent-run-event", {
              type: "durable",
              run_id: runId,
              conversation_id: convId,
              event_id: db.nextEventId++,
            } satisfies AgentRunEventPayload);
          }
          return { run_id: runId };
        }
        case "start_agent_run": {
          const convId = Number(args.conversationId);
          const content = String(args.content);
          const model = String(args.model);
          const attachmentIds = (args.attachmentIds as number[] | undefined) ?? [];
          db.eventLog.push(`start_agent_run:${content}`);

          // Mirrors service.rs:1042-1060: user message + linked attachments
          // persist synchronously before run row creation / spawn.
          const msgId = db.nextMessageId++;
          const linked: Attachment[] = [];
          for (const att of db.attachments) {
            if (
              att.conversation_id === convId &&
              att.message_id === null &&
              attachmentIds.includes(att.id)
            ) {
              att.message_id = msgId;
              linked.push({ ...att });
            }
          }
          db.messages.push({
            id: msgId,
            conversation_id: convId,
            role: "user",
            content,
            provider_id: null,
            model_name: null,
            created_at: db.nowTs,
            attachments: linked.length > 0 ? linked : undefined,
          });

          if (db.failStartAfterPersist) {
            db.failStartAfterPersist = false;
            throw {
              kind: "request",
              message: "Agent worker thread could not start",
            };
          }

          const runId = db.nextRunId++;
          db.runs.push({
            id: runId,
            conversation_id: convId,
            model,
            mode: "semi_autonomous",
            status: "running",
            interrupted: false,
            started_at: db.nowTs,
            finished_at: null,
            total_steps: 0,
            final_content: null,
            error: null,
            spent_micro_usd: null,
            limit_micro_usd: null,
          });
          if (db.emitDurableOnStart) {
            db.eventLog.push(`emit_durable:${runId}`);
            emitEvent("agent-run-event", {
              type: "durable",
              run_id: runId,
              conversation_id: convId,
              event_id: db.nextEventId++,
            } satisfies AgentRunEventPayload);
          }
          return { run_id: runId };
        }
        case "clarify_agent_run": {
          const runId = Number(args.runId);
          const content = String(args.content);
          const run = db.runs.find((r) => r.id === runId);
          if (!run || run.conversation_id === null) {
            throw { kind: "not_found", message: `no active agent run with id ${runId}` };
          }
          if (db.failClarifyAfterPersist) {
            db.messages.push({
              id: db.nextMessageId++,
              conversation_id: run.conversation_id,
              role: "user",
              content,
              provider_id: null,
              model_name: null,
              created_at: db.nowTs,
            });
            db.failClarifyAfterPersist = false;
            throw { kind: "database", message: "clarification write warning" };
          }
          db.messages.push({
            id: db.nextMessageId++,
            conversation_id: run.conversation_id,
            role: "user",
            content,
            provider_id: null,
            model_name: null,
            created_at: db.nowTs,
          });
          return undefined;
        }
        case "cancel_agent_run": {
          const runId = Number(args.runId);
          const run = db.runs.find((r) => r.id === runId);
          if (run && run.conversation_id !== null) {
            run.status = "cancelled";
            run.finished_at = db.nowTs;
            emitEvent("agent-run-event", {
              type: "finished",
              run_id: run.id,
              event: {
                conversation_id: run.conversation_id,
                status: "cancelled",
                final_content: null,
                error: null,
              },
            } satisfies AgentRunEventPayload);
          }
          return undefined;
        }
        case "conversation_context_stats": {
          const convId = Number(args.conversationId);
          return {
            conversation_id: convId,
            title: "Test",
            provider: "gemini",
            provider_display: "Gemini",
            model: "gemini-3.6-flash",
            context_limit: 128_000,
            total_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            has_token_data: false,
            total_cost_micro_usd: 0,
            usage_percent: 0,
            message_count: db.messages.filter((m) => m.conversation_id === convId)
              .length,
            user_message_count: db.messages.filter(
              (m) => m.conversation_id === convId && m.role === "user"
            ).length,
            assistant_message_count: db.messages.filter(
              (m) => m.conversation_id === convId && m.role === "assistant"
            ).length,
            tool_call_count: 0,
            other_step_count: 0,
            created_at: db.nowTs,
            updated_at: db.nowTs,
          };
        }
        default:
          return undefined;
      }
    }
  );
}

function emitStep(
  conversationId: number,
  runId: number,
  seq: number,
  toolName = "web_search"
): void {
  emitEvent("agent-run-event", {
    type: "step",
    run_id: runId,
    conversation_id: conversationId,
    event: {
      step_id: runId * 10 + seq,
      seq,
      kind: "tool_call",
      tool_name: toolName,
      arguments: JSON.stringify({ query: "nexora" }),
      observation: "ok",
      observation_len: 2,
      observation_truncated: false,
      status: "succeeded",
      duration_ms: 42,
    },
  } satisfies AgentRunEventPayload);
}

function finishRun(
  db: SyntheticBackend,
  runId: number,
  finalContent: string
): void {
  const run = db.runs.find((r) => r.id === runId);
  if (!run || run.conversation_id === null) {
    throw new Error(`missing run ${runId}`);
  }
  run.status = "completed";
  run.finished_at = db.nowTs;
  run.final_content = finalContent;
  db.messages.push({
    id: db.nextMessageId++,
    conversation_id: run.conversation_id,
    role: "assistant",
    content: finalContent,
    provider_id: 1,
    model_name: run.model,
    created_at: db.nowTs,
  });
  emitEvent("agent-run-event", {
    type: "finished",
    run_id: run.id,
    event: {
      conversation_id: run.conversation_id,
      status: "completed",
      final_content: finalContent,
      error: null,
    },
  } satisfies AgentRunEventPayload);
}

function autonomyStub(): AutonomyStore {
  return {
    access: {
      profile: "standard",
      loading: false,
      saving: false,
      error: null,
      reload: vi.fn(async () => {}),
      setProfile: vi.fn(async () => null),
    },
  };
}

function workspaceStub(): WorkspaceStore {
  return {
    root: null,
    configured: false,
    recent: [],
    roots: [],
    loading: false,
    saving: false,
    error: null,
    reload: vi.fn(async () => {}),
    pickFolder: vi.fn(async () => null),
    selectRecent: vi.fn(async () => null),
    addRootFolder: vi.fn(async () => null),
    addRoot: vi.fn(async () => null),
    removeRoot: vi.fn(async () => null),
  };
}

function StatefulPane({
  conversationId = 1,
  initialDraft = "",
  onMessageSent,
}: {
  conversationId?: number;
  initialDraft?: string;
  onMessageSent?: () => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <LocaleProvider>
      <ConversationView
        conversationId={conversationId}
        selectedProvider="gemini"
        selectedModel="gemini-3.6-flash"
        models={["gemini-3.6-flash"]}
        onSelectModel={() => {}}
        modelError={null}
        autonomy={autonomyStub()}
        onOpenSettings={() => {}}
        onMessageSent={onMessageSent}
        draft={draft}
        setDraft={setDraft}
        workspace={workspaceStub()}
      />
    </LocaleProvider>
  );
}

/** Describe the visible thread items in DOM order: `user:<text>`,
 * `assistant:<text>`, or `run:<aria-label>`. */
function renderedThreadOrder(container: HTMLElement): string[] {
  const thread = container.querySelector(".nex-thread");
  if (!thread) return [];
  const nodes = thread.querySelectorAll<HTMLElement>(
    "article.nex-message[data-message-id], section.nex-agent-run"
  );
  return Array.from(nodes).map((node) => {
    if (node.tagName === "SECTION") {
      return `run:${node.getAttribute("aria-label") ?? ""}`;
    }
    const role = node.dataset.role ?? "unknown";
    const body = node.querySelector(".nex-message-body")?.textContent?.trim() ?? "";
    return `${role}:${body}`;
  });
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockListen.mockClear();
  listenersByEvent.clear();
  window.localStorage.setItem(LOCALE_KEY, "en");
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(LOCALE_KEY);
  vi.restoreAllMocks();
});

describe("PR 02 (#79): immediate persisted user turn visibility on accepted agent start", () => {
  it("shows exactly one user turn with attachments above running steps BEFORE finished arrives", async () => {
    const db = createBackend(1_700_000_000);
    db.emitDurableOnStart = false;
    db.attachments.push({
      id: 7,
      conversation_id: 1,
      message_id: null,
      file_name: "spec.md",
      file_path: "backend-only",
      file_size_bytes: 64,
      mime_type: "text/markdown",
    });
    wireBackend(db);
    const onMessageSent = vi.fn();

    const { container } = render(
      <StatefulPane
        initialDraft="Inspect the spec file"
        onMessageSent={onMessageSent}
      />
    );

    await waitFor(() =>
      expect(screen.getByText("spec.md")).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // Before `finished` ever arrives: draft cleared, exactly one persisted user
    // bubble with its attachment appears ABOVE the running agent section.
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:spec.mdInspect the spec file",
        "run:Agent run 100",
      ]);
    });
    expect(screen.getByLabelText("Message")).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onMessageSent).toHaveBeenCalledTimes(1);

    // Agent emits a live step while still running: user turn stays once above it.
    act(() => {
      emitStep(1, 100, 1, "web_search");
    });
    expect(renderedThreadOrder(container)).toEqual([
      "user:spec.mdInspect the spec file",
      "run:Agent run 100",
    ]);

    // Now finish the deferred run: final assistant message appears below the run,
    // still with exactly one user turn.
    act(() => {
      finishRun(db, 100, "Spec reviewed.");
    });
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:spec.mdInspect the spec file",
        "run:Agent run 100",
        "assistant:Spec reviewed.",
      ]);
    });
  });

  it("keeps repeated identical text and equal-second timestamps in exact causal order with zero duplicates", async () => {
    const db = createBackend(1_700_000_500);
    db.messages.push(
      {
        id: 1,
        conversation_id: 1,
        role: "user",
        content: "Check status",
        provider_id: null,
        model_name: null,
        created_at: 1_700_000_500,
      },
      {
        id: 2,
        conversation_id: 1,
        role: "assistant",
        content: "All green",
        provider_id: 1,
        model_name: "gemini-3.6-flash",
        created_at: 1_700_000_500,
      }
    );
    db.runs.push({
      id: 100,
      conversation_id: 1,
      model: "gemini-3.6-flash",
      mode: "semi_autonomous",
      status: "completed",
      interrupted: false,
      started_at: 1_700_000_500,
      finished_at: 1_700_000_500,
      total_steps: 1,
      final_content: "All green",
      error: null,
      spent_micro_usd: null,
      limit_micro_usd: null,
    });
    db.nextMessageId = 3;
    db.nextRunId = 101;
    wireBackend(db);

    const { container } = render(
      <StatefulPane initialDraft="Check status" />
    );

    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Check status",
        "run:Agent run 100",
        "assistant:All green",
      ]);
    });

    // Submit identical text within the exact same Unix second.
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Check status",
        "run:Agent run 100",
        "assistant:All green",
        "user:Check status",
        "run:Agent run 101",
      ]);
    });
    expect(container.querySelectorAll("article.nex-message-user")).toHaveLength(
      2
    );

    // Finish second run in the same second: zero duplicates, exact order.
    act(() => {
      finishRun(db, 101, "Still green");
    });
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Check status",
        "run:Agent run 100",
        "assistant:All green",
        "user:Check status",
        "run:Agent run 101",
        "assistant:Still green",
      ]);
    });
  });

  it("does not turn an accepted send into an apparent error when the silent refresh fails", async () => {
    const db = createBackend(1_700_000_000);
    db.emitDurableOnStart = false;
    db.messages.push({
      id: 1,
      conversation_id: 1,
      role: "user",
      content: "Earlier message",
      provider_id: null,
      model_name: null,
      created_at: 1_699_999_900,
    });
    db.nextMessageId = 2;
    wireBackend(db);

    const { container } = render(
      <StatefulPane initialDraft="New accepted prompt" />
    );

    await waitFor(() =>
      expect(renderedThreadOrder(container)).toEqual(["user:Earlier message"])
    );

    // Cause the post-acceptance silent history read to fail transiently.
    db.failNextHistoryReads = 1;
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // Draft cleared, run started, NO error alert, earlier message preserved.
    await waitFor(() => {
      expect(screen.getByLabelText("Message")).toHaveValue("");
      expect(renderedThreadOrder(container)).toEqual([
        "user:Earlier message",
        "run:Agent run 100",
      ]);
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // When finished later triggers a refresh, persisted history reconciles cleanly.
    act(() => {
      finishRun(db, 100, "Done after transient failure");
    });
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Earlier message",
        "user:New accepted prompt",
        "run:Agent run 100",
        "assistant:Done after transient failure",
      ]);
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reconciles an already-persisted user turn and preserves unsent input on failed start", async () => {
    const db = createBackend(1_700_000_000);
    db.failStartAfterPersist = true;
    wireBackend(db);

    const { container } = render(
      <StatefulPane initialDraft="Prompt whose spawn fails" />
    );

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled()
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Agent worker thread could not start"
      );
      expect(renderedThreadOrder(container)).toEqual([
        "user:Prompt whose spawn fails",
      ]);
    });
    // Unsent composer draft is preserved so the user can edit or retry.
    expect(screen.getByLabelText("Message")).toHaveValue(
      "Prompt whose spawn fails"
    );
  });

  it("shows exact persisted history with no duplicates after Stop and reopen", async () => {
    const db = createBackend(1_700_000_000);
    wireBackend(db);

    const firstRender = render(
      <StatefulPane initialDraft="Long running task" />
    );

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled()
    );
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(renderedThreadOrder(firstRender.container)).toEqual([
        "user:Long running task",
        "run:Agent run 100",
      ]);
    });

    // Click Stop while running.
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    await waitFor(() => {
      expect(db.runs[0]?.status).toBe("cancelled");
    });
    expect(renderedThreadOrder(firstRender.container)).toEqual([
      "user:Long running task",
      "run:Agent run 100",
    ]);

    // Reopen the conversation (unmount & mount fresh pane).
    firstRender.unmount();
    const reopened = render(<StatefulPane initialDraft="" />);
    await waitFor(() => {
      expect(renderedThreadOrder(reopened.container)).toEqual([
        "user:Long running task",
        "run:Agent run 100",
      ]);
    });
    expect(
      reopened.container.querySelectorAll("article.nex-message-user")
    ).toHaveLength(1);
  });

  it("preserves scroll position when the user is reading earlier messages", async () => {
    const db = createBackend(1_700_000_000);
    db.messages.push(
      {
        id: 1,
        conversation_id: 1,
        role: "user",
        content: "Older question",
        provider_id: null,
        model_name: null,
        created_at: 1_699_999_800,
      },
      {
        id: 2,
        conversation_id: 1,
        role: "assistant",
        content: "Older answer",
        provider_id: 1,
        model_name: "gemini-3.6-flash",
        created_at: 1_699_999_810,
      }
    );
    db.nextMessageId = 3;
    wireBackend(db);

    const { container } = render(
      <StatefulPane initialDraft="Follow-up while reading history" />
    );

    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Older question",
        "assistant:Older answer",
      ]);
    });

    const thread = container.querySelector(".nex-thread") as HTMLDivElement;
    Object.defineProperty(thread, "scrollHeight", {
      value: 1400,
      configurable: true,
    });
    Object.defineProperty(thread, "clientHeight", {
      value: 400,
      configurable: true,
    });
    thread.scrollTop = 120;
    fireEvent.scroll(thread);

    expect(
      screen.getByRole("button", { name: "Scroll to bottom" })
    ).toBeInTheDocument();

    // Submit while scrolled up reading earlier history.
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Older question",
        "assistant:Older answer",
        "user:Follow-up while reading history",
        "run:Agent run 100",
      ]);
    });

    // Neither accepted start nor silent refresh nor streaming steps hijack scroll.
    expect(thread.scrollTop).toBe(120);
    expect(
      screen.getByRole("button", { name: "Scroll to bottom" })
    ).toBeInTheDocument();

    act(() => {
      emitStep(1, 100, 1, "read_file");
    });
    expect(thread.scrollTop).toBe(120);
  });

  it("refreshes persisted user turn immediately on clarification and isolates enqueue vs queued-run start", async () => {
    const db = createBackend(1_700_000_000);
    db.messages.push({
      id: 1,
      conversation_id: 1,
      role: "user",
      content: "Initial prompt",
      provider_id: null,
      model_name: null,
      created_at: 1_700_000_000,
    });
    db.runs.push({
      id: 100,
      conversation_id: 1,
      model: "gemini-3.6-flash",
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
    });
    db.nextMessageId = 2;
    db.nextRunId = 101;
    wireBackend(db);

    const { container } = render(
      <StatefulPane initialDraft="Please also check edge cases" />
    );

    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Initial prompt",
        "run:Agent run 100",
      ]);
    });

    // 1. Clarification: persists user turn and surfaces it immediately before finished.
    db.nowTs = 1_700_000_005;
    fireEvent.click(
      screen.getByRole("button", { name: "Send clarification" })
    );
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Initial prompt",
        "run:Agent run 100",
        "user:Please also check edge cases",
      ]);
    });
    expect(screen.getByLabelText("Message")).toHaveValue("");

    // 2. Enqueueing a follow-up item adds it to the queue strip, NOT as a message bubble yet.
    const input = screen.getByLabelText("Message");
    fireEvent.input(input, { target: { textContent: "Queued second task" } });
    // Queue item directly via backend enqueue + work-queue-updated to verify
    // queue strip rendering without duplicating a persisted message.
    await act(async () => {
      await mockInvoke("enqueue_work_item", {
        conversationId: 1,
        content: "Queued second task",
        provider: "gemini",
        model: "gemini-3.6-flash",
        effort: null,
      });
    });
    await waitFor(() =>
      expect(screen.getByText("Queued second task")).toBeInTheDocument()
    );
    expect(renderedThreadOrder(container)).toEqual([
      "user:Initial prompt",
      "run:Agent run 100",
      "user:Please also check edge cases",
    ]);

    // 3. Stop active run so queue is paused, then trigger "Run next":
    // persisted queued user turn appears immediately above the new run.
    db.nowTs = 1_700_000_010;
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    await waitFor(() => {
      expect(db.runs[0]?.status).toBe("cancelled");
    });

    const runNextBtn = await screen.findByRole("button", { name: "Run next" });
    fireEvent.click(runNextBtn);
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Initial prompt",
        "run:Agent run 100",
        "user:Please also check edge cases",
        "user:Queued second task",
        "run:Agent run 101",
      ]);
    });
  });

  it("reconciles failed clarification without losing draft and surfaces auto-advanced queued turns on durable start", async () => {
    const db = createBackend(1_700_000_000);
    db.messages.push({
      id: 1,
      conversation_id: 1,
      role: "user",
      content: "Run one",
      provider_id: null,
      model_name: null,
      created_at: 1_700_000_000,
    });
    db.runs.push({
      id: 100,
      conversation_id: 1,
      model: "gemini-3.6-flash",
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
    });
    db.nextMessageId = 2;
    db.nextRunId = 101;
    db.failClarifyAfterPersist = true;
    wireBackend(db);

    const { container } = render(
      <StatefulPane initialDraft="Clarify failing write" />
    );

    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Run one",
        "run:Agent run 100",
      ]);
    });

    db.nowTs = 1_700_000_002;
    fireEvent.click(
      screen.getByRole("button", { name: "Send clarification" })
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "clarification write warning"
      );
      expect(renderedThreadOrder(container)).toEqual([
        "user:Run one",
        "run:Agent run 100",
        "user:Clarify failing write",
      ]);
    });
    expect(screen.getByLabelText("Message")).toHaveValue(
      "Clarify failing write"
    );

    // Backend auto-advances a queued item after Run 100 completes: persists
    // user turn + creates Run 101 + emits durable start frame before finished.
    db.nowTs = 1_700_000_005;
    act(() => {
      finishRun(db, 100, "Run one done");
    });
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toEqual([
        "user:Run one",
        "run:Agent run 100",
        "user:Clarify failing write",
        "assistant:Run one done",
      ]);
    });

    db.nowTs = 1_700_000_006;
    act(() => {
      db.messages.push({
        id: db.nextMessageId++,
        conversation_id: 1,
        role: "user",
        content: "Auto-advanced queued prompt",
        provider_id: null,
        model_name: null,
        created_at: db.nowTs,
      });
      db.runs.push({
        id: 101,
        conversation_id: 1,
        model: "gemini-3.6-flash",
        mode: "semi_autonomous",
        status: "running",
        interrupted: false,
        started_at: db.nowTs,
        finished_at: null,
        total_steps: 0,
        final_content: null,
        error: null,
        spent_micro_usd: null,
        limit_micro_usd: null,
      });
      emitEvent("agent-run-event", {
        type: "durable",
        run_id: 101,
        conversation_id: 1,
        event_id: db.nextEventId++,
      } satisfies AgentRunEventPayload);
    });
    await waitFor(() => {
      expect(renderedThreadOrder(container)).toContain(
        "user:Auto-advanced queued prompt"
      );
    });
  });

  it("mergeThreadItems handles equal-second edge cases (prior assistant, userless run, plain chat + agent)", () => {
    const mkMsg = (
      id: number,
      role: "user" | "assistant",
      content: string,
      created_at: number
    ): Message => ({
      id,
      conversation_id: 1,
      role,
      content,
      provider_id: null,
      model_name: null,
      created_at,
    });
    const mkRun = (
      run_id: number,
      started_at: number,
      overrides: Partial<import("../lib/useAgentRun").AgentRunView> = {}
    ): import("../lib/useAgentRun").AgentRunView => ({
      run_id,
      conversation_id: 1,
      status: "running",
      model: "gemini-3.6-flash",
      started_at,
      finished_at: null,
      error: null,
      steps: [],
      steps_loaded: true,
      total_steps: 0,
      pending_approval: null,
      pending_question: null,
      ...overrides,
    });

    // Plain chat turn + agent turn in the same second: run attaches to second user.
    const mixed = mergeThreadItems(
      [
        mkMsg(1, "user", "chat hi", 1000),
        mkMsg(2, "assistant", "chat reply", 1000),
        mkMsg(3, "user", "agent task", 1000),
      ],
      [mkRun(10, 1000)]
    );
    expect(
      mixed.map((item) =>
        item.kind === "message" ? `m:${item.message.id}` : `r:${item.run.run_id}`
      )
    ).toEqual(["m:1", "m:2", "m:3", "r:10"]);

    // Leading assistant from prior run at t=999 finishing at t=1000 before next turn at t=1000.
    const rollover = mergeThreadItems(
      [
        mkMsg(1, "user", "turn 1", 999),
        mkMsg(2, "assistant", "answer 1", 1000),
        mkMsg(3, "user", "turn 2", 1000),
      ],
      // Input intentionally newest-first as returned by listAgentRuns.
      [
        mkRun(11, 1000),
        mkRun(10, 999, { status: "completed", final_content: "answer 1" }),
      ]
    );
    expect(
      rollover.map((item) =>
        item.kind === "message" ? `m:${item.message.id}` : `r:${item.run.run_id}`
      )
    ).toEqual(["m:1", "r:10", "m:2", "m:3", "r:11"]);

    // Userless continuation run completing in the same second as its assistant message.
    const userless = mergeThreadItems(
      [mkMsg(5, "assistant", "continued result", 1000)],
      [mkRun(20, 1000, { status: "completed", final_content: "continued result" })]
    );
    expect(
      userless.map((item) =>
        item.kind === "message" ? `m:${item.message.id}` : `r:${item.run.run_id}`
      )
    ).toEqual(["r:20", "m:5"]);

    // Rollover across t-1 -> t with identical final_content: A1@1000 must stay
    // with R1@999 and must not steal R2@1000 from U2@1000 -> A2@1000.
    const rolloverDuplicateText = mergeThreadItems(
      [
        mkMsg(1, "user", "Check status", 999),
        mkMsg(2, "assistant", "All green", 1000),
        mkMsg(3, "user", "Check status", 1000),
        mkMsg(4, "assistant", "All green", 1000),
      ],
      [
        mkRun(11, 1000, { status: "completed", final_content: "All green" }),
        mkRun(10, 999, { status: "completed", final_content: "All green" }),
      ]
    );
    expect(
      rolloverDuplicateText.map((item) =>
        item.kind === "message" ? `m:${item.message.id}` : `r:${item.run.run_id}`
      )
    ).toEqual(["m:1", "r:10", "m:2", "m:3", "r:11", "m:4"]);

    // Rollover + userless continuation + next turn, all with identical reply text:
    // A1 stays with prior R1, R2 attaches to A2, and R3 attaches to U3 -> A3.
    const rolloverPlusUserlessDuplicateText = mergeThreadItems(
      [
        mkMsg(1, "user", "Check status", 999),
        mkMsg(2, "assistant", "All green", 1000),
        mkMsg(3, "assistant", "All green", 1000),
        mkMsg(4, "user", "Check status", 1000),
        mkMsg(5, "assistant", "All green", 1000),
      ],
      [
        mkRun(12, 1000, { status: "completed", final_content: "All green" }),
        mkRun(11, 1000, { status: "completed", final_content: "All green" }),
        mkRun(10, 999, { status: "completed", final_content: "All green" }),
      ]
    );
    expect(
      rolloverPlusUserlessDuplicateText.map((item) =>
        item.kind === "message" ? `m:${item.message.id}` : `r:${item.run.run_id}`
      )
    ).toEqual(["m:1", "r:10", "m:2", "r:11", "m:3", "m:4", "r:12", "m:5"]);
  });
});
