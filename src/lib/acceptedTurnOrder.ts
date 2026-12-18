// Only a durable relation or a witnessed admission receipt can link these rows.
// Clocks control placement, never identity.
import type { AcceptedRun, Message } from "./tauri";
import type { AgentRunView } from "./useAgentRun";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

const noLinks: ReadonlyMap<number, number> = new Map();

export function useAcceptedTurnLinks(conversationId: number) {
  const visit = useMemo(() => ({ conversationId }), [conversationId]);
  const active = useRef<typeof visit | null>(null);
  const [snapshot, setSnapshot] = useState<{
    visit: typeof visit;
    links: Map<number, number>;
  } | null>(null);
  useLayoutEffect(() => {
    active.current = visit;
    return () => {
      active.current = null;
    };
  }, [visit]);
  const remember = useCallback(
    (accepted?: AcceptedRun) => {
      const messageId = accepted?.user_message_id;
      if (!accepted || messageId == null || active.current !== visit) return;
      setSnapshot((prev) => {
        const links = prev?.visit === visit ? prev.links : noLinks;
        if (links.get(accepted.run_id) === messageId) return prev;
        return { visit, links: new Map(links).set(accepted.run_id, messageId) };
      });
    },
    [visit]
  );
  return {
    remember,
    links: snapshot?.visit === visit ? snapshot.links : noLinks,
  };
}

type Item =
  | { kind: "message"; ts: number; message: Message }
  | { kind: "run"; ts: number; run: AgentRunView };

export function orderThread(
  messages: Message[],
  runs: AgentRunView[],
  links: ReadonlyMap<number, number>
): Item[] {
  const byMessage = new Map(messages.map((m) => [m.id, m]));
  const attached = new Map<number, Item[]>();
  const items: Item[] = messages.map((message) => ({
    kind: "message",
    ts: message.created_at,
    message,
  }));
  for (const run of runs) {
    // A hydrated null is authoritative (e.g. the accepted message was deleted).
    const durable = run.accepted_user_message_id;
    const id = durable === undefined ? links.get(run.run_id) : durable;
    const message = id == null ? undefined : byMessage.get(id);
    const item: Item = { kind: "run", ts: run.started_at, run };
    if (
      message?.role === "user" &&
      message.conversation_id === run.conversation_id &&
      (run.started_at_provisional === true ||
        message.created_at === run.started_at ||
        (durable != null && message.created_at > run.started_at))
    ) {
      // For an actual receipt, the persisted prompt is a better position
      // than a frame's local receive clock (which can drift by seconds).
      // Hydrated pairs keep strict chronological order when it already
      // puts the message first. A durable pair also corrects a backwards
      // clock; a legacy/live receipt never moves other database-time rows.
      const group = attached.get(message.id) ?? [];
      group.push(item);
      attached.set(message.id, group);
    } else {
      items.push(item);
    }
  }
  items.sort(
    (a, b) =>
      a.ts - b.ts ||
      (a.kind === "message" && b.kind === "message"
        ? a.message.id - b.message.id
        : a.kind === "run" && b.kind === "run"
          ? a.run.run_id - b.run.run_id
          : a.kind === "message"
            ? -1
            : 1)
  );
  return items.flatMap((item) =>
    item.kind === "message"
      ? [item, ...(attached.get(item.message.id) ?? [])]
      : [item]
  );
}
