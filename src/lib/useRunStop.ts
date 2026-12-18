//! UI cancellation request lifetime. ACK is not terminal, and a keyed pane
//! is not the owner of an in-flight request or its failure.
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { cancelAgentRun, formatIpcError } from "./tauri";
import type { AgentRunView } from "./useAgentRun";

type TerminalWitness = { status: string; confirmed: boolean };
type UnverifiedRange = {
  throughRunId: number;
  unresolved: ReadonlySet<number>;
  incomplete: boolean;
};
type OwnerIdentity = { id: number; created_at: number };
// Object identity survives a same-lifetime read; acknowledged create replaces it.
type OwnerLifetime = { createdAt: number | null };
const MAX_TERMINAL_WITNESSES = 256;
const MAX_RANGE_PROOFS = 8;
const emptyWitnesses: ReadonlyMap<number, TerminalWitness> = new Map();

type StopEntry = { runId: number; token: symbol; failure: string | null };

// Keep in-flight commands protected from eviction. Bound rejected records,
// which can otherwise accumulate if a user never revisits their old panes.
const MAX_REJECTED_STOPS = 32;
/** A live budget park and terminal budget exhaustion share a status. Only
 * a row without a finish witness may own a live Composer Stop seat. */
export const isStoppableRun = ({ status, finished_at, terminal_frame_seen, controls_unverified }: Pick<AgentRunView, "status" | "finished_at" | "terminal_frame_seen" | "controls_unverified">) =>
  finished_at === null && !terminal_frame_seen && !controls_unverified &&
  (status === "running" || status === "paused" || status === "budget_exhausted");

