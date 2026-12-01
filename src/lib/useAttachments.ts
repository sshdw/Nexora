//! Draft attachment state for the active conversation (FR-008).
//!
//! Thin orchestration over the existing attachment IPC commands
//! (`attach_file`, `list_attachments`, `remove_attachment`) and the native
//! Tauri file picker (`@tauri-apps/plugin-dialog`). The backend is the source
//! of truth: drafts are loaded whole from `list_attachments` whenever the
//! conversation changes or after any mutation, so UI state can never drift
//! from persisted state. Only metadata is handled here — no file content is
//! read or uploaded; the local path stays backend bookkeeping and is never
//! rendered. The file size is derived BACKEND-side from the picked file's own
//! metadata (SEC-01): the renderer forwards the picked path only and holds no
//! `fs` plugin grant to stat the file itself.
//!
//! Picker cancellation (`open` resolving to `null`) is a normal outcome, not
//! an error. Every failure path surfaces the backend's classified
//! [`CommandError`] and never leaves the UI stuck in a busy state.

import { useCallback, useEffect, useRef, useState } from "react";

import { open } from "@tauri-apps/plugin-dialog";

import { guessMimeType } from "./format";
import {
  type Attachment,
  type CommandError,
  attachFile,
  listAttachments,
  removeAttachment,
  saveClipboardImage,
} from "./tauri";
import { getLocale, tr } from "./strings";

const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;

export interface AttachmentsStore {
  /** The conversation's draft attachments (backend order). */
  attachments: Attachment[];
  /** Classified error from a load, attach, or remove operation. */
  error: CommandError | null;
  /** Whether an attach or remove operation is in flight. */
  busy: boolean;
  /** Open the native file picker and attach every selected local file. */
  pickAndAttach: () => Promise<void>;
  /** Attach local filesystem paths (e.g. from drag-and-drop). */
  attachPaths: (paths: readonly string[]) => Promise<void>;
  /** Attach dropped or pasted browser `File` objects (uses native `.path` when available). */
  attachFiles: (files: readonly File[]) => Promise<void>;
  /** Remove one draft attachment (backend + state). */
  remove: (id: number) => Promise<void>;
  /** Re-read the draft list from the backend (used after a send resolves). */
  refresh: () => Promise<void>;
  /** Record or clear an error from an external attachment step (e.g. draft-thread submit). */
  reportError: (cause: unknown) => void;
}

