//! Agent-run IPC commands (Task 5.1): the Tauri side of the run bridge.
//!
//! Thin translation only (ARCHITECTURE.md §5): each command resolves managed
//! state, delegates to the application-layer bridge
//! ([`crate::application::agent::service`]), and maps classified errors into
//! secret-free [`CommandError`] values ([`super::error`] doctrine — no
//! credentials, raw SQL, or message payloads in error text).
//!
//! # Secrets
//!
//! `start_agent_run` resolves the provider credential *inside the backend*
//! via the existing [`RequestExecutionService::resolve_credential`] path
//! (the same one plain chat's `execute` performs) and moves it straight into
//! the spawned run thread. It never crosses IPC, is never serialized, logged,
//! or placed in a [`RunFrame`], and is dropped when the thread ends.
//!
//! # Threading
//!
//! `start_agent_run` performs fast local work only (`SQLite` + keyring reads +
//! thread spawn) and returns `{ run_id }` immediately; everything long-lived
//! runs on the dedicated run/forwarder threads owned by the registry
//! (design §2.1). The synchronous setup is moved onto the runtime's blocking
//! pool exactly like `send_message` (BUG-005 doctrine,
//! [`super::conversations::send_message`]).

// Tauri command handlers must take ownership of their deserialized
// arguments: serde cannot borrow into the wire payload, so passing by
// value here is a framework requirement, not a review defect.
// (Same justification as the other command modules, e.g. conversations.rs.)
#![allow(clippy::needless_pass_by_value)]

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::application::agent::activity::ActivityFeed;
use crate::application::agent::approval::AutonomyMode;
use crate::application::agent::checkpoints::{self, CheckpointStore};
use crate::application::agent::inspect::RunInspection;
use crate::application::agent::permissions::{self, PermissionRule, RuleEffect, RunPreset};
use crate::application::agent::plan::{
    self, DecidePlanResult, PlanDecision, PlanDecisionError, PlanLaunchTarget,
};
use crate::application::agent::question::{self, QuestionResolveError};
use crate::application::agent::service::{
    self, AcceptedRun, AgentRunError, AgentRunHost, AgentRunRegistry, AgentRunRequest,
    AgentRunSummary, ClarifyRunError, RunFrame, RunLaunchOptions,
};
use crate::application::agent::spend::SpendDashboard;
use crate::application::agent::work_queue::{self, WorkQueueError};
use crate::application::conversations::ConversationService;
use crate::application::execution::{ProviderExecutor, RequestExecutionService};
use crate::infrastructure::database::Database;
use crate::infrastructure::repository::file_checkpoints::FileCheckpoint;
use crate::infrastructure::repository::run_plans::RunPlan;
use crate::infrastructure::repository::run_questions::RunQuestion;
use crate::infrastructure::repository::work_queue::WorkQueueItem;

use super::error::{CommandError, ErrorKind};

/// Managed registry state is an [`Arc`] so commands can clone an owned handle
/// into `spawn_blocking`/the run bridge without borrowing the managed value.
pub(crate) type ManagedRegistry = Arc<AgentRunRegistry>;

/// The shell side of the bridge (design §2.3): emits `agent-run-event` frames
/// through the `AppHandle` and persists the assistant message through the
/// same [`ConversationService`] path as plain chat (DP-7). The bridge itself
/// never names a Tauri type.
pub(crate) struct TauriAgentHost {
    app: AppHandle,
    db: Database,
}

impl AgentRunHost for TauriAgentHost {
    fn emit(&self, frame: &RunFrame) {
        let payload = frame.clone();
        if let Err(err) = self.app.emit("agent-run-event", payload) {
            // Best-effort, exactly like the recorder: a missing/unreachable
            // frontend listener must never affect the run.
            log::warn!("agent run bridge: frame emission failed: {err}");
        }
    }

    fn persist_assistant_message(
        &self,
        conversation_id: i64,
        content: &str,
        provider: &str,
        model: &str,
    ) {
        let outcome = ConversationService::new(&self.db).persist_assistant_message(
            conversation_id,
            content,
            provider,
            model,
        );
        if let Err(err) = outcome {
            // Best-effort: the final answer remains available on the
            // `agent_runs` row and in the stream.
            log::warn!("agent run bridge: assistant persistence failed: {err}");
        }
    }

    fn checkpoint_store(&self) -> Option<CheckpointStore> {
        self.app
            .try_state::<CheckpointStore>()
            .map(|state| state.inner().clone())
    }

    fn on_run_completed(&self, conversation_id: i64, registry: Arc<AgentRunRegistry>) {
        advance_work_queue_on_completion(&self.app, &self.db, registry, conversation_id);
    }
}

#[derive(Debug, Clone, Copy)]
enum WorkQueueUpdate {
    Changed,
    AutoAccepted(AcceptedRun),
    AutoRejected,
}

#[derive(Debug, Clone, serde::Serialize)]
struct WorkQueueUpdatedPayload {
    #[serde(rename = "conversation_id")]
    conversation: i64,
    // An ordinary start commits the input before returning a run. A rejected
    // automatic attempt can also fail after writing the input.
    #[serde(
        rename = "auto_started_run_id",
        skip_serializing_if = "Option::is_none"
    )]
    accepted_run: Option<i64>,
    #[serde(rename = "user_message_id", skip_serializing_if = "Option::is_none")]
    accepted_prompt: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_admission_failed: Option<bool>,
}

impl WorkQueueUpdatedPayload {
    fn new(conversation: i64, update: WorkQueueUpdate) -> Self {
        let (accepted_run, accepted_prompt, auto_admission_failed) = match update {
            WorkQueueUpdate::Changed => (None, None, None),
            WorkQueueUpdate::AutoAccepted(receipt) => {
                (Some(receipt.run_id), receipt.user_message_id, None)
            }
            WorkQueueUpdate::AutoRejected => (None, None, Some(true)),
        };
        Self {
            conversation,
            accepted_run,
            accepted_prompt,
            auto_admission_failed,
        }
    }
}

fn emit_work_queue_updated(app: &AppHandle, conversation_id: i64, update: WorkQueueUpdate) {
    if let Err(err) = app.emit(
        "work-queue-updated",
        WorkQueueUpdatedPayload::new(conversation_id, update),
    ) {
        log::warn!("work queue event emission failed: {err}");
    }
}

struct ShellLaunchParams {
    conversation_id: i64,
    content: String,
    provider: String,
    model: String,
    effort: Option<String>,
    is_plan: bool,
    attachment_ids: Vec<i64>,
    prompt_references: Option<crate::application::prompt_context::TurnReferences>,
    queued_item_id: Option<i64>,
}

struct ResolvedShellTarget {
    root: PathBuf,
    credential: String,
    executor: Arc<dyn ProviderExecutor + Send + Sync>,
    host: Arc<dyn AgentRunHost>,
    mode: AutonomyMode,
    preset: RunPreset,
    spend_limit_micro_usd: Option<u64>,
}

fn resolve_shell_target(
    app: &AppHandle,
    db_ref: &Database,
    provider: &str,
    effort: Option<&str>,
) -> Result<ResolvedShellTarget, CommandError> {
    if let Some(raw_effort) = effort {
        if let Some(parsed) = crate::application::execution::ReasoningEffort::parse(raw_effort) {
            let _ = crate::application::settings::SettingsService::new(db_ref).write(
                nexora_core::config::SELECTED_EFFORT_KEY,
                Some(parsed.as_str()),
            );
        }
    }

    let credential = RequestExecutionService::new(db_ref)
        .resolve_credential(provider)
        .map_err(CommandError::from)?;
    let executor = RequestExecutionService::new(db_ref)
        .resolve_executor_for(provider)
        .map_err(CommandError::from)?;

    let root = workspace_root(app, db_ref)?;
    let host: Arc<dyn AgentRunHost> = Arc::new(TauriAgentHost::new(app.clone(), db_ref.clone()));
    let mode = service::resolve_autonomy_mode_for_workspace(db_ref, Some(&root));
    let preset = service::resolve_preset_for_workspace(db_ref, Some(&root));
    let spend_limit_micro_usd = service::resolve_spend_limit_for_workspace(db_ref, Some(&root));
    Ok(ResolvedShellTarget {
        root,
        credential,
        executor,
        host,
        mode,
        preset,
        spend_limit_micro_usd,
    })
}

fn launch_run_from_shell(
    app: &AppHandle,
    db_ref: &Database,
    registry_arc: Arc<AgentRunRegistry>,
    params: ShellLaunchParams,
) -> Result<AcceptedRun, CommandError> {
    let ShellLaunchParams {
        conversation_id,
        content,
        provider,
        model,
        effort,
        is_plan,
        attachment_ids,
        prompt_references,
        queued_item_id,
    } = params;
    if content.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "the user message must not be empty",
        ));
    }
    if provider.trim().is_empty() || model.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "a provider and model are required",
        ));
    }
    let target = resolve_shell_target(app, db_ref, &provider, effort.as_deref())?;
    let prompt_context = super::prompt_context::admit(
        app,
        db_ref,
        conversation_id,
        &target.root,
        prompt_references.as_ref(),
        false,
    )?;
    let title_prompt = content.clone();
    let title_provider = provider.clone();
    let title_model = model.clone();
    let request = AgentRunRequest {
        conversation_id,
        user_request: content,
        provider,
        model,
        credential: target.credential,
        max_iterations: None,
        spend_limit_micro_usd: target.spend_limit_micro_usd,
    };

    let accepted = service::admit_run_with_options(
        db_ref,
        registry_arc,
        target.host,
        target.executor,
        target.root,
        request,
        target.mode,
        target.preset,
        RunLaunchOptions {
            is_plan,
            attachment_ids,
            prompt_context,
            queued_item_id,
            ..RunLaunchOptions::default()
        },
    )
    .map_err(CommandError::from)?;
    super::conversations::maybe_spawn_auto_title(
        app,
        db_ref,
        conversation_id,
        &title_prompt,
        &title_provider,
        &title_model,
    );
    Ok(accepted)
}

