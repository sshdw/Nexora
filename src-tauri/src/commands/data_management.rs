//! Tauri commands over the existing [`DataManagementService`]
//! (Phase 10.2 — Tauri Command Layer; Phase 9 — Data Management).
//!
//! Every destructive operation requires a live single-use confirmation id
//! bound to the exact operation (and row id where applicable) in the
//! `data_management` scope (FR-013; AC-5; NEX-SEC-004; Stage 15 #52):
//!
//! - `clear_application_data` requires an id minted by `request_confirmation`
//!   after the user accepts a **blocking native OS dialog**.
//! - Single-row deletes (`delete_conversation_permanently`,
//!   `delete_prompt_permanently`) consume a row-bound single-use id minted by
//!   `confirm_delete_conversation` / `confirm_delete_prompt` via
//!   `ConfirmationRegistry::request_inapp` after the user confirms in the
//!   in-app `ConfirmDialog`.
//!
//! Each destructive command forwards the supplied `confirmation_id` verbatim
//! to [`DataManagementService`], which consumes it atomically, verifies the
//! binding, and refuses forged, expired, reused, cross-scope, or
//! different-operation ids. No crashes, cascade deletions, or FTS reindexing
//! happen here: they are delegated to the existing service and database.

// Tauri command handlers must take ownership of their deserialized
// arguments: serde cannot borrow into the wire payload, so passing by
// value here is a framework requirement, not a review defect.
#![allow(clippy::needless_pass_by_value)]

use tauri::State;

use crate::application::agent::checkpoints::CheckpointStore;
use crate::application::confirmations::{
    ConfirmationTarget, ManagedConfirmations, OP_DELETE_CONVERSATION, OP_DELETE_PROMPT,
    SCOPE_DATA_MANAGEMENT,
};
use crate::application::data_management::DataManagementService;
use crate::infrastructure::database::Database;

use super::error::CommandError;

/// Mint a single-use row-bound confirmation id for deleting conversation `id`
/// after the user confirms in the in-app `ConfirmDialog` (Stage 15 #52).
///
/// Delegates to [`ConfirmationRegistry::request_inapp`], which restricts
/// minting strictly to `OP_DELETE_CONVERSATION` / `OP_DELETE_PROMPT` in
/// `SCOPE_DATA_MANAGEMENT`. The returned id is bound to this exact row,
/// single-use, and expires after the registry TTL.
#[tauri::command]
pub(crate) fn confirm_delete_conversation(
    id: i64,
    confirmations: State<'_, ManagedConfirmations>,
) -> Result<String, CommandError> {
    confirmations
        .request_inapp(
            SCOPE_DATA_MANAGEMENT,
            &ConfirmationTarget::for_target(OP_DELETE_CONVERSATION, id),
        )
        .map_err(CommandError::from)
}

/// Mint a single-use row-bound confirmation id for deleting prompt `id` after
/// the user confirms in the in-app `ConfirmDialog` (Stage 15 #52).
///
/// Delegates to [`ConfirmationRegistry::request_inapp`], which restricts
/// minting strictly to `OP_DELETE_CONVERSATION` / `OP_DELETE_PROMPT` in
/// `SCOPE_DATA_MANAGEMENT`. The returned id is bound to this exact row,
/// single-use, and expires after the registry TTL.
#[tauri::command]
pub(crate) fn confirm_delete_prompt(
    id: i64,
    confirmations: State<'_, ManagedConfirmations>,
) -> Result<String, CommandError> {
    confirmations
        .request_inapp(
            SCOPE_DATA_MANAGEMENT,
            &ConfirmationTarget::for_target(OP_DELETE_PROMPT, id),
        )
        .map_err(CommandError::from)
}

/// Permanently delete one conversation (and the messages/attachments that
/// cascade from it). Requires a live `confirmation_id` minted for the
/// data-management scope.
#[tauri::command]
pub(crate) fn delete_conversation_permanently(
    id: i64,
    confirmation_id: String,
    db: State<'_, Database>,
    confirmations: State<'_, ManagedConfirmations>,
    checkpoints: State<'_, CheckpointStore>,
    attachments: State<'_, crate::application::managed_attachments::AttachmentStore>,
) -> Result<(), CommandError> {
    DataManagementService::with_checkpoints(db.inner(), checkpoints.inner().clone())
        .with_attachments(attachments.inner().clone())
        .delete_conversation(id, &confirmation_id, &confirmations)
        .map_err(Into::into)
}

/// Permanently delete one prompt. Requires a live `confirmation_id` minted
/// for the data-management scope.
#[tauri::command]
pub(crate) fn delete_prompt_permanently(
    id: i64,
    confirmation_id: String,
    db: State<'_, Database>,
    confirmations: State<'_, ManagedConfirmations>,
) -> Result<(), CommandError> {
    DataManagementService::new(db.inner())
        .delete_prompt(id, &confirmation_id, &confirmations)
        .map_err(Into::into)
}

/// Clear all local application data (conversations, messages, attachments,
/// prompts, provider metadata, settings). Requires a live `confirmation_id`
/// minted for the data-management scope.
#[tauri::command]
pub(crate) fn clear_application_data(
    confirmation_id: String,
    db: State<'_, Database>,
    confirmations: State<'_, ManagedConfirmations>,
    checkpoints: State<'_, CheckpointStore>,
    attachments: State<'_, crate::application::managed_attachments::AttachmentStore>,
) -> Result<(), CommandError> {
    DataManagementService::with_checkpoints(db.inner(), checkpoints.inner().clone())
        .with_attachments(attachments.inner().clone())
        .clear(&confirmation_id, &confirmations)
        .map_err(Into::into)
}