export function useAttachments(
  conversationId: number | null
): AttachmentsStore {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [error, setError] = useState<CommandError | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  // Guards against stale responses after rapid conversation switching: only
  // results for the currently selected conversation may update state.
  const activeConversationRef = useRef<number | null>(null);
  const nextStagedIdRef = useRef<number>(-1);

  const refresh = useCallback(async (): Promise<void> => {
    const requestedId = conversationId;
    if (requestedId === null) {
      setAttachments([]);
      return;
    }
    try {
      const drafts = await listAttachments(requestedId);
      if (activeConversationRef.current !== requestedId) return;
      setAttachments(drafts);
    } catch (e) {
      if (activeConversationRef.current !== requestedId) return;
      setAttachments([]);
      setError(toCommandError(e));
    }
  }, [conversationId]);

  // Load the persisted drafts whenever the conversation is (re)selected.
  useEffect(() => {
    activeConversationRef.current = conversationId;
    setAttachments([]);
    setError(null);
    void refresh();
  }, [conversationId, refresh]);

  const attachPaths = useCallback(
    async (paths: readonly string[]): Promise<void> => {
      if (paths.length === 0) return;
      if (conversationId === null) {
        setError(null);
        const staged: Attachment[] = [];
        for (const filePath of paths) {
          const trimmed = filePath.trim();
          if (!trimmed) continue;
          const fileName = baseName(trimmed);
          const id = nextStagedIdRef.current;
          nextStagedIdRef.current -= 1;
          staged.push({
            id,
            conversation_id: 0,
            message_id: null,
            file_name: fileName,
            file_path: trimmed,
            file_size_bytes: null,
            mime_type: guessMimeType(fileName),
          });
        }
        if (staged.length > 0) {
          setAttachments((prev) => [...prev, ...staged]);
        }
        return;
      }
      setError(null);
      setBusy(true);
      try {
        for (const filePath of paths) {
          const trimmed = filePath.trim();
          if (!trimmed) continue;
          const fileName = baseName(trimmed);
          // SEC-01: the size is derived backend-side from the picked file's own
          // metadata and arrives in the persisted row (reloaded via refresh()
          // below) — the webview never stats the file.
          await attachFile(
            conversationId,
            fileName,
            trimmed,
            guessMimeType(fileName)
          );
        }
        // The backend is the source of truth: reload the whole draft list so
        // the visible order/ids match the persisted rows.
        await refresh();
      } catch (e) {
        setError(toCommandError(e));
        // Still refresh so partially attached files are visible.
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [conversationId, refresh]
  );

  const attachFiles = useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (files.length === 0) return;
      const requestedId = conversationId;
      const paths: string[] = [];
      let sawUnsupportedPathless = false;
      let imageFailure: CommandError | null = null;
      setError(null);
      setBusy(true);
      try {
        for (const file of files) {
          const nativePath = (file as File & { path?: unknown }).path;
          if (typeof nativePath === "string" && nativePath.trim() !== "") {
            paths.push(nativePath.trim());
          } else if (file.type.startsWith("image/")) {
            if (file.size > MAX_CLIPBOARD_IMAGE_BYTES) {
              imageFailure = {
                kind: "invalid_input",
                message: tr(getLocale(), "conv.pasteImageNeedsFile"),
              };
              continue;
            }
            try {
              const buf =
                typeof file.arrayBuffer === "function"
                  ? await file.arrayBuffer()
                  : await new Response(file).arrayBuffer();
              const savedPath = await saveClipboardImage(
                new Uint8Array(buf),
                file.type
              );
              if (activeConversationRef.current !== requestedId) return;
              paths.push(savedPath);
            } catch (e) {
              imageFailure = toCommandError(e);
            }
          } else {
            sawUnsupportedPathless = true;
          }
        }
      } finally {
        setBusy(false);
      }
      if (activeConversationRef.current !== requestedId) return;
      if (paths.length > 0) {
        await attachPaths(paths);
      }
      if (imageFailure && paths.length === 0) {
        setError(imageFailure);
      } else if (sawUnsupportedPathless && paths.length === 0) {
        setError({
          kind: "invalid_input",
          message: tr(getLocale(), "conv.pasteImageNeedsFile"),
        });
      }
    },
    [attachPaths, conversationId]
  );

  const pickAndAttach = useCallback(async (): Promise<void> => {
    setError(null);
    let selection: string | string[] | null = null;
    try {
      // Native OS file picker; local files only, no upload path exists.
      selection = await open({
        multiple: true,
        title: tr(getLocale(), "conv.attachDialogTitle"),
      });
    } catch (e) {
      setError(toCommandError(e));
      return;
    }
    // Cancellation is a normal outcome — nothing to attach.
    if (selection === null) return;

    const paths = Array.isArray(selection) ? selection : [selection];
    await attachPaths(paths);
  }, [attachPaths]);

  const remove = useCallback(
    async (id: number): Promise<void> => {
      if (conversationId === null) {
        setError(null);
        setAttachments((prev) => prev.filter((item) => item.id !== id));
        return;
      }
      setError(null);
      setBusy(true);
      try {
        await removeAttachment(id);
        await refresh();
      } catch (e) {
        setError(toCommandError(e));
      } finally {
        setBusy(false);
      }
    },
    [conversationId, refresh]
  );

  const reportError = useCallback((cause: unknown): void => {
    setError(cause === null ? null : toCommandError(cause));
  }, []);

  return {
    attachments,
    error,
    busy,
    pickAndAttach,
    attachPaths,
    attachFiles,
    remove,
    refresh,
    reportError,
  };
}

/** File name of a picked path, handling Windows and POSIX separators. */
function baseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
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
  // Accepted: the fallback message is built in the locale active when the
  // error fired (transient — cleared on the next retry, so it never pins
  // the UI to a stale language).
  return {
    kind: "unknown",
    message: tr(getLocale(), "common.backendUnreachable"),
  };
}
