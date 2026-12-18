import { beforeEach, describe, expect, it, vi } from "vitest";

import { cancelAgentRun } from "./tauri";
import type { AgentRunView } from "./useAgentRun";
import { createRunStopStore } from "./useRunStop";

vi.mock("./tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tauri")>()),
  cancelAgentRun: vi.fn(),
}));

const cancel = vi.mocked(cancelAgentRun);
const deferRejection = () => {
  let reject!: (error: unknown) => void;
  const command = new Promise<void>((_, signal) => { reject = signal; });
  return { command, reject };
};

describe("scoped Stop command lifetime", () => {
  beforeEach(() => { cancel.mockReset(); });

  it("ignores a terminal old request's late rejection without clearing a replacement attempt", async () => {
    const old = deferRejection();
    cancel.mockReturnValueOnce(old.command).mockResolvedValueOnce();
    const store = createRunStopStore();
    const stale = store.request(1, 41, "Try Stop again");
    store.settle(1, 41);
    await store.request(1, 42, "Try Stop again");
    old.reject({ message: "Late denial from 41" });
    await stale;
    store.settle(1, 41); // Likewise, a duplicate terminal cannot erase the next run.
    expect(store.get(1)).toMatchObject({ runId: 42, failure: null });
    expect(cancel.mock.calls).toEqual([[41], [42]]);
  });

  it("remembers terminal identity without a stop token, scopes it and blocks both stale and new calls", async () => {
    const old = deferRejection();
    cancel.mockReturnValueOnce(old.command).mockResolvedValue();
    const store = createRunStopStore();
    const freshSource = createRunStopStore();
    const stale = store.request(1, 41, "Try Stop again");
    store.observeFinished(1, 41, "budget_exhausted");
    store.observeFinished(1, 43, "completed"); // No cancellation was in flight.
    old.reject({ message: "Unowned late failure" });
    await stale;
    expect(store.get(1)).toBeUndefined();
    expect(store.isTerminal(1, 41)).toBe(true);
    expect(store.isTerminal(1, 43)).toBe(true);
    expect(store.isTerminal(2, 41)).toBe(false);
    expect(freshSource.isTerminal(1, 41)).toBe(false);
    await store.request(1, 41, "Try Stop again");
    await store.request(1, 43, "Try Stop again");
    await store.request(2, 42, "Try Stop again");
    expect(cancel.mock.calls).toEqual([[41], [42]]);
    store.reset();
    expect(store.isTerminal(1, 41)).toBe(false);
  });

  it("prunes acknowledged history before an unconfirmed witness; local receive clock is not confirmation", () => {
    const store = createRunStopStore();
    store.observeFinished(1, 1, "budget_exhausted");
    const row = {
      run_id: 2, conversation_id: 1, status: "completed", model: "fixture", started_at: 1000,
      finished_at: 1001, error: null, steps: [], steps_loaded: true, total_steps: 0,
      pending_approval: null,
    } satisfies AgentRunView;
    store.confirmRows(1, [{ ...row, run_id: 1, status: "budget_exhausted", finished_at_provisional: true }]);
    for (let id = 2; id <= 260; id++) {
      store.observeFinished(1, id, "completed");
      store.confirmRows(1, [{ ...row, run_id: id }]);
    }
    expect(store.witnessesFor(1).size).toBe(256);
    expect(store.witnessesFor(1).get(1)).toEqual({ status: "budget_exhausted", confirmed: false });
    expect(store.isTerminal(1, 2)).toBe(false);
    store.confirmRows(1, [{ ...row, run_id: 1, status: "budget_exhausted" }]);
    expect(store.witnessesFor(1).get(1)?.confirmed).toBe(true);
  });

  it("fails closed only for an overflow owner until a positive row confirms, and forgets replaced owners", async () => {
    cancel.mockResolvedValue();
    const store = createRunStopStore();
    store.setOwners([{ id: 1, created_at: 1 }, { id: 2, created_at: 2 }, { id: 3, created_at: 3 }]);
    for (let id = 1; id <= 256; id++) store.observeFinished(1, id, "completed");
    store.observeFinished(2, 257, "budget_exhausted");
    expect(store.witnessesFor(1).size).toBe(256);
    expect(store.witnessesFor(2).size).toBe(0);
    expect(store.unverifiedFor(2)?.throughRunId).toBe(257);
    await store.request(2, 257, "Try again");
    await store.request(3, 255, "Try again");
    await store.request(2, 258, "Try again");
    expect(cancel.mock.calls).toEqual([[255], [258]]);
    store.confirmRows(2, [{ run_id: 257, conversation_id: 2, status: "running", finished_at: null }]);
    expect(store.isControlBlocked(2, 257)).toBe(true);
    store.confirmRows(2, [{ run_id: 257, conversation_id: 2, status: "budget_exhausted", finished_at: 100 }]);
    expect(store.unverifiedFor(2)).toBeUndefined();
    store.captureOwnerRetirement(1)(); // Successful permanent deletion, not a tab close.
    store.setOwners([{ id: 1, created_at: 1 }, { id: 2, created_at: 2 }, { id: 3, created_at: 3 }]);
    expect(store.isControlBlocked(1, 256)).toBe(false);
    await store.request(1, 256, "Try again");
    expect(cancel.mock.calls).toEqual([[255], [258], [256]]);
  });

  it("keeps previously witnessed owners omitted by partial snapshots, retiring only the replaced owner", () => {
    const store = createRunStopStore();
    const a = { id: 1, created_at: 100 };
    const b = { id: 2, created_at: 200 };
    store.setOwners([a, b]);
    store.observeFinished(1, 41, "budget_exhausted");
    store.observeFinished(2, 42, "completed");
    store.setOwners([]);
    store.setOwners([b]);
    expect(store.isControlBlocked(1, 41)).toBe(true);
    store.setOwners([{ ...a, created_at: 300 }]);
    expect(store.isControlBlocked(1, 41)).toBe(false);
    expect(store.isControlBlocked(2, 42)).toBe(true);
    store.observeFinished(1, 43, "budget_exhausted");
    store.setOwners([a]); // An older owner observation cannot undo the replacement.
    expect(store.isControlBlocked(1, 43)).toBe(true);
    store.captureOwnerRetirement(2)();
    store.observeFinished(2, 42, "budget_exhausted");
    expect(store.isControlBlocked(2, 42)).toBe(false);
  });

  it("an obsolete delete acknowledgement cannot retire a fresh same-second owner or its late-denial fence", async () => {
    const store = createRunStopStore();
    const prior = { id: 1, created_at: 100 };
    const b = { id: 2, created_at: 200 };
    store.setOwners([prior, b]);
    store.observeFinished(1, 41, "completed");
    const oldDeleteAcknowledgement = store.captureOwnerRetirement(1);

    // SQLite assigns the same IDs and list metadata within the same second.
    store.ownerCreated(1);
    store.setOwners([prior, b]);
    expect(store.isControlBlocked(1, 41)).toBe(false);
    const replacement = deferRejection();
    cancel.mockReturnValueOnce(replacement.command).mockResolvedValue();
    const stopping = store.request(1, 41, "Try Stop again");
    store.observeFinished(1, 41, "budget_exhausted");
    oldDeleteAcknowledgement();
    replacement.reject({ message: "Retired request" });
    await stopping;

    expect(store.isControlBlocked(1, 41)).toBe(true);
    expect(store.get(1)).toBeUndefined();
    await store.request(1, 41, "Try Stop again");
    await store.request(2, 42, "Try Stop again");
    expect(cancel.mock.calls).toEqual([[41], [42]]);
    store.captureOwnerRetirement(1)();
    expect(store.isControlBlocked(1, 41)).toBe(false);
  });

  it("a delayed acknowledgement also cannot cross a changed authoritative owner or database reset", () => {
    const store = createRunStopStore();
    store.setOwners([{ id: 1, created_at: 100 }]);
    const prior = store.captureOwnerRetirement(1);
    store.setOwners([{ id: 1, created_at: 101 }]);
    store.observeFinished(1, 41, "completed");
    prior();
    expect(store.isTerminal(1, 41)).toBe(true);

    const beforeReset = store.captureOwnerRetirement(1);
    store.reset(true);
    store.setOwners([{ id: 1, created_at: 101 }]);
    store.observeFinished(1, 41, "completed");
    beforeReset();
    expect(store.isTerminal(1, 41)).toBe(true);
  });

  it("keeps every overflowing identity guarded until its own positive proof, even across pages", async () => {
    cancel.mockResolvedValue();
    const store = createRunStopStore();
    for (let id = 1000; id < 1256; id++) store.observeFinished(1, id, "completed");
    store.observeFinished(1, 1, "budget_exhausted");
    store.observeFinished(1, 150, "completed");
    const page = Array.from({ length: 50 }, (_, index) => ({
      run_id: 150 - index, conversation_id: 1, status: "completed", finished_at: 2000,
    }));
    store.confirmRows(1, page);
    expect(store.unverifiedFor(1)?.unresolved).toEqual(new Set([1]));
    await store.request(1, 1, "Try again");
    await store.request(1, 151, "Try again");
    await store.request(2, 1, "Try again");
    expect(cancel.mock.calls).toEqual([[151], [1]]);
    store.confirmRows(1, [{ run_id: 1, conversation_id: 2, status: "completed", finished_at: 2000 }]);
    store.confirmRows(1, [{ run_id: 1, conversation_id: 1, status: "completed", finished_at: 2000, finished_at_provisional: true }]);
    expect(store.isControlBlocked(1, 1)).toBe(true);
    store.confirmRows(1, [{ run_id: 1, conversation_id: 1, status: "budget_exhausted", finished_at: 2000 }]);
    expect(store.unverifiedFor(1)).toBeUndefined();
  });

  it("never claims complete overflow reconciliation after the bounded exact list omits a witness", () => {
    const store = createRunStopStore();
    store.setOwners([{ id: 1, created_at: 1 }]);
    for (let id = 1000; id < 1256; id++) store.observeFinished(1, id, "completed");
    const rows = Array.from({ length: 9 }, (_, index) => ({
      run_id: index + 1, conversation_id: 1, status: "completed", finished_at: 2000,
    }));
    for (const row of rows) store.observeFinished(1, row.run_id, row.status);
    expect(store.unverifiedFor(1)?.unresolved.size).toBe(8);
    store.confirmRows(1, rows);
    expect(store.unverifiedFor(1)).toMatchObject({ throughRunId: 9, incomplete: true });
    expect(store.isControlBlocked(1, 9)).toBe(true);
    expect(store.isControlBlocked(1, 10)).toBe(false);
    store.captureOwnerRetirement(1)();
    expect(store.isControlBlocked(1, 9)).toBe(false);
  });

  it("bounds rejected histories without evicting an in-flight command and resets at scope teardown", async () => {
    const pending = deferRejection();
    cancel.mockReturnValueOnce(pending.command).mockRejectedValue({});
    const store = createRunStopStore();
    const stale = store.request(100, 101, "Try Stop again");
    for (let i = 1; i <= 33; i++) await store.request(i, i, "Try Stop again");
    expect(store.get(1)).toBeUndefined();
    expect(store.get(2)?.failure).toBe("Try Stop again");
    expect(store.get(100)).toMatchObject({ runId: 101, failure: null });
    store.reset();
    expect(store.get(33)).toBeUndefined();
    pending.reject(new Error("No longer owned"));
    await stale;
    expect(store.get(100)).toBeUndefined();
  });
});
