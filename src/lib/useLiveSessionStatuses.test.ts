import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentRun, AgentRunEventPayload } from "./tauri";
import { useLiveSessionStatuses } from "./useLiveSessionStatuses";

type EventCallback = (event: { payload: AgentRunEventPayload }) => void;

const { listenMock, unlistenMock, listAgentRunsMock } = vi.hoisted(() => ({
  listenMock: vi.fn(),
  unlistenMock: vi.fn(),
  listAgentRunsMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: listenMock,
}));

vi.mock("./ipc/agent", () => ({
  listAgentRuns: listAgentRunsMock,
}));

function makeRun(
  id: number,
  conversationId: number,
  status: AgentRun["status"]
): AgentRun {
  return {
    id,
    conversation_id: conversationId,
    model: "claude-sonnet-4-5",
    mode: "agent",
    status,
    interrupted: false,
    started_at: 1000,
    finished_at: status === "running" ? null : 1010,
    total_steps: 1,
    final_content: null,
    error: null,
    spent_micro_usd: null,
    limit_micro_usd: null,
  };
}

describe("useLiveSessionStatuses", () => {
  let handler: EventCallback | null = null;

  beforeEach(() => {
    handler = null;
    listenMock.mockReset();
    unlistenMock.mockReset();
    listAgentRunsMock.mockReset();
    listenMock.mockImplementation(
      async (_event: string, cb: EventCallback) => {
        handler = cb;
        return unlistenMock;
      }
    );
    listAgentRunsMock.mockResolvedValue([]);
  });

  it("subscribes once across activeId changes and uses latest activeId for finished frames", async () => {
    const { result, rerender } = renderHook(
      ({ activeId }) => useLiveSessionStatuses(activeId),
      { initialProps: { activeId: 1 as number | null } }
    );

    await waitFor(() => expect(handler).not.toBeNull());
    expect(listenMock).toHaveBeenCalledTimes(1);

    act(() => {
      handler?.({
        payload: {
          type: "step",
          run_id: 10,
          conversation_id: 2,
          event: {
            type: "step",
            step: {
              id: 1,
              run_id: 10,
              seq: 1,
              kind: "model_turn",
              tool_name: null,
              arguments: null,
              observation: null,
              status: "completed",
              started_at: 1000,
              duration_ms: 10,
            },
          },
        } as unknown as AgentRunEventPayload,
      });
    });

    expect(result.current[2]).toBe("running");

    // Switch active tab to conversation 2: listener is NOT re-subscribed.
    rerender({ activeId: 2 });
    expect(listenMock).toHaveBeenCalledTimes(1);
    expect(unlistenMock).not.toHaveBeenCalled();

    // A finished frame for conversation 2 now clears it (since 2 is active),
    // rather than marking it "unread".
    act(() => {
      handler?.({
        payload: {
          type: "finished",
          run_id: 10,
          event: {
            conversation_id: 2,
            status: "completed",
          },
        } as unknown as AgentRunEventPayload,
      });
    });

    expect(result.current[2]).toBeUndefined();
  });

  it("ignores durable frames (e.g. /compact) so they never set running", async () => {
    const { result } = renderHook(() => useLiveSessionStatuses(1));
    await waitFor(() => expect(handler).not.toBeNull());

    act(() => {
      handler?.({
        payload: {
          type: "durable",
          run_id: 0,
          conversation_id: 2,
          event_id: 42,
        },
      });
    });

    expect(result.current).toEqual({});
  });

  it("treats terminal governance events as not running (delete if active, unread if background)", async () => {
    const terminalEvents = [
      { type: "cancelled" },
      { type: "completed", steps: 2 },
      { type: "paused" },
      { type: "budget_exhausted", max_steps: 10 },
      { type: "spend_limit_exceeded", spent_micro: 100, limit_micro: 50 },
    ] as const;

    const { result } = renderHook(() => useLiveSessionStatuses(1));
    await waitFor(() => expect(handler).not.toBeNull());

    for (const govEvent of terminalEvents) {
      // Mark active (1) and background (2) as running via step frames.
      act(() => {
        handler?.({
          payload: {
            type: "step",
            run_id: 10,
            conversation_id: 1,
            event: {} as never,
          },
        });
        handler?.({
          payload: {
            type: "step",
            run_id: 11,
            conversation_id: 2,
            event: {} as never,
          },
        });
      });
      expect(result.current[1]).toBe("running");
      expect(result.current[2]).toBe("running");

      // Emit terminal governance event for both.
      act(() => {
        handler?.({
          payload: {
            type: "governance",
            run_id: 10,
            conversation_id: 1,
            event: govEvent,
          },
        });
        handler?.({
          payload: {
            type: "governance",
            run_id: 11,
            conversation_id: 2,
            event: govEvent,
          },
        });
      });

      expect(result.current[1]).toBeUndefined();
      expect(result.current[2]).toBe("unread");
    }
  });

  it("reconciles visible conversations on mount and activeId change to clear stale running entries", async () => {
    listAgentRunsMock.mockImplementation(async (convId: number) => {
      if (convId === 2) return [makeRun(20, 2, "running")];
      return [makeRun(10, convId, "completed")];
    });

    const { result, rerender } = renderHook(
      ({ activeId, ids }) => useLiveSessionStatuses(activeId, ids),
      { initialProps: { activeId: 1 as number | null, ids: [1, 2] } }
    );

    await waitFor(() => expect(handler).not.toBeNull());
    await waitFor(() => {
      expect(listAgentRunsMock).toHaveBeenCalledWith(1, { limit: 1 });
      expect(listAgentRunsMock).toHaveBeenCalledWith(2, { limit: 1 });
    });

    // Simulate a missed finished frame leaving conv 2 and conv 3 at "running".
    act(() => {
      handler?.({
        payload: {
          type: "step",
          run_id: 20,
          conversation_id: 2,
          event: {} as never,
        },
      });
      handler?.({
        payload: {
          type: "step",
          run_id: 30,
          conversation_id: 3,
          event: {} as never,
        },
      });
    });
    expect(result.current[2]).toBe("running");
    expect(result.current[3]).toBe("running");

    // Now backend says conv 2 completed, while conv 3 is still running.
    listAgentRunsMock.mockImplementation(async (convId: number) => {
      if (convId === 3) return [makeRun(30, 3, "running")];
      return [makeRun(20, convId, "completed")];
    });

    // Changing activeId triggers reconcile.
    rerender({ activeId: 2, ids: [1, 2] });

    await waitFor(() => {
      expect(result.current[2]).toBeUndefined();
    });
    expect(result.current[3]).toBe("running");
  });
});
