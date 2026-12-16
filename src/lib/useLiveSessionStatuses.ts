//! Lightweight live session status tracker for Tabs and Sessions rows (#33).
//!
//! Subscribes to `agent-run-event` once at the shell level and derives per-
//! conversation live status (`running`, `approval`, or background `unread` on
//! completion) without coupling `App` to full per-conversation message stores.

import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import { listAgentRuns } from "./ipc/agent";
import type { AgentRunEventPayload } from "./tauri";

export type SessionLiveStatus = "running" | "approval" | "unread";

export function useLiveSessionStatuses(
  activeId: number | null,
  conversationIds: readonly number[] = []
): Readonly<Record<number, SessionLiveStatus>> {
  const [statuses, setStatuses] = useState<Record<number, SessionLiveStatus>>(
    {}
  );
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;

  // Clear background unread mark once the user activates that conversation.
  useEffect(() => {
    if (activeId === null) return;
    setStatuses((prev) => {
      if (prev[activeId] !== "unread") return prev;
      const next = { ...prev };
      delete next[activeId];
      return next;
    });
  }, [activeId]);

  const reconcile = useCallback(async (ids: readonly number[]) => {
    const runningIds = Object.entries(statusesRef.current)
      .filter(([, status]) => status === "running")
      .map(([id]) => Number(id));
    const uniqueIds = Array.from(new Set([...ids, ...runningIds]));
    if (uniqueIds.length === 0) return;

    const results = await Promise.all(
      uniqueIds.map(async (id) => {
        try {
          const runs = await listAgentRuns(id, { limit: 1 });
          return { id, status: runs[0]?.status ?? null };
        } catch {
          return null;
        }
      })
    );

    const staleIds = new Set<number>();
    for (const entry of results) {
      if (
        entry !== null &&
        entry.status !== "running" &&
        entry.status !== "paused"
      ) {
        staleIds.add(entry.id);
      }
    }
    if (staleIds.size === 0) return;

    setStatuses((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of staleIds) {
        if (next[id] === "running") {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const conversationIdsKey = conversationIds.join(",");
  useEffect(() => {
    const ids =
      conversationIdsKey.length === 0
        ? []
        : conversationIdsKey.split(",").map((v) => Number(v));
    void reconcile(ids);
  }, [activeId, conversationIdsKey, reconcile]);

  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | null = null;

    const markNotRunning = (convId: number) => {
      setStatuses((prev) => {
        if (convId === activeIdRef.current) {
          if (!(convId in prev)) return prev;
          const next = { ...prev };
          delete next[convId];
          return next;
        }
        if (prev[convId] === "unread") return prev;
        return { ...prev, [convId]: "unread" };
      });
    };

    const subscribe = async () => {
      try {
        const stop = await listen<AgentRunEventPayload>(
          "agent-run-event",
          ({ payload }) => {
            if (!active) return;
            if (payload.type === "finished") {
              markNotRunning(payload.event.conversation_id);
              return;
            }

            const convId = payload.conversation_id;
            if (payload.type === "governance") {
              const gov = payload.event;
              if (
                gov.type === "approval_requested" ||
                gov.type === "question_requested"
              ) {
                setStatuses((prev) =>
                  prev[convId] === "approval"
                    ? prev
                    : { ...prev, [convId]: "approval" }
                );
                return;
              }
              if (
                gov.type === "approval_resolved" ||
                gov.type === "question_resolved" ||
                gov.type === "resumed"
              ) {
                setStatuses((prev) =>
                  prev[convId] === "running"
                    ? prev
                    : { ...prev, [convId]: "running" }
                );
                return;
              }
              if (
                gov.type === "cancelled" ||
                gov.type === "completed" ||
                gov.type === "paused" ||
                gov.type === "budget_exhausted" ||
                gov.type === "spend_limit_exceeded"
              ) {
                markNotRunning(convId);
                return;
              }
            }

            if (payload.type === "step") {
              setStatuses((prev) =>
                prev[convId] === "running" || prev[convId] === "approval"
                  ? prev
                  : { ...prev, [convId]: "running" }
              );
            }
          }
        );
        if (!active) {
          stop();
        } else {
          unlisten = stop;
        }
      } catch {
        // Non-Tauri unit test environments may mock/omit event listener wiring.
      }
    };

    void subscribe();
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return statuses;
}