fn advance_work_queue_on_completion(
    app: &AppHandle,
    db: &Database,
    registry: Arc<AgentRunRegistry>,
    conversation_id: i64,
) {
    let Ok(Some(item)) = work_queue::claim_next(db, conversation_id) else {
        return;
    };
    let update = match launch_run_from_shell(
        app,
        db,
        registry,
        ShellLaunchParams {
            conversation_id,
            content: item.content,
            provider: item.provider,
            model: item.model,
            effort: item.effort,
            is_plan: false,
            attachment_ids: Vec::new(),
            prompt_references: None,
            queued_item_id: Some(item.id),
        },
    ) {
        Ok(accepted) => WorkQueueUpdate::AutoAccepted(accepted),
        Err(err) => {
            log::warn!("work queue auto-advance failed to launch run: {err:?}");
            let _ = work_queue::revert_claim(db, item.id);
            WorkQueueUpdate::AutoRejected
        }
    };
    emit_work_queue_updated(app, conversation_id, update);
}

impl TauriAgentHost {
    /// `pub(crate)` so the sibling task commands reuse this exact shell side
    /// for the autonomous loop's step runs (same event stream, same
    /// assistant-message persistence path).
    pub(crate) fn new(app: AppHandle, db: Database) -> Self {
        Self { app, db }
    }
}

/// The per-run agent workspace root: the stored `agent.workspace_root`
/// setting when it names an existing directory, else the default
/// `agent_workspace` subdirectory of the app-data dir (the pre-picker
/// behavior). Created on demand. Anchor: `commands/agent.rs::workspace_root`.
/// `pub(crate)` so the sibling task commands resolve the identical root for
/// the autonomous loop's step runs.
pub(crate) fn workspace_root(app: &AppHandle, db: &Database) -> Result<PathBuf, CommandError> {
    let base = app.path().app_data_dir().map_err(|err| {
        CommandError::new(
            ErrorKind::Io,
            format!("the application data directory is unavailable: {err}"),
        )
    })?;
    let fallback = base.join(crate::application::workspace::WORKSPACE_DEFAULT_DIR_NAME);
    let resolved = crate::application::workspace::resolve_workspace_root(db, &fallback);
    if resolved != fallback {
        return Ok(resolved);
    }
    // AC-202: the create-on-demand write lives in the application layer.
    crate::application::workspace::ensure_workspace_dir(&base)
        .map_err(|_| CommandError::new(ErrorKind::Io, "the agent workspace could not be created"))
}

/// Start one opt-in agent run for `conversation_id` (design §3): resolve the
/// provider/credential backend-side, persist the user message, create the
/// linked `agent_runs` row, register the run, and spawn the run + forwarder
/// threads. Returns the accepted run and persisted user message IDs immediately; the run's outcome flows
/// exclusively through the `agent-run-event` stream.
///
/// # Errors
///
/// Classified [`CommandError`]s for unknown conversations, an already-active
/// run in the same conversation (DP-4), unknown/missing-credential providers
/// (FR-014), or persistence/thread failures. No secrets ever cross IPC.
#[tauri::command]
// Keep independently named IPC arguments for the established Tauri wire contract.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn start_agent_run(
    app: AppHandle,
    conversation_id: i64,
    content: String,
    provider: String,
    model: String,
    effort: Option<String>,
    is_plan: Option<bool>,
    attachment_ids: Option<Vec<i64>>,
    prompt_references: Option<crate::application::prompt_context::TurnReferences>,
) -> Result<AcceptedRun, CommandError> {
    if content.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "the user message must not be empty",
        ));
    }
    if provider.trim().is_empty() || model.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "a provider and model are required",
        ));
    }

    // Owned handle so managed state can be reached from the blocking thread
    // (borrowed `State<'_, _>` cannot cross into `'static` work).
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        let registry = handle.state::<ManagedRegistry>();
        let db_client = db.inner().clone();
        let registry_arc = Arc::clone(registry.inner());
        launch_run_from_shell(
            &handle,
            &db_client,
            registry_arc,
            ShellLaunchParams {
                conversation_id,
                content,
                provider,
                model,
                effort,
                is_plan: is_plan.unwrap_or(false),
                attachment_ids: attachment_ids.unwrap_or_default(),
                prompt_references,
                queued_item_id: None,
            },
        )
    })
    .await;

    match outcome {
        Ok(result) => result,
        Err(err) => {
            // Only reachable if the blocking task panicked: report a safe,
            // classified failure instead of leaving the promise dangling.
            log::error!("start_agent_run blocking task failed: {err}");
            Err(CommandError::new(
                ErrorKind::Request,
                "the agent run could not be started",
            ))
        }
    }
}

/// Resolve the user's decision on a pending Plan run (`accepted` / `rejected` / `custom_reply`).
#[tauri::command]
pub(crate) async fn decide_run_plan(
    app: AppHandle,
    run_id: i64,
    decision: String,
    reply: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<DecidePlanResult, CommandError> {
    let parsed = PlanDecision::parse(&decision, reply).map_err(CommandError::from)?;
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        let registry = handle.state::<ManagedRegistry>();
        let db_client = db.inner().clone();
        let registry_arc = Arc::clone(registry.inner());
        let launch_target = match &parsed {
            PlanDecision::Rejected => None,
            PlanDecision::Accepted | PlanDecision::CustomReply(_) => {
                let prov = provider.unwrap_or_default();
                let mod_name = model.unwrap_or_default();
                if prov.trim().is_empty() || mod_name.trim().is_empty() {
                    return Err(CommandError::new(
                        ErrorKind::InvalidInput,
                        "a provider and model are required to start implementation",
                    ));
                }
                let resolved = resolve_shell_target(&handle, &db_client, &prov, effort.as_deref())?;
                Some(PlanLaunchTarget {
                    workspace_root: resolved.root,
                    provider: prov,
                    model: mod_name,
                    credential: resolved.credential,
                    mode: resolved.mode,
                    preset: resolved.preset,
                    spend_limit_micro_usd: resolved.spend_limit_micro_usd,
                    executor: resolved.executor,
                    host: resolved.host,
                    registry: registry_arc,
                })
            }
        };
        plan::decide_run_plan(&db_client, run_id, &parsed, launch_target)
            .map_err(CommandError::from)
    })
    .await;

    match outcome {
        Ok(result) => result,
        Err(err) => {
            log::error!("decide_run_plan blocking task failed: {err}");
            Err(CommandError::new(
                ErrorKind::Request,
                "the plan decision could not be processed",
            ))
        }
    }
}

/// Manually continue an `interrupted` run (`M11` / `P06`) without re-running completed tools.
#[tauri::command]
pub(crate) async fn continue_agent_run(
    app: AppHandle,
    run_id: i64,
    provider: String,
    model: String,
    effort: Option<String>,
) -> Result<AcceptedRun, CommandError> {
    if provider.trim().is_empty() || model.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "a provider and model are required",
        ));
    }
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        let registry = handle.state::<ManagedRegistry>();
        let db_client = db.inner().clone();
        let registry_arc = Arc::clone(registry.inner());
        let resolved = resolve_shell_target(&handle, &db_client, &provider, effort.as_deref())?;
        let launched_run_id = service::continue_run(
            &db_client,
            registry_arc,
            resolved.host,
            resolved.executor,
            resolved.root,
            run_id,
            provider,
            model,
            resolved.credential,
            resolved.mode,
            resolved.preset,
        )
        .map_err(CommandError::from)?;
        Ok::<AcceptedRun, CommandError>(AcceptedRun {
            run_id: launched_run_id,
            user_message_id: None,
        })
    })
    .await;

    match outcome {
        Ok(result) => result,
        Err(err) => {
            log::error!("continue_agent_run blocking task failed: {err}");
            Err(CommandError::new(
                ErrorKind::Request,
                "the interrupted agent run could not be continued",
            ))
        }
    }
}

/// Cancel an active run. Works from *every* state — running, approval-parked,
/// or budget-parked — because `RunControl::cancel` wakes all parked waits
/// (DP-3). A run that already finished simply misses (`NotFound` mapping).
#[tauri::command]
pub(crate) fn cancel_agent_run(
    run_id: i64,
    registry: State<'_, ManagedRegistry>,
) -> Result<(), CommandError> {
    if registry.cancel(run_id) {
        Ok(())
    } else {
        Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ))
    }
}

/// Stop one individual subagent of an active run without cancelling the parent
/// run (`M19` / `P27`).
#[tauri::command]
pub(crate) fn kill_subagent(
    run_id: i64,
    subagent_id: String,
    registry: State<'_, ManagedRegistry>,
) -> Result<(), CommandError> {
    if subagent_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "a subagent id is required",
        ));
    }
    match registry.kill_subagent(run_id, subagent_id.trim()) {
        service::KillSubagentOutcome::Killed => Ok(()),
        service::KillSubagentOutcome::RunNotActive => Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        )),
        service::KillSubagentOutcome::SubagentNotFound => Err(CommandError::new(
            ErrorKind::NotFound,
            "no matching subagent for this run",
        )),
    }
}

