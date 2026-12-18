//! Store tests for `useConversations` (AC-211 minimum set, review 03 §6.3
//! item 3 — one of the two core-flow hooks).
//!
//! Pins the documented contract: the list loads on mount in backend order
//! (the backend owns sorting), `create` persists the locale default title and
//! reloads, every rename/archive/restore runs its command and refreshes the
//! list resolving `true`, and the destructive `remove` goes through the
//! backend's row-bound in-app confirmation mint (`confirm_delete_conversation`)
//! before `delete_conversation_permanently` — a refused mint resolves `false`
//! and deletes nothing. Failures land in `error` and resolve `false`; the list
//! load failure empties the list.

import { act, render, renderHook, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ConversationTabs from "../components/ConversationTabs";
import SessionsPanel from "../components/SessionsPanel";
import type { ConversationTitleUpdatedPayload } from "./tauri";
import { useConversations } from "./useConversations";

const { mockInvoke, mockListen, eventListeners, failNext, state } = vi.hoisted(() => {
  const failNext = { command: "" };
  const eventListeners = new Map<
    string,
    Array<(event: { payload: unknown }) => void>
  >();
  const mockListen = vi.fn(
    async (
      eventName: string,
      handler: (event: { payload: unknown }) => void
    ) => {
      const list = eventListeners.get(eventName) ?? [];
      list.push(handler);
      eventListeners.set(eventName, list);
      return () => {
        const current = eventListeners.get(eventName);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    }
  );
  const state = {
    conversations: [
      {
        id: 2,
        title: "second",
        status: "active" as const,
        created_at: 900,
        updated_at: 950,
        workspace_root: null,
      },
      {
        id: 1,
        title: "first",
        status: "archived" as const,
        created_at: 100,
        updated_at: 200,
        workspace_root: null,
      },
    ],
  };
  const mockInvoke = vi.fn(
    async (command: string, args?: Record<string, unknown>) => {
      void args;
      if (failNext.command === command) {
        failNext.command = "";
        throw { kind: "db", message: "backend refused" };
      }
      switch (command) {
        case "list_conversations":
          return JSON.parse(JSON.stringify(state.conversations));
        case "create_conversation":
          state.conversations.unshift({
            id: 3,
            title: (args as { title: string }).title,
            status: "active" as const,
            created_at: 1000,
            updated_at: 1000,
            workspace_root: null,
          });
          return 3;
        case "rename_conversation":
        case "archive_conversation":
        case "restore_conversation":
          return null;
        case "confirm_delete_conversation":
          return "confirm-id-1";
        case "delete_conversation_permanently":
          return null;
        default:
          throw new Error(`unexpected command ${command}`);
      }
    }
  );
  return { mockInvoke, mockListen, eventListeners, failNext, state };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));

beforeEach(() => {
  mockInvoke.mockClear();
  mockListen.mockClear();
  eventListeners.clear();
  failNext.command = "";
  state.conversations = state.conversations.slice(0, 2);
});

describe("useConversations — load", () => {
  it("loads the list on mount and preserves the backend order", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockInvoke).toHaveBeenCalledWith("list_conversations");
    expect(
      result.current.conversations.map((conversation) => conversation.id)
    ).toEqual([2, 1]);
    expect(result.current.error).toBeNull();
  });

  it("empties the list and surfaces the error when the load fails", async () => {
    failNext.command = "list_conversations";
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.conversations).toEqual([]);
    expect(result.current.error).toEqual({
      kind: "db",
      message: "backend refused",
    });
  });
  it("does not turn a failure placeholder or stale late response into a new owner snapshot", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const prior = result.current.ownerSnapshot;
    expect(prior?.length).toBe(2);

    failNext.command = "list_conversations";
    await act(async () => { await result.current.reload(); });
    expect(result.current.conversations).toEqual([]);
    expect(result.current.ownerSnapshot).toBe(prior);

    let reply!: (rows: unknown) => void;
    mockInvoke.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
    let oldest!: Promise<void>;
    act(() => { oldest = result.current.reload(); });
    await act(async () => { await result.current.reload(); });
    const current = result.current.ownerSnapshot;
    expect(current).not.toBe(prior);
    await act(async () => { reply([]); await oldest; });
    expect(result.current.ownerSnapshot).toBe(current);
    expect(result.current.conversations).toHaveLength(2);
  });

  it("does not publish ambiguous duplicate owner identities", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const prior = result.current.ownerSnapshot;
    mockInvoke.mockResolvedValueOnce([{ id: 1, created_at: 900 }, { id: 1, created_at: 950 }]);
    await act(async () => { await result.current.reload(); });
    expect(result.current.ownerSnapshot).toBe(prior);
  });
});