export function createRunStopStore() {
  const entries = new Map<number, StopEntry>();
  const listeners = new Set<() => void>();
  // This provider belongs to one app database incarnation. Conversation/run
  // identities are database IDs; switching the active tool folder is not a
  // source replacement. No provider text or invented timestamp is cached.
  const witnesses = new Map<number, ReadonlyMap<number, TerminalWitness>>();
  // One fail-closed range per authoritative conversation owner if durable
  // verification is unavailable at capacity; never evict a positive witness.
  const unverified = new Map<number, UnverifiedRange>();
  const owners = new Map<number, OwnerLifetime>();
  let hasOwnerSnapshot = false;
  const size = () => [...witnesses.values()].reduce((count, byRun) => count + byRun.size, 0);
  function isControlBlocked(conversationId: number, runId: number) {
    return witnesses.get(conversationId)?.has(runId) === true ||
      runId <= (unverified.get(conversationId)?.throughRunId ?? 0);
  }

  function writeWitness(conversationId: number, runId: number, witness: TerminalWitness | null) {
    const next = new Map(witnesses.get(conversationId));
    if (witness) next.set(runId, witness);
    else next.delete(runId);
    if (next.size) witnesses.set(conversationId, next);
    else witnesses.delete(conversationId);
  }

  function trimWitnesses(reserve = 0) {
    const all = [...witnesses].flatMap(([conversationId, byRun]) =>
      [...byRun].map(([runId, witness]) => ({ conversationId, runId, ...witness }))
    );
    const excess = all.length + reserve - MAX_TERMINAL_WITNESSES;
    if (excess <= 0) return;
    // Only authoritative confirmation makes an entry safe to evict. Under
    // read pressure, keep unresolved guards rather than retrying a terminal run.
    const confirmed = all.filter((entry) => entry.confirmed).sort((a, b) => a.runId - b.runId);
    for (const old of confirmed.slice(0, excess)) {
      writeWitness(old.conversationId, old.runId, null);
    }
  }

  function publish() {
    for (const listener of listeners) listener();
  }

  function clearOwnerState(id: number) {
    const hadEntry = entries.delete(id);
    const hadWitness = witnesses.delete(id);
    const hadRange = unverified.delete(id);
    return hadEntry || hadWitness || hadRange;
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get(conversationId: number) {
      return entries.get(conversationId);
    },
    settle(conversationId: number, runId: number) {
      if (entries.get(conversationId)?.runId === runId) {
        entries.delete(conversationId);
        publish();
      }
    },
    witnessesFor(conversationId: number) {
      return witnesses.get(conversationId) ?? emptyWitnesses;
    },
    isTerminal(conversationId: number, runId: number) {
      return witnesses.get(conversationId)?.has(runId) === true;
    },
    isControlBlocked,
    unverifiedFor(conversationId: number) {
      return unverified.get(conversationId);
    },
    setOwners(snapshot: readonly OwnerIdentity[]) {
      // These are positive identities from a successful current read. A
      // missing owner in a bounded/partial view is not a confirmed deletion.
      hasOwnerSnapshot = true;
      let changed = false;
      for (const { id, created_at } of snapshot) {
        const prior = owners.get(id);
        if (!prior) {
          owners.set(id, { createdAt: created_at });
        } else if (prior.createdAt === null) {
          // The first list after an acknowledged create binds, rather than
          // replaces, the new owner lifetime.
          prior.createdAt = created_at;
        } else if (created_at > prior.createdAt) {
          owners.set(id, { createdAt: created_at });
          if (clearOwnerState(id)) changed = true;
        }
      }
      if (changed) publish();
    },
    ownerCreated(id: number) {
      owners.set(id, { createdAt: null });
      if (clearOwnerState(id)) publish();
    },
    captureOwnerRetirement(id: number) {
      const lifetime = owners.get(id);
      return () => {
        // SQLite may reuse both IDs. An acknowledgement issued for an
        // earlier owner or database source can never retire a replacement.
        if (!lifetime || owners.get(id) !== lifetime) return;
        owners.delete(id);
        if (clearOwnerState(id)) publish();
      };
    },
    resolveAtPressure() {
      if (size() < MAX_TERMINAL_WITNESSES && !unverified.size) return [];
      return [...new Set([...unverified.keys(), ...witnesses.keys()])].slice(0, 8).map((conversationId) => ({
        conversationId,
        observed: witnesses.get(conversationId) ?? emptyWitnesses,
        range: unverified.get(conversationId),
      }));
    },
    observeFinished(conversationId: number, runId: number, status: string) {
      if (hasOwnerSnapshot && !owners.has(conversationId)) return;
      if (!witnesses.get(conversationId)?.has(runId)) {
        trimWitnesses(1);
        if (size() < MAX_TERMINAL_WITNESSES) {
          writeWitness(conversationId, runId, { status, confirmed: false });
        } else {
          const range = unverified.get(conversationId);
          const unresolved = new Set(range?.unresolved);
          const throughRunId = Math.max(runId, range?.throughRunId ?? 0);
          const incomplete = range?.incomplete === true ||
            (!unresolved.has(runId) && unresolved.size >= MAX_RANGE_PROOFS);
          if (unresolved.size < MAX_RANGE_PROOFS) unresolved.add(runId);
          unverified.set(conversationId, { throughRunId, unresolved, incomplete });
        }
      }
      if (entries.get(conversationId)?.runId === runId) entries.delete(conversationId);
      publish();
    },
    confirmRows(
      conversationId: number,
      rows: readonly Pick<AgentRunView, "run_id" | "conversation_id" | "finished_at" | "finished_at_provisional" | "status">[],
      observed?: ReadonlyMap<number, TerminalWitness>,
      observedRange?: UnverifiedRange
    ) {
      let changed = false;
      const finished = (row: typeof rows[number]) =>
        row.conversation_id === conversationId && row.finished_at !== null &&
        Number.isFinite(row.finished_at) && row.finished_at > 0 && !row.finished_at_provisional;
      for (const row of rows) {
        const known = witnesses.get(conversationId)?.get(row.run_id);
        if (known && !known.confirmed && (!observed || observed.get(row.run_id) === known) && finished(row)) {
          writeWitness(conversationId, row.run_id, { status: row.status, confirmed: true });
          changed = true;
        }
      }
      const range = unverified.get(conversationId);
      if (range && (!observed || observedRange === range)) {
        // A capped page is useful for positive exact proofs, never a
        // completeness certificate. Missing IDs retire nothing.
        const unresolved = new Set(range.unresolved);
        for (const row of rows) if (finished(row)) unresolved.delete(row.run_id);
        if (unresolved.size !== range.unresolved.size) {
          if (!range.incomplete && unresolved.size === 0) unverified.delete(conversationId);
          else unverified.set(conversationId, { ...range, unresolved });
          changed = true;
        }
      }
      if (changed) {
        trimWitnesses();
        publish();
      }
    },
    reset(publishChanges = false) {
      entries.clear();
      witnesses.clear();
      unverified.clear();
      owners.clear();
      hasOwnerSnapshot = false;
      if (publishChanges) publish();
    },
    async request(conversationId: number, runId: number, fallback: string) {
      if (isControlBlocked(conversationId, runId)) return;
      const current = entries.get(conversationId);
      if (current?.runId === runId && current.failure === null) return;
      const token = Symbol();
      entries.delete(conversationId);
      entries.set(conversationId, { runId, token, failure: null });
      publish();
      try {
        await cancelAgentRun(runId);
      } catch (error) {
        if (entries.get(conversationId)?.token !== token) return;
        entries.delete(conversationId);
        entries.set(conversationId, { runId, token, failure: formatIpcError(error, fallback) });
        const rejected = [...entries].filter(([, entry]) => entry.failure !== null);
        for (const [id] of rejected.slice(0, Math.max(0, rejected.length - MAX_REJECTED_STOPS))) {
          entries.delete(id);
        }
        publish();
      }
    },
  };
}