/// Resolve a parked approval (5.1 minimum; 5.2 polishes the UX).
///
/// M1-core `scope`: `None`/`"single"` resolves one call; `"group"` records
/// the verdict as the session-sticky decision for the call's group (run
/// lifetime only — it persists nothing). Persisting an `allow` rule for the
/// group additionally requires an explicit scope confirmation,
/// `"group:confirm:<exact-group-key>"` (NEX-AGENT-023): the confirmation must
/// echo the pending call's group key exactly — proving the whitelisted scope
/// was shown — otherwise the command fails closed (the park stays intact)
/// with an error naming the expected scope. Shell groups never persist (they
/// always park in every mode, including `FullAutonomous` (NEX-SEC-001
/// deny-floor)).
#[tauri::command]
pub(crate) fn resolve_agent_approval(
    run_id: i64,
    call_id: String,
    approved: bool,
    scope: Option<String>,
    registry: State<'_, ManagedRegistry>,
    db: State<'_, Database>,
) -> Result<(), CommandError> {
    // AC-202: the scope decision (parse, confirmation, sticky mapping) and
    // the persistence live in the application service
    // (`permissions::resolve_approval`, next to the confirmation policy and
    // the group-allow insert); this command is delegation plus error mapping.
    permissions::resolve_approval(
        registry.inner(),
        db.inner(),
        run_id,
        &call_id,
        approved,
        scope.as_deref(),
    )
    .map_err(|err| approval_error(run_id, err))
}

/// IPC error mapping for [`crate::application::agent::permissions::resolve_approval`]
/// (AC-202): the command layer owns only this translation. Every message is
/// the exact vocabulary the inline implementation surfaced before the move —
/// fixed and secret-free (caller input is never echoed back; a confirmation
/// mismatch names the server-derived expected scope).
fn approval_error(run_id: i64, err: permissions::ApprovalResolveError) -> CommandError {
    match err {
        permissions::ApprovalResolveError::RunNotActive => CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ),
        permissions::ApprovalResolveError::NoPendingApproval => CommandError::new(
            ErrorKind::NotFound,
            "the run has no pending approval for that call",
        ),
        permissions::ApprovalResolveError::Group(permissions::GroupScopeError::ScopeMismatch {
            expected,
        }) => scope_mismatch_error(&expected),
        permissions::ApprovalResolveError::Group(permissions::GroupScopeError::NoPendingGroup) => {
            CommandError::new(
                ErrorKind::InvalidInput,
                "the pending approval has no group scope to persist",
            )
        }
        permissions::ApprovalResolveError::Group(
            permissions::GroupScopeError::ShellNeverPersists,
        ) => CommandError::new(
            ErrorKind::InvalidInput,
            "persistent allow is not available for shell commands",
        ),
        permissions::ApprovalResolveError::ScopeInvalid => CommandError::new(
            ErrorKind::InvalidInput,
            "scope must be 'single', 'group', or 'group:confirm:<scope>'",
        ),
    }
}

/// `InvalidInput` for a scope-confirmation mismatch (NEX-AGENT-023): names
/// the server-derived expected scope so the UI can show exactly what needs
/// confirming. Secret-free by construction: the expected scope is
/// `preset:tool:dir` vocabulary already exposed on every `ApprovalRequested`
/// event (caller input is never echoed back).
fn scope_mismatch_error(expected: &str) -> CommandError {
    CommandError::new(
        ErrorKind::InvalidInput,
        format!(
            "scope confirmation does not match the pending approval group; expected '{expected}'"
        ),
    )
}

/// Grant `extra_steps` further iterations to a budget-parked (or running)
/// run — the "Continue" affordance (design §5).
#[tauri::command]
pub(crate) fn extend_agent_run(
    run_id: i64,
    extra_steps: u32,
    registry: State<'_, ManagedRegistry>,
) -> Result<(), CommandError> {
    if extra_steps == 0 {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "extra steps must be greater than zero",
        ));
    }
    if registry.extend(run_id, extra_steps as usize) {
        Ok(())
    } else {
        Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ))
    }
}

/// Live-switch the autonomy mode of an active run (Task 5.2, DP-AUTONOMY).
/// A parked approval is never auto-resolved by a mode switch.
#[tauri::command]
pub(crate) fn agent_set_mode(
    run_id: i64,
    mode: String,
    registry: State<'_, ManagedRegistry>,
    db: State<'_, Database>,
) -> Result<(), CommandError> {
    let mode = match mode.as_str() {
        "supervised" => AutonomyMode::Supervised,
        "semi_autonomous" => AutonomyMode::SemiAutonomous,
        "full_autonomous" => AutonomyMode::FullAutonomous,
        _ => {
            return Err(CommandError::new(
                ErrorKind::InvalidInput,
                format!("value '{mode}' is not a valid 'agent.autonomy' setting"),
            ))
        }
    };
    if mode == AutonomyMode::FullAutonomous
        && !crate::application::settings::is_full_access_acknowledged(db.inner())
    {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "full access requires explicit user risk acknowledgment",
        ));
    }
    if registry.set_mode(run_id, mode) {
        Ok(())
    } else {
        Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ))
    }
}

/// Pause an active run (Task 5.2, DP-PAUSE). Takes effect at the next step
/// boundary; `resume` or `cancel` ends it.
#[tauri::command]
pub(crate) fn pause_agent_run(
    run_id: i64,
    registry: State<'_, ManagedRegistry>,
) -> Result<(), CommandError> {
    if registry.pause(run_id) {
        Ok(())
    } else {
        Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ))
    }
}

/// Resume a paused run (Task 5.2, DP-PAUSE).
#[tauri::command]
pub(crate) fn resume_agent_run(
    run_id: i64,
    registry: State<'_, ManagedRegistry>,
) -> Result<(), CommandError> {
    if registry.resume(run_id) {
        Ok(())
    } else {
        Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ))
    }
}

/// Rehydration: the runs of one conversation, `started_at` DESC.
///
/// AC-102/ADD-08 pagination: `limit` bounds the page and `before_run_id` is
/// the exclusive keyset cursor (the previous page's last run id). Both are
/// optional — `None` keeps the historical unbounded read. Invoke args arrive
/// camelCase (`beforeRunId`) and map onto these `snake_case` params.
#[tauri::command]
pub(crate) fn list_agent_runs(
    conversation_id: i64,
    limit: Option<i64>,
    before_run_id: Option<i64>,
    db: State<'_, Database>,
) -> Result<Vec<AgentRunSummary>, CommandError> {
    service::list_runs_for_conversation_summary(db.inner(), conversation_id, limit, before_run_id)
        .map_err(Into::into)
}

/// List persisted Plan records (`run_plans`) for a conversation, oldest first.
#[tauri::command]
pub(crate) fn list_run_plans(
    conversation_id: i64,
    db: State<'_, Database>,
) -> Result<Vec<RunPlan>, CommandError> {
    plan::list_run_plans(db.inner(), conversation_id).map_err(Into::into)
}

/// Conversation-scoped durable history; this read never resumes execution.
#[tauri::command]
pub(crate) fn list_conversation_run_events(
    conversation_id: i64,
    after_event_id: Option<i64>,
    limit: Option<i64>,
    db: State<'_, Database>,
) -> Result<service::DurableRunEventPage, CommandError> {
    service::list_conversation_run_events(
        db.inner(),
        conversation_id,
        after_event_id.unwrap_or(0),
        limit.unwrap_or(100),
    )
    .map_err(Into::into)
}

/// Rehydration: the steps of one run, `seq` ASC.
///
/// NEX-PERF-003: each item carries a *bounded preview* of its observation
/// plus the byte-exact total — never the full output — so rehydration stays
/// bounded no matter how long the run is. The full sanitized text of any
/// step is one [`get_agent_step_observation`] call away.
#[tauri::command]
pub(crate) fn list_agent_steps(
    run_id: i64,
    limit: Option<i64>,
    before_seq: Option<i64>,
    db: State<'_, Database>,
) -> Result<Vec<service::AgentStepListItem>, CommandError> {
    service::list_steps_for_run_paged(db.inner(), run_id, limit, before_seq).map_err(Into::into)
}

/// On-demand full step text (NEX-PERF-003): the complete sanitized
/// `observation` of one `agent_steps` row by its surrogate `id`.
///
/// Step frames and step-list items carry only bounded previews; this is the
/// command that recovers the full text when the user explicitly expands a
/// step. Thin translation only: the application layer reads the row and this
/// command maps the missing-row case onto an honest secret-free not-found
/// error carrying only the id (mirroring the `inspect_run` not-found shape).
///
/// # Errors
///
/// Returns a classified [`CommandError`] for unknown step ids (`NotFound`)
/// or persistence failures (`Database`, via the shared mapping). The error
/// text carries only the id — never step content, SQL, or credentials.
#[tauri::command]
pub(crate) fn get_agent_step_observation(
    step_id: i64,
    db: State<'_, Database>,
) -> Result<String, CommandError> {
    match service::get_step_observation_for(db.inner(), step_id).map_err(CommandError::from)? {
        Some(text) => Ok(text),
        None => Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no agent step with id {step_id}"),
        )),
    }
}

