//! Persistent per-conversation FIFO work queue hook (Stage 6 PR 6A).
//!
//! Subscribes to `work-queue-updated` events for `conversationId`, loads initial
//! queued items from SQLite, and exposes reorder/edit/cancel/run-next controls.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";

import {
  type WorkQueueItem,
  type AcceptedRun,
  cancelWorkQueueItem,
  enqueueWorkItem,
  formatIpcError,
  listWorkQueue,
  reorderWorkQueue,
  runNextWorkItem,
  updateWorkQueueItem,
} from "./tauri";

export interface WorkQueueStore {
  items: WorkQueueItem[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  enqueue: (
    content: string,
    provider: string,
    model: string,
    effort?: string | null
  ) => Promise<WorkQueueItem>;
  updateItem: (itemId: number, content: string) => Promise<WorkQueueItem>;
  moveItem: (itemId: number, direction: "up" | "down") => Promise<void>;
  cancelItem: (itemId: number) => Promise<void>;
  runNext: (onAccepted?: (accepted: AcceptedRun) => Promise<void>) => Promise<number | null>;
}

interface WorkQueueUpdatedPayload {
  conversation_id: number;
  auto_started_run_id?: number;
  user_message_id?: number;
  auto_admission_failed?: boolean;
}

export function useWorkQueue(
  conversationId: number,
  reconcileHistory?: (accepted?: AcceptedRun) => void
): WorkQueueStore {
  const [items, setItems] = useState<WorkQueueItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const convRef = useRef(conversationId);
  convRef.current = conversationId;
  const reconcileHistoryRef = useRef(reconcileHistory);
  useLayoutEffect(() => {
    reconcileHistoryRef.current = reconcileHistory;
  }, [reconcileHistory]);

  const reload = useCallback(async () => {
    const req = ++requestRef.current;
    const targetConv = conversationId;
    setLoading(true);
    try {
      const next = await listWorkQueue(targetConv);
      if (convRef.current !== targetConv || requestRef.current !== req) return;
      setItems(next);
      setError(null);
    } catch (err) {
      if (convRef.current !== targetConv || requestRef.current !== req) return;
      setError(formatIpcError(err));
    } finally {
      if (convRef.current === targetConv && requestRef.current === req) {
        setLoading(false);
      }
    }
  }, [conversationId]);

  useEffect(() => {
    setItems([]);
    setError(null);
    void reload();

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const isCurrent = () => !cancelled && convRef.current === conversationId;
    const seenAutomaticRuns = new Set<number>();
    let reconciledAdmission = false;
    listen<WorkQueueUpdatedPayload>("work-queue-updated", ({ payload }) => {
      if (!isCurrent() || payload?.conversation_id !== conversationId) return;
      void reload();
      const runId = payload.auto_started_run_id;
      if (runId !== undefined && !seenAutomaticRuns.has(runId)) {
        seenAutomaticRuns.add(runId);
        reconciledAdmission = true;
        reconcileHistoryRef.current?.({ run_id: runId, user_message_id: payload.user_message_id });
      } else if (payload.auto_admission_failed === true) {
        // A failed claim may have already written a user row. The backend
        // won't give it an accepted-run receipt; reconcile without a link.
        reconciledAdmission = true;
        reconcileHistoryRef.current?.();
      }
    })
      .then((dispose) => {
        if (!isCurrent()) {
          dispose();
          return;
        }
        unlisten = dispose;
        // A promotion can commit after the initial history snapshot but
        // before the listener is installed. Catch up from persisted data
        // once, unless an already-delivered promotion did that read.
        if (!reconciledAdmission) reconcileHistoryRef.current?.();
      })
      .catch(() => {
        /* Test environments without event mock still refresh via mutations. */
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [conversationId, reload]);

  const enqueue = useCallback(
    async (
      content: string,
      provider: string,
      model: string,
      effort?: string | null
    ): Promise<WorkQueueItem> => {
      const created = await enqueueWorkItem(
        conversationId,
        content,
        provider,
        model,
        effort
      );
      await reload();
      return created;
    },
    [conversationId, reload]
  );

  const updateItem = useCallback(
    async (itemId: number, content: string): Promise<WorkQueueItem> => {
      const updated = await updateWorkQueueItem(itemId, content);
      setItems((prev) =>
        prev.map((item) => (item.id === itemId ? updated : item))
      );
      return updated;
    },
    []
  );

  const moveItem = useCallback(
    async (itemId: number, direction: "up" | "down"): Promise<void> => {
      const idx = items.findIndex((item) => item.id === itemId);
      if (idx < 0) return;
      const swapWith = direction === "up" ? idx - 1 : idx + 1;
      if (swapWith < 0 || swapWith >= items.length) return;
      const reordered = [...items];
      const [moved] = reordered.splice(idx, 1);
      reordered.splice(swapWith, 0, moved);
      setItems(reordered);
      const serverOrdered = await reorderWorkQueue(
        conversationId,
        reordered.map((item) => item.id)
      );
      setItems(serverOrdered);
    },
    [conversationId, items]
  );

  const cancelItem = useCallback(
    async (itemId: number): Promise<void> => {
      await cancelWorkQueueItem(itemId);
      setItems((prev) => prev.filter((item) => item.id !== itemId));
    },
    []
  );

  const runNext = useCallback(
    async (onAccepted?: (accepted: AcceptedRun) => Promise<void>): Promise<number | null> => {
      const res = await runNextWorkItem(conversationId);
      // Queue reconciliation must not delay rendering the accepted turn.
      await Promise.all([reload(), res ? onAccepted?.(res) : undefined]);
      return res?.run_id ?? null;
    },
    [conversationId, reload]
  );

  return {
    items,
    loading,
    error,
    reload,
    enqueue,
    updateItem,
    moveItem,
    cancelItem,
    runNext,
  };
}
