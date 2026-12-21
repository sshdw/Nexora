//! Hook tests for `useConversation` (issue #267).
//!
//! Mocks mirror the real wrapper shapes in `src/lib/tauri.ts` exactly:
//! `conversation_history` takes camelCase args (`conversationId`), and
//! `listen` delivers Tauri `Event<T>` objects whose payload is read from
//! `.payload`. A run's terminal `finished` frame must re-read the active
//! conversation's persisted history without a conversation switch.

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentRunEventPayload, Message } from "./tauri";
import { useConversation } from "./useConversation";

type TauriEvent = { payload: AgentRunEventPayload };

const { mockInvoke, mockListen, listeners, emitAgentEvent } = vi.hoisted(() => {
  const listeners: Array<(event: TauriEvent) => void> = [];
  const mockInvoke = vi.fn();
  const mockListen = vi.fn(
    async (
      _eventName: string,
      handler: (event: TauriEvent) => void
    ): Promise<() => void> => {
      listeners.push(handler);
      return () => {
        const i = listeners.indexOf(handler);
        if (i >= 0) listeners.splice(i, 1);
      };
    }
  );
  const emitAgentEvent = (payload: AgentRunEventPayload): void => {
    for (const handler of [...listeners]) handler({ payload });
  };
  return { mockInvoke, mockListen, listeners, emitAgentEvent };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));

function messageRow(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    conversation_id: 1,
    role: "user",
    content: "hello",
    provider_id: null,
    model_name: null,
    created_at: 1000,
    ...overrides,
  };
}

/** Serve one history fixture per `conversation_history` call, repeating the
 * last one for any extra call. */
function routeHistory(histories: Message[][]): void {
  let call = 0;
  mockInvoke.mockImplementation((cmd: string) => {
    if (cmd === "conversation_history") {
      const fixture = histories[Math.min(call, histories.length - 1)];
      call += 1;
      return Promise.resolve(fixture);
    }
    return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
  });
}

function historyCalls(): number {
  return mockInvoke.mock.calls.filter((c) => c[0] === "conversation_history")
    .length;
}

function finishedFrame(conversationId: number): AgentRunEventPayload {
  return {
    type: "finished",
    run_id: 7,
    event: {
      conversation_id: conversationId,
      status: "completed",
      final_content: "done",
      error: null,
    },
  };
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockListen.mockClear();
  listeners.length = 0;
});

