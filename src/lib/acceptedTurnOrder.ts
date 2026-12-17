// An admission receipt links two existing records. No draft text, clock value
// or ordering of IDs across tables is sufficient to reconstruct a missing link.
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
    const id = links.get(run.run_id);
    const message = id === undefined ? undefined : byMessage.get(id);
    const item: Item = { kind: "run", ts: run.started_at, run };
    if (
      message?.role === "user" &&
      message.conversation_id === run.conversation_id &&
      (run.started_at_provisional === true ||
        message.created_at === run.started_at)
    ) {
      // For an actual receipt, the persisted prompt is a better position
      // than a frame's local receive clock (which can drift by seconds).
      // After hydration only true database-time ties use this placement.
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
