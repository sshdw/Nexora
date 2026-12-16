//! Three-tier approval gate (ROADMAP.md Phase 4 — Task 4.1).
//!
//! The HD-3 autonomy ladder decides, per tool risk class and selected
//! [`AutonomyMode`], whether a tool call executes automatically or parks the
//! run until the user approves or denies it. The gate is a cheap cloneable
//! handle (`Arc<Mutex<_>> + Condvar`, std-only, poison-safe) mirroring
//! [`crate::application::agent::control::RunControl`] conventions: every clone
//! governs the same underlying run, `mode()` is readable and `set_mode()`
//! changeable at runtime, `request_approval` auto-decides per the ladder or
//! parks until `respond` (or cancellation), and cancellation shares the run's
//! [`CancellationToken`] so the Task 3.2 no-deadlock guarantee extends to
//! approval waits.

use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::access::{AccessContext, AccessProfile};
use super::checkpoints::CheckpointStore;
use super::permissions::{PermissionOutcome, PermissionStore, RunPreset};
use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::application::agent::control::CancellationToken;
use crate::application::execution::ToolCall;

/// Default approval-park deadline (NEX-AGENT-004): a parked run waits this
/// long for a user decision before the park expires and the run is
/// cancelled. Minutes-scale so a user who steps away briefly is unaffected,
/// while a dropped event or a closed frontend can never lock the
/// conversation forever. Overridable per gate via [`ApprovalGate::with_timeout`]
/// and per deployment via the `agent.approval_timeout_secs` setting
/// ([`super::service::APPROVAL_TIMEOUT_KEY`]).
pub(crate) const DEFAULT_APPROVAL_TIMEOUT: Duration = Duration::from_mins(10);

// ---------------------------------------------------------------------------
// Risk classification and autonomy ladder
// ---------------------------------------------------------------------------

/// Risk class of a workspace tool, conservative by design.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RiskClass {
    /// `read_file`, `list_directory`, `search_files`.
    ReadOnly,
    /// `write_file`, `edit_file`, and any unknown tool.
    Mutating,
    /// `execute_command` only: an unconfined shell (NEX-SEC-001). The
    /// command string, its network access, and its file reach cannot be
    /// statically classified, so the shell always requires explicit user
    /// consent — even in `FullAutonomous`.
    DangerousShell,
    /// User-added MCP tools (`mcp__<server>__<tool>`): external processes or
    /// remote HTTP endpoints whose side effects cannot be statically bounded.
    /// Requires per-call consent in `Supervised` and `Standard`; auto-approved
    /// only under acknowledged `FullAccess` (`FullAutonomous`).
    ExternalMcp,
    /// Native read-only external web tools (`web_search`, `web_fetch`):
    /// requires per-call host-bound consent in `Supervised` and `Standard`
    /// (never eligible for sticky group reuse or persistent allow rules);
    /// auto-approved under acknowledged `FullAccess` (`FullAutonomous`) while
    /// preserving `Deny`-wins, SSRF pinning, and `scan_observation` holds.
    ExternalWebRead,
}

impl RiskClass {
    /// Classify a tool by name.
    #[must_use]
    pub(crate) fn classify(name: &str) -> Self {
        match name {
            "read_file" | "list_directory" | "search_files" | "ask_user_question" => Self::ReadOnly,
            other if super::permissions::is_subagent_tool(other) => Self::ReadOnly,
            "execute_command" => Self::DangerousShell,
            other if super::permissions::is_mcp_tool(other) => Self::ExternalMcp,
            other if super::permissions::is_web_tool(other) => Self::ExternalWebRead,
            _ => Self::Mutating,
        }
    }
}

/// Autonomy ladder (coordinator ruling, Task 4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AutonomyMode {
    /// Every tool call requires user approval, including reads.
    Supervised,
    /// `ReadOnly` executes automatically; `Mutating` requires approval.
    SemiAutonomous,
    /// Everything executes automatically, bounded only by the Task 3.2
    /// governor/timeout safeguards.
    FullAutonomous,
}

/// Decision for an approval request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApprovalDecision {
    Approved,
    Denied,
    /// The server invalidated a pending request; this is never a user denial.
    Invalidated,
}

/// How a [`ApprovalGate::park_until_resolved`] wait ended without a user
/// decision (NEX-AGENT-004). Kept distinct from [`ApprovalDecision`] on
/// purpose: an expired deadline is neither a user denial nor a user cancel,
/// so every consumer must name the timeout honestly instead of relabelling
/// it as user action. NEX-TASK-002 adds the same honesty for shutdown: a
/// shutdown-cancel is neither a user denial nor a user cancel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParkEnd {
    /// Cancellation was observed on the shared token.
    Cancelled,
    /// The park deadline elapsed with no decision and no cancellation.
    TimedOut,
    /// Application shutdown was observed on the shared token
    /// (NEX-TASK-002): the wait ends like [`Self::Cancelled`] (the run
    /// still aborts as `Cancelled`, the only honest schema terminal) but
    /// the recorded step names the shutdown, never the user-cancel text.
    Shutdown,
}

/// Fixed-vocabulary rendering of a park deadline for timeout observations
/// and notices (whole seconds, minutes above a minute, millis below a
/// second so short test deadlines still read honestly).
#[must_use]
pub(crate) fn format_timeout(timeout: Duration) -> String {
    let secs = timeout.as_secs();
    if secs >= 60 {
        format!("{}m{}s", secs / 60, secs % 60)
    } else if secs >= 1 {
        format!("{secs}s")
    } else {
        format!("{}ms", timeout.as_millis())
    }
}

// ---------------------------------------------------------------------------
// Gate state
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct PendingApproval {
    id: String,
    request_id: String,
    decision: Option<ApprovalDecision>,
    /// Tool name for the pending call (M1-core grouping).
    tool_name: String,
    /// Session-sticky group key for the pending call (M1-core).
    group_key: Option<String>,
    /// The call's arguments, verbatim. Already streamed to the frontend in
    /// `approval_requested`, so echoing them on the live snapshot (G-15)
    /// discloses nothing new.
    arguments: String,
    /// Unix seconds at which the pending entry was created: the anchor the
    /// live snapshot derives its `expires_at` window from.
    requested_at: i64,
    identity: Option<String>,
}

/// Read-only snapshot of a parked approval (G-15): the live-run inspector's
/// only source of truth for "waiting for approval", since the persisted
/// `agent_runs.status` column stays `running` while a run is parked.
///
/// Secret-free by construction apart from `arguments`, which is the exact
/// payload the frontend already received on `approval_requested` (needed to
/// re-render the approval card after a tab switch or `WebView` reload).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct PendingApprovalSnapshot {
    /// Server-owned request identity (the key `respond` resolves), independent of `ToolCall.id`.
    pub call_id: String,
    /// Tool name of the parked call.
    pub name: String,
    /// Tool-call arguments, verbatim (see the type docs).
    pub arguments: String,
    /// Park deadline in whole seconds ([`ApprovalGate::timeout`]).
    pub timeout_secs: u64,
    /// Unix seconds when the park started.
    pub requested_at: i64,
    /// Unix seconds when the park deadline elapses (`requested_at` + timeout).
    pub expires_at: i64,
    pub metadata: ApprovalMetadata,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ApprovalMetadata {
    pub access_profile: AccessProfile,
    pub sandbox_posture: &'static str,
    pub checkpoints_available: bool,
    pub allow_for_run: bool,
    pub sensitive_write: bool,
    pub shell: Option<super::shell_policy::ShellAnalysis>,
    pub web_target_host: Option<String>,
}

/// Response correlation is server-owned. Provider IDs remain only in tool
/// history/results and may legitimately repeat (for example Gemini `call_0`).
fn next_request_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_nanos());
    format!("approval-{}-{stamp:x}-{sequence:x}", std::process::id())
}

/// Current Unix time in whole seconds; `0` if the clock is before the epoch
/// (never a panic on a mis-set system clock).
fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_secs()).unwrap_or(i64::MAX)
        })
}

#[derive(Debug)]
struct GateState {
    mode: AutonomyMode,
    pending: Option<PendingApproval>,
    /// Session-sticky group decisions for this run (M1-core): further
    /// same-group parks auto-resolve identically without parking.
    group_decisions: std::collections::HashMap<String, ApprovalDecision>,
    /// Park deadline for every [`ApprovalGate::park_until_resolved`] wait
    /// (NEX-AGENT-004). Shared by all clones; set once per run from the
    /// `agent.approval_timeout_secs` setting.
    timeout: Duration,
    workspace: Option<PathBuf>,
    once: std::collections::HashMap<String, String>,
    preset: RunPreset,
    dispatch_store: Option<PermissionStore>,
    checkpoint_store: Option<CheckpointStore>,
    web_search_host: Option<String>,
}

// ---------------------------------------------------------------------------
// Gate handle
// ---------------------------------------------------------------------------

/// Cheap cloneable approval handle. Mirrors `RunControl` concurrency patterns:
/// `Arc<Mutex<state>> + Condvar`, std-only, poison-safe. All clones share the
/// same mode, pending request, and cancellation token when wired through the
/// runner's builder (which shares the run's `CancellationToken`).
#[derive(Debug, Clone)]
pub(crate) struct ApprovalGate {
    token: Arc<Mutex<CancellationToken>>,
    state: Arc<Mutex<GateState>>,
    signal: Arc<Condvar>,
    access: AccessContext,
}

impl ApprovalGate {
    /// Create a gate in `mode` with a fresh cancellation token.
    pub(crate) fn new(mode: AutonomyMode) -> Self {
        Self {
            token: Arc::new(Mutex::new(CancellationToken::new())),
            state: Arc::new(Mutex::new(GateState {
                mode,
                pending: None,
                group_decisions: std::collections::HashMap::new(),
                timeout: DEFAULT_APPROVAL_TIMEOUT,
                workspace: None,
                once: std::collections::HashMap::new(),
                preset: RunPreset::Coding,
                dispatch_store: None,
                checkpoint_store: None,
                web_search_host: None,
            })),
            signal: Arc::new(Condvar::new()),
            access: AccessContext::fixed(AccessProfile::Standard),
        }
    }

    /// Create a gate in `mode` sharing `token` (the run's token). Prefer this
    /// when wiring through `AgentRunner` so cancellation while parked aborts
    /// with `Cancelled` and wakes without deadlock.
    pub(crate) fn with_token(mode: AutonomyMode, token: CancellationToken) -> Self {
        Self {
            token: Arc::new(Mutex::new(token)),
            state: Arc::new(Mutex::new(GateState {
                mode,
                pending: None,
                group_decisions: std::collections::HashMap::new(),
                timeout: DEFAULT_APPROVAL_TIMEOUT,
                workspace: None,
                once: std::collections::HashMap::new(),
                preset: RunPreset::Coding,
                dispatch_store: None,
                checkpoint_store: None,
                web_search_host: None,
            })),
            signal: Arc::new(Condvar::new()),
            access: AccessContext::fixed(AccessProfile::Standard),
        }
    }

