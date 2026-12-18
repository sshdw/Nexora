//! Conversation list data hook.
//!
//! Orchestrates loading via the `list_conversations` command and creating
//! conversations via `create_conversation`, exposing loading / error / empty
//! state to the UI. The backend owns sorting (updated_at DESC); this hook
//! preserves the order received.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";

import {
  type CommandError,
  type Conversation,
  type ConversationTitleUpdatedPayload,
  archiveConversation,
  createConversation,
  deleteConversationPermanently,
  listConversations,
  renameConversation,
  restoreConversation,
  setConversationWorkspace,
} from "./tauri";
import { getLocale, tr } from "./strings";

/** Default title for a created conversation, in the current UI locale (data,
 * not chrome — persisted as the row title, so a RU user gets a RU default).
 * Data-language mixing is accepted: the title is stored verbatim and keeps
 * its creation language after a later language switch (stored titles are
 * user data and are never retranslated). */
function defaultNewConversationTitle(): string {
  return tr(getLocale(), "app.newConversationDefault");
}

export interface ConversationsStore {
  conversations: Conversation[];
  /** Last successful current database read; never a failure/creation placeholder. */
  ownerSnapshot: readonly Pick<Conversation, "id" | "created_at">[] | null;
  loading: boolean;
  error: CommandError | null;
  creating: boolean;
  /** Whether a rename/archive/restore/delete operation is in flight. */
  working: boolean;
  reload: () => Promise<void>;
  create: (workspaceRoot?: string | null, onCreated?: (id: number) => void) => Promise<number | null>;
  /** Bind or unbind a conversation's workspace project tag (Stage 14 `#35`). */
  setWorkspace: (id: number, workspaceRoot: string | null) => Promise<boolean>;
  /** Rename a conversation (FR-002, FR-006). Resolves false when the
   * backend call failed (failure also lands in `error`). */
  rename: (id: number, title: string) => Promise<boolean>;
  /** Archive an active conversation (FR-006). Resolves true on success,
   * false when the backend call failed (the failure also lands in `error`,
   * so callers gate success-only UI such as the archive snackbar on it). */
  archive: (id: number) => Promise<boolean>;
  /** Restore an archived conversation (FR-006). Same boolean contract as `archive`. */
  restore: (id: number) => Promise<boolean>;
  /** Permanently delete a conversation and reload the list (FR-002).
   * NEX-SEC-004: the native OS confirmation prompt raised by
   * `deleteConversationPermanently` IS the confirmation — there is no
   * separate in-app confirm step. A cancel rejects with
   * `confirmationRequired` and deletes nothing. Resolves false on failure.
   * onDeleted runs on the successful acknowledgement, before the list read. */
  remove: (id: number, onDeleted?: () => void) => Promise<boolean>;
}