describe("useConversations — create and manage", () => {
  it("acknowledges successful permanent deletion before its unrelated list refresh settles", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let finishList!: (data: unknown) => void;
    mockInvoke
      .mockResolvedValueOnce("confirmed-delete-only")
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise((resolve) => { finishList = resolve; }));
    const onDeleted = vi.fn();
    let deletion!: Promise<boolean>;
    act(() => { deletion = result.current.remove(2, onDeleted); });
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(result.current.working).toBe(true);
    expect(result.current.loading).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("delete_conversation_permanently", {
      id: 2,
      confirmationId: "confirmed-delete-only",
    });
    await act(async () => { finishList([]); expect(await deletion).toBe(true); });
    expect(onDeleted).toHaveBeenCalledTimes(1);

    failNext.command = "confirm_delete_conversation";
    await act(async () => { expect(await result.current.remove(2, onDeleted)).toBe(false); });
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("announces the freshly created owner before its first conversation list settles", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let finishList!: (data: unknown) => void;
    mockInvoke.mockResolvedValueOnce(2)
      .mockImplementationOnce(() => new Promise((resolve) => { finishList = resolve; }));
    const onCreated = vi.fn();
    let creation!: Promise<number | null>;
    act(() => { creation = result.current.create(undefined, onCreated); });
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith(2));
    expect(result.current.loading).toBe(true);
    await act(async () => { finishList([]); expect(await creation).toBe(2); });
  });

  it("creates with the locale default title and reloads the list", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));

    let created: number | null = null;
    await act(async () => {
      created = await result.current.create();
    });
    expect(created).toBe(3);
    expect(mockInvoke).toHaveBeenCalledWith("create_conversation", {
      title: "New Conversation",
    });
    // The list refreshed from the backend after the write.
    expect(
      mockInvoke.mock.calls.filter(
        ([command]) => command === "list_conversations"
      )
    ).toHaveLength(2);
    expect(result.current.conversations[0].id).toBe(3);
    expect(result.current.creating).toBe(false);
  });

  it("renames, archives, and restores through their commands and reloads", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));

    let ok = false;
    await act(async () => {
      ok = await result.current.rename(2, "renamed");
    });
    expect(ok).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("rename_conversation", {
      id: 2,
      title: "renamed",
    });

    await act(async () => {
      ok = await result.current.archive(2);
    });
    expect(ok).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("archive_conversation", { id: 2 });

    await act(async () => {
      ok = await result.current.restore(1);
    });
    expect(ok).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("restore_conversation", { id: 1 });

    expect(result.current.working).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("reports a failed rename through error and resolves false", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    failNext.command = "rename_conversation";

    let ok = true;
    await act(async () => {
      ok = await result.current.rename(2, "nope");
    });
    expect(ok).toBe(false);
    expect(result.current.error).toEqual({
      kind: "db",
      message: "backend refused",
    });
    expect(result.current.working).toBe(false);
  });
});