    pub(crate) fn with_access(mut self, access: AccessContext) -> Self {
        self.access = access;
        let verified = self.has_verified_checkpoints();
        self.access.set_checkpoints(verified);
        self
    }
    pub(crate) fn with_checkpoints(self, store: Option<CheckpointStore>) -> Self {
        self.bind_checkpoints(store);
        self
    }
    pub(crate) fn bind_checkpoints(&self, store: Option<CheckpointStore>) {
        self.lock_state().checkpoint_store = store;
        let verified = self.has_verified_checkpoints();
        self.access.set_checkpoints(verified);
    }
    pub(crate) fn bind_web_search_host(&self, host: Option<String>) {
        self.lock_state().web_search_host = host;
    }
    pub(crate) fn has_verified_checkpoints(&self) -> bool {
        let (workspace, store) = {
            let state = self.lock_state();
            (state.workspace.clone(), state.checkpoint_store.clone())
        };
        let (Some(workspace), Some(store)) = (workspace, store) else {
            return false;
        };
        store.verify_for_workspace(&workspace).is_ok()
    }
    fn is_ordinary_workspace_write(&self, call: &ToolCall) -> bool {
        if !matches!(call.name.as_str(), "write_file" | "edit_file") {
            return false;
        }
        let Some(workspace) = self.lock_state().workspace.clone() else {
            return false;
        };
        let Ok(args) = serde_json::from_str::<serde_json::Value>(&call.arguments) else {
            return false;
        };
        let Some(raw_path) = args
            .get("path")
            .and_then(serde_json::Value::as_str)
            .filter(|p| !p.trim().is_empty())
        else {
            return false;
        };
        if super::tools::path_safety::sensitive_write(Path::new(raw_path)) {
            return false;
        }
        let Ok(resolved) = super::tools::path_safety::resolve_path(&workspace, raw_path) else {
            return false;
        };
        if super::tools::path_safety::sensitive_write(&resolved) {
            return false;
        }
        let canon_ws = super::tools::path_safety::canonical_root(&workspace);
        if super::tools::path_safety::check_prefixes_for_escape(
            &workspace, &canon_ws, &resolved, raw_path,
        )
        .is_err()
        {
            return false;
        }
        if let Ok(meta) = std::fs::symlink_metadata(&resolved) {
            if meta.file_type().is_symlink() {
                return false;
            }
        }
        true
    }
    pub(crate) fn access(&self) -> &AccessContext {
        &self.access
    }
    #[must_use]
    pub(crate) fn is_read_only(&self) -> bool {
        self.access.profile() == AccessProfile::ReadOnly
    }
    pub(crate) fn bind_workspace(&self, workspace: &Path) {
        let changed = self.lock_state().workspace.as_deref() != Some(workspace);
        if changed {
            self.access.change_policy(|| {
                let mut state = self.lock_state();
                state.group_decisions.clear();
                state.once.clear();
                state.dispatch_store = None;
                state.workspace = Some(workspace.to_path_buf());
            });
            let verified = self.has_verified_checkpoints();
            self.access.set_checkpoints(verified);
        }
    }
    pub(crate) fn bind_policy(&self, preset: RunPreset, store: Option<&PermissionStore>) {
        let changed = self.lock_state().preset != preset;
        if changed {
            self.access.change_policy(|| {
                let mut state = self.lock_state();
                state.preset = preset;
                state.group_decisions.clear();
                state.once.clear();
            });
        }
        self.lock_state().dispatch_store = store.cloned();
    }
    fn current_store(&self) -> Option<PermissionStore> {
        self.access
            .execution_store()
            .or_else(|| self.lock_state().dispatch_store.clone())
    }
    pub(crate) fn identity(&self, call: &ToolCall) -> Option<String> {
        let workspace = self.lock_state().workspace.clone()?;
        self.access.identity(&workspace, call).ok()
    }
    pub(crate) fn group_key(&self, call: &ToolCall, fallback: &str) -> String {
        self.identity(call).map_or_else(
            || fallback.to_owned(),
            |id| format!("exact:{}:{id}", call.name),
        )
    }
    pub(crate) fn reusable(&self, call: &ToolCall) -> bool {
        if !matches!(
            call.name.as_str(),
            "read_file" | "list_directory" | "search_files" | "write_file" | "edit_file"
        ) || !matches!(
            self.access.profile(),
            AccessProfile::Standard | AccessProfile::FullAccess
        ) {
            return false;
        }
        let Some(workspace) = self.lock_state().workspace.clone() else {
            return false;
        };
        let Ok(args) = serde_json::from_str::<serde_json::Value>(&call.arguments) else {
            return false;
        };
        let path = if call.name == "search_files" {
            super::tools::path_safety::search_scope_arg(&args)
        } else {
            args.get("path").and_then(serde_json::Value::as_str)
        }
        .filter(|path| !path.trim().is_empty())
        .unwrap_or(".");
        let preset = self.lock_state().preset;
        if self.current_store().is_some_and(|store| {
            matches!(
                store.decide_call(preset.as_str(), call, &workspace),
                Some(PermissionOutcome::Ask { .. } | PermissionOutcome::Deny { .. })
            )
        }) {
            return false;
        }
        super::tools::path_safety::tool_scope(&workspace, &call.name, &args).is_ok_and(|target| {
            !super::tools::path_safety::sensitive_write(&target)
                && !super::tools::path_safety::sensitive_write(&workspace.join(path))
        })
    }
    pub(crate) fn metadata(&self, call: &ToolCall) -> ApprovalMetadata {
        let args = serde_json::from_str::<serde_json::Value>(&call.arguments).unwrap_or_default();
        let mut shell = (call.name == "execute_command").then(|| {
            super::shell_policy::analyze(
                args.get("command")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(""),
                super::shell_policy::Shell::platform(),
            )
        });
        let sensitive_write = matches!(call.name.as_str(), "write_file" | "edit_file")
            && self
                .lock_state()
                .workspace
                .as_ref()
                .is_some_and(|workspace| {
                    let path = args
                        .get("path")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or(".");
                    super::tools::path_safety::resolve_path(workspace, path).is_ok_and(|target| {
                        super::tools::path_safety::sensitive_write(&target)
                            || super::tools::path_safety::sensitive_write(&workspace.join(path))
                    })
                });
        let workspace = self.lock_state().workspace.clone();
        let posture = workspace.as_ref().map_or("PerCommandConsent", |path| {
            self.access.sandbox_posture(path)
        });
        if let Some(analysis) = shell.as_mut() {
            analysis.sandbox_posture = posture;
        }
        let web_target_host = match call.name.as_str() {
            "web_fetch" => args
                .get("url")
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| crate::application::web::safety::validate_fetch_url(raw).ok())
                .map(|validated| validated.host().to_string()),
            "web_search" => Some(
                self.lock_state()
                    .web_search_host
                    .clone()
                    .unwrap_or_else(|| "html.duckduckgo.com".to_string()),
            ),
            _ => None,
        };
        ApprovalMetadata {
            access_profile: self.access.profile(),
            sandbox_posture: posture,
            checkpoints_available: self.has_verified_checkpoints(),
            allow_for_run: self.reusable(call),
            sensitive_write,
            shell,
            web_target_host,
        }
    }
    pub(crate) fn has_current_consent(&self, call: &ToolCall) -> bool {
        let Some(identity) = self.identity(call) else {
            return false;
        };
        let reusable = self.reusable(call);
        let key = format!("exact:{}:{identity}", call.name);
        let state = self.lock_state();
        state.once.get(&call.id) == Some(&identity)
            || (reusable && state.group_decisions.get(&key) == Some(&ApprovalDecision::Approved))
    }
    /// Final execution boundary: exact parked consent or exact reusable file
    /// consent, recomputed against live server policy and canonical paths.
    pub(crate) fn execute_authorized(
        &self,
        call: &ToolCall,
        workspace: &Path,
        execute: impl FnOnce(&Path, &mut dyn FnMut()) -> Result<String, super::tools::ToolError>,
    ) -> Result<String, super::tools::ToolError> {
        if call.name == "execute_command" && self.access.sandbox_enabled() {
            super::sandbox::refresh(workspace);
        }
        let mut unavailable = false;
        let result = self
            .access
            .with_identity(workspace, call, |identity, target, started| {
                let denied = || super::tools::ToolError::ConsentInvalidated;
                let (preset, snapshot, bound_workspace) = {
                    let state = self.lock_state();
                    (
                        state.preset,
                        state.dispatch_store.clone(),
                        state.workspace.clone(),
                    )
                };
                if !self.access.allows(call)
                    || bound_workspace.as_deref() != Some(workspace)
                    || (preset == RunPreset::Document && call.name == "execute_command")
                {
                    return Err(denied());
                }
                // Compare the complete loaded rules, including rule identity and
                // specificity. A fresh generation cannot legitimize a stale
                // dispatch snapshot or attribute execution to an obsolete Allow.
                let current = self.access.execution_store();
                unavailable = current
                    .as_ref()
                    .is_some_and(PermissionStore::is_unavailable);
                if current.is_some() && snapshot.is_some() && current != snapshot {
                    return Err(denied());
                }
                let policy_store = current.or(snapshot);
                let policy = policy_store
                    .as_ref()
                    .and_then(|store| store.decide_call(preset.as_str(), call, workspace));
                if matches!(policy, Some(PermissionOutcome::Deny { .. })) {
                    return Err(denied());
                }
                let needs_approval = self.needs_approval(call);
                // The v7 migration seeds a baseline `('coding', 'execute_command', '*', 'ask', 50)`
                // row for unverified shells. Explicit/custom Ask rules (`priority != 50`, different
                // path/preset, or non-shell tools) still mandate consent even when `needs_approval`
                // is false, whereas the seeded baseline yields only when `needs_approval` already
                // permits unprompted `GeneralShell` inside a `Verified` native sandbox.
                let ask_rule_requires_consent = match policy {
                    Some(PermissionOutcome::Ask { rule_id }) => {
                        needs_approval
                            || call.name != "execute_command"
                            || !policy_store
                                .as_ref()
                                .is_some_and(|store| store.is_seeded_default_shell_ask(rule_id))
                    }
                    _ => false,
                };
                let needs_consent = needs_approval || ask_rule_requires_consent;
                let reusable = self.reusable(call);
                let key = format!("exact:{}:{identity}", call.name);
                let mut state = self.lock_state();
                let once = state
                    .once
                    .remove(&call.id)
                    .is_some_and(|grant| grant == identity);
                let group = reusable
                    && state.group_decisions.get(&key) == Some(&ApprovalDecision::Approved);
                if needs_consent && !once && !group {
                    return Err(denied());
                }
                drop(state);
                let full_access_auto = self.is_full_access_active();
                if call.name == "execute_command" {
                    let sandboxed = self.access.sandbox_posture(workspace) == "Verified";
                    if !sandboxed && !once && !group && !full_access_auto {
                        return Err(denied());
                    }
                    super::sandbox::authorized(workspace, sandboxed, || execute(target, started))
                } else {
                    execute(target, started)
                }
            });
        if unavailable {
            self.access.invalidate();
        }
        result
    }
    /// Override the park deadline (NEX-AGENT-004). Prefer this in tests for
    /// a short deadline; production uses
    /// [`super::service::resolve_approval_timeout`] plus [`Self::set_timeout`].
    #[must_use]
    pub(crate) fn with_timeout(self, timeout: Duration) -> Self {
        self.set_timeout(timeout);
        self
    }

    /// Change the park deadline at runtime. Affects parks started after the
    /// change; a park already waiting recomputes nothing (its deadline was
    /// fixed at park entry). Shared by all clones.
    pub(crate) fn set_timeout(&self, timeout: Duration) {
        self.lock_state().timeout = timeout;
    }

    /// Current park deadline.
    #[must_use]
    pub(crate) fn timeout(&self) -> Duration {
        self.lock_state().timeout
    }

    fn lock_state(&self) -> MutexGuard<'_, GateState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn lock_token(&self) -> MutexGuard<'_, CancellationToken> {
        self.token.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Current autonomy mode.
    #[must_use]
    pub(crate) fn mode(&self) -> AutonomyMode {
        self.lock_state().mode
    }

    /// Change the autonomy mode at runtime. Affects the next tool-call
    /// decision; a request already parked is not auto-resolved.
    pub(crate) fn set_mode(&self, mode: AutonomyMode) {
        self.access.change_policy(|| self.lock_state().mode = mode);
        // No need to wake a parked approval: the pending decision is still
        // required and mode only affects the *next* call. Notifying is
        // harmless, so we avoid it to keep semantics explicit.
    }

    /// Share the run's cancellation token with this gate. All clones see the
    /// update because `token` is behind a shared `Arc<Mutex<_>>`. The runner
    /// calls this when wiring `RunControl` and `ApprovalGate` together.
    pub(crate) fn set_token(&self, token: CancellationToken) {
        *self.lock_token() = token;
    }

    /// The token currently shared by this gate.
    #[must_use]
    pub(crate) fn token_cloned(&self) -> CancellationToken {
        self.lock_token().clone()
    }

    /// Whether cancellation has been requested on the shared token.
    #[must_use]
    pub(crate) fn is_cancelled(&self) -> bool {
        self.lock_token().is_cancelled()
    }

    /// Whether the shared token was cancelled by application shutdown
    /// (NEX-TASK-002) rather than by a user cancel.
    #[must_use]
    pub(crate) fn is_shutdown(&self) -> bool {
        self.lock_token().is_shutdown()
    }

    /// How a cancelled wait ended: [`ParkEnd::Shutdown`] when the shutdown
    /// origin is set, [`ParkEnd::Cancelled`] otherwise. Every cancel
    /// observation in [`Self::park_until_resolved`] funnels through here so
    /// the origin can never be relabelled by accident.
    fn cancel_end(&self) -> ParkEnd {
        if self.is_shutdown() {
            ParkEnd::Shutdown
        } else {
            ParkEnd::Cancelled
        }
    }

    /// Cancel the shared token and wake every waiter parked in
    /// `request_approval`. Never blocks.
    pub(crate) fn cancel(&self) {
        self.lock_token().cancel();
        self.signal.notify_all();
    }

    /// True when acknowledged `Full access` (`AccessProfile::FullAccess`) is
    /// actively governing this gate.
    #[must_use]
    pub(crate) fn is_full_access_active(&self) -> bool {
        self.access.profile() == AccessProfile::FullAccess
    }

    /// Unified 3-mode effective posture derived directly from live
    /// [`AccessProfile`].
    #[must_use]
    fn effective_mode(&self) -> AutonomyMode {
        match self.access.profile() {
            AccessProfile::FullAccess => AutonomyMode::FullAutonomous,
            AccessProfile::Standard => AutonomyMode::SemiAutonomous,
            AccessProfile::Supervised | AccessProfile::ReadOnly => AutonomyMode::Supervised,
        }
    }

    /// Whether `call` would require user approval under the unified 3-mode
    /// access policy (`Ask permissions` / `Auto-approve safe` / `Full access`).
    /// Does not park.
    #[must_use]
    pub(crate) fn needs_approval(&self, call: &ToolCall) -> bool {
        let risk = RiskClass::classify(&call.name);
        if matches!(risk, RiskClass::ReadOnly) {
            return false;
        }
        if self.access.profile() == AccessProfile::ReadOnly {
            return true;
        }
        match self.effective_mode() {
            AutonomyMode::Supervised => true,
            AutonomyMode::SemiAutonomous => match risk {
                RiskClass::ReadOnly => false,
                RiskClass::Mutating => {
                    !(self.access.allows(call)
                        && self.has_verified_checkpoints()
                        && self.is_ordinary_workspace_write(call))
                }
                RiskClass::DangerousShell => {
                    let workspace = self.lock_state().workspace.clone();
                    !(workspace
                        .as_ref()
                        .is_some_and(|path| self.access.sandbox_posture(path) == "Verified")
                        && super::shell_policy::automatic_general_shell(&call.arguments))
                }
                RiskClass::ExternalMcp | RiskClass::ExternalWebRead => true,
            },
            AutonomyMode::FullAutonomous => false,
        }
    }

    /// Pre-register a pending entry for `call` so that an `ApprovalRequested`
    /// emission that follows can be resolved immediately without a race.
    /// Called by the runner before emitting the event; does not notify.
    pub(crate) fn prepare_pending(&self, call: &ToolCall) -> String {
        self.prepare_pending_with_group(call, None)
    }

    /// Pre-register a pending entry with M1-core grouping metadata.
    pub(crate) fn prepare_pending_with_group(
        &self,
        call: &ToolCall,
        group_key: Option<String>,
    ) -> String {
        let identity = self.identity(call);
        let mut state = self.lock_state();
        if let Some(existing) = state.pending.as_ref().filter(|pending| {
            pending.id == call.id
                && pending.tool_name == call.name
                && pending.arguments == call.arguments
                && pending.identity == identity
        }) {
            return existing.request_id.clone();
        }
        let request_id = next_request_id();
        state.pending = Some(PendingApproval {
            id: call.id.clone(),
            request_id: request_id.clone(),
            decision: None,
            tool_name: call.name.clone(),
            group_key,
            arguments: call.arguments.clone(),
            requested_at: now_unix_secs(),
            identity,
        });
        request_id
    }

    /// Decide for `call` per the autonomy ladder, or park until
    /// `respond(request_id, decision)` or cancellation. Returns
    /// `Err(())` when cancellation aborted the wait or the park deadline
    /// expired (the runner maps this to `AgentError::Cancelled`).
    pub(crate) fn request_approval(&self, call: &ToolCall) -> Result<ApprovalDecision, ()> {
        // Fast-path: auto-approved without ever creating a pending entry.
        if !self.needs_approval(call) {
            // A `prepare_pending` may have pre-registered this exact call id
            // before the mode was switched to auto-approve. That stale entry
            // would linger until the next different-id approval overwrote it
            // (hotfix-review backlog, classified BENIGN). Clear it here so a
            // late `respond` for the stale id resolves nothing (Task 6.2).
            let mut state = self.lock_state();
            if state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.id == call.id)
            {
                state.pending = None;
            }
            return Ok(ApprovalDecision::Approved);
        }

        self.park_until_resolved(call).map_err(|_| ())
    }

    /// Park unconditionally until `respond(request_id, decision)`,
    /// cancellation, or the park deadline (WS-C.2 injection hold).
    ///
    /// The same pending/response/cancellation machinery as
    /// [`Self::request_approval`], minus the ladder fast-path: the caller
    /// has already decided a park is required (a tripped injection scan),
    /// so an auto-approve mode must not swallow it. Returns
    /// `Err(ParkEnd::Cancelled)` when a user cancellation aborted the wait,
    /// `Err(ParkEnd::Shutdown)` when application shutdown aborted it
    /// (NEX-TASK-002), and `Err(ParkEnd::TimedOut)` when the deadline elapsed
    /// with no decision (NEX-AGENT-004) — every park arm (Ask parks, ladder parks,
    /// group-sticky parks, injection holds) funnels through this one wait,
    /// so the deadline covers them all.
    pub(crate) fn park_until_resolved(&self, call: &ToolCall) -> Result<ApprovalDecision, ParkEnd> {
        let identity = self.identity(call);
        let request_id = {
            let mut state = self.lock_state();
            match state.pending.as_ref() {
                Some(existing)
                    if existing.id == call.id
                        && existing.tool_name == call.name
                        && existing.arguments == call.arguments
                        && existing.identity == identity =>
                {
                    existing.request_id.clone()
                }
                Some(existing) if existing.id == call.id => {
                    state.pending = None;
                    return Ok(ApprovalDecision::Invalidated);
                }
                _ => {
                    let request_id = next_request_id();
                    state.pending = Some(PendingApproval {
                        id: call.id.clone(),
                        request_id: request_id.clone(),
                        decision: None,
                        tool_name: call.name.clone(),
                        group_key: None,
                        arguments: call.arguments.clone(),
                        requested_at: now_unix_secs(),
                        identity: identity.clone(),
                    });
                    request_id
                }
            }
        };

        // Park until a decision arrives, cancellation fires, or the deadline
        // elapses. Use a short timeout so a cancellation that only sets the
        // shared token (without notifying *this* gate's condvar, e.g. via
        // `RunControl::cancel`) still wakes promptly: the loop re-checks
        // `is_cancelled` each timeout. This extends the Task 3.2 no-deadlock
        // guarantee to approval waits even when only the token is shared.
        // The wait is additionally bounded by the park deadline fixed at
        // entry (NEX-AGENT-004): an unanswered approval can never block the
        // run thread — and hold the conversation claim — forever.
        let deadline = Instant::now() + self.timeout();
        let mut state = self.lock_state();
        loop {
            drop(state);
            let valid = self.identity(call) == identity && self.access.allows(call);
            state = self.lock_state();
            if !valid {
                state.pending = None;
                return Ok(ApprovalDecision::Invalidated);
            }
            if self.is_cancelled() {
                state.pending = None;
                return Err(self.cancel_end());
            }
            if let Some(pending) = state.pending.as_ref() {
                if pending.request_id == request_id {
                    if let Some(decision) = pending.decision {
                        let result = decision;
                        if decision == ApprovalDecision::Approved {
                            if let Some(identity) = identity.clone() {
                                state.once.insert(call.id.clone(), identity);
                            }
                        }
                        state.pending = None;
                        return Ok(result);
                    }
                } else {
                    return Ok(ApprovalDecision::Invalidated);
                }
            } else {
                // Pending cleared externally (e.g. cancellation).
                if self.is_cancelled() {
                    return Err(self.cancel_end());
                }
                return Ok(ApprovalDecision::Invalidated);
            }
            // Deadline check before sleeping: expiry clears the pending entry
            // (a late `respond` for this id then resolves nothing) and ends
            // the wait as a timeout, never as a user decision.
            let now = Instant::now();
            if now >= deadline {
                state.pending = None;
                // Shutdown may have landed after the loop-top `is_cancelled`
                // check (NEX-TASK-002): name the shutdown, never a timeout.
                if self.is_shutdown() {
                    return Err(ParkEnd::Shutdown);
                }
                return Err(ParkEnd::TimedOut);
            }
            // Wait with timeout to poll external cancellation, capped by the
            // remaining deadline so expiry is observed promptly.
            let wait = deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(20));
            let (next, _timeout) = self
                .signal
                .wait_timeout(state, wait)
                .unwrap_or_else(PoisonError::into_inner);
            state = next;
        }
    }

    /// Resolve a parked approval. Returns `true` when a pending request with
    /// `request_id` existed and was resolved.
    pub(crate) fn respond(&self, request_id: &str, decision: ApprovalDecision) -> bool {
        self.respond_with_scope(request_id, decision, None)
    }

    /// Resolve a parked approval with an M1-core scope: `None`/`"single"`
    /// resolves one call; `"group"` additionally records the decision as the
    /// session-sticky verdict for the pending call's group key (run lifetime).
    /// Returns `true` when a pending request existed and was resolved.
    /// The pending entry is kept until `request_approval` consumes it; the
    /// group verdict is stored atomically under the same lock so the runner
    /// cannot wake before the sticky is visible.
    pub(crate) fn respond_with_scope(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
        scope: Option<&str>,
    ) -> bool {
        let candidate = {
            let state = self.lock_state();
            state
                .pending
                .as_ref()
                .filter(|pending| pending.request_id == request_id)
                .map(|pending| {
                    (
                        ToolCall {
                            id: pending.id.clone(),
                            name: pending.tool_name.clone(),
                            arguments: pending.arguments.clone(),
                            thought_signature: None,
                        },
                        pending.identity.clone(),
                    )
                })
        };
        let Some((call, identity)) = candidate else {
            return false;
        };
        if scope == Some("group") && !self.reusable(&call) {
            return false;
        }
        if self.identity(&call) != identity || !self.access.allows(&call) {
            return false;
        }
        let mut state = self.lock_state();
        if let Some(pending) = state.pending.as_mut() {
            if pending.request_id == request_id
                && pending.identity == identity
                && pending.decision.is_none()
            {
                pending.decision = Some(decision);
                if scope == Some("group") {
                    if let Some(group_key) = pending.group_key.clone() {
                        state.group_decisions.insert(group_key, decision);
                    }
                }
                self.signal.notify_all();
                return true;
            }
        }
        false
    }

    /// Session-sticky verdict for `group_key`, if a group-scope resolution
    /// recorded one in this run.
    pub(crate) fn group_decision(&self, group_key: &str) -> Option<ApprovalDecision> {
        self.lock_state().group_decisions.get(group_key).copied()
    }

    /// Pending tool/group metadata for `request_id` (M1-core command bridge).
    pub(crate) fn pending_info(&self, request_id: &str) -> Option<(String, Option<String>)> {
        let state = self.lock_state();
        state.pending.as_ref().and_then(|pending| {
            if pending.request_id == request_id {
                Some((pending.tool_name.clone(), pending.group_key.clone()))
            } else {
                None
            }
        })
    }

    /// Read-only snapshot of the parked approval for the live-run inspector
    /// (G-15). Returns `None` when nothing is pending, and also when a
    /// decision is already recorded but not yet consumed by the park loop:
    /// a resolved park is never reported as still awaiting approval.
    #[must_use]
    pub(crate) fn pending_snapshot(&self) -> Option<PendingApprovalSnapshot> {
        let state = self.lock_state();
        let pending = state.pending.as_ref()?;
        if pending.decision.is_some() {
            return None;
        }
        let timeout_secs = state.timeout.as_secs();
        let call = ToolCall {
            id: pending.id.clone(),
            name: pending.tool_name.clone(),
            arguments: pending.arguments.clone(),
            thought_signature: None,
        };
        let snapshot = PendingApprovalSnapshot {
            call_id: pending.request_id.clone(),
            name: pending.tool_name.clone(),
            arguments: pending.arguments.clone(),
            timeout_secs,
            requested_at: pending.requested_at,
            expires_at: pending
                .requested_at
                .saturating_add(i64::try_from(timeout_secs).unwrap_or(i64::MAX)),
            metadata: ApprovalMetadata {
                access_profile: AccessProfile::ReadOnly,
                sandbox_posture: "PerCommandConsent",
                checkpoints_available: false,
                allow_for_run: false,
                sensitive_write: false,
                shell: None,
                web_target_host: None,
            },
        };
        drop(state);
        Some(PendingApprovalSnapshot {
            metadata: self.metadata(&call),
            ..snapshot
        })
    }

    #[cfg(test)]
    pub(crate) fn request_id_for_test(&self, provider_id: &str) -> Option<String> {
        self.lock_state()
            .pending
            .as_ref()
            .filter(|pending| pending.id == provider_id || pending.request_id == provider_id)
            .map(|pending| pending.request_id.clone())
    }
    #[cfg(test)]
    pub(crate) fn request_matches_for_test(&self, request: &str, provider: &str) -> bool {
        self.request_id_for_test(provider).as_deref() == Some(request)
    }
    #[cfg(test)]
    pub(crate) fn respond_for_test(&self, provider_id: &str, decision: ApprovalDecision) -> bool {
        self.request_id_for_test(provider_id)
            .is_some_and(|request| self.respond(&request, decision))
    }
    #[cfg(test)]
    pub(crate) fn respond_with_scope_for_test(
        &self,
        provider_id: &str,
        decision: ApprovalDecision,
        scope: Option<&str>,
    ) -> bool {
        self.request_id_for_test(provider_id)
            .is_some_and(|request| self.respond_with_scope(&request, decision, scope))
    }
    #[cfg(test)]
    pub(crate) fn has_pending_for(&self, id: &str) -> bool {
        let state = self.lock_state();
        match state.pending.as_ref() {
            Some(pending) => pending.id == id && pending.decision.is_none(),
            None => false,
        }
    }

    #[cfg(test)]
    pub(crate) fn has_any_pending(&self) -> bool {
        self.lock_state().pending.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::{Duration, Instant};

    fn tool_call(id: &str, name: &str) -> ToolCall {
        ToolCall {
            id: id.to_string(),
            name: name.to_string(),
            arguments: "{}".to_string(),
            thought_signature: None,
        }
    }

    fn wait_until_parked(gate: &ApprovalGate, id: &str) {
        let start = Instant::now();
        while !gate.has_pending_for(id) {
            assert!(
                start.elapsed() <= Duration::from_secs(2),
                "timed out waiting for gate to park id={id}"
            );
            thread::yield_now();
        }
    }

    #[test]
    fn risk_classification_covers_all_four_tools() {
        assert_eq!(RiskClass::classify("read_file"), RiskClass::ReadOnly);
        assert_eq!(RiskClass::classify("list_directory"), RiskClass::ReadOnly);
        assert_eq!(RiskClass::classify("write_file"), RiskClass::Mutating);
        // NEX-SEC-001: the shell is its own risk class, never plain Mutating.
        assert_eq!(
            RiskClass::classify("execute_command"),
            RiskClass::DangerousShell
        );
        // Unknown tools are conservative.
        assert_eq!(RiskClass::classify("does_not_exist"), RiskClass::Mutating);
        assert_eq!(RiskClass::classify(""), RiskClass::Mutating);
    }

    #[test]
    fn risk_class_maps_new_tools() {
        assert_eq!(RiskClass::classify("search_files"), RiskClass::ReadOnly);
        assert_eq!(RiskClass::classify("edit_file"), RiskClass::Mutating);
    }

    #[test]
    fn mode_is_readable_and_changeable_at_runtime() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        assert_eq!(gate.mode(), AutonomyMode::Supervised);
        gate.set_mode(AutonomyMode::FullAutonomous);
        assert_eq!(gate.mode(), AutonomyMode::FullAutonomous);
        // Clones share the same mode.
        let other = gate.clone();
        other.set_mode(AutonomyMode::SemiAutonomous);
        assert_eq!(gate.mode(), AutonomyMode::SemiAutonomous);
    }

    #[test]
    fn full_mode_x_risk_matrix_all_six_behaviors() {
        // Mode 1 (Ask permissions / Supervised): workspace reads auto-run;
        // mutations, shell, MCP, and web always ask.
        let sup = ApprovalGate::new(AutonomyMode::Supervised)
            .with_access(AccessContext::fixed(AccessProfile::Supervised));
        assert!(!sup.needs_approval(&tool_call("1", "read_file")));
        assert!(!sup.needs_approval(&tool_call("2", "list_directory")));
        assert!(sup.needs_approval(&tool_call("3", "write_file")));
        assert!(sup.needs_approval(&tool_call("4", "execute_command")));
        assert!(sup.needs_approval(&tool_call("5", "mcp__demo__ping")));
        assert!(sup.needs_approval(&tool_call("6", "web_fetch")));

        // Mode 2 (Auto-approve safe / Standard without checkpoints/sandbox):
        // reads auto; uncheckpointed writes, unverified shell, MCP, and web ask.
        let semi = ApprovalGate::new(AutonomyMode::SemiAutonomous);
        assert!(!semi.needs_approval(&tool_call("1", "read_file")));
        assert!(!semi.needs_approval(&tool_call("2", "list_directory")));
        assert!(semi.needs_approval(&tool_call("3", "write_file")));
        assert!(semi.needs_approval(&tool_call("4", "execute_command")));
        assert!(semi.needs_approval(&tool_call("5", "mcp__demo__ping")));
        assert!(semi.needs_approval(&tool_call("6", "web_fetch")));

        // FullAutonomous under default Standard access ceiling stays bounded to Auto-approve safe.
        let full_capped = ApprovalGate::new(AutonomyMode::FullAutonomous);
        assert!(!full_capped.is_full_access_active());
        assert!(!full_capped.needs_approval(&tool_call("1", "read_file")));
        assert!(!full_capped.needs_approval(&tool_call("2", "list_directory")));
        assert!(full_capped.needs_approval(&tool_call("3", "write_file")));
        assert!(full_capped.needs_approval(&tool_call("4", "execute_command")));
        assert!(full_capped.needs_approval(&tool_call("5", "mcp__demo__ping")));
        assert!(full_capped.needs_approval(&tool_call("6", "web_fetch")));

        // Mode 3 (Full access): auto-approves all tool categories without exceptions,
        // even if the gate's internal mode was initialized to SemiAutonomous.
        let full = ApprovalGate::new(AutonomyMode::SemiAutonomous)
            .with_access(AccessContext::fixed(AccessProfile::FullAccess));
        assert!(full.is_full_access_active());
        assert!(!full.needs_approval(&tool_call("1", "read_file")));
        assert!(!full.needs_approval(&tool_call("2", "list_directory")));
        assert!(!full.needs_approval(&tool_call("3", "write_file")));
        assert!(!full.needs_approval(&tool_call("4", "execute_command")));
        assert!(!full.needs_approval(&tool_call("5", "mcp__demo__ping")));
        assert!(!full.needs_approval(&tool_call("6", "web_fetch")));
    }

    #[test]
    fn shell_deny_floor_mode_x_tool_matrix() {
        // Under Standard (Auto-approve safe) / Supervised ceilings, shell and
        // non-checkpointed mutations still park in every mode. Under explicit
        // FullAccess + FullAutonomous, all tools auto-approve.
        let modes = [
            AutonomyMode::Supervised,
            AutonomyMode::SemiAutonomous,
            AutonomyMode::FullAutonomous,
        ];
        let tools = [
            "read_file",
            "list_directory",
            "search_files",
            "write_file",
            "edit_file",
            "execute_command",
            "mcp__demo__fetch",
            "does_not_exist",
        ];
        for mode in modes {
            let gate = ApprovalGate::new(mode);
            for tool in tools {
                let needs = gate.needs_approval(&tool_call("t", tool));
                let expected = !matches!(RiskClass::classify(tool), RiskClass::ReadOnly);
                assert_eq!(needs, expected, "mode={mode:?} tool={tool}");
            }
        }
        let full_access = ApprovalGate::new(AutonomyMode::FullAutonomous)
            .with_access(AccessContext::fixed(AccessProfile::FullAccess));
        for tool in tools {
            assert!(
                !full_access.needs_approval(&tool_call("t", tool)),
                "acknowledged Full access must auto-approve {tool}"
            );
        }
    }

    #[test]
    fn auto_approved_calls_return_immediately_without_parking() {
        let gate = ApprovalGate::new(AutonomyMode::FullAutonomous);
        let call = tool_call("auto", "read_file");
        let decision = gate.request_approval(&call).expect("auto approved");
        assert_eq!(decision, ApprovalDecision::Approved);
        assert!(!gate.has_any_pending());
        // Semi read also auto.
        let semi = ApprovalGate::new(AutonomyMode::SemiAutonomous);
        let read = tool_call("r", "list_directory");
        assert_eq!(
            semi.request_approval(&read).expect("auto"),
            ApprovalDecision::Approved
        );
        assert!(!semi.has_any_pending());
    }

    #[test]
    fn parked_approval_resolves_via_respond() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("c1", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call).expect("approved"));
        wait_until_parked(&gate, "c1");
        assert!(gate.respond_for_test("c1", ApprovalDecision::Approved));
        let decision = handle.join().expect("thread joins");
        assert_eq!(decision, ApprovalDecision::Approved);
        assert!(!gate.has_any_pending());
    }

    #[test]
    fn denied_decision_is_delivered() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("c2", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call).expect("denied"));
        wait_until_parked(&gate, "c2");
        assert!(gate.respond_for_test("c2", ApprovalDecision::Denied));
        let decision = handle.join().expect("join");
        assert_eq!(decision, ApprovalDecision::Denied);
    }

    #[test]
    fn wrong_request_id_does_not_resolve() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("real", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call).expect("approved"));
        wait_until_parked(&gate, "real");
        assert!(!gate.respond_for_test("wrong_id", ApprovalDecision::Approved));
        assert!(gate.has_pending_for("real"));
        // Still parked, now respond correctly.
        assert!(gate.respond_for_test("real", ApprovalDecision::Approved));
        let decision = handle.join().expect("join");
        assert_eq!(decision, ApprovalDecision::Approved);
    }

    #[test]
    fn cancel_while_parked_aborts_with_err_and_no_deadlock() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("wait", "execute_command");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call));
        wait_until_parked(&gate, "wait");
        gate.cancel();
        let res = handle.join().expect("join");
        assert!(res.is_err(), "cancellation must abort with Err");
        // Gate is reusable after cancellation: next auto call still works if mode allows.
        gate.set_mode(AutonomyMode::FullAutonomous);
        let auto_call = tool_call("next", "read_file");
        assert_eq!(
            gate.request_approval(&auto_call)
                .expect("auto after cancel"),
            ApprovalDecision::Approved
        );
    }

    #[test]
    fn park_deadline_expires_without_respond_and_clears_pending() {
        // NEX-AGENT-004: an unanswered park must terminate on its own. The
        // short deadline is a promptness bound, not a wall-clock margin —
        // the test asserts termination + outcome + cleanup, never `elapsed`.
        let gate =
            ApprovalGate::new(AutonomyMode::Supervised).with_timeout(Duration::from_millis(100));
        assert_eq!(gate.timeout(), Duration::from_millis(100));
        let call = tool_call("expire", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.park_until_resolved(&call));
        wait_until_parked(&gate, "expire");
        let res = handle.join().expect("parked thread terminates on expiry");
        assert_eq!(res, Err(ParkEnd::TimedOut));
        assert!(
            !gate.has_any_pending(),
            "expired park clears pending so a late respond resolves nothing"
        );
        assert!(
            !gate.respond_for_test("expire", ApprovalDecision::Approved),
            "late respond after expiry must not resolve"
        );
        // A decision that arrives before the deadline still wins.
        let gate = ApprovalGate::new(AutonomyMode::Supervised).with_timeout(Duration::from_mins(1));
        let call = tool_call("early", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.park_until_resolved(&call));
        wait_until_parked(&gate, "early");
        assert!(gate.respond_for_test("early", ApprovalDecision::Denied));
        assert_eq!(handle.join().expect("join"), Ok(ApprovalDecision::Denied));
    }

    #[test]
    fn set_timeout_is_shared_by_clones_and_covers_forced_parks() {
        // The deadline lives in the shared state: every clone — and the
        // ladder-bypassing forced park — observes the same timeout.
        let gate = ApprovalGate::new(AutonomyMode::FullAutonomous);
        gate.set_timeout(Duration::from_millis(100));
        assert_eq!(gate.clone().timeout(), Duration::from_millis(100));
        let call = tool_call("forced-expire", "read_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.park_until_resolved(&call));
        wait_until_parked(&gate, "forced-expire");
        assert_eq!(handle.join().expect("join"), Err(ParkEnd::TimedOut));
    }

    #[test]
    fn shared_cancellation_token_wiring_wakes_parked_wait() {
        // Simulate RunControl sharing: gate shares the run's token.
        let token = CancellationToken::new();
        let gate = ApprovalGate::with_token(AutonomyMode::Supervised, token.clone());
        let call = tool_call("shared", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call));
        wait_until_parked(&gate, "shared");
        // Cancelling via the shared token (as RunControl::cancel does) must wake.
        token.cancel();
        let res = handle.join().expect("join");
        assert!(res.is_err());
    }

    #[test]
    fn set_token_sharing_affects_all_clones() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let gate_clone = gate.clone();
        let token = CancellationToken::new();
        gate.set_token(token.clone());
        // Both clones see the same cancellation.
        let call = tool_call("x", "write_file");
        let gate2 = gate_clone.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call));
        wait_until_parked(&gate, "x");
        token.cancel();
        let res = handle.join().expect("join");
        assert!(res.is_err());
        assert!(gate.is_cancelled());
        assert!(gate_clone.is_cancelled());
    }

    #[test]
    fn runtime_mode_switch_changes_next_decision() {
        use crate::application::agent::access::{FULL_ACCESS_ACKNOWLEDGED_KEY, PROFILE_KEY};
        use crate::application::settings::SettingsService;
        use crate::infrastructure::database::in_memory_database;

        let db = in_memory_database();
        let settings = SettingsService::new(&db);
        settings
            .write(FULL_ACCESS_ACKNOWLEDGED_KEY, Some("true"))
            .unwrap();
        settings.write(PROFILE_KEY, Some("supervised")).unwrap();

        let gate =
            ApprovalGate::new(AutonomyMode::Supervised).with_access(AccessContext::root(&db));
        let write = tool_call("w1", "write_file");
        assert!(gate.needs_approval(&write));

        // AccessProfile decides live; switching profile to full_access removes approval.
        settings.write(PROFILE_KEY, Some("full_access")).unwrap();
        gate.set_mode(AutonomyMode::FullAutonomous);
        assert!(!gate.needs_approval(&write));

        // Gate mode alone cannot override AccessProfile::FullAccess.
        gate.set_mode(AutonomyMode::Supervised);
        assert!(!gate.needs_approval(&write));

        // Downgrading AccessProfile takes effect on the next decision.
        settings.write(PROFILE_KEY, Some("standard")).unwrap();
        gate.set_mode(AutonomyMode::SemiAutonomous);
        assert!(gate.needs_approval(&write));

        // Already-parked request is not auto-resolved by a live profile/mode switch.
        let gate2 = gate.clone();
        settings.write(PROFILE_KEY, Some("supervised")).unwrap();
        gate.set_mode(AutonomyMode::Supervised);
        let call = tool_call("park", "write_file");
        let handle = thread::spawn(move || gate2.request_approval(&call).expect("approved"));
        wait_until_parked(&gate, "park");
        settings.write(PROFILE_KEY, Some("full_access")).unwrap();
        gate.set_mode(AutonomyMode::FullAutonomous);
        assert!(!handle.is_finished(), "mode switch must not auto-resolve");
        assert!(gate.has_pending_for("park"));
        assert!(gate.respond_for_test("park", ApprovalDecision::Approved));
        let decision = handle.join().expect("join");
        assert_eq!(decision, ApprovalDecision::Approved);
    }

    #[test]
    fn cheap_clone_handle_shares_state() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let other = gate.clone();
        other.set_mode(AutonomyMode::FullAutonomous);
        assert_eq!(gate.mode(), AutonomyMode::FullAutonomous);
        // Respond via clone resolves wait on original.
        let call = tool_call("c", "write_file");
        gate.set_mode(AutonomyMode::Supervised);
        let g2 = gate.clone();
        let h = thread::spawn(move || g2.request_approval(&call).expect("ok"));
        wait_until_parked(&gate, "c");
        assert!(other.respond_for_test("c", ApprovalDecision::Denied));
        assert_eq!(h.join().unwrap(), ApprovalDecision::Denied);
    }

    #[test]
    fn gate_is_poison_safe() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let gate2 = gate.clone();
        // Poison the mutex by panicking while holding it.
        let _ = thread::spawn(move || {
            let _guard = gate2.state.lock().unwrap();
            panic!("intentional poison");
        })
        .join();
        // Next operation must recover, not deadlock.
        gate.set_mode(AutonomyMode::FullAutonomous);
        assert_eq!(gate.mode(), AutonomyMode::FullAutonomous);
        let call = tool_call("p", "read_file");
        // Should still auto-approve despite poisoning.
        assert_eq!(
            gate.request_approval(&call).expect("recovered"),
            ApprovalDecision::Approved
        );
    }

    #[test]
    fn prepare_pending_early_resolve_is_consumed_without_parking() {
        // Guard: if request_approval clobbers the early decision, this test
        // must fail (it would park forever instead of returning immediately).
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("early-1", "write_file");
        gate.prepare_pending(&call);
        assert!(gate.has_pending_for("early-1"));
        assert!(gate.respond_for_test("early-1", ApprovalDecision::Approved));
        // Decision is now set; has_pending_for is false but has_any_pending true (decision Some).
        assert!(!gate.has_pending_for("early-1"));
        assert!(gate.has_any_pending());
        // request_approval must consume the early decision without parking.
        // Use a channel with timeout to detect a clobber-bug that would park.
        let gate2 = gate.clone();
        let call2 = call.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let res = gate2.request_approval(&call2);
            let _ = tx.send(res);
        });
        let res = rx.recv_timeout(Duration::from_secs(1)).expect(
            "request_approval must return immediately — clobbered early decision would park",
        );
        let decision = res.expect("approved");
        assert_eq!(decision, ApprovalDecision::Approved);
        assert!(!gate.has_any_pending(), "pending cleared after consumption");
    }

    #[test]
    fn prepare_pending_normal_park_and_resolve_still_works() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("normal-1", "write_file");
        gate.prepare_pending(&call);
        assert!(gate.has_pending_for("normal-1"));
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.request_approval(&call).expect("approved"));
        wait_until_parked(&gate, "normal-1");
        assert!(!handle.is_finished(), "should be parked");
        assert!(gate.respond_for_test("normal-1", ApprovalDecision::Approved));
        let decision = handle.join().expect("join");
        assert_eq!(decision, ApprovalDecision::Approved);
        assert!(!gate.has_any_pending());
    }

    #[test]
    fn fast_path_clears_stale_prepared_pending() {
        // Hotfix-review backlog cleanup (Task 6.2): prepare → switch to
        // FullAutonomous → request_approval must auto-approve AND the stale
        // pre-registered pending must be gone afterwards. Observable via a
        // subsequent respond(same_id) returning false.
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("stale-1", "read_file");
        gate.prepare_pending(&call);
        assert!(gate.has_pending_for("stale-1"));
        gate.set_mode(AutonomyMode::FullAutonomous);
        let decision = gate.request_approval(&call).expect("auto-approved");
        assert_eq!(decision, ApprovalDecision::Approved);
        assert!(
            !gate.has_any_pending(),
            "stale prepared pending must be cleared by the fast-path"
        );
        assert!(
            !gate.respond_for_test("stale-1", ApprovalDecision::Denied),
            "a late respond for the stale id must not resolve anything"
        );
    }

    #[test]
    fn park_until_resolved_parks_even_when_ladder_auto_approves() {
        // WS-C.2 injection hold: `park_until_resolved` reuses the
        // pending/response machinery but skips the ladder fast-path, so a
        // FullAutonomous gate (which `request_approval` would auto-approve)
        // still parks until `respond`.
        let gate = ApprovalGate::new(AutonomyMode::FullAutonomous);
        let call = tool_call("forced-1", "read_file");
        // The ladder itself auto-approves this call ...
        assert_eq!(
            gate.request_approval(&call).expect("ladder auto"),
            ApprovalDecision::Approved
        );
        // ... but the forced park blocks for a real decision.
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.park_until_resolved(&call).expect("resolved"));
        wait_until_parked(&gate, "forced-1");
        assert!(!handle.is_finished(), "forced park must not auto-resolve");
        assert!(gate.respond_for_test("forced-1", ApprovalDecision::Denied));
        let decision = handle.join().expect("join");
        assert_eq!(decision, ApprovalDecision::Denied);
        assert!(!gate.has_any_pending());
    }

    #[test]
    fn expired_deadline_with_shutdown_flag_names_shutdown_not_timeout() {
        // NEX-TASK-002 characterization pin (#181): the shutdown origin is
        // pre-set here, so `token.shutdown()` also sets `cancelled` and the
        // loop-top `is_cancelled` check fires before the deadline-expiry
        // branch (`if self.is_shutdown()` inside the `now >= deadline`
        // arm) ever executes. This test therefore pins the loop-top path,
        // NOT the expiry branch — it passes identically pre-fix. The exact
        // expiry-vs-shutdown interleaving inside the expiry branch itself is
        // covered by inspection (the added `is_shutdown` check reads
        // directly off the shared token with no scheduling dependence).
        // Zero timeout = expired at park entry; single-threaded, so no
        // scheduling dependence. Outcome asserts only, never `elapsed`.
        let token = CancellationToken::new();
        token.shutdown();
        let gate =
            ApprovalGate::with_token(AutonomyMode::Supervised, token).with_timeout(Duration::ZERO);
        let call = tool_call("shutdown-expired", "write_file");
        assert_eq!(gate.park_until_resolved(&call), Err(ParkEnd::Shutdown));
        assert!(
            !gate.has_any_pending(),
            "shutdown expiry clears pending like every other park end"
        );
        // Non-shutdown paths are unchanged: plain expiry is still a timeout.
        let plain = ApprovalGate::new(AutonomyMode::Supervised).with_timeout(Duration::ZERO);
        let call = tool_call("plain-expired", "write_file");
        assert_eq!(plain.park_until_resolved(&call), Err(ParkEnd::TimedOut));
        // A user cancel (no shutdown origin) is still a cancel, not a timeout.
        let cancelled_token = CancellationToken::new();
        cancelled_token.cancel();
        let cancelled = ApprovalGate::with_token(AutonomyMode::Supervised, cancelled_token)
            .with_timeout(Duration::ZERO);
        let call = tool_call("cancelled-expired", "write_file");
        assert_eq!(
            cancelled.park_until_resolved(&call),
            Err(ParkEnd::Cancelled)
        );
    }

    #[test]
    fn pending_snapshot_is_none_without_a_pending_approval() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        assert_eq!(gate.pending_snapshot(), None);
        // The auto-approved fast path never creates a pending entry at all.
        gate.set_mode(AutonomyMode::FullAutonomous);
        let call = tool_call("auto", "read_file");
        assert_eq!(
            gate.request_approval(&call).expect("auto approved"),
            ApprovalDecision::Approved
        );
        assert_eq!(gate.pending_snapshot(), None);
    }

    #[test]
    fn pending_snapshot_reports_the_parked_call_and_deadline_window() {
        let gate =
            ApprovalGate::new(AutonomyMode::Supervised).with_timeout(Duration::from_mins(10));
        let mut call = tool_call("snap-1", "write_file");
        call.arguments = r#"{"path":"notes.md"}"#.to_string();
        gate.prepare_pending_with_group(&call, Some("coding:write_file:docs".to_string()));

        let snapshot = gate.pending_snapshot().expect("parked call is visible");
        assert!(gate.request_matches_for_test(&snapshot.call_id, "snap-1"));
        assert_eq!(snapshot.name, "write_file");
        assert_eq!(snapshot.arguments, r#"{"path":"notes.md"}"#);
        assert_eq!(snapshot.timeout_secs, gate.timeout().as_secs());
        assert_eq!(
            snapshot.expires_at,
            snapshot
                .requested_at
                .saturating_add(i64::try_from(snapshot.timeout_secs).expect("timeout fits in i64"))
        );
        // The anchor is real wall-clock seconds, never a placeholder zero.
        assert!(
            snapshot.requested_at > 0,
            "requested_at must be a Unix-seconds stamp"
        );
    }

    #[test]
    fn pending_snapshot_is_none_once_a_decision_is_recorded() {
        let gate = ApprovalGate::new(AutonomyMode::Supervised);
        let call = tool_call("resolved-1", "write_file");
        gate.prepare_pending(&call);
        assert!(
            gate.pending_snapshot().is_some(),
            "prepared park is visible"
        );
        assert!(gate.respond_for_test("resolved-1", ApprovalDecision::Approved));
        assert_eq!(
            gate.pending_snapshot(),
            None,
            "a resolved-before-consume park must never read as awaiting approval"
        );
        // The entry itself survives until the park loop consumes it; only the
        // snapshot hides it, so a late caller is never misled either way.
        assert!(gate.has_any_pending());
    }

    #[test]
    fn pending_snapshot_keeps_the_early_prepared_anchor_and_arguments() {
        let gate =
            ApprovalGate::new(AutonomyMode::Supervised).with_timeout(Duration::from_mins(10));
        let mut call = tool_call("reuse-1", "write_file");
        call.arguments = r#"{"path":"reuse.md"}"#.to_string();
        gate.prepare_pending(&call);
        let prepared = gate.pending_snapshot().expect("prepared entry visible");

        // The park must reuse the early-prepared entry instead of replacing
        // it, so the arguments and the requested-at anchor survive.
        let gate2 = gate.clone();
        let parked_call = call.clone();
        let handle = thread::spawn(move || gate2.request_approval(&parked_call).expect("approved"));
        wait_until_parked(&gate, "reuse-1");
        let reused = gate.pending_snapshot().expect("still visible while parked");
        assert_eq!(reused.arguments, prepared.arguments);
        assert_eq!(reused.requested_at, prepared.requested_at);

        assert!(gate.respond_for_test("reuse-1", ApprovalDecision::Approved));
        assert_eq!(handle.join().expect("join"), ApprovalDecision::Approved);
        assert_eq!(gate.pending_snapshot(), None);
    }

    #[test]
    fn shutdown_during_parked_loop_names_shutdown_not_timeout() {
        // NEX-TASK-002 loop-traversal pin (#181): this test exercises the
        // park loop itself under shutdown, which the characterization pin
        // above does not. The parked thread enters `park_until_resolved`
        // with a generous (far-future) deadline and blocks in the
        // wait-timeout loop; the test thread then signals shutdown on the
        // shared token once the park is observed. The loop's next
        // `is_cancelled` re-check observes the shutdown origin and the wait
        // ends as `Shutdown` — outcome assert only, never `elapsed`.
        // Which part remains inspection-covered: the exact
        // expiry-vs-shutdown interleaving *inside* the `now >= deadline`
        // branch (shutdown landing between the loop-top check and the
        // expiry check) cannot be scheduled deterministically from a test,
        // so that two-line `is_shutdown` read is verified by inspection.
        let token = CancellationToken::new();
        let gate = ApprovalGate::with_token(AutonomyMode::Supervised, token.clone())
            .with_timeout(Duration::from_mins(10));
        let call = tool_call("shutdown-during-park", "write_file");
        let gate2 = gate.clone();
        let handle = thread::spawn(move || gate2.park_until_resolved(&call));
        wait_until_parked(&gate, "shutdown-during-park");
        token.shutdown();
        let res = handle.join().expect("parked thread terminates on shutdown");
        assert_eq!(res, Err(ParkEnd::Shutdown));
        assert!(
            !gate.has_any_pending(),
            "shutdown during park clears pending like every other park end"
        );
    }

    #[test]
    fn standard_verified_allows_only_certain_general_shell_without_prompt() {
        use crate::application::agent::access::PROFILE_KEY;
        use crate::application::agent::shell_policy::ShellCategory;
        use crate::application::agent::tools::{
            test_support::{call, temp_workspace},
            ToolError, ToolRegistry,
        };
        use crate::application::settings::SettingsService;
        use crate::infrastructure::database::in_memory_database;
        use serde_json::json;

        let _sandbox_lock = super::super::sandbox::test_lock();
        let db = in_memory_database();
        let workspace = temp_workspace();
        SettingsService::new(&db)
            .write(PROFILE_KEY, Some("standard"))
            .unwrap();
        let access = AccessContext::root(&db).with_sandbox_enabled(true);
        let gate = ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(access.clone());
        gate.bind_workspace(&workspace);
        super::super::sandbox::set_test_status(&workspace, true, Duration::ZERO);

        let general = call("execute_command", json!({"command": "echo ok", "cwd": "."}));
        assert!(!gate.needs_approval(&general));
        assert_eq!(
            gate.request_approval(&general),
            Ok(ApprovalDecision::Approved)
        );
        assert!(!gate.has_any_pending());
        let meta = gate.metadata(&general);
        assert_eq!(meta.sandbox_posture, "Verified");
        assert_eq!(
            meta.shell.as_ref().map(|s| s.category),
            Some(ShellCategory::GeneralShell)
        );

        gate.set_mode(AutonomyMode::FullAutonomous);
        assert!(!gate.needs_approval(&general));

        // AccessProfile decides: legacy gate.mode() does not override Standard + Verified.
        gate.set_mode(AutonomyMode::Supervised);
        assert!(!gate.needs_approval(&general));
        gate.set_mode(AutonomyMode::SemiAutonomous);

        // Supervised profile still requires consent even under Verified sandbox.
        SettingsService::new(&db)
            .write(PROFILE_KEY, Some("supervised"))
            .unwrap();
        assert!(gate.needs_approval(&general));
        SettingsService::new(&db)
            .write(PROFILE_KEY, Some("standard"))
            .unwrap();

        let gated_cases = [
            (
                "DependencyInstall",
                json!({"command": "npm install left-pad", "cwd": "."}),
            ),
            (
                "DestructiveGit",
                json!({"command": "git reset --hard", "cwd": "."}),
            ),
            (
                "PublishOrRemote",
                json!({"command": "npm publish", "cwd": "."}),
            ),
            ("MassDelete", json!({"command": "rm -rf dist", "cwd": "."})),
            (
                "ParseUncertainWrapper",
                json!({"command": "python -c print(1)", "cwd": "."}),
            ),
            (
                "ParseUncertainExpansion",
                json!({"command": "echo $HOME %PATH%", "cwd": "."}),
            ),
            (
                "EscalationUnsandboxed",
                json!({"command": "echo ok", "cwd": ".", "unsandboxed": true}),
            ),
            (
                "EscalationAssertedPosture",
                json!({"command": "echo ok", "cwd": ".", "sandbox_posture": "Verified"}),
            ),
            (
                "EscalationSudo",
                json!({"command": "sudo echo ok", "cwd": "."}),
            ),
        ];
        for (label, args) in gated_cases {
            let req = call("execute_command", args);
            assert!(gate.needs_approval(&req), "{label} must require consent");
            assert_eq!(
                ToolRegistry::execute_agent(
                    &req,
                    &workspace,
                    &CancellationToken::new(),
                    Some(&gate)
                ),
                Err(ToolError::ConsentInvalidated),
                "{label} must fail closed without explicit consent"
            );
        }

        super::super::sandbox::clear_test_status(&workspace);
        std::fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn verified_posture_drops_to_consent_on_ttl_workspace_or_policy_invalidation() {
        use crate::application::agent::access::PROFILE_KEY;
        use crate::application::agent::tools::test_support::{call, temp_workspace};
        use crate::application::settings::SettingsService;
        use crate::infrastructure::database::in_memory_database;
        use serde_json::json;

        let _sandbox_lock = super::super::sandbox::test_lock();
        let db = in_memory_database();
        let ws1 = temp_workspace();
        let ws2 = temp_workspace();
        let access = AccessContext::root(&db).with_sandbox_enabled(true);
        let gate = ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(access.clone());
        let general = call("execute_command", json!({"command": "echo ok", "cwd": "."}));

        gate.bind_workspace(&ws1);
        super::super::sandbox::set_test_status(&ws1, true, Duration::ZERO);
        assert!(!gate.needs_approval(&general));
        assert_eq!(gate.metadata(&general).sandbox_posture, "Verified");

        // 30s TTL expiry drops Verified back to PerCommandConsent.
        super::super::sandbox::set_test_status(&ws1, true, Duration::from_secs(31));
        assert_eq!(gate.metadata(&general).sandbox_posture, "PerCommandConsent");
        assert!(gate.needs_approval(&general));

        // Workspace switch invalidates pending consent and drops to unverified ws2 posture.
        super::super::sandbox::set_test_status(&ws1, true, Duration::ZERO);
        assert!(!gate.needs_approval(&general));
        let pending_req = call(
            "execute_command",
            json!({"command": "npm install foo", "cwd": "."}),
        );
        let request_id = gate.prepare_pending(&pending_req);
        gate.bind_workspace(&ws2);
        assert_eq!(gate.metadata(&general).sandbox_posture, "PerCommandConsent");
        assert!(gate.needs_approval(&general));
        assert!(!gate.respond(&request_id, ApprovalDecision::Approved));
        assert_eq!(
            gate.park_until_resolved(&pending_req),
            Ok(ApprovalDecision::Invalidated)
        );

        // Policy profile / plan / sandbox invalidation drops Verified automation.
        gate.bind_workspace(&ws1);
        assert!(!gate.needs_approval(&general));
        SettingsService::new(&db)
            .write(PROFILE_KEY, Some("supervised"))
            .unwrap();
        assert!(gate.needs_approval(&general));
        SettingsService::new(&db)
            .write(PROFILE_KEY, Some("standard"))
            .unwrap();
        assert!(!gate.needs_approval(&general));

        access.set_plan(true);
        assert!(gate.needs_approval(&general));
        access.set_plan(false);
        assert!(!gate.needs_approval(&general));

        super::super::sandbox::invalidate(&ws1);
        assert_eq!(gate.metadata(&general).sandbox_posture, "PerCommandConsent");
        assert!(gate.needs_approval(&general));

        super::super::sandbox::clear_test_status(&ws1);
        std::fs::remove_dir_all(&ws1).unwrap();
        std::fs::remove_dir_all(&ws2).unwrap();
    }

    #[test]
    fn verified_sandbox_launch_failure_rejects_fail_closed_without_unsandboxed_fallback() {
        use crate::application::agent::tools::{
            test_support::{call, temp_workspace},
            ToolError, ToolRegistry,
        };
        use crate::infrastructure::database::in_memory_database;
        use serde_json::json;

        let _sandbox_lock = super::super::sandbox::test_lock();
        let db = in_memory_database();
        let workspace = temp_workspace();
        let marker = workspace.join("unsandboxed-marker.txt");
        let cmd = if cfg!(windows) {
            format!("echo escaped > \"{}\"", marker.display())
        } else {
            format!("echo escaped > '{}'", marker.display())
        };
        let args = json!({"command": cmd, "cwd": "."});
        let direct_call = call("execute_command", args);

        super::super::sandbox::set_test_status(&workspace, true, Duration::ZERO);
        let token = CancellationToken::new();

        // 1. Failed sandboxed spawn under an active sandboxed permit must fail closed,
        // never fall back to unsandboxed spawn_in_process_tree, and invalidate posture.
        super::super::sandbox::fail_next_sandboxed_spawn();
        let err = super::super::sandbox::authorized(&workspace, true, || {
            ToolRegistry::execute(&direct_call, &workspace)
        });
        assert!(
            matches!(err, Err(ToolError::Io(_))),
            "sandboxed launch failure must return Io error, got: {err:?}"
        );
        assert!(!marker.exists(), "command must never run unsandboxed");
        assert_eq!(
            super::super::sandbox::status(&workspace).posture,
            "PerCommandConsent"
        );

        // 2. Invalidated permit during execute must NOT trigger
        // the legacy cfg(test) unsandboxed fallback when a permit is active.
        super::super::sandbox::set_test_status(&workspace, true, Duration::ZERO);
        let invalidated = super::super::sandbox::authorized(&workspace, true, || {
            super::super::sandbox::invalidate(&workspace);
            ToolRegistry::execute(&direct_call, &workspace)
        });
        assert_eq!(invalidated, Err(ToolError::ConsentInvalidated));
        assert!(
            !marker.exists(),
            "invalidated permit must never run unsandboxed"
        );

        // 3. End-to-end through ApprovalGate::execute_authorized when host verifies sandbox.
        if super::super::sandbox::refresh(&workspace).posture == "Verified" {
            let access = AccessContext::root(&db).with_sandbox_enabled(true);
            let gate = ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(access);
            gate.bind_workspace(&workspace);
            let safe_call = call(
                "execute_command",
                json!({"command": "echo verified-ok", "cwd": "."}),
            );
            assert!(!gate.needs_approval(&safe_call));
            let ok = ToolRegistry::execute_agent(&safe_call, &workspace, &token, Some(&gate));
            assert!(
                ok.as_deref().is_ok_and(|out| out.contains("verified-ok")),
                "Verified GeneralShell must execute inside native sandbox: {ok:?}"
            );

            let marker_call = call(
                "execute_command",
                json!({"command": format!("echo escaped > \"{}\"", marker.display()), "cwd": "."}),
            );
            assert!(
                gate.needs_approval(&marker_call),
                "shell redirect must still require explicit gate consent"
            );
            let request_id = gate.prepare_pending(&marker_call);
            assert!(gate.respond(&request_id, ApprovalDecision::Approved));
            assert_eq!(
                gate.request_approval(&marker_call),
                Ok(ApprovalDecision::Approved)
            );
            super::super::sandbox::fail_next_sandboxed_spawn();
            let fail = ToolRegistry::execute_agent(&marker_call, &workspace, &token, Some(&gate));
            assert!(
                matches!(fail, Err(ToolError::Io(_))),
                "gate-authorized sandboxed failure must fail closed: {fail:?}"
            );
            assert!(!marker.exists());
            assert_eq!(
                super::super::sandbox::status(&workspace).posture,
                "PerCommandConsent"
            );
        }

        super::super::sandbox::clear_test_status(&workspace);
        std::fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn seeded_default_shell_ask_yields_only_for_verified_general_shell() {
        use crate::application::agent::permissions::{
            delete_rule, insert_rule, PermissionStore, RuleEffect,
        };
        use crate::application::agent::tools::{
            test_support::{call, temp_workspace},
            ToolError,
        };
        use crate::infrastructure::database::in_memory_database;
        use serde_json::json;

        let _sandbox_lock = super::super::sandbox::test_lock();
        let db = in_memory_database();
        let seeded = PermissionStore::load(&db);
        assert!(seeded.is_seeded_default_shell_ask(Some(1)));
        assert!(!seeded.is_seeded_default_shell_ask(None));

        let workspace = temp_workspace();
        let safe_call = call(
            "execute_command",
            json!({"command": "echo verified-ok", "cwd": "."}),
        );

        // When sandbox is disabled (PerCommandConsent), the v7 seed still requires consent.
        let unverified_gate =
            ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(AccessContext::root(&db));
        unverified_gate.bind_workspace(&workspace);
        assert_eq!(
            unverified_gate.execute_authorized(
                &safe_call,
                &workspace,
                |_, _| Ok("ran".to_string())
            ),
            Err(ToolError::ConsentInvalidated)
        );

        if super::super::sandbox::refresh(&workspace).posture == "Verified" {
            let access = AccessContext::root(&db).with_sandbox_enabled(true);
            let gate = ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(access);
            gate.bind_workspace(&workspace);

            assert!(!gate.needs_approval(&safe_call));
            assert_eq!(
                gate.execute_authorized(&safe_call, &workspace, |_, _| Ok("ran".to_string())),
                Ok("ran".to_string())
            );

            // An uncertain/non-GeneralShell command still requires consent against the v7 seed.
            let install_call = call(
                "execute_command",
                json!({"command": "npm install left-pad", "cwd": "."}),
            );
            assert_eq!(
                gate.execute_authorized(&install_call, &workspace, |_, _| Ok("ran".to_string())),
                Err(ToolError::ConsentInvalidated)
            );

            // Replace the v7 seed (priority 50) with an explicit user-added Ask rule (priority 100);
            // explicit Ask rules must never be bypassed even for Verified GeneralShell.
            assert!(delete_rule(&db, 1).expect("delete v7 seed"));
            let custom_id = insert_rule(
                &db,
                "coding",
                "execute_command",
                Some("*"),
                RuleEffect::Ask,
                100,
            )
            .expect("insert custom ask");
            let custom_store = PermissionStore::load(&db);
            assert!(!custom_store.is_seeded_default_shell_ask(Some(custom_id)));
            assert_eq!(
                gate.execute_authorized(&safe_call, &workspace, |_, _| Ok("ran".to_string())),
                Err(ToolError::ConsentInvalidated)
            );
        }

        super::super::sandbox::clear_test_status(&workspace);
        std::fs::remove_dir_all(&workspace).unwrap();
    }

    fn approve_call_once(gate: &ApprovalGate, call: &ToolCall) {
        let req = gate.prepare_pending(call);
        assert!(gate.respond(&req, ApprovalDecision::Approved));
        assert_eq!(
            gate.park_until_resolved(call),
            Ok(ApprovalDecision::Approved)
        );
    }

    #[test]
    fn parked_consent_survives_ttl_expiry_across_park_and_execute() {
        use crate::application::agent::tools::test_support::{call, temp_workspace};
        use crate::infrastructure::database::in_memory_database;
        use nexora_os_exec::SandboxVerificationStatus;
        use serde_json::json;

        let _sandbox_lock = super::super::sandbox::test_lock();
        let db = in_memory_database();
        let workspace = temp_workspace();
        let access = AccessContext::root(&db).with_sandbox_enabled(true);
        let gate = ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(access);
        gate.bind_workspace(&workspace);

        let install_call = call(
            "execute_command",
            json!({"command": "npm install left-pad", "cwd": "."}),
        );
        let general_call = call("execute_command", json!({"command": "echo ok", "cwd": "."}));

        // 1. Verified posture + parked DependencyInstall: >30s elapsed mid-park and before
        //    execute_authorized succeeds when the probe still verifies with the same posture/fp.
        super::super::sandbox::set_test_probe(
            &workspace,
            Some(SandboxVerificationStatus::Verified {
                mechanism: "test-sandbox".into(),
            }),
        );
        assert_eq!(
            super::super::sandbox::refresh(&workspace).posture,
            "Verified"
        );
        assert!(gate.needs_approval(&install_call));
        let request_id = gate.prepare_pending(&install_call);
        let park_gate = gate.clone();
        let park_call = install_call.clone();
        let (expired_read_tx, expired_read_rx) = std::sync::mpsc::channel();
        let park_thread = std::thread::spawn(move || {
            // Initial identity and first validation are fresh. Cross the TTL
            // boundary during the next identity read of an established park.
            super::super::sandbox::expire_identity_read_for_test(2, Some(expired_read_tx));
            park_gate.park_until_resolved(&park_call)
        });

        expired_read_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("parked identity read crossed the TTL boundary");
        assert!(
            gate.has_any_pending(),
            "TTL expiry alone must not invalidate a parked Verified consent"
        );
        assert!(gate.respond(&request_id, ApprovalDecision::Approved));
        assert_eq!(park_thread.join().unwrap(), Ok(ApprovalDecision::Approved));

        super::super::sandbox::age_test_status(&workspace, Duration::from_secs(31));
        assert_eq!(
            gate.execute_authorized(&install_call, &workspace, |_, _| Ok("ran".to_string())),
            Ok("ran".to_string())
        );

        // 2. PerCommandConsent (Unavailable) + parked GeneralShell: >30s elapsed succeeds when unchanged.
        super::super::sandbox::set_test_probe(
            &workspace,
            Some(SandboxVerificationStatus::Unavailable {
                reason: "test-unavailable".into(),
            }),
        );
        assert_eq!(
            super::super::sandbox::refresh(&workspace).posture,
            "PerCommandConsent"
        );
        assert!(gate.needs_approval(&general_call));
        let request_id = gate.prepare_pending(&general_call);
        super::super::sandbox::age_test_status(&workspace, Duration::from_secs(31));
        assert!(gate.respond(&request_id, ApprovalDecision::Approved));
        assert_eq!(
            gate.park_until_resolved(&general_call),
            Ok(ApprovalDecision::Approved)
        );
        super::super::sandbox::age_test_status(&workspace, Duration::from_secs(31));
        assert_eq!(
            gate.execute_authorized(&general_call, &workspace, |_, _| Ok("ran".to_string())),
            Ok("ran".to_string())
        );

        // 3. Live host probe path: when host verifies native sandbox, >30s approval still succeeds.
        super::super::sandbox::set_test_probe(&workspace, None);
        if super::super::sandbox::refresh(&workspace).posture == "Verified" {
            let live_req = gate.prepare_pending(&install_call);
            super::super::sandbox::age_test_status(&workspace, Duration::from_secs(31));
            assert!(gate.respond(&live_req, ApprovalDecision::Approved));
            assert_eq!(
                gate.park_until_resolved(&install_call),
                Ok(ApprovalDecision::Approved)
            );
            super::super::sandbox::age_test_status(&workspace, Duration::from_secs(31));
            assert_eq!(
                gate.execute_authorized(&install_call, &workspace, |_, _| Ok("ran".to_string())),
                Ok("ran".to_string())
            );
        }

        super::super::sandbox::clear_test_status(&workspace);
        std::fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn parked_consent_fails_closed_on_degradation_invalidation_and_fingerprint() {
        use crate::application::agent::tools::{
            test_support::{call, temp_workspace},
            ToolError,
        };
        use crate::infrastructure::database::in_memory_database;
        use nexora_os_exec::SandboxVerificationStatus;
        use serde_json::json;

        let _sandbox_lock = super::super::sandbox::test_lock();
        let db = in_memory_database();
        let workspace = temp_workspace();
        let access = AccessContext::root(&db).with_sandbox_enabled(true);
        let gate = ApprovalGate::new(AutonomyMode::SemiAutonomous).with_access(access);
        gate.bind_workspace(&workspace);
        let install_call = call(
            "execute_command",
            json!({"command": "npm install left-pad", "cwd": "."}),
        );

        let verified = SandboxVerificationStatus::Verified {
            mechanism: "test-sandbox".into(),
        };

        // 1. Real posture degradation during >30s park invalidates fail-closed.
        super::super::sandbox::set_test_probe(&workspace, Some(verified.clone()));
        super::super::sandbox::refresh(&workspace);
        let degrade_req = gate.prepare_pending(&install_call);
        let park_gate = gate.clone();
        let park_call = install_call.clone();
        let park_thread = std::thread::spawn(move || {
            // Initial identity and first validation are fresh. Degrade posture across
            // the TTL boundary on the next parked identity check without sleep races.
            super::super::sandbox::degrade_identity_read_for_test(
                2,
                SandboxVerificationStatus::Unavailable {
                    reason: "sandbox degraded".into(),
                },
            );
            park_gate.park_until_resolved(&park_call)
        });
        assert_eq!(
            park_thread.join().unwrap(),
            Ok(ApprovalDecision::Invalidated)
        );
        assert!(!gate.respond(&degrade_req, ApprovalDecision::Approved));

        // 2. Real posture degradation after approval but before execute_authorized fails closed.
        super::super::sandbox::set_test_probe(&workspace, Some(verified.clone()));
        super::super::sandbox::refresh(&workspace);
        approve_call_once(&gate, &install_call);
        super::super::sandbox::set_test_probe(
            &workspace,
            Some(SandboxVerificationStatus::Unavailable {
                reason: "sandbox degraded before exec".into(),
            }),
        );
        assert_eq!(
            gate.execute_authorized(&install_call, &workspace, |_, _| Ok("ran".to_string())),
            Err(ToolError::ConsentInvalidated)
        );

        // 3. Explicit sandbox::invalidate() or fingerprint mismatch still fails closed.
        super::super::sandbox::set_test_probe(&workspace, Some(verified));
        super::super::sandbox::refresh(&workspace);
        approve_call_once(&gate, &install_call);
        super::super::sandbox::invalidate(&workspace);
        assert_eq!(
            gate.execute_authorized(&install_call, &workspace, |_, _| Ok("ran".to_string())),
            Err(ToolError::ConsentInvalidated)
        );

        super::super::sandbox::refresh(&workspace);
        approve_call_once(&gate, &install_call);
        super::super::sandbox::set_test_status_with_fingerprint(
            &workspace,
            true,
            Some("changed-fingerprint"),
            Duration::ZERO,
        );
        assert_eq!(
            gate.execute_authorized(&install_call, &workspace, |_, _| Ok("ran".to_string())),
            Err(ToolError::ConsentInvalidated)
        );

        super::super::sandbox::clear_test_status(&workspace);
        std::fs::remove_dir_all(&workspace).unwrap();
    }
}
