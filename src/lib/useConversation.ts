import type { PromptReferences } from "./ipc/promptContext";
//! One-conversation message data hook.
//!
//! Loads a conversation's persisted messages via `conversation_history` and
//! drives message exchange through the existing `send_message` flow (FR-003,
//! FR-005). The backend is the source of truth: history is fetched whole and
//! **replaced**, never appended locally, so reopening or reloading a
//! conversation can never duplicate messages.
//!
//! `send` delegates to the backend, which persists the user message, runs the
//! AI request, and — only on success — persists the assistant message. After
//! success **or** failure the local list is refreshed from the backend so it
//! always reflects persisted state: a failed request keeps the persisted user
//! message and never manufactures a fake assistant message (DATABASE.md §7.2).
//!
//! `send` resolves with the classified [`CommandError`] of a failed send
//! (`null` on success) so the caller can react — e.g. restore the sent text
//! into the composer after an offline/network failure — without this hook
//! owning composer state. Restoration is purely frontend state: it persists
//! nothing and never touches conversation history (DATABASE.md §7.2).
//!
//! One `listen` on `"agent-run-event"`: an agent run persists its final
//! assistant message before emitting the terminal `finished` frame, so that
//! frame triggers a `reload()` of the active conversation. Rehydration stays
//! the source of truth — the persisted list replaces the live one, never
//! appended locally.

import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";

import {
  type AgentRunEventPayload,
  type ChatStreamEventFrame,
  type CommandError,
  type Message,
  conversationHistory,
  sendMessage,
} from "./tauri";
import { getLocale, tr } from "./strings";

export interface ReloadOptions {
  /** Refresh in place without flipping `loading` or clearing messages. */
  silent?: boolean;
  /** Keep existing messages and `error` untouched if the fetch fails. */
  suppressError?: boolean;
}

export interface ConversationStore {
  /** Persisted messages in chronological order. */
  messages: Message[];
  /** Whether history is currently being fetched. */
  loading: boolean;
  /** Classified error from a history load or a send request. */
  error: CommandError | null;
  /** Whether a send request is in flight. */
  sending: boolean;
  /** Ephemeral assistant text streamed in real time while `send` is in flight. */
  streamingText: string;
  /** Ephemeral provider-native thinking streamed while `send` is in flight. */
  streamingThinking: string;
  /** Provider-native thinking retained per assistant message id for the active
   *  session (keyed only when real `thinking_delta` chunks were emitted). */
  thinkingByMessageId?: Record<number, string>;
  /** Refresh the message list from the backend. `silent` refreshes in place:
   * no loading flip and the rendered messages stay while the fetch is in
   * flight — used when a finished agent run persists its final message. */
  reload: (options?: ReloadOptions) => Promise<void>;
  /** Authoritative silent refresh of the active conversation's persisted
   * message history. Preserves rendered messages, never flips `loading`,
   * discards stale/out-of-order responses, and never surfaces a read failure
   * as an apparent send error. */
  refreshHistory: () => Promise<void>;
  /** Send `content` with the selected provider/model and refresh history.
   * `attachmentIds` names the draft attachments to link to this message.
   * Resolves with the classified error of a failed send (`null` on success). */
  send: (
    content: string,
    provider: string,
    model: string,
    attachmentIds: number[],
    effort?: string | null,
    promptReferences?: PromptReferences
  ) => Promise<CommandError | null>;
}

