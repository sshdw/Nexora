//! Tauri commands over the existing [`ConversationService`]
//! (Phase 10.2 вЂ” Tauri Command Layer).
//!
//! Each command is a thin translation of Tauri inputs/outputs: it delegates to
//! the existing application-layer conversation service and converts its
//! classified errors into safe [`CommandError`] values. No new business logic
//! or repository access lives here.

// Tauri command handlers must take ownership of their deserialized
// arguments: serde cannot borrow into the wire payload, so passing by
// value here is a framework requirement, not a review defect.
#![allow(clippy::needless_pass_by_value)]

use tauri::{AppHandle, Emitter, Manager, State};

use crate::application::agent::service::resolve_effective_effort;
use crate::application::capabilities::resolve_model_capabilities;
use crate::application::conversations::{ConversationService, MessageWithAttachments};
use crate::application::execution::{AiResponse, ReasoningEffort, StreamEvent};
use crate::infrastructure::database::Database;
use crate::infrastructure::repository::conversations::Conversation;

use super::error::{CommandError, ErrorKind};

/// Create a new conversation and return its schema-assigned `id`.
///
/// When `workspace_root` is omitted, the service automatically stamps the
/// active global `agent.workspace_root` (Stage 14 `#35`).
#[tauri::command]
pub(crate) fn create_conversation(
    title: String,
    workspace_root: Option<String>,
    db: State<'_, Database>,
) -> Result<i64, CommandError> {
    ConversationService::new(db.inner())
        .create_with_workspace(&title, workspace_root.as_deref())
        .map_err(Into::into)
}

/// Bind or unbind a conversation's `workspace_root` project tag (Stage 14 `#35`).
#[tauri::command]
pub(crate) fn set_conversation_workspace(
    conversation_id: i64,
    workspace_root: Option<String>,
    db: State<'_, Database>,
) -> Result<Option<String>, CommandError> {
    ConversationService::new(db.inner())
        .set_conversation_workspace(conversation_id, workspace_root.as_deref())
        .map_err(Into::into)
}

/// List all conversations (the conversation history / sidebar list).
#[tauri::command]
pub(crate) fn list_conversations(
    db: State<'_, Database>,
) -> Result<Vec<Conversation>, CommandError> {
    ConversationService::new(db.inner())
        .list()
        .map_err(Into::into)
}

/// Read the message history for one conversation.
#[tauri::command]
pub(crate) fn conversation_history(
    conversation_id: i64,
    db: State<'_, Database>,
) -> Result<Vec<MessageWithAttachments>, CommandError> {
    ConversationService::new(db.inner())
        .history_with_attachments(conversation_id)
        .map_err(Into::into)
}

/// Rename a conversation and emit `"conversation-title-updated"` for instant
/// sidebar/tab symmetry.
#[tauri::command]
pub(crate) fn rename_conversation(
    app: AppHandle,
    id: i64,
    title: String,
    db: State<'_, Database>,
) -> Result<(), CommandError> {
    ConversationService::new(db.inner())
        .rename(id, &title)
        .map_err(CommandError::from)?;
    let _ = app.emit(
        "conversation-title-updated",
        ConversationTitleUpdatedPayload {
            conversation_id: id,
            title,
        },
    );
    Ok(())
}

/// Archive a conversation.
#[tauri::command]
pub(crate) fn archive_conversation(id: i64, db: State<'_, Database>) -> Result<(), CommandError> {
    ConversationService::new(db.inner())
        .archive(id)
        .map_err(Into::into)
}

/// Restore an archived conversation to the active state.
#[tauri::command]
pub(crate) fn restore_conversation(id: i64, db: State<'_, Database>) -> Result<(), CommandError> {
    ConversationService::new(db.inner())
        .restore(id)
        .map_err(Into::into)
}

/// Send a user message to a conversation and return the normalized AI
/// response, which is also persisted as the assistant message. Any draft
/// attachment ids supplied are linked to the created user message before the
/// request is executed (FR-008).
///
/// # Threading (BUG-005 and its regression)
///
/// The send pipeline is deliberately synchronous end to end (`SQLite` through
/// `Mutex<Connection>`, `fs::read` + base64 attachment encoding, and the
/// provider HTTP round trip performed with `reqwest::blocking`). It must run
/// on a **plain thread**:
///
/// - On the main thread it froze the entire UI for the request duration, so
///   the command is declared `async`.
/// - An `async` Tauri command runs on an async-runtime **worker**, which is
///   equally wrong: in debug builds `reqwest::blocking` builds and drops a
///   throwaway tokio shell runtime on the calling thread (`wait.rs::enter`),
///   which panics inside an active runtime вЂ” killing the command task and
///   leaving the frontend invoke promise unresolved forever (the reported
///   "sends hang indefinitely" regression).
///
/// The body therefore moves the whole pipeline onto the runtime's dedicated
/// **blocking pool** via [`tauri::async_runtime::spawn_blocking`]: plain OS
/// threads with no ambient async context, where the blocking stack behaves
/// exactly as on any other thread. The UI stays responsive, no async worker
/// is occupied, and the frontend contract is unchanged вЂ” `invoke` still
/// resolves with the response or rejects with a classified error.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "snake_case")]
struct ConversationTitleUpdatedPayload {
    conversation_id: i64,
    title: String,
}