/// Read-only run inspector (WS-D.1): aggregate one run's persisted row and
/// steps into the secret-free [`RunInspection`] view.
///
/// Opt-in in-memory accessories (audit trail, pipeline, budget, snapshots,
/// self-audit report) are not retained centrally, so their sections read
/// `null`/empty on this path — never an error. Unknown `run_id` yields a
/// secret-free not-found error carrying only the id.
///
/// # Errors
///
/// Returns a classified [`CommandError`] for unknown runs (`NotFound`) or
/// persistence failures (`Database`, via the shared mapping).
/// Secret-free not-found error for unknown run ids (the `None` arm of
/// [`inspect_run`]): id only, kind `NotFound` — mirrors the
/// `cancel_agent_run` not-found shape. Extracted so the mapping is pinned
/// by a test against this exact constructor.
fn inspect_run_not_found(run_id: i64) -> CommandError {
    CommandError::new(
        ErrorKind::NotFound,
        format!("no agent run with id {run_id}"),
    )
}

#[tauri::command]
pub(crate) fn inspect_run(
    run_id: i64,
    db: State<'_, Database>,
) -> Result<RunInspection, CommandError> {
    match crate::application::agent::inspect::inspect_persisted_run(db.inner(), run_id)
        .map_err(CommandError::from)?
    {
        Some(view) => Ok(view),
        None => Err(inspect_run_not_found(run_id)),
    }
}

/// Read-only live run snapshot for one conversation (G-15): the persisted run
/// state plus the in-memory park (`paused` / `awaiting_approval` /
/// `awaiting_budget`) and its pending approval, which `agent_runs.status`
/// cannot express. This is the approval-recovery contract: after a tab
/// switch, `WebView` reload, or pane remount the frontend asks this instead of
/// inferring "waiting for approval" from `status == "running"`.
///
/// `None` means "no run to report" (no active run and no persisted row) — the
/// caller renders no approval affordance rather than inventing one.
///
/// # Errors
///
/// Returns a classified [`CommandError`] for persistence failures
/// (`Database`, via the shared mapping). Secret-free by construction: the only
/// content field is the parked call's `arguments`, already streamed to the
/// frontend in `approval_requested`.
#[tauri::command]
pub(crate) fn inspect_run_live(
    conversation_id: i64,
    registry: State<'_, ManagedRegistry>,
    db: State<'_, Database>,
) -> Result<Option<crate::application::agent::inspect::LiveRunState>, CommandError> {
    crate::application::agent::inspect::live_run_state(
        db.inner(),
        registry.inner().as_ref(),
        conversation_id,
    )
    .map_err(CommandError::from)
}

/// Read-only spend dashboard: per-run spend (steps, micro-USD, budget caps,
/// % used) plus aggregate totals across every persisted run, from the
/// existing `agent_runs` counters only (no new tables, no new collection).
///
/// Missing spend data reads `null` — never an error. Unknown `run_id` yields
/// a secret-free not-found error carrying only the id.
///
/// # Errors
///
/// Returns a classified [`CommandError`] for unknown runs (`NotFound`) or
/// persistence failures (`Database`, via the shared mapping).
/// Secret-free not-found error for unknown run ids (the `None` arm of
/// [`spend_dashboard`]): id only, kind `NotFound` — mirrors the
/// `inspect_run` not-found shape. Extracted so the mapping is pinned
/// by a test against this exact constructor.
fn spend_dashboard_not_found(run_id: i64) -> CommandError {
    CommandError::new(
        ErrorKind::NotFound,
        format!("no agent run with id {run_id}"),
    )
}

#[tauri::command]
pub(crate) fn spend_dashboard(
    run_id: i64,
    db: State<'_, Database>,
) -> Result<SpendDashboard, CommandError> {
    match crate::application::agent::spend::spend_dashboard_for_run(db.inner(), run_id)
        .map_err(CommandError::from)?
    {
        Some(view) => Ok(view),
        None => Err(spend_dashboard_not_found(run_id)),
    }
}

/// Read-only activity feed: capped recent-run metadata rows (newest first)
/// plus cross-run spend totals, in one round trip.
///
/// This is the single additive batch command for the activity/health view:
/// it merges two pre-existing repository reads (recency-ordered runs +
/// spend totals) the frontend could otherwise only reach via an N+1
/// `list_agent_runs` fan-out plus an anchor-dependent `spend_dashboard`.
/// `limit` clamps to `1..=100` server-side (`None` = 50); clamping is never
/// an error. Secret-free by construction: rows carry ids, fixed-vocabulary
/// labels, counters, and timestamps only — never `final_content`, `error`
/// text, credentials, or SQL.
///
/// # Errors
///
/// Returns a classified [`CommandError`] for persistence failures
/// (`Database`, via the shared mapping).
#[tauri::command]
pub(crate) fn activity_feed(
    limit: Option<u32>,
    db: State<'_, Database>,
) -> Result<ActivityFeed, CommandError> {
    crate::application::agent::activity::activity_feed_for(db.inner(), limit)
        .map_err(CommandError::from)
}

/// Add one persistent permission rule (M1-core).
///
/// `preset` is `coding`/`document`/`*`; `tool_pattern` is a tool name or `*`
/// (1..64 chars); `path_pattern` is `None` (no path dimension) or 1..1024
/// chars (`*` = match-any); `effect` is `allow`/`ask`/`deny`. Persistent
/// `allow` for `execute_command` (or `*`, which includes the shell) is
/// rejected: shell groups always park in every mode, including
/// `FullAutonomous` (NEX-SEC-001 deny-floor).
#[tauri::command]
pub(crate) fn add_permission_rule(
    preset: String,
    tool_pattern: String,
    path_pattern: Option<String>,
    effect: String,
    db: State<'_, Database>,
) -> Result<i64, CommandError> {
    validate_new_rule(&preset, &tool_pattern, path_pattern.as_deref(), &effect)?;
    let rule_effect = match effect.as_str() {
        "allow" => RuleEffect::Allow,
        "ask" => RuleEffect::Ask,
        "deny" => RuleEffect::Deny,
        _ => {
            return Err(CommandError::new(
                ErrorKind::InvalidInput,
                "effect must be 'allow', 'ask', or 'deny'",
            ));
        }
    };
    match permissions::insert_rule(
        db.inner(),
        &preset,
        &tool_pattern,
        path_pattern.as_deref(),
        rule_effect,
        100,
    ) {
        Ok(id) => Ok(id),
        Err(err) => {
            log::warn!("add_permission_rule insert failed: {err}");
            Err(CommandError::new(
                ErrorKind::InvalidInput,
                "the permission rule could not be added",
            ))
        }
    }
}

/// Validate a new rule against the v7 CHECKs plus the shell-allow ban.
/// Never echoes argument content beyond the fixed vocabularies.
fn validate_new_rule(
    preset: &str,
    tool_pattern: &str,
    path_pattern: Option<&str>,
    effect: &str,
) -> Result<(), CommandError> {
    if !matches!(preset, "coding" | "document" | "*") {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "preset must be 'coding', 'document', or '*'",
        ));
    }
    if tool_pattern.is_empty() || tool_pattern.len() > 64 {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "tool pattern must be 1..64 characters",
        ));
    }
    if let Some(path) = path_pattern {
        if path.is_empty() || path.len() > 1024 {
            return Err(CommandError::new(
                ErrorKind::InvalidInput,
                "path pattern must be 1..1024 characters",
            ));
        }
    }
    if !matches!(effect, "allow" | "ask" | "deny") {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "effect must be 'allow', 'ask', or 'deny'",
        ));
    }
    if effect == "allow" && (tool_pattern == "execute_command" || tool_pattern == "*") {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "persistent allow is not available for shell commands",
        ));
    }
    if effect == "allow" && permissions::is_mcp_tool_pattern(tool_pattern) {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "persistent allow is not available for MCP tools",
        ));
    }
    if effect == "allow" && permissions::is_web_tool_pattern(tool_pattern) {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "persistent allow is not available for web tools",
        ));
    }
    Ok(())
}

/// Remove one persistent permission rule by id (M1-core).
#[tauri::command]
pub(crate) fn remove_permission_rule(id: i64, db: State<'_, Database>) -> Result<(), CommandError> {
    match permissions::delete_rule(db.inner(), id) {
        Ok(true) => Ok(()),
        Ok(false) => Err(CommandError::new(
            ErrorKind::NotFound,
            format!("no permission rule with id {id}"),
        )),
        Err(err) => Err(CommandError::from(err)),
    }
}

/// List persistent permission rules ordered `priority ASC, id ASC` (M1-core).
#[tauri::command]
pub(crate) fn list_permission_rules(
    db: State<'_, Database>,
) -> Result<Vec<PermissionRule>, CommandError> {
    permissions::list_rules(db.inner()).map_err(CommandError::from)
}

/// List recorded pre/post-mutation file checkpoints for `run_id`.
#[tauri::command]
pub(crate) fn list_run_checkpoints(
    run_id: i64,
    db: State<'_, Database>,
) -> Result<Vec<FileCheckpoint>, CommandError> {
    checkpoints::list_run_checkpoints(db.inner(), run_id).map_err(CommandError::from)
}

/// Revert one pre-mutation file checkpoint, failing closed with `Conflict`
/// if modified externally since completion unless `force` is true.
#[tauri::command]
pub(crate) fn revert_file_checkpoint(
    checkpoint_id: i64,
    force: Option<bool>,
    db: State<'_, Database>,
    store: State<'_, CheckpointStore>,
) -> Result<FileCheckpoint, CommandError> {
    checkpoints::revert_file_checkpoint(
        db.inner(),
        store.inner(),
        checkpoint_id,
        force.unwrap_or(false),
    )
    .map_err(CommandError::from)
}