export const RunStopScope = createContext<ReturnType<typeof createRunStopStore> | null>(null);

export function useTerminalRunView(conversationId: number, rows: AgentRunView[]) {
  const scope = useContext(RunStopScope);
  const witnesses = useSyncExternalStore(
    scope?.subscribe ?? noSubscription,
    () => scope?.witnessesFor(conversationId) ?? emptyWitnesses,
    () => emptyWitnesses
  );
  const unverified = useSyncExternalStore(
    scope?.subscribe ?? noSubscription,
    () => scope?.unverifiedFor(conversationId),
    () => undefined
  );
  useLayoutEffect(() => {
    scope?.confirmRows(conversationId, rows);
  }, [scope, conversationId, rows]);
  const runs = useMemo(() => {
    if (!witnesses.size && !unverified) return rows;
    return rows.map((row) => {
      const witness = witnesses.get(row.run_id);
      if (row.conversation_id !== conversationId || row.finished_at !== null) return row;
      const controlsUnverified = !witness && !!unverified && row.run_id <= unverified.throughRunId && isStoppableRun(row);
      if (!witness && !controlsUnverified) return row;
      return {
        ...row,
        status: witness?.status ?? "unverified",
        interrupted: false,
        terminal_frame_seen: !!witness,
        controls_unverified: controlsUnverified,
        pending_approval: null,
        pending_question: null,
        streaming_text: undefined,
        streaming_thinking: undefined,
        streaming_commands: undefined,
      };
    });
  }, [rows, conversationId, witnesses, unverified]);
  const isRunControlBlocked = useCallback((runId: number) => scope?.isControlBlocked(conversationId, runId) === true, [scope, conversationId]);
  return { runs, isRunControlBlocked };
}

const noSubscription = () => () => {};

export function useRunStop(
  conversationId: number,
  runId: number | null,
  runs: readonly AgentRunView[],
  fallback: string
) {
  const scope = useContext(RunStopScope);
  const [local] = useState(createRunStopStore);
  const store = scope ?? local;
  const ownership = useRef<string | null>(null);
  const id = `${conversationId}:${runId}`;
  useLayoutEffect(() => {
    ownership.current = id;
    return () => { ownership.current = null; };
  }, [id]);

  useLayoutEffect(() => {
    const entry = store.get(conversationId);
    if (!entry) return;
    const row = runs.find((r) => r.conversation_id === conversationId && r.run_id === entry.runId);
    // A blank loading pane is not a terminal observation. Discard only an
    // exact terminal row or a positively established replacement run.
    if ((row && !row.controls_unverified && !isStoppableRun(row)) || (runId !== null && runId !== entry.runId)) {
      store.settle(conversationId, entry.runId);
    }
  }, [conversationId, runId, runs, store]);

  const entry = useSyncExternalStore(
    store.subscribe,
    () => {
      const candidate = store.get(conversationId);
      return candidate?.runId === runId ? candidate : undefined;
    },
    () => undefined
  );
  const stop = useCallback(() => {
    if (runId !== null && ownership.current === id) {
      return store.request(conversationId, runId, fallback);
    }
  }, [conversationId, runId, id, store, fallback]);

  return { stop, pending: entry?.failure === null, failure: entry?.failure ?? null, request: entry?.token };
}