export function useConversations(): ConversationsStore {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [ownerSnapshot, setOwnerSnapshot] = useState<ConversationsStore["ownerSnapshot"]>(null);
  const listGeneration = useRef(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<CommandError | null>(null);
  const [creating, setCreating] = useState<boolean>(false);
  const [working, setWorking] = useState<boolean>(false);

  const reload = useCallback(async (): Promise<void> => {
    const generation = ++listGeneration.current;
    setLoading(true);
    setError(null);
    try {
      const data = await listConversations();
      if (generation !== listGeneration.current) return;
      if (!Array.isArray(data)) throw new Error("Invalid conversation list");
      setConversations(data);
      const ids = new Set<number>();
      if (data.every((row) => {
        if (!row || !Number.isSafeInteger(row.id) || row.id <= 0 ||
          !Number.isSafeInteger(row.created_at) || row.created_at <= 0 || ids.has(row.id)) return false;
        ids.add(row.id);
        return true;
      })) {
        setOwnerSnapshot(data.map(({ id, created_at }) => ({ id, created_at })));
      }
    } catch (e) {
      if (generation !== listGeneration.current) return;
      setConversations([]);
      setError(toCommandError(e));
    } finally {
      if (generation === listGeneration.current) setLoading(false);
    }
  }, []);

  const create = useCallback(
    async (workspaceRoot?: string | null, onCreated?: (id: number) => void): Promise<number | null> => {
      setCreating(true);
      setError(null);
      try {
        const id = await createConversation(
          defaultNewConversationTitle(),
          workspaceRoot
        );
        onCreated?.(id);
        await reload();
        return id;
      } catch (e) {
        setError(toCommandError(e));
        return null;
      } finally {
        setCreating(false);
      }
    },
    [reload]
  );

  // Shared runner for the per-conversation management operations: run the
  // backend command, then refresh the list from the backend so the sidebar
  // reflects the resulting title/status membership (FR-002, FR-006).
  // Returns whether the operation succeeded: callers gate success-only UI
  // (e.g. the archive snackbar) on `true` so a failure never claims success
  // — the failure itself still lands in `error` for honest surfacing.
  const run = useCallback(
    async (operation: () => Promise<void>): Promise<boolean> => {
      setWorking(true);
      setError(null);
      try {
        await operation();
        await reload();
        return true;
      } catch (e) {
        setError(toCommandError(e));
        return false;
      } finally {
        setWorking(false);
      }
    },
    [reload]
  );

  const rename = useCallback(
    (id: number, title: string) => run(() => renameConversation(id, title)),
    [run]
  );
  const archive = useCallback(
    (id: number) => run(() => archiveConversation(id)),
    [run]
  );
  const restore = useCallback(
    (id: number) => run(() => restoreConversation(id)),
    [run]
  );
  const remove = useCallback(
    (id: number, onDeleted?: () => void) => run(async () => {
      await deleteConversationPermanently(id);
      onDeleted?.();
    }),
    [run]
  );
  const setWorkspace = useCallback(
    (id: number, workspaceRoot: string | null) =>
      run(async () => {
        await setConversationWorkspace(id, workspaceRoot);
      }),
    [run]
  );

  useEffect(() => {
    void reload();
    return () => { ++listGeneration.current; };
  }, [reload]);

  // S11-06: live-update conversation titles in ConversationTabs and
  // SessionsPanel as soon as background auto-title generation completes.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    const setup = async (): Promise<void> => {
      try {
        const stop = await listen<ConversationTitleUpdatedPayload>(
          "conversation-title-updated",
          (event) => {
            const { conversation_id, title } = event.payload;
            setConversations((prev) =>
              prev.map((c) => (c.id === conversation_id ? { ...c, title } : c))
            );
          }
        );
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // Non-Tauri / test environment without event bridge; next reload syncs.
      }
    };

    void setup();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  // Memoized store identity (NEX-FE-002 audit): whole-object consumers
  // (effect deps, memoized props) otherwise see a new reference every render.
  return useMemo(
    () => ({
      conversations,
      ownerSnapshot,
      loading,
      error,
      creating,
      working,
      reload,
      create,
      setWorkspace,
      rename,
      archive,
      restore,
      remove,
    }),
    [
      conversations,
      ownerSnapshot,
      loading,
      error,
      creating,
      working,
      reload,
      create,
      setWorkspace,
      rename,
      archive,
      restore,
      remove,
    ]
  );
}

function toCommandError(error: unknown): CommandError {
  if (isCommandError(error))
    return { kind: error.kind, message: error.message };
  if (typeof error === "string") return { kind: "unknown", message: error };
  if (error instanceof Error)
    return { kind: "unknown", message: error.message };
  return {
    kind: "unknown",
    // Accepted: the fallback message is built in the locale active when the
    // error fired (transient — cleared on the next retry/reload, so it never
    // pins the UI to a stale language).
    message: tr(getLocale(), "common.dbUnreachable"),
  };
}

function isCommandError(value: unknown): value is CommandError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as CommandError).kind === "string" &&
    typeof (value as CommandError).message === "string"
  );
}
