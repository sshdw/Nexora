//! Prompt Library IPC area (AC-205): the `prompts` rows (DATABASE.md §7.3)
//! and their CRUD commands (FR-007).

import { invoke } from "./core";

/** One `prompts` row as persisted (DATABASE.md §7.3). */
export interface Prompt {
  id: number;
  title: string;
  content: string;
  created_at: number; // seconds since unix epoch
  updated_at: number; // seconds since unix epoch
}

/** List every saved prompt via `list_prompts`. The backend returns rows in
 * creation order; the Prompt Library screen sorts by `updated_at` locally. */
export function listPrompts(): Promise<Prompt[]> {
  return invoke<Prompt[]>("list_prompts");
}

/** Create a prompt via `create_prompt` and return its schema-assigned id
 * (FR-007; DATABASE.md §7.3). */
export function createPrompt(title: string, content: string): Promise<number> {
  return invoke<number>("create_prompt", { title, content });
}

/** Update a prompt's `title` / `content` via `update_prompt` (FR-007). */
export function updatePrompt(
  id: number,
  title: string,
  content: string
): Promise<void> {
  return invoke<void>("update_prompt", { id, title, content });
}

/** Permanently delete one prompt via `delete_prompt_permanently` (FR-007;
 * Stage 15 #52).
 *
 * The caller shows an in-app `ConfirmDialog` first (`PromptLibraryView.tsx`),
 * then this wrapper mints a single-use, row-bound confirmation id via
 * `confirm_delete_prompt` and consumes it in `delete_prompt_permanently`. */
export async function deletePrompt(id: number): Promise<void> {
  const confirmationId = await invoke<string>("confirm_delete_prompt", { id });
  return invoke<void>("delete_prompt_permanently", {
    id,
    confirmationId,
  });
}