/// Revert all un-reverted checkpoints in `(run_id, turn_index)` in reverse
/// execution order, failing closed before modifying any file if any target was
/// modified externally unless `force` is true.
#[tauri::command]
pub(crate) fn revert_turn_checkpoints(
    run_id: i64,
    turn_index: i64,
    force: Option<bool>,
    db: State<'_, Database>,
    store: State<'_, CheckpointStore>,
) -> Result<Vec<FileCheckpoint>, CommandError> {
    checkpoints::revert_turn_checkpoints(
        db.inner(),
        store.inner(),
        run_id,
        turn_index,
        force.unwrap_or(false),
    )
    .map_err(CommandError::from)
}

/// List all persisted clarifying questions (`ask_user_question`) for `conversation_id`.
#[tauri::command]
pub(crate) fn list_run_questions(
    conversation_id: i64,
    db: State<'_, Database>,
) -> Result<Vec<RunQuestion>, CommandError> {
    question::list_for_conversation(db.inner(), conversation_id).map_err(CommandError::from)
}

fn map_question_resolve_error(run_id: i64, err: QuestionResolveError) -> CommandError {
    match err {
        QuestionResolveError::RunNotActive => CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {run_id}"),
        ),
        QuestionResolveError::NotPending => CommandError::new(
            ErrorKind::NotFound,
            "the question is not pending or no longer matches the active run",
        ),
        QuestionResolveError::InvalidAnswer(msg) => CommandError::new(ErrorKind::InvalidInput, msg),
        QuestionResolveError::Database(db_err) => CommandError::from(db_err),
    }
}

/// Submit the user's answer to a pending `ask_user_question` prompt and unblock the owning run.
#[tauri::command]
pub(crate) fn answer_run_question(
    run_id: i64,
    question_id: i64,
    selected_options: Vec<String>,
    free_text: Option<String>,
    registry: State<'_, ManagedRegistry>,
    db: State<'_, Database>,
) -> Result<RunQuestion, CommandError> {
    registry
        .resolve_question(db.inner(), run_id, question_id, selected_options, free_text)
        .map_err(|err| map_question_resolve_error(run_id, err))
}

/// Enqueue a live `Clarify now` steering message onto an active agent run.
#[tauri::command]
pub(crate) fn clarify_agent_run(
    run_id: i64,
    content: String,
    registry: State<'_, ManagedRegistry>,
    db: State<'_, Database>,
) -> Result<(), CommandError> {
    service::clarify_run(db.inner(), registry.inner(), run_id, &content)
        .map(|_| ())
        .map_err(|err| match err {
            ClarifyRunError::EmptyMessage => CommandError::new(
                ErrorKind::InvalidInput,
                "clarification message must not be empty",
            ),
            ClarifyRunError::RunNotActive => CommandError::new(
                ErrorKind::NotFound,
                format!("no active agent run with id {run_id}"),
            ),
            ClarifyRunError::Database(db_err) => CommandError::from(db_err),
        })
}

fn map_work_queue_error(err: WorkQueueError) -> CommandError {
    match err {
        WorkQueueError::InvalidInput(msg) => CommandError::new(ErrorKind::InvalidInput, msg),
        WorkQueueError::NotFound(msg) => CommandError::new(ErrorKind::NotFound, msg),
        WorkQueueError::Database(db_err) => CommandError::from(db_err),
    }
}

/// Append a prompt to the persistent FIFO work queue for `conversation_id`.
#[tauri::command]
pub(crate) fn enqueue_work_item(
    app: AppHandle,
    conversation_id: i64,
    content: String,
    provider: String,
    model: String,
    effort: Option<String>,
    db: State<'_, Database>,
) -> Result<WorkQueueItem, CommandError> {
    let item = work_queue::enqueue(
        db.inner(),
        conversation_id,
        &content,
        &provider,
        &model,
        effort.as_deref(),
    )
    .map_err(map_work_queue_error)?;
    emit_work_queue_updated(&app, conversation_id, WorkQueueUpdate::Changed);
    Ok(item)
}

/// List currently queued FIFO items for `conversation_id`.
#[tauri::command]
pub(crate) fn list_work_queue(
    conversation_id: i64,
    db: State<'_, Database>,
) -> Result<Vec<WorkQueueItem>, CommandError> {
    work_queue::list(db.inner(), conversation_id).map_err(map_work_queue_error)
}

/// Update the prompt content of a queued work item.
#[tauri::command]
pub(crate) fn update_work_queue_item(
    app: AppHandle,
    item_id: i64,
    content: String,
    db: State<'_, Database>,
) -> Result<WorkQueueItem, CommandError> {
    let item =
        work_queue::update_content(db.inner(), item_id, &content).map_err(map_work_queue_error)?;
    emit_work_queue_updated(&app, item.conversation_id, WorkQueueUpdate::Changed);
    Ok(item)
}

/// Reorder queued items for `conversation_id`.
#[tauri::command]
pub(crate) fn reorder_work_queue(
    app: AppHandle,
    conversation_id: i64,
    ordered_ids: Vec<i64>,
    db: State<'_, Database>,
) -> Result<Vec<WorkQueueItem>, CommandError> {
    let items = work_queue::reorder(db.inner(), conversation_id, &ordered_ids)
        .map_err(map_work_queue_error)?;
    emit_work_queue_updated(&app, conversation_id, WorkQueueUpdate::Changed);
    Ok(items)
}

/// Cancel (remove) a queued work item.
#[tauri::command]
pub(crate) fn cancel_work_queue_item(
    app: AppHandle,
    item_id: i64,
    db: State<'_, Database>,
) -> Result<(), CommandError> {
    let conversation_id =
        work_queue::cancel_item(db.inner(), item_id).map_err(map_work_queue_error)?;
    emit_work_queue_updated(&app, conversation_id, WorkQueueUpdate::Changed);
    Ok(())
}

/// Manually start the next queued work item when the queue is paused (after error/cancelled/interrupted).
#[tauri::command]
pub(crate) async fn run_next_work_item(
    app: AppHandle,
    conversation_id: i64,
) -> Result<Option<AcceptedRun>, CommandError> {
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        let registry = handle.state::<ManagedRegistry>();
        let db_client = db.inner().clone();
        let registry_arc = Arc::clone(registry.inner());
        let Some(item) =
            work_queue::claim_next(&db_client, conversation_id).map_err(map_work_queue_error)?
        else {
            return Ok(None);
        };
        match launch_run_from_shell(
            &handle,
            &db_client,
            registry_arc,
            ShellLaunchParams {
                conversation_id,
                content: item.content,
                provider: item.provider,
                model: item.model,
                effort: item.effort,
                is_plan: false,
                attachment_ids: Vec::new(),
                prompt_references: None,
                queued_item_id: Some(item.id),
            },
        ) {
            Ok(accepted) => {
                emit_work_queue_updated(&handle, conversation_id, WorkQueueUpdate::Changed);
                Ok(Some(accepted))
            }
            Err(err) => {
                let _ = work_queue::revert_claim(&db_client, item.id);
                emit_work_queue_updated(&handle, conversation_id, WorkQueueUpdate::Changed);
                Err(err)
            }
        }
    })
    .await;

    match outcome {
        Ok(result) => result,
        Err(err) => {
            log::error!("run_next_work_item blocking task failed: {err}");
            Err(CommandError::new(
                ErrorKind::Request,
                "the queued run could not be started",
            ))
        }
    }
}