/// Trigger asynchronous auto-title generation after the first user message in
/// Chat or Agent mode, emitting `"conversation-title-updated"` on success.
pub(crate) fn maybe_spawn_auto_title(
    app: &AppHandle,
    db: &Database,
    conversation_id: i64,
    first_prompt: &str,
    provider: &str,
    model: &str,
) {
    let emit_handle = app.clone();
    crate::application::conversations::spawn_auto_title_generation(
        db.clone(),
        conversation_id,
        first_prompt.to_string(),
        provider.to_string(),
        model.to_string(),
        move |id, title| {
            let _ = emit_handle.emit(
                "conversation-title-updated",
                ConversationTitleUpdatedPayload {
                    conversation_id: id,
                    title,
                },
            );
        },
    );
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "snake_case")]
struct ChatStreamEventFrame {
    conversation_id: i64,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    delta: Option<String>,
}

#[tauri::command]
// Independently named arguments preserve the existing IPC contract.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn send_message(
    app: AppHandle,
    conversation_id: i64,
    content: String,
    provider: String,
    model: String,
    attachment_ids: Vec<i64>,
    effort: Option<String>,
    prompt_references: Option<crate::application::prompt_context::TurnReferences>,
) -> Result<AiResponse, CommandError> {
    // Owned handle so the managed state can be reached from the blocking
    // thread (borrowed `State<'_, _>` cannot cross into `'static` work).
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Database>();
        let prompt_data = if prompt_references
            .as_ref()
            .is_some_and(|refs| !refs.is_empty())
        {
            let root = super::agent::workspace_root(&app, db.inner())?;
            super::prompt_context::admit(
                &app,
                db.inner(),
                conversation_id,
                &root,
                prompt_references.as_ref(),
                true,
            )?
        } else {
            None
        };
        let review = prompt_references
            .as_ref()
            .is_some_and(crate::application::prompt_context::TurnReferences::review);
        if review && (!attachment_ids.is_empty() || content.trim() != "/review") {
            return Err(crate::application::prompt_context::ContextError::Invalid.into());
        }
        let prompt_data = prompt_data.as_deref().map(|selection| {
            use crate::application::conversations::ChatPromptData;
            if review {
                ChatPromptData::GitReview(selection)
            } else {
                ChatPromptData::Selection(selection)
            }
        });
        let effective_effort = effort
            .as_deref()
            .and_then(ReasoningEffort::parse)
            .and_then(|parsed| {
                let candidate = parsed.as_str();
                let caps = resolve_model_capabilities(db.inner(), &provider, &model);
                caps.supported_efforts
                    .iter()
                    .any(|e| e == candidate)
                    .then(|| candidate.to_string())
            })
            .or_else(|| resolve_effective_effort(db.inner(), &provider, &model));
        let emit_handle = app.clone();
        let result: Result<AiResponse, CommandError> = ConversationService::new(db.inner())
            .send_message_with_context(
                conversation_id,
                &content,
                &provider,
                &model,
                &attachment_ids,
                effective_effort.as_deref(),
                prompt_data,
                &|ev| {
                    let frame = match ev {
                        StreamEvent::TextDelta(delta) => Some(ChatStreamEventFrame {
                            conversation_id,
                            kind: "text_delta",
                            delta: Some(delta),
                        }),
                        StreamEvent::ThinkingDelta(delta) => Some(ChatStreamEventFrame {
                            conversation_id,
                            kind: "thinking_delta",
                            delta: Some(delta),
                        }),
                        StreamEvent::ToolCallDelta { .. } => None,
                    };
                    if let Some(payload) = frame {
                        let _ = emit_handle.emit("chat-stream-event", payload);
                    }
                },
            )
            .map_err(Into::into);
        let _ = app.emit(
            "chat-stream-event",
            ChatStreamEventFrame {
                conversation_id,
                kind: "finished",
                delta: None,
            },
        );
        if result.is_ok() {
            // Local usage ledger (counts only): one best-effort tick per
            // sent message — a ledger failure never fails the send.
            crate::application::privacy::record(db.inner(), "message");
            // S11-06: asynchronously generate a concise title after the first
            // user message without blocking the response.
            maybe_spawn_auto_title(
                &app,
                db.inner(),
                conversation_id,
                &content,
                &provider,
                &model,
            );
        }
        result
    })
    .await;
    match outcome {
        Ok(result) => result,
        Err(err) => {
            // Only reachable if the blocking task panicked: report a safe,
            // classified failure instead of leaving the promise dangling.
            log::error!("send_message blocking task failed: {err}");
            Err(CommandError::new(
                ErrorKind::Request,
                "the message could not be processed",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::application::agent::control::CancellationToken;
    use crate::application::execution::{AiMessage, AiRequest, AiRole, ProviderExecutor};
    use crate::infrastructure::providers::openai::{OpenAiExecutor, PROVIDER_NAME};

    /// Regression for the BUG-005 follow-up ("all sends hang indefinitely"):
    /// the send pipeline is synchronous end to end (`SQLite`, attachment file
    /// reads + base64, and a `reqwest::blocking` HTTP round trip) and must
    /// run on the async runtime's dedicated blocking pool вЂ” never on the
    /// main thread (UI freeze) and never directly inside an async worker
    /// (debug-build `reqwest::blocking` panics there while building its
    /// shell runtime, leaving the frontend invoke promise unresolved).
    ///
    /// This drives the exact production scheduling shape of the
    /// `send_message` command вЂ” `spawn_blocking` awaited from the async
    /// runtime вЂ” through a real `reqwest::blocking` round trip against a
    /// local server, proving the blocking stack completes when entered this
    /// way and returns its response to the awaiting command.
    #[test]
    fn send_pipeline_completes_when_run_on_the_runtime_blocking_pool() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let addr = listener.local_addr().expect("local address");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept connection");
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        raw.extend_from_slice(&buf[..n]);
                        if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                }
            }
            // A minimal valid OpenAI-style success body.
            let body = r#"{"model":"gpt-5.6-terra","choices":[{"message":{"content":"pong"}}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            stream.flush().expect("flush response");
        });

        let executor = OpenAiExecutor::with_endpoint(format!("http://{addr}"));
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gpt-5.6-terra".to_string(),
            messages: std::sync::Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "Hello".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };

        // The production scheduling of `send_message`: an async command
        // awaits the whole blocking pipeline moved onto the blocking pool.
        let ai = tauri::async_runtime::block_on(async {
            tauri::async_runtime::spawn_blocking(move || {
                executor.execute(&request, "sk-secret-example", &CancellationToken::new())
            })
            .await
            .expect("blocking task joins without panicking")
            .expect("provider round trip succeeds")
        });
        server.join().expect("server thread joins");

        assert_eq!(ai.content, "pong");
        assert_eq!(ai.model, "gpt-5.6-terra");
    }

    /// Regression for BUG-005 (all sends hang indefinitely): the production
    /// `send_message` path (conversations.rs:131) moves the whole blocking
    /// pipeline - `SQLite`, attachment I/O, and the provider round trip - onto
    /// the runtime blocking pool via `spawn_blocking`, awaited from the async
    /// command. The cancellable transport runs each attempt on the runtime
    /// while the calling thread waits on a channel, so execute is blocking
    /// and must ride `spawn_blocking`: driven directly inside an async-runtime
    /// worker, the blocking wait would starve the very worker the attempt
    /// needs. Pinned here: awaited via `spawn_blocking`, a refused endpoint
    /// completes with a classified error (bounded retries, no hang, no
    /// aborted task) instead of leaving the frontend invoke promise
    /// unresolved forever.
    #[test]
    fn bug005_send_message_spawn_blocking_does_not_starve_runtime() {
        use crate::application::execution::ExecutorError;
        // Unreachable endpoint: refused connections retry per the bounded
        // attempt cap, then classify as Network (two computed backoffs:
        // [1.5, 2.5] s + [3, 5] s).
        let executor = OpenAiExecutor::with_endpoint("http://127.0.0.1:1".to_string());
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gpt-5.6-terra".to_string(),
            messages: std::sync::Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "Hello".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };

        let start = std::time::Instant::now();
        let joined = tauri::async_runtime::block_on(async {
            tauri::async_runtime::spawn_blocking(move || {
                executor.execute(&request, "sk-secret-example", &CancellationToken::new())
            })
            .await
        });
        let elapsed = start.elapsed();

        let result = joined.expect("blocking task must complete, not abort");
        assert!(
            matches!(result, Err(ExecutorError::Network)),
            "refused endpoint must classify as Network, got {result:?}"
        );
        assert!(
            elapsed >= std::time::Duration::from_millis(4_500),
            "retries must wait the computed backoff, elapsed={elapsed:?}"
        );
        assert!(
            elapsed < std::time::Duration::from_secs(30),
            "exhausted retries must stay bounded, elapsed={elapsed:?}"
        );
    }
}
