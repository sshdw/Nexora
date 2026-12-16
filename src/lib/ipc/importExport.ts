//! Import / export IPC area (AC-205): conversation JSON export/import
//! (FR-010, FR-011; commands/import_export.rs) and the VS Code settings +
//! MCP + portable-setup documents (WS-E.2).

import { invoke } from "./core";
import { OP_EXPORT_SETUP, requestConfirmation } from "./confirmations";

// ---- Import / Export (FR-010, FR-011) ---------------------------------
// Thin wrappers over the existing Phase 8 application-layer services,
// already exposed as Tauri commands (commands/import_export.rs).

/** Export one conversation via a Rust-side native OS save dialog
 * (`export_conversation_via_dialog`, FR-010, Stage 15 #52). Read-only
 * against the database; the document preserves persisted message order.
 *
 * The OS save dialog is itself the Rust-side user-presence proof bound to
 * the chosen path, replacing the separate native MessageBox. Cancelling
 * returns `false` without writing; completing the write returns `true`. */
export function exportConversationViaDialog(
  conversationId: number,
  suggestedName: string
): Promise<boolean> {
  return invoke<boolean>("export_conversation_via_dialog", {
    conversationId,
    suggestedName,
  });
}

/** Import one conversation from the `.json` export document at the
 * dialog-picked absolute `path` via `import_conversation`; returns the
 * schema-assigned id of the newly created conversation (FR-011).
 *
 * SEC-01: the document is read BACKEND-side (`.json`-only allowlist, path
 * containment, and the 16 MiB cap fire before any byte is read) — the
 * renderer passes the picked path, never file content, and holds no `fs`
 * plugin grant to read it itself. The backend inserts atomically —
 * validation failure leaves no partial rows behind. */
export function importConversation(path: string): Promise<number> {
  return invoke<number>("import_conversation", { path });
}

// ---- Setup import/export (WS-E.2) --------------------------------------
// VS Code settings + MCP servers import and the portable Nexora setup
// document. Reports echo caller-supplied key names only (never values);
// denials carry fixed-vocabulary reasons.

/** One successfully translated key: source key plus the Nexora key written. */
export interface ImportedEntry {
  source_key: string;
  nexora_key: string;
}

/** One rejected key: source key plus a fixed-vocabulary reason. */
export interface DeniedEntry {
  source_key: string;
  reason: string;
}

/** Per-key outcome of a setup import: translated, skipped (no Nexora
 * counterpart, never guessed), and denied (fixed-vocabulary reason). */
export interface SetupImportReport {
  imported: ImportedEntry[];
  skipped: string[];
  denied: DeniedEntry[];
}

/** Import a VS Code `settings.json` document; returns the per-key report.
 * Only the mappable subset translates (`workbench.colorTheme`); everything
 * else is reported as skipped. */
export function importVscodeSettings(json: string): Promise<SetupImportReport> {
  return invoke<SetupImportReport>("import_vscode_settings", { json });
}

/** Import an MCP servers document (`{ "mcpServers": { ... } }`); returns the
 * per-server report. Validated servers replace the stored `mcp.servers` list. */
export function importMcpServers(json: string): Promise<SetupImportReport> {
  return invoke<SetupImportReport>("import_mcp_servers", { json });
}

/** Export the current Nexora setup (settings plus routing profiles and
 * feature flags) to its portable JSON document.
 *
 * SEC-03: the backend consumes a live single-use confirmation id minted for
 * `export_setup` in the `export` scope — this wrapper mints it through the
 * blocking native OS dialog first, so cancelling at the dialog rejects and
 * nothing is serialized. */
export async function exportSetup(): Promise<string> {
  const confirmationId = await requestConfirmation("export", OP_EXPORT_SETUP);
  return invoke<string>("export_setup", { confirmationId });
}

/** Export the current Nexora setup via a Rust-side native OS save dialog
 * (`export_setup_via_dialog`, WS-E.2, Stage 15 #52).
 *
 * The OS save dialog is itself the Rust-side user-presence proof bound to
 * the chosen path; the destination is never overwritten (the backend refuses
 * an existing file). Cancelling returns `false`; completing the write returns
 * `true`. */
export function exportSetupViaDialog(suggestedName: string): Promise<boolean> {
  return invoke<boolean>("export_setup_via_dialog", { suggestedName });
}

/** Import a portable Nexora setup document; returns the per-key report. */
export function importSetup(json: string): Promise<SetupImportReport> {
  return invoke<SetupImportReport>("import_setup", { json });
}