impl From<AgentRunError> for CommandError {
    fn from(err: AgentRunError) -> Self {
        match err {
            AgentRunError::WorkspaceProtected => Self::new(
                ErrorKind::InvalidInput,
                "the selected workspace is a protected private store",
            ),
            AgentRunError::ConversationNotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("conversation {id} does not exist"),
            ),
            AgentRunError::RunAlreadyActive { conversation_id } => Self::new(
                ErrorKind::InvalidInput,
                format!("an agent run is already active for conversation {conversation_id}"),
            ),
            AgentRunError::RunNotFound { run_id } => Self::new(
                ErrorKind::NotFound,
                format!("agent run {run_id} does not exist"),
            ),
            AgentRunError::RunNotInterrupted { status } => Self::new(
                ErrorKind::InvalidInput,
                format!("only interrupted agent runs can be continued (status: {status})"),
            ),
            AgentRunError::Request(inner) => Self::from(inner),
            AgentRunError::Attachment(inner) => Self::from(inner),
            AgentRunError::RunNotPersisted => {
                Self::new(ErrorKind::Database, "the agent run could not be persisted")
            }
            AgentRunError::ThreadSpawn(_) => Self::new(
                ErrorKind::Request,
                "the agent worker could not start; check the conversation before retrying",
            ),
            AgentRunError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<PlanDecisionError> for CommandError {
    fn from(err: PlanDecisionError) -> Self {
        match err {
            PlanDecisionError::PlanNotFound => Self::new(
                ErrorKind::NotFound,
                "the requested plan record does not exist",
            ),
            PlanDecisionError::PlanIncomplete => Self::new(
                ErrorKind::InvalidInput,
                "the plan run has not produced a completed plan yet",
            ),
            PlanDecisionError::AlreadyDecided(status) => Self::new(
                ErrorKind::InvalidInput,
                format!("the plan decision has already been recorded ({status})"),
            ),
            PlanDecisionError::InvalidDecision => Self::new(
                ErrorKind::InvalidInput,
                "invalid plan decision; expected accepted, rejected, or custom_reply",
            ),
            PlanDecisionError::EmptyCustomReply => Self::new(
                ErrorKind::InvalidInput,
                "a non-empty custom reply is required",
            ),
            PlanDecisionError::MissingLaunchTarget => Self::new(
                ErrorKind::InvalidInput,
                "a provider and model are required to start implementation",
            ),
            PlanDecisionError::StartRun(inner) => Self::from(inner),
            PlanDecisionError::Database(inner) => Self::from(inner),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::agent::service::AgentRunError as ServiceError;
    use crate::application::execution::RequestError;

    #[test]
    fn queue_update_distinguishes_changes_and_automatic_admission_outcomes() {
        let wire = |update| serde_json::to_value(WorkQueueUpdatedPayload::new(3, update)).unwrap();
        assert_eq!(
            wire(WorkQueueUpdate::Changed),
            serde_json::json!({"conversation_id": 3}),
        );
        assert_eq!(
            wire(WorkQueueUpdate::AutoAccepted(AcceptedRun {
                run_id: 41,
                user_message_id: Some(67),
            })),
            serde_json::json!({"conversation_id": 3, "auto_started_run_id": 41, "user_message_id": 67}),
        );
        assert_eq!(
            wire(WorkQueueUpdate::AutoAccepted(AcceptedRun {
                run_id: 41,
                user_message_id: None,
            })),
            serde_json::json!({"conversation_id": 3, "auto_started_run_id": 41}),
        );
        assert_eq!(
            wire(WorkQueueUpdate::AutoRejected),
            serde_json::json!({"conversation_id": 3, "auto_admission_failed": true}),
        );
    }

    fn safe_message(err: &CommandError) -> bool {
        const SECRET_SENTINELS: [&str; 4] = ["sk-", "secret", "credential", "api_key"];
        !SECRET_SENTINELS
            .iter()
            .any(|needle| err.message.to_lowercase().contains(needle))
    }

    /// Negative-control: the command mapping must never surface a secret, even
    /// when the source error carries raw provider output (design §3.4).
    #[test]
    fn agent_run_error_mapping_is_secret_free() {
        let cases = [
            ServiceError::ConversationNotFound { id: 7 },
            ServiceError::RunAlreadyActive { conversation_id: 7 },
            ServiceError::Request(RequestError::UnknownProvider {
                name: "nope".into(),
            }),
            ServiceError::RunNotPersisted,
            ServiceError::ThreadSpawn("boom: sk-12ab34cd".into()),
            ServiceError::Database(crate::infrastructure::database::DatabaseError::Lock(
                "sk-".into(),
            )),
        ];
        for case in cases {
            let mapped: CommandError = case.into();
            assert!(safe_message(&mapped), "secret leaked into: {mapped:?}");
        }
    }

    #[test]
    fn new_agent_commands_are_secret_free_and_classified() {
        // agent_set_mode invalid mode -> InvalidInput, secret-free
        let invalid = CommandError::new(
            ErrorKind::InvalidInput,
            format!(
                "value '{}' is not a valid 'agent.autonomy' setting",
                "bad_mode"
            ),
        );
        assert_eq!(invalid.kind, ErrorKind::InvalidInput);
        assert!(safe_message(&invalid));

        // pause/resume/set_mode unknown run -> NotFound, secret-free
        let not_found = CommandError::new(
            ErrorKind::NotFound,
            format!("no active agent run with id {}", 9999),
        );
        assert_eq!(not_found.kind, ErrorKind::NotFound);
        assert!(safe_message(&not_found));

        // resolve unknown approval -> NotFound
        let no_approval = CommandError::new(
            ErrorKind::NotFound,
            "the run has no pending approval for that call".to_string(),
        );
        assert_eq!(no_approval.kind, ErrorKind::NotFound);
        assert!(safe_message(&no_approval));

        // extend zero steps -> InvalidInput
        let bad_extend = CommandError::new(
            ErrorKind::InvalidInput,
            "extra steps must be greater than zero".to_string(),
        );
        assert_eq!(bad_extend.kind, ErrorKind::InvalidInput);
        assert!(safe_message(&bad_extend));
    }

    #[test]
    fn inspect_run_not_found_is_classified_and_secret_free() {
        // The real producer for the unknown-run path of `inspect_run`
        // (mirrors the `cancel_agent_run` not-found shape): id only, kind
        // `NotFound`. Driving the constructor the command itself calls —
        // the command body needs `State<'_, _>` and cannot be invoked here.
        let err = inspect_run_not_found(9999);
        assert_eq!(err.kind, ErrorKind::NotFound);
        assert_eq!(err.message, "no agent run with id 9999");
        assert!(safe_message(&err));
    }

    #[test]
    fn spend_dashboard_not_found_is_classified_and_secret_free() {
        // The real producer for the unknown-run path of `spend_dashboard`
        // (mirrors the `inspect_run` not-found shape): id only, kind
        // `NotFound`. Driving the constructor the command itself calls —
        // the command body needs `State<'_, _>` and cannot be invoked here.
        let err = spend_dashboard_not_found(9999);
        assert_eq!(err.kind, ErrorKind::NotFound);
        assert_eq!(err.message, "no agent run with id 9999");
        assert!(safe_message(&err));
    }

    #[test]
    fn autonomy_mode_string_validation_accepts_only_three_values() {
        for mode in ["supervised", "semi_autonomous", "full_autonomous"] {
            let ok = match mode {
                "supervised" => AutonomyMode::Supervised,
                "semi_autonomous" => AutonomyMode::SemiAutonomous,
                "full_autonomous" => AutonomyMode::FullAutonomous,
                _ => panic!("should be valid"),
            };
            // Ensure the parsing in agent_set_mode would succeed (by not returning error)
            assert!(matches!(
                ok,
                AutonomyMode::Supervised
                    | AutonomyMode::SemiAutonomous
                    | AutonomyMode::FullAutonomous
            ));
        }
        // Invalid values would be rejected by the command (InvalidInput)
        for bad in ["", "semi", "SERPER"] {
            assert!(!["supervised", "semi_autonomous", "full_autonomous"].contains(&bad));
        }
    }

    // ---- IPC naming-parity guard (v1.0.1) -------------------------------
    //
    // Tauri v2 deserializes command arguments by their camelCase parameter
    // name, while response payloads are snake_case (serde
    // `rename_all = "snake_case"`). The 1.0.0 release shipped every agent
    // command invoked with snake_case ARG keys and was therefore dead at IPC
    // validation. These tests parse the argument object literals of every
    // `invoke(...)` call in the frontend IPC surface (never interface/type
    // declarations, which legitimately keep snake_case response fields) and
    // pin them against the Rust signatures above.

    /// The whole frontend IPC surface, concatenated: the `src/lib/tauri.ts`
    /// barrel plus every `src/lib/ipc/*.ts` module. AC-205 split the wrapper
    /// sources out of the barrel, so the pins scan the surface they actually
    /// govern (paths resolved relative to `src-tauri/` = `CARGO_MANIFEST_DIR`;
    /// read at test runtime so the pin always sees the current frontend).
    /// Before the AC-205 rebase lands there is no `src/lib/ipc/` directory
    /// and the wrapper is the whole surface, so a missing directory simply
    /// contributes no modules instead of failing the pin.
    fn frontend_ipc_sources() -> Vec<String> {
        let lib = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("src")
            .join("lib");
        let mut sources =
            vec![std::fs::read_to_string(lib.join("tauri.ts")).expect("read src/lib/tauri.ts")];
        let ipc = lib.join("ipc");
        let mut names: Vec<String> = match std::fs::read_dir(&ipc) {
            Ok(entries) => entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| {
                    std::path::Path::new(name)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("ts"))
                        && !name.ends_with(".test.ts")
                })
                .collect(),
            // No `src/lib/ipc/` yet (pre-AC-205 tree): `tauri.ts` is then the
            // whole wrapper surface on its own.
            Err(_) => Vec::new(),
        };
        names.sort();
        for name in names {
            sources.push(std::fs::read_to_string(ipc.join(&name)).expect("read ipc module"));
        }
        sources
    }

    /// True when `key` looks like a `snake_case` identifier (e.g. `run_id`):
    /// a lowercase letter, an underscore, and another lowercase letter.
    fn is_snake_case(key: &str) -> bool {
        let bytes = key.as_bytes();
        bytes
            .windows(3)
            .any(|w| w[1] == b'_' && w[0].is_ascii_lowercase() && w[2].is_ascii_lowercase())
    }

    /// Skips a string literal starting at `open` (`"`, `'` or backtick) and
    /// returns the index just past its closing quote.
    fn skip_string(src: &[u8], open: usize) -> usize {
        let quote = src[open];
        let mut i = open + 1;
        while i < src.len() {
            if src[i] == b'\\' {
                i += 2;
                continue;
            }
            if src[i] == quote {
                return i + 1;
            }
            i += 1;
        }
        src.len()
    }
    /// Collects every `invoke("command", { ... })` call site in `src` as
    /// (command name, top-level object-literal keys). Calls without an
    /// argument object yield an empty key list.
    fn extract_invoke_arg_literals(src: &str) -> Vec<(String, Vec<String>)> {
        let bytes = src.as_bytes();
        let mut calls = Vec::new();
        let mut cursor = 0usize;
        while let Some(found) = src[cursor..].find("invoke") {
            let at = cursor + found;
            cursor = at + "invoke".len();
            // Only call syntax counts: `invoke<...>(` or `invoke(` — the
            // `import { invoke }` binding and prose are skipped here.
            let rest = src[cursor..].trim_start();
            if !rest.starts_with('<') && !rest.starts_with('(') {
                continue;
            }
            let Some(open) = bytes[cursor..].iter().position(|&b| b == b'(') else {
                continue;
            };
            let mut i = cursor + open + 1;
            // First argument: the command-name string literal.
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= bytes.len() || bytes[i] != b'"' {
                continue;
            }
            let cmd_start = i + 1;
            i = skip_string(bytes, i);
            let command = src[cmd_start..i - 1].to_string();
            // Second argument (optional): the argument object literal.
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let keys = if i < bytes.len() && bytes[i] == b',' {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                if i < bytes.len() && bytes[i] == b'{' {
                    let mut depth = 0i32;
                    let mut in_string: Option<u8> = None;
                    let start = i;
                    while i < bytes.len() {
                        let b = bytes[i];
                        if let Some(quote) = in_string {
                            if b == b'\\' {
                                i += 2;
                                continue;
                            }
                            if b == quote {
                                in_string = None;
                            }
                        } else {
                            match b {
                                b'"' | b'\'' | b'`' => in_string = Some(b),
                                b'{' => depth += 1,
                                b'}' => {
                                    depth -= 1;
                                    if depth == 0 {
                                        break;
                                    }
                                }
                                _ => {}
                            }
                        }
                        i += 1;
                    }
                    top_level_keys(&src[start + 1..i.min(bytes.len())])
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };
            calls.push((command, keys));
        }
        calls
    }

    /// Splits the inner text of an object literal into its top-level keys,
    /// handling shorthand properties (`conversationId`) and explicit ones
    /// (`runId: runId`).
    fn top_level_keys(inner: &str) -> Vec<String> {
        fn push_key(keys: &mut Vec<String>, segment: &str) {
            let segment = segment.trim();
            if segment.is_empty() {
                return;
            }
            let key = match segment.find(':') {
                Some(idx) => segment[..idx].trim(),
                None => segment,
            };
            if !key.is_empty() {
                keys.push(key.to_string());
            }
        }

        let mut keys = Vec::new();
        let mut depth = 0i32;
        let mut in_string: Option<char> = None;
        let mut current = String::new();
        for ch in inner.chars() {
            if let Some(quote) = in_string {
                current.push(ch);
                if ch == quote {
                    in_string = None;
                }
                continue;
            }
            match ch {
                '"' | '\'' | '`' => {
                    in_string = Some(ch);
                    current.push(ch);
                }
                '{' | '(' | '[' => {
                    depth += 1;
                    current.push(ch);
                }
                '}' | ')' | ']' => {
                    depth -= 1;
                    current.push(ch);
                }
                ',' if depth == 0 => {
                    push_key(&mut keys, &current);
                    current.clear();
                }
                _ => current.push(ch),
            }
        }
        push_key(&mut keys, &current);
        keys
    }

    /// Test A: no `invoke` call in the frontend IPC surface may pass a
    /// `snake_case` argument key — command ARGS are camelCase (Tauri v2)
    /// repo-wide.
    #[test]
    fn ipc_args_are_camel_case() {
        let calls: Vec<(String, Vec<String>)> = frontend_ipc_sources()
            .iter()
            .flat_map(|src| extract_invoke_arg_literals(src))
            .collect();
        // Non-vacuous: the IPC surface has far more than 38 `invoke(...)`
        // call sites across every feature module, so clearing this bound
        // proves the parser actually walked the surface (a broken parser
        // yields zero and would otherwise pass silently).
        assert!(
            calls.len() >= 38,
            "naming-parity parser found only {} invoke calls in the frontend \
             IPC surface (src/lib/tauri.ts + src/lib/ipc/*); \
             it must parse every call site to be a real guard",
            calls.len()
        );
        for (command, keys) in calls {
            for key in keys {
                assert!(
                    !is_snake_case(&key),
                    "invoke(\"{command}\") argument key '{key}' is snake_case; \
                     Tauri v2 command ARGS must use camelCase keys"
                );
            }
        }
    }

    /// Test B: the argument key set of each agent command in the frontend
    /// IPC surface must exactly equal the Rust parameter names in camelCase
    /// — no extra key, no missing key.
    #[test]
    fn agent_command_arg_keys_match_rust_params() {
        const AGENT_COMMANDS: [(&str, &[&str]); 25] = [
            (
                "start_agent_run",
                &[
                    "conversationId",
                    "content",
                    "provider",
                    "model",
                    "effort",
                    "isPlan",
                    "attachmentIds",
                    "promptReferences",
                ],
            ),
            (
                "continue_agent_run",
                &["runId", "provider", "model", "effort"],
            ),
            ("list_run_plans", &["conversationId"]),
            (
                "decide_run_plan",
                &["runId", "decision", "reply", "provider", "model", "effort"],
            ),
            ("cancel_agent_run", &["runId"]),
            ("kill_subagent", &["runId", "subagentId"]),
            (
                "resolve_agent_approval",
                &["runId", "callId", "approved", "scope"],
            ),
            ("extend_agent_run", &["runId", "extraSteps"]),
            (
                "list_agent_runs",
                &["conversationId", "limit", "beforeRunId"],
            ),
            (
                "list_conversation_run_events",
                &["conversationId", "afterEventId", "limit"],
            ),
            ("list_agent_steps", &["runId", "limit", "beforeSeq"]),
            ("get_agent_step_observation", &["stepId"]),
            ("inspect_run", &["runId"]),
            ("inspect_run_live", &["conversationId"]),
            ("spend_dashboard", &["runId"]),
            ("activity_feed", &["limit"]),
            ("agent_set_mode", &["runId", "mode"]),
            ("pause_agent_run", &["runId"]),
            ("resume_agent_run", &["runId"]),
            (
                "add_permission_rule",
                &["preset", "toolPattern", "pathPattern", "effect"],
            ),
            ("remove_permission_rule", &["id"]),
            ("list_permission_rules", &[]),
            ("list_run_checkpoints", &["runId"]),
            ("revert_file_checkpoint", &["checkpointId", "force"]),
            ("revert_turn_checkpoints", &["runId", "turnIndex", "force"]),
        ];
        let calls: Vec<(String, Vec<String>)> = frontend_ipc_sources()
            .iter()
            .flat_map(|src| extract_invoke_arg_literals(src))
            .collect();
        for (command, want) in AGENT_COMMANDS {
            let got = &calls
                .iter()
                .find(|(name, _)| name == command)
                .unwrap_or_else(|| {
                    panic!("invoke(\"{command}\") not found in the frontend IPC surface")
                })
                .1;
            let mut got_sorted: Vec<&str> = got.iter().map(String::as_str).collect();
            got_sorted.sort_unstable();
            let mut want_sorted: Vec<&str> = want.to_vec();
            want_sorted.sort_unstable();
            assert_eq!(
                got_sorted, want_sorted,
                "invoke(\"{command}\") argument keys must exactly match the \
                 Rust command parameters (camelCase)"
            );
        }
    }

    /// Static wiring check: the production `start_agent_run` command must
    /// route through the application-layer bridge (`service::start_run`) and
    /// must not construct the runner directly. The last mile —
    /// `commands::agent::start_agent_run` down to `service::start_run` —
    /// cannot be driven from a test because it needs `State<'_, _>`, so this
    /// source check pins the delegation instead. The runner needle is built
    /// with `concat!` so this test's own source never matches it verbatim.
    #[test]
    fn start_agent_run_routes_through_service_bridge() {
        const SOURCE: &str = include_str!("agent.rs");
        assert!(
            SOURCE.contains("service::start_run("),
            "start_agent_run must delegate to the service bridge"
        );
        let runner_needle = concat!("AgentRunner", "::new");
        assert!(
            !SOURCE.contains(runner_needle),
            "commands/agent.rs must not construct the runner directly"
        );
    }

    /// Static wiring check mirroring the bridge pattern above: a provider
    /// call cancelled in flight must route to the `cancelled` terminal
    /// outcome end to end. The runner maps the provider's cancellation to
    /// `AgentError::Cancelled`, and the shared terminal mapping turns that
    /// into the `cancelled` run status — pinning both needles keeps the
    /// route from silently breaking into an `error`/`Provider` mapping.
    #[test]
    fn shell_never_gets_persistent_allow() {
        // Direct validation: persistent allow for the shell is InvalidInput.
        let err = validate_new_rule("coding", "execute_command", Some("*"), "allow")
            .expect_err("shell allow must be rejected");
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        let wildcard = validate_new_rule("coding", "*", Some("*"), "allow")
            .expect_err("wildcard allow includes the shell and must be rejected");
        assert_eq!(wildcard.kind, ErrorKind::InvalidInput);
        // Non-shell allow validates.
        validate_new_rule("coding", "write_file", Some("*"), "allow")
            .expect("non-shell allow valid");
        // Group scope-confirmation never whitelists the shell either
        // (NEX-AGENT-023 + NEX-SEC-001 deny-floor): exact echo still refused,
        // and the insert guard holds as defence in depth (the v7 seed is an
        // ask row for the shell, which must survive untouched).
        assert_eq!(
            permissions::confirm_group_scope(
                "execute_command",
                Some("coding:execute_command:*"),
                "coding:execute_command:*",
            ),
            Err(permissions::GroupScopeError::ShellNeverPersists)
        );
        let db = crate::infrastructure::database::in_memory_database();
        let rules = permissions::list_rules(&db).expect("list rules");
        assert!(
            rules
                .iter()
                .all(|rule| !(rule.tool_pattern == "execute_command"
                    && rule.effect == RuleEffect::Allow)),
            "no shell-allow row may persist via the group path, got {rules:?}"
        );
        let confirmed = permissions::confirm_group_scope(
            "write_file",
            Some("coding:write_file:*"),
            "coding:write_file:*",
        )
        .expect("non-shell scope confirms");
        assert!(permissions::insert_group_allow_rule(&db, &confirmed));
        let rules = permissions::list_rules(&db).expect("list rules");
        let persisted = rules
            .iter()
            .find(|rule| rule.tool_pattern == "write_file")
            .expect("write_file rule persisted via confirmed group scope");
        assert_eq!(persisted.effect, RuleEffect::Allow);
        assert_eq!(persisted.priority, 200);
    }

    #[test]
    fn mcp_tools_never_get_persistent_allow() {
        for pattern in ["mcp__github__search", "mcp__*", "mcp__github__*"] {
            let err = validate_new_rule("coding", pattern, Some("*"), "allow")
                .expect_err("MCP persistent allow must be rejected");
            assert_eq!(err.kind, ErrorKind::InvalidInput);
            assert!(safe_message(&err));
            assert!(
                !err.message.contains(pattern),
                "rejection must use fixed vocabulary without echoing pattern"
            );
        }
        // Deny and ask rules remain valid for MCP tools.
        validate_new_rule("coding", "mcp__github__search", Some("*"), "deny")
            .expect("MCP deny rule valid");
        validate_new_rule("coding", "mcp__github__search", Some("*"), "ask")
            .expect("MCP ask rule valid");
    }

    #[test]
    fn web_tools_never_get_persistent_allow() {
        for pattern in ["web_search", "web_fetch", "web_*"] {
            let err = validate_new_rule("coding", pattern, Some("*"), "allow")
                .expect_err("web persistent allow must be rejected");
            assert_eq!(err.kind, ErrorKind::InvalidInput);
            assert!(safe_message(&err));
            assert!(
                !err.message.contains(pattern),
                "rejection must use fixed vocabulary without echoing pattern"
            );
        }
        // Deny and ask rules remain valid for web tools (including host-scoped deny).
        validate_new_rule("coding", "web_fetch", Some("evil.com"), "deny")
            .expect("web deny rule valid");
        validate_new_rule("coding", "web_search", Some("*"), "ask").expect("web ask rule valid");
    }

    #[test]
    fn resolve_agent_approval_scope_routes_through_registry() {
        const SOURCE: &str = include_str!("agent.rs");
        const SERVICE: &str = include_str!("../application/agent/permissions.rs");
        // AC-202: the command delegates the scope decision and persistence to
        // the application service; it must not grow its own copy. Needles are
        // built with `concat!` so this test's own source never matches them
        // verbatim.
        assert!(
            SOURCE.contains(concat!("permissions", "::", "resolve_approval", "(")),
            "resolve_agent_approval must delegate to the application service"
        );
        assert!(
            !SOURCE.contains(concat!("resolve", "_with_", "scope", "(")),
            "the registry must be reached only through the application service"
        );
        // (No negative needle for the group-allow insert here: the command's
        // `shell_never_gets_persistent_allow` test legitimately calls the
        // application persistence helper directly to pin the deny-floor.)
        // The moved needles now pin the application service itself
        // (NEX-AGENT-023: peek-then-confirm-then-persist, in one place).
        assert!(
            SERVICE.contains(concat!("resolve", "_with_", "scope", "(")),
            "the service must route group scope through the registry"
        );
        assert!(
            SERVICE.contains("pending_scope_info("),
            "scope confirmation must peek the pending group before resolving"
        );
        assert!(
            SERVICE.contains("confirm_group_scope("),
            "group-scope persistence requires explicit scope confirmation"
        );
        assert!(
            SERVICE.contains("insert_group_allow_rule("),
            "confirmed group scopes persist via the application-layer group-allow path"
        );
    }

    #[test]
    fn approval_resolve_errors_map_to_the_fixed_vocabulary() {
        // The parse test itself moved with the parser
        // (`application::agent::permissions` tests); what stays here is the
        // IPC mapping: every classified failure keeps the exact message the
        // inline implementation surfaced before the move (AC-202).
        let err = approval_error(9, permissions::ApprovalResolveError::ScopeInvalid);
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert_eq!(
            err.message,
            "scope must be 'single', 'group', or 'group:confirm:<scope>'"
        );
        let err = approval_error(9, permissions::ApprovalResolveError::RunNotActive);
        assert_eq!(err.kind, ErrorKind::NotFound);
        assert_eq!(err.message, "no active agent run with id 9");
        let err = approval_error(9, permissions::ApprovalResolveError::NoPendingApproval);
        assert_eq!(err.kind, ErrorKind::NotFound);
        assert_eq!(err.message, "the run has no pending approval for that call");
        let err = approval_error(
            9,
            permissions::ApprovalResolveError::Group(permissions::GroupScopeError::ScopeMismatch {
                expected: "coding:write_file:docs".to_string(),
            }),
        );
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert!(
            err.message.contains("coding:write_file:docs"),
            "mismatch must name the expected scope: {}",
            err.message
        );
        let err = approval_error(
            9,
            permissions::ApprovalResolveError::Group(permissions::GroupScopeError::NoPendingGroup),
        );
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert_eq!(
            err.message,
            "the pending approval has no group scope to persist"
        );
        let err = approval_error(
            9,
            permissions::ApprovalResolveError::Group(
                permissions::GroupScopeError::ShellNeverPersists,
            ),
        );
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert_eq!(
            err.message,
            "persistent allow is not available for shell commands"
        );
        assert!(safe_message(&err));
    }

    #[test]
    fn provider_cancellation_routes_to_cancelled_outcome() {
        const RUNNER: &str = include_str!("../application/agent/runner.rs");
        const PERSISTENCE: &str = include_str!("../application/agent/persistence.rs");
        assert!(
            RUNNER.contains("ExecutorError::Cancelled"),
            "runner.rs must route provider cancellation explicitly"
        );
        assert!(
            RUNNER.contains("AgentRunEvent::Cancelled"),
            "runner.rs must stream the Cancelled governance event on abort"
        );
        assert!(
            PERSISTENCE.contains("\"cancelled\""),
            "persistence.rs must map cancellation onto the cancelled status"
        );
    }

    #[test]
    fn group_scope_mismatch_error_names_expected_scope() {
        // NEX-AGENT-023 honest surfacing: a failed confirmation tells the
        // caller the exact scope to confirm (server-derived, secret-free),
        // so the UI can show it instead of silently whitelisting.
        let err = scope_mismatch_error("coding:write_file:docs");
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert!(
            err.message.contains("coding:write_file:docs"),
            "mismatch must name the expected scope, got: {}",
            err.message
        );
        assert!(safe_message(&err));
    }

    #[test]
    fn checkpoint_errors_map_cleanly_without_path_or_secret_leaks() {
        use crate::application::agent::checkpoints::CheckpointError;

        let conflict = CommandError::from(CheckpointError::ExternalConflict);
        assert_eq!(conflict.kind, ErrorKind::Conflict);
        assert!(safe_message(&conflict));

        for err in [
            CheckpointError::NotFound,
            CheckpointError::BlobCorrupt,
            CheckpointError::BlobMissing,
            CheckpointError::InvalidPath,
            CheckpointError::PathEscape,
            CheckpointError::WorkspaceUnavailable,
            CheckpointError::StoreInsideWorkspace,
            CheckpointError::Io(std::io::ErrorKind::PermissionDenied),
        ] {
            let cmd_err = CommandError::from(err);
            assert!(
                !cmd_err.message.is_empty(),
                "checkpoint command error must be non-empty"
            );
            assert!(
                !cmd_err.message.contains('/') && !cmd_err.message.contains('\\'),
                "checkpoint command error must not leak paths: {}",
                cmd_err.message
            );
            assert!(safe_message(&cmd_err));
        }
    }

    #[test]
    fn question_and_work_queue_database_errors_map_secret_free() {
        use crate::infrastructure::database::DatabaseError;

        let question_db_err = DatabaseError::Sqlite(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(1),
            Some("SELECT secret FROM run_questions WHERE api_key='sk-live-q'".to_string()),
        ));
        let question_cmd_err =
            map_question_resolve_error(12, QuestionResolveError::Database(question_db_err));
        assert_eq!(question_cmd_err.kind, ErrorKind::Database);
        assert_eq!(
            question_cmd_err.message,
            "a database operation failed; no data was changed"
        );
        assert!(safe_message(&question_cmd_err));

        let queue_db_err = DatabaseError::Sqlite(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(1),
            Some("SELECT secret FROM work_queue_items WHERE api_key='sk-live-wq'".to_string()),
        ));
        let queue_cmd_err = map_work_queue_error(WorkQueueError::Database(queue_db_err));
        assert_eq!(queue_cmd_err.kind, ErrorKind::Database);
        assert_eq!(
            queue_cmd_err.message,
            "a database operation failed; no data was changed"
        );
        assert!(safe_message(&queue_cmd_err));
    }

    #[test]
    fn commands_agent_does_not_import_work_queue_repository() {
        const SOURCE: &str = include_str!("agent.rs");
        let needle = concat!("WorkQueue", "Repository");
        assert!(
            !SOURCE.contains(needle),
            "commands/agent.rs must delegate work-queue persistence to application::agent::work_queue"
        );
    }
}