describe("useConversation", () => {
  it("subscribes to agent-run-event and re-reads history on the active conversation's finished frame", async () => {
    const user = messageRow();
    const assistant = messageRow({
      id: 2,
      role: "assistant",
      content: "final answer",
      created_at: 1001,
    });
    // The backend persists the final assistant message before the terminal
    // frame, so the second read carries it.
    routeHistory([[user], [user, assistant]]);

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(historyCalls()).toBe(1);

    act(() => {
      emitAgentEvent(finishedFrame(1));
    });

    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(result.current.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(result.current.messages[1].content).toBe("final answer");
    expect(historyCalls()).toBe(2);
    // Channel contract: production subscribes to "agent-run-event".
    expect(mockListen).toHaveBeenCalledWith(
      "agent-run-event",
      expect.any(Function)
    );
  });

  it("replaces the live list with persisted history instead of appending", async () => {
    const user = messageRow();
    const assistant = messageRow({
      id: 2,
      role: "assistant",
      content: "final answer",
      created_at: 1001,
    });
    // The prior read already holds the user message; the reload returns the
    // same user row plus the assistant row. Appending would yield 3 rows.
    routeHistory([[user], [user, assistant]]);

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    act(() => {
      emitAgentEvent(finishedFrame(1));
    });

    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(result.current.messages).toEqual([user, assistant]);
  });

  it("refreshes in place on the terminal frame: no loading flash, messages stay rendered", async () => {
    const user = messageRow();
    const assistant = messageRow({
      id: 2,
      role: "assistant",
      content: "final answer",
      created_at: 1001,
    });
    let resolveRefresh: ((value: Message[]) => void) | null = null;
    let call = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd !== "conversation_history") {
        return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
      }
      call += 1;
      if (call === 1) return Promise.resolve([user]);
      // Deterministic deferred refresh — no timers, no sleeps.
      return new Promise<Message[]>((resolve) => {
        resolveRefresh = resolve;
      });
    });

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    await act(async () => {
      emitAgentEvent(finishedFrame(1));
      await Promise.resolve();
    });

    // In flight: the populated thread is untouched and no spinner is shown.
    expect(result.current.loading).toBe(false);
    expect(result.current.messages.map((m) => m.id)).toEqual([1]);

    await act(async () => {
      resolveRefresh?.([user, assistant]);
    });
    expect(result.current.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(result.current.loading).toBe(false);
  });

  it("ignores finished frames for a different conversation", async () => {
    routeHistory([[messageRow()]]);

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    const baseline = historyCalls();

    await act(async () => {
      emitAgentEvent(finishedFrame(2));
      await Promise.resolve();
    });

    expect(historyCalls()).toBe(baseline);
    expect(result.current.messages.map((m) => m.id)).toEqual([1]);
  });

  it("refreshHistory updates in place without loading flash and replaces without duplicates", async () => {
    const first = messageRow({ id: 1, content: "first", created_at: 1000 });
    const second = messageRow({ id: 2, content: "first", created_at: 1000 });
    let resolveSilent: ((value: Message[]) => void) | null = null;
    let call = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd !== "conversation_history") {
        return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
      }
      call += 1;
      if (call === 1) return Promise.resolve([first]);
      return new Promise<Message[]>((resolve) => {
        resolveSilent = resolve;
      });
    });

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.refreshHistory();
      await Promise.resolve();
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.messages.map((m) => m.id)).toEqual([1]);

    await act(async () => {
      resolveSilent?.([first, second]);
      await pending;
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.messages.map((m) => m.id)).toEqual([1, 2]);
  });

  it("discards a slow accepted-start refresh when a faster finished reload resolves first", async () => {
    const user = messageRow({ id: 1, content: "ping", created_at: 1000 });
    const assistant = messageRow({
      id: 2,
      role: "assistant",
      content: "pong",
      created_at: 1000,
    });
    const resolvers: Array<(value: Message[]) => void> = [];
    let call = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd !== "conversation_history") {
        return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
      }
      call += 1;
      if (call === 1) return Promise.resolve([]);
      return new Promise<Message[]>((resolve) => {
        resolvers.push(resolve);
      });
    });

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(historyCalls()).toBe(1));

    // Request #2: accepted-start silent refresh (slow).
    let startRefresh!: Promise<void>;
    await act(async () => {
      startRefresh = result.current.refreshHistory();
      await Promise.resolve();
    });
    expect(resolvers).toHaveLength(1);

    // Request #3: fast finished event triggers newer silent reload.
    await act(async () => {
      emitAgentEvent(finishedFrame(1));
      await Promise.resolve();
    });
    expect(resolvers).toHaveLength(2);

    // Request #3 resolves FIRST with [user, assistant].
    await act(async () => {
      resolvers[1]([user, assistant]);
      await Promise.resolve();
    });
    expect(result.current.messages.map((m) => m.id)).toEqual([1, 2]);

    // Stale Request #2 resolves SECOND with only [user] — must be discarded.
    await act(async () => {
      resolvers[0]([user]);
      await startRefresh;
    });
    expect(result.current.messages.map((m) => m.id)).toEqual([1, 2]);
  });

  it("discards an in-flight silent refresh after switching conversations (including A -> B -> A)", async () => {
    const conv1Old = messageRow({ id: 1, conversation_id: 1, content: "old-1" });
    const conv1Fresh = messageRow({
      id: 2,
      conversation_id: 1,
      content: "fresh-1",
    });
    const conv2Msg = messageRow({
      id: 10,
      conversation_id: 2,
      content: "conv-2",
    });

    let resolveStaleSilent: ((value: Message[]) => void) | null = null;
    let conv1Calls = 0;
    mockInvoke.mockImplementation(
      (cmd: string, args?: { conversationId?: number }) => {
        if (cmd !== "conversation_history") {
          return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
        }
        if (args?.conversationId === 1) {
          conv1Calls += 1;
          if (conv1Calls === 1) return Promise.resolve([conv1Old]);
          if (conv1Calls === 2) {
            return new Promise<Message[]>((resolve) => {
              resolveStaleSilent = resolve;
            });
          }
          return Promise.resolve([conv1Old, conv1Fresh]);
        }
        if (args?.conversationId === 2) {
          return Promise.resolve([conv2Msg]);
        }
        return Promise.resolve([]);
      }
    );

    const { result, rerender } = renderHook(
      ({ id }: { id: number }) => useConversation(id),
      { initialProps: { id: 1 } }
    );
    await waitFor(() =>
      expect(result.current.messages.map((m) => m.id)).toEqual([1])
    );

    let staleRefresh!: Promise<void>;
    await act(async () => {
      staleRefresh = result.current.refreshHistory();
      await Promise.resolve();
    });

    // Switch 1 -> 2.
    rerender({ id: 2 });
    await waitFor(() =>
      expect(result.current.messages.map((m) => m.id)).toEqual([10])
    );

    // Switch back 2 -> 1 before the original silent refresh settles.
    rerender({ id: 1 });
    await waitFor(() =>
      expect(result.current.messages.map((m) => m.id)).toEqual([1, 2])
    );

    // Stale silent refresh from the first visit to conversation 1 lands late.
    await act(async () => {
      resolveStaleSilent?.([conv1Old]);
      await staleRefresh;
    });
    expect(result.current.messages.map((m) => m.id)).toEqual([1, 2]);
  });

  it("keeps messages intact and suppresses error state when refreshHistory fails", async () => {
    const existing = messageRow({ id: 1, content: "existing" });
    let call = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd !== "conversation_history") {
        return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
      }
      call += 1;
      if (call === 1) return Promise.resolve([existing]);
      return Promise.reject({ kind: "database", message: "sqlite busy" });
    });

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    await act(async () => {
      await result.current.refreshHistory();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.messages).toEqual([existing]);
  });

  it("silently refreshes once per unseen active run on durable frame and ignores foreign conversations", async () => {
    const first = messageRow({ id: 1, content: "queued prompt" });
    routeHistory([[], [first]]);

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => expect(historyCalls()).toBe(1));
    expect(result.current.messages).toEqual([]);

    // Foreign conversation durable frame is ignored.
    await act(async () => {
      emitAgentEvent({
        type: "durable",
        run_id: 50,
        conversation_id: 2,
        event_id: 1,
      });
      await Promise.resolve();
    });
    expect(historyCalls()).toBe(1);

    // First durable frame for unseen run 51 in active conversation triggers one silent refresh.
    await act(async () => {
      emitAgentEvent({
        type: "durable",
        run_id: 51,
        conversation_id: 1,
        event_id: 2,
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.messages).toEqual([first]));
    expect(historyCalls()).toBe(2);

    // Subsequent step durable frames for the same run_id do not refetch history.
    await act(async () => {
      emitAgentEvent({
        type: "durable",
        run_id: 51,
        conversation_id: 1,
        event_id: 3,
      });
      await Promise.resolve();
    });
    expect(historyCalls()).toBe(2);
  });

  it("ignores a stale refreshHistory closure from conversation A after switching to B while B's initial load is in flight", async () => {
    const conv1Msg = messageRow({ id: 1, conversation_id: 1, content: "conv-1" });
    const conv2Msg = messageRow({ id: 2, conversation_id: 2, content: "conv-2" });
    let resolveConv2Initial: ((value: Message[]) => void) | null = null;

    mockInvoke.mockImplementation(
      (cmd: string, args?: { conversationId?: number }) => {
        if (cmd !== "conversation_history") {
          return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
        }
        if (args?.conversationId === 1) {
          return Promise.resolve([conv1Msg]);
        }
        if (args?.conversationId === 2) {
          return new Promise<Message[]>((resolve) => {
            resolveConv2Initial = resolve;
          });
        }
        return Promise.resolve([]);
      }
    );

    const { result, rerender } = renderHook(
      ({ id }: { id: number }) => useConversation(id),
      { initialProps: { id: 1 } }
    );
    await waitFor(() =>
      expect(result.current.messages.map((m) => m.id)).toEqual([1])
    );

    // Capture conversation 1's refreshHistory closure before switching to 2.
    const staleRefreshFromConv1 = result.current.refreshHistory;

    rerender({ id: 2 });
    await waitFor(() => expect(resolveConv2Initial).not.toBeNull());
    expect(result.current.loading).toBe(true);
    const callsBeforeStale = historyCalls();

    // Calling conversation 1's stale closure while B's initial load is in
    // flight must be a no-op and must not invalidate B's sequence.
    await act(async () => {
      await staleRefreshFromConv1();
    });
    expect(historyCalls()).toBe(callsBeforeStale);
    expect(result.current.loading).toBe(true);

    // B's initial load resolves normally and exits loading.
    await act(async () => {
      resolveConv2Initial?.([conv2Msg]);
      await Promise.resolve();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.messages).toEqual([conv2Msg]);
  });

  it("surfaces initial-load failure when a durable refresh supersedes a pending initial load and rejects", async () => {
    let resolveInitial: ((value: Message[]) => void) | null = null;
    let rejectDurableRefresh: ((reason?: unknown) => void) | null = null;
    let call = 0;

    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd !== "conversation_history") {
        return Promise.reject(new Error(`unexpected invoke: ${cmd}`));
      }
      call += 1;
      if (call === 1) {
        return new Promise<Message[]>((resolve) => {
          resolveInitial = resolve;
        });
      }
      return new Promise<Message[]>((_resolve, reject) => {
        rejectDurableRefresh = reject;
      });
    });

    const { result } = renderHook(() => useConversation(1));
    await waitFor(() => {
      expect(resolveInitial).not.toBeNull();
      expect(listeners.length).toBeGreaterThan(0);
    });
    expect(result.current.loading).toBe(true);

    // Unseen active run emits durable while initial load is still in flight.
    await act(async () => {
      emitAgentEvent({
        type: "durable",
        run_id: 88,
        conversation_id: 1,
        event_id: 1,
      });
      await Promise.resolve();
    });
    expect(rejectDurableRefresh).not.toBeNull();

    // The superseding refresh rejects: must surface the error rather than
    // masking it as an empty loaded thread.
    await act(async () => {
      rejectDurableRefresh?.({ kind: "database", message: "sqlite locked" });
      await Promise.resolve();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toEqual({
      kind: "database",
      message: "sqlite locked",
    });

    // Late resolution of the superseded initial load must not clobber state.
    await act(async () => {
      resolveInitial?.([messageRow({ id: 9, content: "stale" })]);
      await Promise.resolve();
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toEqual({
      kind: "database",
      message: "sqlite locked",
    });
  });
});