export function useConversation(
  conversationId: number | null
): ConversationStore {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<CommandError | null>(null);
  const [sending, setSending] = useState<boolean>(false);
  const [streamingText, setStreamingText] = useState<string>("");
  const [streamingThinking, setStreamingThinking] = useState<string>("");
  const [thinkingByMessageId, setThinkingByMessageId] = useState<
    Record<number, string>
  >({});

  // The conversation this hook instance currently represents, plus a monotonic
  // request sequence that invalidates both cross-conversation responses and
  // out-of-order overlapping refreshes within the same conversation.
  const activeConversationRef = useRef<number | null>(null);
  const reloadSeqRef = useRef<number>(0);
  const initialLoadCompletedRef = useRef<boolean>(false);
  const seenRunIdsRef = useRef<Set<number>>(new Set());
  const messagesRef = useRef<Message[]>([]);
  const turnThinkingRef = useRef<string>("");
  messagesRef.current = messages;

  const reload = useCallback(
    async (options?: ReloadOptions): Promise<Message[] | undefined> => {
      // Guard before mutating sequence or state so a stale closure captured on
      // a previous conversation (or before unmount) cannot invalidate the
      // currently active conversation's in-flight load.
      if (activeConversationRef.current !== conversationId) {
        return undefined;
      }
      const silent = options?.silent === true;
      const suppressError =
        options?.suppressError === true && initialLoadCompletedRef.current;
      if (conversationId === null) {
        reloadSeqRef.current += 1;
        setMessages([]);
        setLoading(false);
        return undefined;
      }
      const requestedId = conversationId;
      const seq = ++reloadSeqRef.current;
      // A background refresh must not blank a populated thread: keep the
      // rendered messages and leave `loading` false while it is in flight.
      if (!silent) setLoading(true);
      if (!suppressError) setError(null);
      try {
        const data = await conversationHistory(requestedId);
        // Only the latest history request for the currently selected
        // conversation may update visible state.
        if (
          activeConversationRef.current !== requestedId ||
          reloadSeqRef.current !== seq
        ) {
          return undefined;
        }
        initialLoadCompletedRef.current = true;
        // Replace, never append: reopening/refreshing cannot duplicate messages.
        setMessages(data);
        return data;
      } catch (e) {
        if (
          activeConversationRef.current !== requestedId ||
          reloadSeqRef.current !== seq
        ) {
          return undefined;
        }
        // Best-effort silent refresh must not clear rendered messages or turn
        // an accepted request into an apparent send error, unless initial load
        // has not yet completed.
        if (suppressError) return undefined;
        // A failed background refresh keeps the rendered thread; the error is
        // still surfaced. A full reload keeps its existing blank-and-error.
        if (!silent) setMessages([]);
        setError(toCommandError(e));
        return undefined;
      } finally {
        if (
          activeConversationRef.current === requestedId &&
          reloadSeqRef.current === seq
        ) {
          setLoading(false);
        }
      }
    },
    [conversationId]
  );

  const reloadVoid = useCallback(
    async (options?: ReloadOptions): Promise<void> => {
      await reload(options);
    },
    [reload]
  );

  const refreshHistory = useCallback(async (): Promise<void> => {
    await reload({ silent: true, suppressError: true });
  }, [reload]);

  // Load history whenever the conversation is (re)selected. The refs are
  // updated synchronously here, before the async reload can complete, so any
  // in-flight response for a previous conversation (including A -> B -> A) is
  // detected as stale.
  useEffect(() => {
    activeConversationRef.current = conversationId;
    reloadSeqRef.current += 1;
    initialLoadCompletedRef.current = false;
    seenRunIdsRef.current.clear();
    setMessages([]);
    setError(null);
    if (conversationId !== null) {
      void reload();
    } else {
      setLoading(false);
    }
    return () => {
      reloadSeqRef.current += 1;
      initialLoadCompletedRef.current = false;
      if (activeConversationRef.current === conversationId) {
        activeConversationRef.current = null;
      }
    };
  }, [conversationId, reload]);

  // A run's terminal frame means its final assistant message is persisted:
  // re-read the active conversation's history so it appears without a
  // conversation switch. The first `durable` frame for an unseen run id also
  // silently reconciles persisted user turns for background-started runs
  // (such as auto-advanced queued runs). Foreign-conversation frames are
  // ignored; every reload replaces the list rather than appending to it.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    const setup = async (): Promise<void> => {
      try {
        const stop = await listen<AgentRunEventPayload>(
          "agent-run-event",
          (event) => {
            const payload = event.payload;
            if (payload.type === "finished") {
              if (
                payload.event.conversation_id !== activeConversationRef.current
              )
                return;
              seenRunIdsRef.current.add(payload.run_id);
              void reload({ silent: true });
              return;
            }
            if (payload.type === "durable") {
              if (payload.conversation_id !== activeConversationRef.current)
                return;
              if (seenRunIdsRef.current.has(payload.run_id)) return;
              seenRunIdsRef.current.add(payload.run_id);
              void reload({ silent: true, suppressError: true });
            }
          }
        );
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // Listen failed; the thread still rehydrates on conversation switch.
      }
    };

    void setup();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [reload]);

  // Listen to live chat SSE deltas during plain chat `send_message`.
  useEffect(() => {
    setStreamingText("");
    setStreamingThinking("");
    setThinkingByMessageId({});
    turnThinkingRef.current = "";
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    const setup = async (): Promise<void> => {
      try {
        const stop = await listen<ChatStreamEventFrame>(
          "chat-stream-event",
          (event) => {
            const frame = event.payload;
            if (frame.conversation_id !== activeConversationRef.current) return;
            if (frame.kind === "text_delta" && frame.delta) {
              setStreamingText((prev) => prev + frame.delta);
            } else if (frame.kind === "thinking_delta" && frame.delta) {
              turnThinkingRef.current += frame.delta;
              setStreamingThinking((prev) => prev + frame.delta);
            } else if (frame.kind === "finished") {
              setStreamingText("");
              setStreamingThinking("");
            }
          }
        );
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // Streaming preview unavailable; persisted final message still loads.
      }
    };

    void setup();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [conversationId]);

  const send = useCallback(
    async (
      content: string,
      provider: string,
      model: string,
      attachmentIds: number[],
      effort?: string | null,
      promptReferences?: PromptReferences
    ): Promise<CommandError | null> => {
      if (conversationId === null) return null;
      const beforeIds = new Set(messagesRef.current.map((m) => m.id));
      turnThinkingRef.current = "";
      setSending(true);
      setError(null);
      setStreamingText("");
      setStreamingThinking("");
      try {
        await sendMessage(
          conversationId,
          content,
          provider,
          model,
          attachmentIds,
          effort,
          ...(promptReferences ? [promptReferences] : [])
        );
        // Success: reflect the persisted user + assistant messages.
        const latest = await reload();
        const capturedThinking = turnThinkingRef.current;
        if (latest && capturedThinking.trim().length > 0) {
          const addedAssistant = [...latest]
            .reverse()
            .find((m) => m.role === "assistant" && !beforeIds.has(m.id));
          if (addedAssistant) {
            setThinkingByMessageId((prev) => ({
              ...prev,
              [addedAssistant.id]: capturedThinking,
            }));
          }
        }
        return null;
      } catch (e) {
        // The backend persisted the user message but produced no assistant
        // message. Refresh so the UI shows the persisted user message, then
        // surface the classified error (FR-003; DATABASE.md §7.2). The error
        // is also returned so the caller can restore the composer draft —
        // frontend state only; nothing here writes or removes history.
        const failure = toCommandError(e);
        await reload();
        setError(failure);
        return failure;
      } finally {
        setSending(false);
        setStreamingText("");
        setStreamingThinking("");
        turnThinkingRef.current = "";
      }
    },
    [conversationId, reload]
  );

  return {
    messages,
    loading,
    error,
    sending,
    streamingText,
    streamingThinking,
    thinkingByMessageId,
    reload: reloadVoid,
    refreshHistory,
    send,
  };
}

function toCommandError(error: unknown): CommandError {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as CommandError).kind === "string" &&
    typeof (error as CommandError).message === "string"
  ) {
    return {
      kind: (error as CommandError).kind,
      message: (error as CommandError).message,
    };
  }
  if (typeof error === "string") return { kind: "unknown", message: error };
  if (error instanceof Error)
    return { kind: "unknown", message: error.message };
  return {
    kind: "unknown",
    message: tr(getLocale(), "common.backendUnreachable"),
  };
}