describe("useConversations — permanent delete (in-app confirm gate)", () => {
  it("mints the row-bound confirmation, deletes, and reloads", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const lists = mockInvoke.mock.calls.filter(
      ([command]) => command === "list_conversations"
    ).length;

    let ok = false;
    await act(async () => {
      ok = await result.current.remove(2);
    });
    expect(ok).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("confirm_delete_conversation", {
      id: 2,
    });
    expect(mockInvoke).toHaveBeenCalledWith("delete_conversation_permanently", {
      id: 2,
      confirmationId: "confirm-id-1",
    });
    expect(
      mockInvoke.mock.calls.some(([command]) => command === "request_confirmation")
    ).toBe(false);
    expect(
      mockInvoke.mock.calls.filter(
        ([command]) => command === "list_conversations"
      ).length
    ).toBeGreaterThan(lists);
  });

  it("deletes nothing when the confirmation mint rejects", async () => {
    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Exactly one call happens next — the confirmation mint, which rejects.
    mockInvoke.mockImplementationOnce(async (command: string) => {
      if (command === "confirm_delete_conversation") {
        throw { kind: "confirmationRequired", message: "cancelled" };
      }
      throw new Error(`unexpected command ${command}`);
    });

    let ok = true;
    await act(async () => {
      ok = await result.current.remove(2);
    });
    expect(ok).toBe(false);
    expect(
      mockInvoke.mock.calls.some(
        ([command]) => command === "delete_conversation_permanently"
      )
    ).toBe(false);
    expect(result.current.error?.kind).toBe("confirmationRequired");
  });
});

describe("useConversations — live title updates", () => {
  it("updates both SessionsPanel and ConversationTabs on conversation-title-updated without flicker", async () => {
    if (typeof HTMLElement.prototype.scrollIntoView !== "function") {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
    function Harness() {
      const store = useConversations();
      const tabs = store.conversations
        .filter((c) => c.status === "active")
        .map((c) => ({
          id: c.id,
          title: c.title,
          archived: c.status === "archived",
        }));

      return (
        <div>
          <div data-testid="tabs-shell">
            <ConversationTabs
              tabs={tabs}
              activeId={2}
              splitId={null}
              onActivate={vi.fn()}
              onClose={vi.fn()}
              splitOpen={false}
              onToggleSplit={vi.fn()}
            />
          </div>
          <div data-testid="sidebar-shell">
            <SessionsPanel
              conversations={store.conversations}
              loading={store.loading}
              activeId={2}
              onOpen={vi.fn()}
              onExport={vi.fn()}
              onRename={store.rename}
              onArchive={store.archive}
              onRestore={store.restore}
              onDelete={store.remove}
            />
          </div>
        </div>
      );
    }

    const { getByTestId } = render(<Harness />);
    const tabsShell = getByTestId("tabs-shell");
    const sidebarShell = getByTestId("sidebar-shell");

    await waitFor(() => {
      expect(within(tabsShell).getByText("second")).toBeTruthy();
      expect(within(sidebarShell).getByText("second")).toBeTruthy();
    });
    await waitFor(() =>
      expect(eventListeners.get("conversation-title-updated")?.length).toBe(1)
    );

    const listCallsBefore = mockInvoke.mock.calls.filter(
      ([command]) => command === "list_conversations"
    ).length;

    const payload: ConversationTitleUpdatedPayload = {
      conversation_id: 2,
      title: "Rust Borrow Checker Lifetimes",
    };
    act(() => {
      for (const listener of eventListeners.get("conversation-title-updated") ?? []) {
        listener({ payload });
      }
    });

    expect(
      within(tabsShell).getByText("Rust Borrow Checker Lifetimes")
    ).toBeTruthy();
    expect(
      within(sidebarShell).getByText("Rust Borrow Checker Lifetimes")
    ).toBeTruthy();
    expect(within(tabsShell).queryByText("second")).toBeNull();
    expect(within(sidebarShell).queryByText("second")).toBeNull();

    // Patched in place without re-fetching list_conversations (zero loading flicker).
    const listCallsAfter = mockInvoke.mock.calls.filter(
      ([command]) => command === "list_conversations"
    ).length;
    expect(listCallsAfter).toBe(listCallsBefore);
  });
});
