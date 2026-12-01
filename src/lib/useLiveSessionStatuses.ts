//! Lightweight live session status tracker for Tabs and Sessions rows (#33).
//!
//! Subscribes to `agent-run-event` once at the shell level and derives per-
//! conversation live status (`running`, `approval`, or background `unread` on
//! completion) without coupling `App` to full per-conversation message stores.

import { useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import type { AgentRunEventPayload } from "./tauri";

export type SessionLiveStatus = "running" | "approval" | "unread";

export function useLiveSessionStatuses(
  activeId: number | null
): Readonly<Record<number, SessionLiveStatus>> {
  const [statuses, setStatuses] = useState<Record<number, SessionLiveStatus>>(
    {}
  );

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

  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | null = null;

    const subscribe = async () => {
      try {
        const stop = await listen<AgentRunEventPayload>(
          "agent-run-event",
          ({ payload }) => {
            if (!active) return;
            if (payload.type === "finished") {
              const convId = payload.event.conversation_id;
              setStatuses((prev) => {
                if (convId === activeId) {
                  if (!(convId in prev)) return prev;
                  const next = { ...prev };
                  delete next[convId];
                  return next;
                }
                if (prev[convId] === "unread") return prev;
                return { ...prev, [convId]: "unread" };
              });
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
              if (gov.type === "cancelled" || gov.type === "completed") {
                return;
              }
            }

            if (payload.type === "durable" || payload.type === "step") {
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
  }, [activeId]);

  return statuses;
}
