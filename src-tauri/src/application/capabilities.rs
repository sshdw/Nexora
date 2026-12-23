//! `(connection_id, model_id)` Capability Catalog & Provenance (`M06` / P10, P11).
//!
//! Enforces strict precedence:
//! `User Manual Override (app_settings)` > `Provider API Metadata (zero-token /models)`
//! > `Built-in Verified Catalog` > `Unknown`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use nexora_core::config::{MODEL_CAPABILITY_OVERRIDES_KEY, SELECTED_EFFORT_KEY};
use nexora_core::provider::{
    ExecutorError, ModelConfig, PreparedConnectionPolicy, PreparedModelPolicy, ReasoningEffort,
    UsableInputCapacity, OPENAI_COMPAT_NAME,
};
use serde::{Deserialize, Serialize};

use crate::infrastructure::database::Database;
use crate::infrastructure::providers::metadata::{
    fetch_connection_metadata, probe_connection_metadata, sanitize_effort_evidence,
    ApiModelMetadata, ContextWindowSemantics, EffortSupport, MetadataProbeError,
};
use crate::infrastructure::providers::openai::CompatConfig;
use crate::infrastructure::providers::supported_providers;

use super::agent::compaction;
use super::compat::CompatEndpointService;
use super::execution::RequestExecutionService;
use super::project_dir;
use super::settings::{
    configured_workspace_root, resolve_effective_setting, save_scoped_setting, ScopedSaveError,
    SettingScope, SettingsService,
};

/// Origin of a capability layer applied for `(connection_id, model_id)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CapabilityProvenance {
    ManualOverride,
    ApiMetadata,
    BuiltInCatalog,
    Unknown,
}

impl CapabilityProvenance {
    /// Precedence rank (`ManualOverride > ApiMetadata > BuiltInCatalog > Unknown`).
    const fn rank(self) -> u8 {
        match self {
            Self::Unknown => 0,
            Self::BuiltInCatalog => 1,
            Self::ApiMetadata => 2,
            Self::ManualOverride => 3,
        }
    }
}

/// Independent per-field provenance for every resolved capability dimension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct CapabilityFieldProvenance {
    pub context_window: CapabilityProvenance,
    pub max_output_tokens: CapabilityProvenance,
    pub supported_efforts: CapabilityProvenance,
    pub supports_thinking: CapabilityProvenance,
    pub supports_attachments: CapabilityProvenance,
    pub supports_tools: CapabilityProvenance,
}

impl CapabilityFieldProvenance {
    pub(crate) const fn all(provenance: CapabilityProvenance) -> Self {
        Self {
            context_window: provenance,
            max_output_tokens: provenance,
            supported_efforts: provenance,
            supports_thinking: provenance,
            supports_attachments: provenance,
            supports_tools: provenance,
        }
    }

    /// Highest-precedence provenance across all six capability fields.
    #[must_use]
    pub(crate) fn summary(self) -> CapabilityProvenance {
        [
            self.context_window,
            self.max_output_tokens,
            self.supported_efforts,
            self.supports_thinking,
            self.supports_attachments,
            self.supports_tools,
        ]
        .into_iter()
        .max_by_key(|p| p.rank())
        .unwrap_or(CapabilityProvenance::Unknown)
    }
}

/// Non-authoritative heuristic family hint (remote/cloud models only; always
/// `None` for dedicated local runtimes). Never merged into effective capability
/// fields or serialized as wire-level proof.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct HeuristicCapabilityHints {
    pub family: String,
    pub context_window: u32,
    pub max_output_tokens: u32,
    pub supported_efforts: Vec<String>,
    pub supports_thinking: bool,
    pub supports_attachments: bool,
    pub supports_tools: bool,
}

/// Safe effective input capacity computed from documented window semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct EffectiveInputBudget {
    /// Total safe input token capacity before reaching the documented input limit.
    /// `None` when `context_window` is unknown (proactive compaction stays dormant).
    pub safe_input_capacity: Option<u64>,
    /// Remaining input tokens after subtracting `prompt_overhead_tokens`.
    /// `None` when `context_window` is unknown.
    pub available_prompt_tokens: Option<u64>,
    /// Output tokens reserved out of a combined window (`0` for separate input
    /// limits or unknown windows).
    pub reserved_output_tokens: u64,
    /// Counted prompt overhead tokens subtracted when computing `available_prompt_tokens`.
    pub prompt_overhead_tokens: u64,
    /// Documented semantics applied (`combined` vs `separate_input`), when known.
    pub semantics: Option<ContextWindowSemantics>,
}

/// Resolved capability matrix for a single `(connection_id, model_id)` pair.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ConnectionModelCapabilities {
    pub connection_id: String,
    pub model_id: String,
    pub context_window: Option<u32>,
    /// Documented accounting semantics of `context_window` (`combined` vs `separate_input`).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub context_window_semantics: Option<ContextWindowSemantics>,
    pub max_output_tokens: Option<u32>,
    /// Independent graded-effort support constraint from provider metadata.
    #[serde(skip_serializing, default)]
    pub(crate) effort_support: EffortSupport,
    /// Effective, adapter-encodable reasoning effort levels supported for this `(connection_id, model_id)`.
    pub supported_efforts: Vec<String>,
    /// Raw provider-reported effort strings preserved losslessly across competing provider
    /// sources (including unknown vendor strings that are never sent blindly on the wire).
    /// Never overwritten by manual capability overrides.
    #[serde(default)]
    pub reported_effort_evidence: Vec<String>,
    /// Separately retained normalized manual effort list override, when configured by the user.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub manual_effort_override: Option<Vec<String>>,
    /// Whether the model supports thinking/reasoning (distinct from graded `supported_efforts`).
    pub supports_thinking: bool,
    pub supports_attachments: bool,
    pub supports_tools: bool,
    /// Highest-precedence provenance summary across resolved fields.
    pub provenance: CapabilityProvenance,
    /// Independent per-field provenance (`manual_override > api_metadata > built_in_catalog > unknown`).
    pub field_provenance: CapabilityFieldProvenance,
    /// Non-authoritative heuristic family hint (always `None` for local servers).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub heuristic_hints: Option<HeuristicCapabilityHints>,
    pub has_manual_override: bool,
}

impl ConnectionModelCapabilities {
    /// Compute safe effective input capacity from compatible token units and
    /// documented window semantics:
    ///
    /// - **Unknown window (`None` / `0`)**: returns `safe_input_capacity: None`
    ///   so proactive compaction stays dormant while reactive overflow recovery remains active.
    /// - **Separate input limit (`SeparateInput`)**: does NOT subtract output twice
    ///   (`reserved_output_tokens = 0`, `safe_input_capacity = context_window`).
    /// - **Combined context window (`Combined`)**: reserves output room
    ///   (`requested_output_tokens` clamped to `max_output_tokens` if known;
    ///   otherwise `max_output_tokens` if known; otherwise `COMPACTION_RESERVED_TOKENS`)
    ///   and subtracts `prompt_overhead_tokens` for `available_prompt_tokens`.
    #[must_use]
    pub(crate) fn effective_input_budget(
        &self,
        requested_output_tokens: Option<u32>,
        prompt_overhead_tokens: u64,
    ) -> EffectiveInputBudget {
        let Some(window) = self.context_window.filter(|&w| w > 0) else {
            return EffectiveInputBudget {
                safe_input_capacity: None,
                available_prompt_tokens: None,
                reserved_output_tokens: 0,
                prompt_overhead_tokens,
                semantics: None,
            };
        };
        let window_u64 = u64::from(window);
        let semantics = self
            .context_window_semantics
            .unwrap_or(ContextWindowSemantics::Combined);

        match semantics {
            ContextWindowSemantics::SeparateInput => EffectiveInputBudget {
                safe_input_capacity: Some(window_u64),
                available_prompt_tokens: Some(window_u64.saturating_sub(prompt_overhead_tokens)),
                reserved_output_tokens: 0,
                prompt_overhead_tokens,
                semantics: Some(ContextWindowSemantics::SeparateInput),
            },
            ContextWindowSemantics::Combined => {
                let requested = requested_output_tokens.filter(|&v| v > 0);
                let max_out = self.max_output_tokens.filter(|&v| v > 0);
                let reserved = match (requested, max_out) {
                    (Some(req), Some(cap)) => u64::from(req.min(cap)),
                    (Some(req), None) => u64::from(req),
                    (None, Some(cap)) => u64::from(cap),
                    // When output ceiling is unknown on a combined window, reserve 25% of
                    // the window capped at `COMPACTION_RESERVED_TOKENS` (20k) so usable
                    // input stays continuous and monotonically non-decreasing across every
                    // window size (including the 20,000 -> 20,001 boundary).
                    (None, None) => (window_u64 / 4).min(compaction::COMPACTION_RESERVED_TOKENS),
                };
                let safe_input = window_u64.saturating_sub(reserved);
                EffectiveInputBudget {
                    safe_input_capacity: Some(safe_input),
                    available_prompt_tokens: Some(
                        safe_input.saturating_sub(prompt_overhead_tokens),
                    ),
                    reserved_output_tokens: reserved,
                    prompt_overhead_tokens,
                    semantics: Some(ContextWindowSemantics::Combined),
                }
            }
        }
    }
}

/// Return the protocol-required default outbound `max_tokens` for `provider`,
/// if any (`Some(1024)` for Anthropic Messages API; `None` when omitted by default).
#[must_use]
pub(crate) fn default_wire_max_tokens_for_provider(provider: &str) -> Option<u32> {
    (provider == crate::infrastructure::providers::anthropic::PROVIDER_NAME)
        .then_some(crate::infrastructure::providers::anthropic::DEFAULT_MAX_TOKENS)
}

/// Return the effective requested output token cap serialized on the wire for
/// `provider` when `explicit_max_tokens` is absent.
///
/// Anthropic's Messages API always sends `DEFAULT_MAX_TOKENS` (1024) when no
/// explicit `max_tokens` is configured, so budgeting reserves 1024 (clamped to
/// any smaller resolved `max_output_tokens` ceiling) rather than the full
/// catalog output ceiling.
#[must_use]
pub(crate) fn effective_requested_output_tokens(
    provider: &str,
    explicit_max_tokens: Option<u32>,
) -> Option<u32> {
    explicit_max_tokens
        .filter(|&v| v > 0)
        .or_else(|| default_wire_max_tokens_for_provider(provider))
}

/// Source policy for selecting a run or request reasoning effort override.
#[derive(Debug, Clone, Copy)]
pub(crate) enum EffortSelection<'a> {
    /// Use only the explicitly supplied per-call effort (`None` = omit).
    Explicit(Option<&'a str>),
    /// Use the per-run effort if supplied, otherwise resolve `SELECTED_EFFORT_KEY`
    /// from effective settings (`Project > Personal`).
    RunOrWorkspace(Option<&'a str>),
}

/// Single authoritative prepared execution policy for one run/call snapshot,
/// uniting wire serialization, opening admission/compaction budgets, and stats.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedRunPolicy {
    pub capabilities: ConnectionModelCapabilities,
    pub model_policy: PreparedModelPolicy,
    pub input_budget: EffectiveInputBudget,
    pub selected_effort: Option<String>,
    pub effective_max_tokens: Option<u32>,
    explicit_max_tokens_requested: bool,
}

impl PreparedRunPolicy {
    /// Build the outbound [`ModelConfig`] carrying the prepared effort and any
    /// explicit or protocol-clamped output token ceiling (`None` when neither
    /// override applies, preserving historical wire payloads).
    #[must_use]
    pub(crate) fn build_model_config(&self, model_id: &str) -> Option<ModelConfig> {
        let clamped_protocol_default = self
            .model_policy
            .default_wire_max_tokens
            .zip(self.effective_max_tokens)
            .and_then(|(default_max, eff_max)| (eff_max < default_max).then_some(eff_max));
        let max_tokens = if self.explicit_max_tokens_requested {
            self.effective_max_tokens
        } else {
            clamped_protocol_default
        };
        if self.selected_effort.is_none() && max_tokens.is_none() {
            return None;
        }
        Some(
            ModelConfig::new(model_id)
                .with_effort(self.selected_effort.clone())
                .with_max_tokens(max_tokens),
        )
    }
}

/// Partial or full user manual override persisted in `app_settings`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ModelCapabilityOverride {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub context_window: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub supported_efforts: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub supports_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub supports_attachments: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub supports_tools: Option<bool>,
}

impl ModelCapabilityOverride {
    #[must_use]
    pub(crate) fn is_empty(&self) -> bool {
        self.context_window.is_none()
            && self.max_output_tokens.is_none()
            && self.supported_efforts.is_none()
            && self.supports_thinking.is_none()
            && self.supports_attachments.is_none()
            && self.supports_tools.is_none()
    }
}

/// Secret-free diagnostic category returned by `test_provider_connection`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConnectionTestCategory {
    Ok,
    AuthFailed,
    Timeout,
    DnsOrProxy,
    TlsError,
    NotRunning,
    HttpError,
}

/// Secret-free diagnostic result returned by `test_provider_connection`.
/// Never echoes API keys, URLs with userinfo, or raw HTTP bodies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub discovered_count: usize,
    pub category: ConnectionTestCategory,
    pub hint: String,
}

fn override_map_key(connection_id: &str, model_id: &str) -> String {
    format!("{connection_id}::{model_id}")
}

/// Efforts that the outbound wire adapter for `connection_id` can actually encode.
///
/// Never aliases `max` to `xhigh` or downgrades `xhigh`/`max` to `high`:
/// each provider wire contract accepts only its documented vocabulary.
#[must_use]
pub(crate) fn adapter_supported_efforts(connection_id: &str) -> &'static [ReasoningEffort] {
    match connection_id {
        "openai" | "chatgpt_subscription" | "xai" => &[
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
            ReasoningEffort::XHigh,
        ],
        "anthropic" | "moonshot" => &[
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
            ReasoningEffort::Max,
        ],
        "gemini" => &[
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
        ],
        _ => &[
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
            ReasoningEffort::XHigh,
            ReasoningEffort::Max,
        ],
    }
}

/// True when the outbound adapter for `connection_id` can faithfully serialize `effort`.
#[must_use]
pub(crate) fn adapter_supports_effort(connection_id: &str, effort: ReasoningEffort) -> bool {
    adapter_supported_efforts(connection_id).contains(&effort)
}

/// Filter raw effort strings to the canonical, adapter-encodable subset for `connection_id`.
///
/// Unknown provider effort strings are dropped from the sendable set (while
/// remaining preserved in `reported_effort_evidence`).
fn filter_encodable_efforts(connection_id: &str, efforts: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in efforts {
        if let Some(parsed) = ReasoningEffort::parse(raw) {
            if adapter_supports_effort(connection_id, parsed) {
                let s = parsed.as_str().to_string();
                if !out.contains(&s) {
                    out.push(s);
                }
            }
        }
    }
    out
}

/// Normalize effort strings stored in a user manual override while keeping
/// canonical effort values (`low`, `medium`, `high`, `xhigh`, `max`).
fn normalize_efforts(connection_id: &str, efforts: &[String]) -> Vec<String> {
    filter_encodable_efforts(connection_id, efforts)
}

/// Resolve an explicit requested effort string against both the adapter's wire
/// contract and `(connection_id, model_id)` capabilities from `db`.
///
/// Explicit provider default (`""` / `"default"`), unknown strings, and
/// unsupported levels return `None` (omit effort override on the wire).
#[must_use]
pub(crate) fn resolve_requested_effort(
    db: &Database,
    connection_id: &str,
    model_id: &str,
    raw_effort: &str,
) -> Option<String> {
    prepare_run_execution_policy(
        Some(db),
        None,
        connection_id,
        model_id,
        EffortSelection::Explicit(Some(raw_effort)),
        None,
    )
    .selected_effort
}

fn effective_tools_for_resolved(
    caps: &ConnectionModelCapabilities,
    compat_endpoint_tools: Option<bool>,
) -> bool {
    if caps.connection_id == OPENAI_COMPAT_NAME
        && caps.field_provenance.supports_tools != CapabilityProvenance::ManualOverride
    {
        return compat_endpoint_tools.unwrap_or(caps.supports_tools);
    }
    caps.supports_tools
}

fn build_prepared_model_policy(
    caps: &ConnectionModelCapabilities,
    compat_endpoint_tools: Option<bool>,
    explicit_max_tokens: Option<u32>,
) -> (PreparedModelPolicy, EffectiveInputBudget, Option<u32>) {
    let default_wire_max_tokens = default_wire_max_tokens_for_provider(&caps.connection_id);
    let max_output_tokens = caps.max_output_tokens.filter(|&v| v > 0);
    let sendable_efforts = caps
        .supported_efforts
        .iter()
        .filter_map(|raw| ReasoningEffort::parse(raw))
        .collect();
    let mut policy = PreparedModelPolicy {
        supports_tools: effective_tools_for_resolved(caps, compat_endpoint_tools),
        sendable_efforts,
        max_output_tokens,
        default_wire_max_tokens,
        context_window: caps.context_window.filter(|&w| w > 0).map(u64::from),
        safe_input_capacity: UsableInputCapacity::Unknown,
    };
    let effective_max_tokens = policy.effective_wire_max_tokens(explicit_max_tokens);
    let input_budget = caps.effective_input_budget(effective_max_tokens, 0);
    policy.safe_input_capacity = match input_budget.safe_input_capacity {
        Some(capacity) => UsableInputCapacity::Known(capacity),
        None => UsableInputCapacity::Unknown,
    };
    (policy, input_budget, effective_max_tokens)
}

fn read_compat_endpoint_tools(db: Option<&Database>, connection_id: &str) -> Option<bool> {
    if connection_id != OPENAI_COMPAT_NAME {
        return None;
    }
    let db = db?;
    CompatEndpointService::new(db)
        .read_config()
        .ok()
        .map(|cfg| cfg.supports_tools)
}

/// Prepare the complete execution policy for one `(connection_id, model_id)`
/// run, chat call, child launch, or stats projection from the single canonical
/// capability/constraint resolver.
#[must_use]
pub(crate) fn prepare_run_execution_policy(
    db: Option<&Database>,
    workspace_root: Option<&Path>,
    connection_id: &str,
    model_id: &str,
    effort_selection: EffortSelection<'_>,
    explicit_max_tokens: Option<u32>,
) -> PreparedRunPolicy {
    let overrides = db.map_or_else(BTreeMap::new, read_effective_overrides);
    let compat_tools = read_compat_endpoint_tools(db, connection_id);
    let capabilities = resolve_capabilities_with_overrides(connection_id, model_id, &overrides);
    let (model_policy, input_budget, effective_max_tokens) =
        build_prepared_model_policy(&capabilities, compat_tools, explicit_max_tokens);

    let raw_effort_owned = match effort_selection {
        EffortSelection::Explicit(opt) => opt.map(ToOwned::to_owned),
        EffortSelection::RunOrWorkspace(Some(raw)) => Some(raw.to_owned()),
        EffortSelection::RunOrWorkspace(None) => {
            db.and_then(|d| resolve_effective_setting(d, workspace_root, SELECTED_EFFORT_KEY, None))
        }
    };
    let selected_effort = model_policy
        .resolve_wire_effort(raw_effort_owned.as_deref())
        .map(|eff| eff.as_str().to_string());

    PreparedRunPolicy {
        capabilities,
        model_policy,
        input_budget,
        selected_effort,
        effective_max_tokens,
        explicit_max_tokens_requested: explicit_max_tokens.is_some_and(|v| v > 0),
    }
}

/// Prepare a DB-less [`PreparedModelPolicy`] strictly for direct unit-test
/// executor construction when no [`PreparedConnectionPolicy`] was injected via
/// `RequestExecutionService`. Uses the exact same canonical resolver.
#[must_use]
pub(crate) fn prepare_db_less_model_policy(
    connection_id: &str,
    model_id: &str,
    compat_endpoint_tools: Option<bool>,
) -> PreparedModelPolicy {
    let caps = resolve_capabilities_with_overrides(connection_id, model_id, &BTreeMap::new());
    build_prepared_model_policy(&caps, compat_endpoint_tools, None).0
}

/// Prepare the connection-scoped [`PreparedConnectionPolicy`] snapshot for
/// `connection_id` so injected executors serialize directly from prepared
/// application policy without re-reading settings or global caches.
#[must_use]
pub(crate) fn prepare_connection_policy(
    db: &Database,
    connection_id: &str,
    compat_endpoint_tools: Option<bool>,
) -> PreparedConnectionPolicy {
    let overrides = read_effective_overrides(db);
    let effective_compat_tools =
        compat_endpoint_tools.or_else(|| read_compat_endpoint_tools(Some(db), connection_id));
    let mut candidate_models: BTreeSet<String> = BTreeSet::new();

    for provider in supported_providers() {
        if provider.name == connection_id {
            for model in provider.models {
                candidate_models.insert(model);
            }
        }
    }
    collect_catalog_baseline_model_ids(connection_id, &mut candidate_models);

    if connection_id == OPENAI_COMPAT_NAME {
        if let Ok(compat) = CompatEndpointService::new(db).read_config() {
            let trimmed = compat.model.trim();
            if !trimmed.is_empty() {
                candidate_models.insert(trimmed.to_string());
            }
        }
    }
    {
        let guard = metadata_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (conn, model) in guard.keys() {
            if conn == connection_id {
                candidate_models.insert(model.clone());
            }
        }
    }
    if crate::infrastructure::providers::catalog::local::is_local_provider(connection_id) {
        for model in super::local_models::cached_local_models(connection_id) {
            candidate_models.insert(model.metadata.model_id);
        }
    }
    let prefix = format!("{connection_id}::");
    for key in overrides.keys() {
        if let Some(model) = key.strip_prefix(&prefix) {
            if !model.is_empty() {
                candidate_models.insert(model.to_string());
            }
        }
    }

    let mut models = BTreeMap::new();
    for model_id in candidate_models {
        let caps = resolve_capabilities_with_overrides(connection_id, &model_id, &overrides);
        let (policy, _, _) = build_prepared_model_policy(&caps, effective_compat_tools, None);
        models.insert(model_id, policy);
    }

    let unlisted_caps = unknown_capabilities(connection_id, "");
    let (unlisted_default, _, _) =
        build_prepared_model_policy(&unlisted_caps, effective_compat_tools, None);

    PreparedConnectionPolicy {
        connection_id: connection_id.to_string(),
        models,
        unlisted_default,
    }
}

fn collect_catalog_baseline_model_ids(connection_id: &str, out: &mut BTreeSet<String>) {
    use crate::infrastructure::providers::catalog;
    match connection_id {
        catalog::openai::PROVIDER_NAME => {
            for spec in catalog::openai::OPENAI_SPECS {
                out.insert(spec.model.to_string());
            }
        }
        "anthropic" => {
            for spec in catalog::anthropic::ANTHROPIC_SPECS {
                out.insert(spec.model.to_string());
            }
        }
        catalog::gemini::PROVIDER_NAME => {
            for spec in catalog::gemini::GEMINI_SPECS {
                out.insert(spec.model.to_string());
            }
        }
        crate::infrastructure::providers::chatgpt_plan::PROVIDER_NAME => {
            for slug in catalog::chatgpt_plan::VERIFIED_TOOL_MODELS {
                out.insert((*slug).to_string());
            }
        }
        other => {
            if let Some(preset) = catalog::openai::find_preset(other) {
                for spec in preset.baseline_specs {
                    out.insert(spec.model.to_string());
                }
            }
        }
    }
}

fn metadata_cache() -> &'static Mutex<HashMap<(String, String), ApiModelMetadata>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), ApiModelMetadata>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Replace fetched zero-token API metadata in the process cache for `connection_id`.
///
/// Prunes any prior `(connection_id, _)` entries so models removed from a
/// provider or local runtime disappear immediately after a successful refresh.
pub(crate) fn cache_api_metadata(connection_id: &str, items: &[ApiModelMetadata]) {
    let mut guard = metadata_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard.retain(|(conn, _), _| conn != connection_id);
    for item in items {
        guard.insert(
            (connection_id.to_string(), item.model_id.clone()),
            item.clone(),
        );
    }
}

#[cfg(test)]
pub(crate) fn clear_api_metadata_cache() {
    metadata_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
}

/// Read all persisted manual capability overrides from `app_settings`.
pub(crate) fn read_manual_overrides(
    db: &Database,
) -> crate::infrastructure::repository::Result<BTreeMap<String, ModelCapabilityOverride>> {
    let Some(raw) = SettingsService::new(db).read(MODEL_CAPABILITY_OVERRIDES_KEY)? else {
        return Ok(BTreeMap::new());
    };
    Ok(serde_json::from_str::<BTreeMap<String, ModelCapabilityOverride>>(&raw).unwrap_or_default())
}

/// Read effective manual overrides (`Project > Personal`), ignoring corrupt JSON.
pub(crate) fn read_effective_overrides(db: &Database) -> BTreeMap<String, ModelCapabilityOverride> {
    resolve_effective_setting(db, None, MODEL_CAPABILITY_OVERRIDES_KEY, None)
        .and_then(|raw| {
            serde_json::from_str::<BTreeMap<String, ModelCapabilityOverride>>(&raw).ok()
        })
        .unwrap_or_default()
}

/// Persist or clear a manual capability override for `(connection_id, model_id)` in `app_settings`.
pub(crate) fn set_manual_override(
    db: &Database,
    connection_id: &str,
    model_id: &str,
    override_value: Option<ModelCapabilityOverride>,
) -> crate::infrastructure::repository::Result<ConnectionModelCapabilities> {
    let mut map = read_manual_overrides(db)?;
    let key = override_map_key(connection_id, model_id);
    match override_value {
        Some(mut ov) if !ov.is_empty() => {
            if let Some(efforts) = ov.supported_efforts.take() {
                ov.supported_efforts = Some(normalize_efforts(connection_id, &efforts));
            }
            map.insert(key, ov);
        }
        _ => {
            map.remove(&key);
        }
    }
    if map.is_empty() {
        SettingsService::new(db).delete(MODEL_CAPABILITY_OVERRIDES_KEY)?;
    } else {
        let json = serde_json::to_string(&map).unwrap_or_else(|_| "{}".to_string());
        SettingsService::new(db).write(MODEL_CAPABILITY_OVERRIDES_KEY, Some(&json))?;
    }
    Ok(resolve_model_capabilities(db, connection_id, model_id))
}

/// Persist or clear a manual capability override for `(connection_id, model_id)` in either
/// `SettingScope::Personal` (`SQLite`) or `SettingScope::Project` (`.nexora/config.json`).
///
/// # Errors
///
/// Returns [`ScopedSaveError`] when `Project` scope lacks an active workspace
/// or writing `.nexora/config.json` fails validation or security checks.
pub(crate) fn set_scoped_manual_override(
    db: &Database,
    scope: SettingScope,
    connection_id: &str,
    model_id: &str,
    override_value: Option<ModelCapabilityOverride>,
) -> std::result::Result<ConnectionModelCapabilities, ScopedSaveError> {
    let mut map = match scope {
        SettingScope::Personal => read_manual_overrides(db)?,
        SettingScope::Project => {
            let ws = configured_workspace_root(db).ok_or(ScopedSaveError::WorkspaceRequired)?;
            let raw = project_dir::load_project_config_raw(&ws)?;
            raw.entries
                .into_iter()
                .rev()
                .find(|e| e.key == MODEL_CAPABILITY_OVERRIDES_KEY)
                .and_then(|e| {
                    serde_json::from_value::<BTreeMap<String, ModelCapabilityOverride>>(e.value)
                        .ok()
                })
                .unwrap_or_default()
        }
    };
    let key = override_map_key(connection_id, model_id);
    match override_value {
        Some(mut ov) if !ov.is_empty() => {
            if let Some(efforts) = ov.supported_efforts.take() {
                ov.supported_efforts = Some(normalize_efforts(connection_id, &efforts));
            }
            map.insert(key, ov);
        }
        _ => {
            map.remove(&key);
        }
    }
    let val_opt = if map.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&map).unwrap_or_else(|_| "{}".to_string()))
    };
    let _ = save_scoped_setting(
        db,
        None,
        scope,
        MODEL_CAPABILITY_OVERRIDES_KEY,
        val_opt.as_deref(),
        None,
    )?;
    Ok(resolve_model_capabilities(db, connection_id, model_id))
}

fn baseline_window_semantics(connection_id: &str) -> ContextWindowSemantics {
    if connection_id == "gemini" {
        ContextWindowSemantics::SeparateInput
    } else {
        ContextWindowSemantics::Combined
    }
}

fn from_baseline_spec(
    connection_id: &str,
    model_id: &str,
    spec: &crate::infrastructure::providers::catalog::BaselineModelSpec,
) -> ConnectionModelCapabilities {
    let raw_efforts: Vec<String> = spec
        .supported_efforts
        .iter()
        .copied()
        .map(ToString::to_string)
        .collect();
    let encodable = filter_encodable_efforts(connection_id, &raw_efforts);
    ConnectionModelCapabilities {
        connection_id: connection_id.to_string(),
        model_id: model_id.to_string(),
        context_window: Some(spec.context_window),
        context_window_semantics: Some(baseline_window_semantics(connection_id)),
        max_output_tokens: Some(spec.max_output_tokens),
        effort_support: EffortSupport::Unknown,
        supported_efforts: encodable,
        reported_effort_evidence: sanitize_effort_evidence(&raw_efforts),
        manual_effort_override: None,
        supports_thinking: spec.supports_thinking,
        supports_attachments: spec.supports_attachments,
        supports_tools: spec.supports_tools,
        provenance: CapabilityProvenance::BuiltInCatalog,
        field_provenance: CapabilityFieldProvenance::all(CapabilityProvenance::BuiltInCatalog),
        heuristic_hints: None,
        has_manual_override: false,
    }
}

/// Verified endpoint-specific built-in catalog lookup ONLY.
///
/// Unlisted or aggregator models without an endpoint-specific baseline
/// return `None` rather than fabricating capabilities from model-name substrings.
fn built_in_catalog_entry(
    connection_id: &str,
    model_id: &str,
) -> Option<ConnectionModelCapabilities> {
    if connection_id == crate::infrastructure::providers::chatgpt_plan::PROVIDER_NAME {
        let supports_tools =
            crate::infrastructure::providers::catalog::chatgpt_plan::find_plan_tool_baseline(
                model_id,
            )?;
        let mut partial = unknown_capabilities(connection_id, model_id);
        partial.supports_tools = supports_tools;
        partial.field_provenance.supports_tools = CapabilityProvenance::BuiltInCatalog;
        partial.provenance = partial.field_provenance.summary();
        return Some(partial);
    }
    let spec = crate::infrastructure::providers::catalog::openai::find_builtin_model_spec(
        connection_id,
        model_id,
    )?;
    Some(from_baseline_spec(connection_id, model_id, spec))
}

/// Non-authoritative heuristic family hint for remote/cloud models.
///
/// Always returns `None` for dedicated local runtimes (`ollama`, `lmstudio`,
/// `llama_cpp`, `local_openai_compatible`) and is NEVER merged into effective
/// capability fields.
fn heuristic_family_hint(connection_id: &str, model_id: &str) -> Option<HeuristicCapabilityHints> {
    if crate::infrastructure::providers::catalog::local::is_local_provider(connection_id) {
        return None;
    }
    let normalized = model_id.trim().to_ascii_lowercase();
    let bare = normalized
        .rsplit_once('/')
        .map_or(normalized.as_str(), |(_, tail)| tail);
    let bare = bare.split(':').next().unwrap_or(bare);

    let (prefix, spec) = match_family_rule(bare)?;
    Some(HeuristicCapabilityHints {
        family: prefix.to_string(),
        context_window: spec.context_window,
        max_output_tokens: spec.max_output_tokens,
        supported_efforts: spec
            .supported_efforts
            .iter()
            .copied()
            .map(ToString::to_string)
            .collect(),
        supports_thinking: spec.supports_thinking,
        supports_attachments: spec.supports_attachments,
        supports_tools: spec.supports_tools,
    })
}

#[derive(Clone, Copy)]
struct FamilyRuleSpec {
    context_window: u32,
    max_output_tokens: u32,
    supported_efforts: &'static [&'static str],
    supports_thinking: bool,
    supports_attachments: bool,
    supports_tools: bool,
}

const LMH: &[&str] = &["low", "medium", "high"];
const LMHX: &[&str] = &["low", "medium", "high", "xhigh"];
const LH: &[&str] = &["low", "high"];

const fn rule(
    context_window: u32,
    max_output_tokens: u32,
    supported_efforts: &'static [&'static str],
    supports_thinking: bool,
    supports_attachments: bool,
    supports_tools: bool,
) -> FamilyRuleSpec {
    FamilyRuleSpec {
        context_window,
        max_output_tokens,
        supported_efforts,
        supports_thinking,
        supports_attachments,
        supports_tools,
    }
}

/// Ordered prefix table (more-specific prefixes precede shorter ones).
const FAMILY_RULES: &[(&str, FamilyRuleSpec)] = &[
    ("gpt-5", rule(400_000, 128_000, LMHX, true, true, true)),
    ("o3", rule(200_000, 100_000, LMH, true, true, true)),
    ("o4", rule(200_000, 100_000, LMH, true, true, true)),
    ("gpt-4.1", rule(1_047_576, 32_768, &[], false, true, true)),
    ("gpt-4o", rule(128_000, 16_384, &[], false, true, true)),
    (
        "claude-opus-4",
        rule(200_000, 32_000, LMHX, true, true, true),
    ),
    (
        "claude-haiku-4",
        rule(200_000, 64_000, LMH, true, true, true),
    ),
    (
        "claude-sonnet-4",
        rule(200_000, 64_000, LMHX, true, true, true),
    ),
    ("claude-4", rule(200_000, 64_000, LMHX, true, true, true)),
    ("claude-3-7", rule(200_000, 64_000, LMH, true, true, true)),
    ("claude-3.7", rule(200_000, 64_000, LMH, true, true, true)),
    ("claude-3-5", rule(200_000, 8_192, &[], false, true, true)),
    ("claude-3.5", rule(200_000, 8_192, &[], false, true, true)),
    (
        "gemini-2.5-flash-lite",
        rule(1_048_576, 65_536, &[], false, true, true),
    ),
    (
        "gemini-flash-lite",
        rule(1_048_576, 65_536, &[], false, true, true),
    ),
    ("gemini-2.5", rule(1_048_576, 65_536, LMH, true, true, true)),
    ("gemini-3", rule(1_048_576, 65_536, LMH, true, true, true)),
    (
        "deepseek-reasoner",
        rule(128_000, 64_000, LMH, true, false, true),
    ),
    ("deepseek-r1", rule(128_000, 64_000, LMH, true, false, true)),
    (
        "deepseek-v4-pro",
        rule(128_000, 64_000, LMH, true, false, true),
    ),
    (
        "deepseek-chat",
        rule(128_000, 8_192, &[], false, false, true),
    ),
    ("deepseek-v3", rule(128_000, 8_192, &[], false, false, true)),
    (
        "deepseek-flash",
        rule(128_000, 8_192, &[], false, false, true),
    ),
    ("grok-4", rule(256_000, 65_536, LMH, true, true, true)),
    ("grok-3-mini", rule(131_072, 32_768, LH, true, false, true)),
    ("grok-3", rule(131_072, 32_768, &[], false, false, true)),
    ("qwen3", rule(131_072, 32_768, LMH, true, false, true)),
    ("qwq", rule(131_072, 32_768, LMH, true, false, true)),
    ("magistral", rule(128_000, 40_960, LMH, true, false, true)),
    ("codestral", rule(256_000, 32_768, &[], false, false, true)),
    ("pixtral", rule(131_072, 16_384, &[], false, true, true)),
    (
        "mistral-large",
        rule(131_072, 16_384, &[], false, false, true),
    ),
];

fn match_family_rule(bare: &str) -> Option<(&'static str, FamilyRuleSpec)> {
    FAMILY_RULES
        .iter()
        .find(|(prefix, _)| bare.starts_with(prefix))
        .map(|(prefix, spec)| (*prefix, *spec))
}

fn unknown_capabilities(connection_id: &str, model_id: &str) -> ConnectionModelCapabilities {
    ConnectionModelCapabilities {
        connection_id: connection_id.to_string(),
        model_id: model_id.to_string(),
        context_window: None,
        context_window_semantics: None,
        max_output_tokens: None,
        effort_support: EffortSupport::Unknown,
        supported_efforts: Vec::new(),
        reported_effort_evidence: Vec::new(),
        manual_effort_override: None,
        supports_thinking: false,
        supports_attachments: false,
        supports_tools: false,
        provenance: CapabilityProvenance::Unknown,
        field_provenance: CapabilityFieldProvenance::all(CapabilityProvenance::Unknown),
        heuristic_hints: None,
        has_manual_override: false,
    }
}

/// Drop a stale lower-layer `max_output_tokens` that contradicts a higher-layer
/// combined `context_window` (`max_output >= context_window`).
fn reconcile_cross_layer_limits(resolved: &mut ConnectionModelCapabilities) {
    if resolved.context_window_semantics == Some(ContextWindowSemantics::Combined) {
        if let (Some(cw), Some(mot)) = (resolved.context_window, resolved.max_output_tokens) {
            if mot >= cw {
                resolved.max_output_tokens = None;
                resolved.field_provenance.max_output_tokens = CapabilityProvenance::Unknown;
            }
        }
    }
}

#[allow(clippy::too_many_lines)]
fn resolve_capabilities_with_overrides(
    connection_id: &str,
    model_id: &str,
    overrides: &BTreeMap<String, ModelCapabilityOverride>,
) -> ConnectionModelCapabilities {
    // 1. Verified endpoint-specific BuiltInCatalog or honest Unknown.
    //    Heuristic family rules are computed strictly as non-authoritative hints
    //    (and NEVER for dedicated local servers) — they never populate effective
    //    capability fields.
    let mut resolved = built_in_catalog_entry(connection_id, model_id)
        .unwrap_or_else(|| unknown_capabilities(connection_id, model_id));
    resolved.heuristic_hints = heuristic_family_hint(connection_id, model_id);

    // 2. Zero-token Provider API Metadata merges independently per field.
    //    `Some(v)` overrides lower layers (including explicit `false` and explicit
    //    empty effort lists `Some(vec![])`), while `None` preserves the lower-layer
    //    value and provenance. Thin `{ id }` responses leave every field untouched.
    let api_meta = {
        let guard = metadata_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard
            .get(&(connection_id.to_string(), model_id.to_string()))
            .cloned()
    };
    if let Some(meta) = api_meta {
        if let Some(cw) = meta.context_window.filter(|&v| v > 0) {
            resolved.context_window = Some(cw);
            resolved.context_window_semantics = Some(
                meta.context_window_semantics
                    .unwrap_or_else(|| baseline_window_semantics(connection_id)),
            );
            resolved.field_provenance.context_window = CapabilityProvenance::ApiMetadata;
        }
        if let Some(mot) = meta.max_output_tokens.filter(|&v| v > 0) {
            resolved.max_output_tokens = Some(mot);
            resolved.field_provenance.max_output_tokens = CapabilityProvenance::ApiMetadata;
        }
        if let Some(thinking) = meta.supports_thinking {
            resolved.supports_thinking = thinking;
            resolved.field_provenance.supports_thinking = CapabilityProvenance::ApiMetadata;
        }
        if meta.effort_support != EffortSupport::Unknown {
            resolved.effort_support = meta.effort_support;
        }
        if let Some(raw_evidence) = meta
            .reported_effort_evidence
            .as_deref()
            .or(meta.supported_efforts.as_deref())
        {
            resolved.reported_effort_evidence = sanitize_effort_evidence(raw_evidence);
        } else if meta.supports_thinking == Some(false)
            || meta.effort_support == EffortSupport::Denied
        {
            resolved.reported_effort_evidence.clear();
        }
        let api_thinking_denied = !resolved.supports_thinking
            && resolved.field_provenance.supports_thinking != CapabilityProvenance::Unknown;
        let api_effort_denied = resolved.effort_support == EffortSupport::Denied;
        if meta.supports_thinking == Some(false)
            || meta.effort_support == EffortSupport::Denied
            || ((api_thinking_denied || api_effort_denied) && meta.supported_efforts.is_some())
        {
            resolved.supported_efforts.clear();
            resolved.field_provenance.supported_efforts = CapabilityProvenance::ApiMetadata;
        } else if let Some(efforts) = &meta.supported_efforts {
            resolved.supported_efforts = filter_encodable_efforts(connection_id, efforts);
            resolved.field_provenance.supported_efforts = CapabilityProvenance::ApiMetadata;
        }
        if let Some(attachments) = meta.supports_attachments {
            resolved.supports_attachments = attachments;
            resolved.field_provenance.supports_attachments = CapabilityProvenance::ApiMetadata;
        }
        if let Some(tools) = meta.supports_tools {
            resolved.supports_tools = tools;
            resolved.field_provenance.supports_tools = CapabilityProvenance::ApiMetadata;
        }
        reconcile_cross_layer_limits(&mut resolved);
    }

    // 3. User Manual Override (`Project > Personal`) strictly wins per field,
    //    except explicit denials outrank bare effort lists across layers.
    if let Some(ov) = overrides.get(&override_map_key(connection_id, model_id)) {
        if !ov.is_empty() {
            let mut applied_any = false;
            if let Some(cw) = ov.context_window.filter(|&v| v > 0) {
                let clamped = resolved.context_window.map_or(cw, |known| cw.min(known));
                resolved.context_window = Some(clamped);
                if resolved.context_window_semantics.is_none() {
                    resolved.context_window_semantics =
                        Some(baseline_window_semantics(connection_id));
                }
                resolved.field_provenance.context_window = CapabilityProvenance::ManualOverride;
                applied_any = true;
            }
            if let Some(mot) = ov.max_output_tokens.filter(|&v| v > 0) {
                let clamped = resolved
                    .max_output_tokens
                    .map_or(mot, |known| mot.min(known));
                resolved.max_output_tokens = Some(clamped);
                resolved.field_provenance.max_output_tokens = CapabilityProvenance::ManualOverride;
                applied_any = true;
            }
            if let Some(thinking) = ov.supports_thinking {
                resolved.supports_thinking = thinking;
                resolved.field_provenance.supports_thinking = CapabilityProvenance::ManualOverride;
                applied_any = true;
            }
            if let Some(efforts) = &ov.supported_efforts {
                resolved.manual_effort_override = Some(sanitize_effort_evidence(efforts));
                applied_any = true;
            }
            let thinking_denied = !resolved.supports_thinking
                && resolved.field_provenance.supports_thinking != CapabilityProvenance::Unknown;
            let effort_denied = resolved.effort_support == EffortSupport::Denied;
            if thinking_denied || effort_denied {
                resolved.supported_efforts.clear();
                if ov.supports_thinking == Some(false) {
                    resolved.field_provenance.supported_efforts =
                        CapabilityProvenance::ManualOverride;
                }
            } else if let Some(efforts) = &ov.supported_efforts {
                resolved.supported_efforts = filter_encodable_efforts(connection_id, efforts);
                resolved.field_provenance.supported_efforts = CapabilityProvenance::ManualOverride;
            }
            if let Some(attachments) = ov.supports_attachments {
                resolved.supports_attachments = attachments;
                resolved.field_provenance.supports_attachments =
                    CapabilityProvenance::ManualOverride;
                applied_any = true;
            }
            if let Some(tools) = ov.supports_tools {
                resolved.supports_tools = tools;
                resolved.field_provenance.supports_tools = CapabilityProvenance::ManualOverride;
                applied_any = true;
            }
            if applied_any {
                resolved.has_manual_override = true;
            }
            reconcile_cross_layer_limits(&mut resolved);
        }
    }

    resolved.provenance = resolved.field_provenance.summary();
    resolved
}

/// Resolve effective capabilities for `(connection_id, model_id)` using strict precedence:
/// `ManualOverride > ApiMetadata > BuiltInCatalog > Unknown`.
pub(crate) fn resolve_model_capabilities(
    db: &Database,
    connection_id: &str,
    model_id: &str,
) -> ConnectionModelCapabilities {
    let overrides = read_effective_overrides(db);
    resolve_capabilities_with_overrides(connection_id, model_id, &overrides)
}

/// Resolve effective capabilities for `(connection_id, model_id)` with an
/// optional database handle (unit tests without a DB still consult cached API
/// metadata and the built-in verified `M06` catalog).
pub(crate) fn resolve_model_capabilities_opt_db(
    db: Option<&Database>,
    connection_id: &str,
    model_id: &str,
) -> ConnectionModelCapabilities {
    let overrides = db.map_or_else(BTreeMap::new, read_effective_overrides);
    resolve_capabilities_with_overrides(connection_id, model_id, &overrides)
}

/// List effective capabilities across all supported connections & known/discovered models.
pub(crate) fn list_all_model_capabilities(db: &Database) -> Vec<ConnectionModelCapabilities> {
    let overrides = read_effective_overrides(db);
    let mut seen: BTreeSet<(String, String)> = BTreeSet::new();

    for provider in supported_providers() {
        for model in &provider.models {
            seen.insert((provider.name.clone(), model.clone()));
        }
    }
    if let Ok(compat) = CompatEndpointService::new(db).read_config() {
        if !compat.model.trim().is_empty() {
            seen.insert(("openai_compat".to_string(), compat.model));
        }
    }
    {
        let guard = metadata_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (conn, model) in guard.keys() {
            seen.insert((conn.clone(), model.clone()));
        }
    }
    for local in crate::infrastructure::providers::catalog::local::LOCAL_PROVIDERS {
        for model in super::local_models::cached_local_models(local.name) {
            seen.insert((local.name.to_string(), model.metadata.model_id));
        }
    }
    for key in overrides.keys() {
        if let Some((conn, model)) = key.split_once("::") {
            if !conn.is_empty() && !model.is_empty() {
                seen.insert((conn.to_string(), model.to_string()));
            }
        }
    }

    seen.into_iter()
        .map(|(conn, model)| resolve_capabilities_with_overrides(&conn, &model, &overrides))
        .collect()
}

#[derive(Default)]
struct MetadataTarget {
    compat_url: Option<String>,
    compat_headers: Vec<(String, String)>,
}

fn compat_metadata_target(
    db: &Database,
    connection_id: &str,
) -> Result<MetadataTarget, ExecutorError> {
    if connection_id != "openai_compat" {
        return Ok(MetadataTarget::default());
    }
    let cfg = CompatEndpointService::new(db)
        .read_config()
        .map_err(|_| ExecutorError::InvalidRequest)?;
    cfg.validate().map_err(|_| ExecutorError::InvalidRequest)?;
    let mut headers = cfg.headers.clone();
    if let Some(organization) = cfg
        .organization
        .as_deref()
        .map(str::trim)
        .filter(|org| !org.is_empty())
    {
        headers.push(("OpenAI-Organization".to_string(), organization.to_string()));
    }
    Ok(MetadataTarget {
        compat_url: Some(cfg.normalized_endpoint()),
        compat_headers: headers,
    })
}

/// Fetch zero-token `/models` metadata for `connection_id`, update the process cache,
/// and return the resolved capabilities for discovered models.
pub(crate) fn refresh_connection_metadata(
    db: &Database,
    connection_id: &str,
) -> Result<Vec<ConnectionModelCapabilities>, ExecutorError> {
    refresh_connection_metadata_with_execution(db, &RequestExecutionService::new(db), connection_id)
}

fn refresh_connection_metadata_with_execution(
    db: &Database,
    execution: &RequestExecutionService<'_>,
    connection_id: &str,
) -> Result<Vec<ConnectionModelCapabilities>, ExecutorError> {
    if connection_id == crate::infrastructure::providers::chatgpt_plan::PROVIDER_NAME {
        return Err(ExecutorError::InvalidRequest);
    }
    if crate::infrastructure::providers::catalog::local::is_local_provider(connection_id) {
        let setup_probe = super::local_models::begin_setup_probe(db, connection_id, None);
        let credential = execution
            .resolve_credential(connection_id)
            .ok()
            .filter(|c| !c.is_empty());
        let discovered = super::local_models::refresh_local_connection(
            db,
            connection_id,
            credential.as_deref(),
            setup_probe,
        )?;
        let overrides = read_effective_overrides(db);
        return Ok(discovered
            .into_iter()
            .map(|item| {
                resolve_capabilities_with_overrides(connection_id, &item.model_id, &overrides)
            })
            .collect());
    }
    // Validate compat configuration before any credential lookup or HTTP call.
    let target = compat_metadata_target(db, connection_id)?;
    let credential = execution
        .resolve_credential(connection_id)
        .map_err(|_| ExecutorError::Authentication)?;
    let discovered = fetch_connection_metadata(
        connection_id,
        &credential,
        target.compat_url.as_deref(),
        &target.compat_headers,
    )?;
    cache_api_metadata(connection_id, &discovered);
    let overrides = read_effective_overrides(db);
    Ok(discovered
        .into_iter()
        .map(|item| resolve_capabilities_with_overrides(connection_id, &item.model_id, &overrides))
        .collect())
}

/// Map a secret-free [`MetadataProbeError`] into `(category, hint)`.
/// Never echoes API keys, URLs with userinfo, or raw HTTP bodies.
#[must_use]
pub(crate) fn classify_probe_error(
    err: MetadataProbeError,
) -> (ConnectionTestCategory, &'static str) {
    match err {
        MetadataProbeError::AuthFailed => (
            ConnectionTestCategory::AuthFailed,
            "Authentication failed (HTTP 401/403 or missing API key). Verify your credential in Settings.",
        ),
        MetadataProbeError::Timeout => (
            ConnectionTestCategory::Timeout,
            "Connection timed out after 10 seconds. Check network connectivity, proxy settings, or endpoint availability.",
        ),
        MetadataProbeError::DnsOrProxy => (
            ConnectionTestCategory::DnsOrProxy,
            "Could not resolve host or reach endpoint through network/proxy. Check DNS and proxy settings.",
        ),
        MetadataProbeError::TlsError => (
            ConnectionTestCategory::TlsError,
            "TLS handshake or certificate verification failed. Verify HTTPS configuration and system certificates.",
        ),
        MetadataProbeError::NotRunning => (
            ConnectionTestCategory::NotRunning,
            "Connection refused. Ensure the local or remote provider server is running and listening.",
        ),
        MetadataProbeError::HttpStatus(429) => (
            ConnectionTestCategory::HttpError,
            "Provider returned HTTP 429 (rate limited). Wait briefly and retry.",
        ),
        MetadataProbeError::HttpStatus(404) => (
            ConnectionTestCategory::HttpError,
            "Provider /models endpoint returned HTTP 404. Verify the base URL path.",
        ),
        MetadataProbeError::HttpStatus(500..=599) => (
            ConnectionTestCategory::HttpError,
            "Provider returned a server error (HTTP 5xx). Retry shortly.",
        ),
        MetadataProbeError::HttpStatus(_) => (
            ConnectionTestCategory::HttpError,
            "Provider rejected the probe with an HTTP error status. Check endpoint configuration.",
        ),
        MetadataProbeError::UnexpectedResponse => (
            ConnectionTestCategory::HttpError,
            "Provider responded, but the /models payload was not valid JSON.",
        ),
        MetadataProbeError::InvalidConfig => (
            ConnectionTestCategory::HttpError,
            "Provider endpoint configuration is invalid. Use https:// (or loopback http://) with no embedded credentials.",
        ),
    }
}

fn is_loopback_http_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://localhost")
        || lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://[::1]")
}

fn resolve_test_compat_target(
    db: &Database,
    connection_id: &str,
    compat_url_override: Option<&str>,
) -> Result<MetadataTarget, MetadataProbeError> {
    if connection_id != "openai_compat" {
        return Ok(MetadataTarget::default());
    }
    if let Some(raw_url) = compat_url_override.map(str::trim).filter(|u| !u.is_empty()) {
        let mut cfg = CompatEndpointService::new(db)
            .read_config()
            .unwrap_or_else(|_| CompatConfig {
                base_url: String::new(),
                model: "probe".to_string(),
                organization: None,
                headers: Vec::new(),
                supports_tools: true,
            });
        cfg.base_url = raw_url.to_string();
        if cfg.model.trim().is_empty() {
            cfg.model = "probe".to_string();
        }
        cfg.validate()
            .map_err(|_| MetadataProbeError::InvalidConfig)?;
        let mut headers = cfg.headers.clone();
        if let Some(organization) = cfg
            .organization
            .as_deref()
            .map(str::trim)
            .filter(|org| !org.is_empty())
        {
            headers.push(("OpenAI-Organization".to_string(), organization.to_string()));
        }
        return Ok(MetadataTarget {
            compat_url: Some(cfg.normalized_endpoint()),
            compat_headers: headers,
        });
    }
    compat_metadata_target(db, connection_id).map_err(|_| MetadataProbeError::InvalidConfig)
}

/// Probe connectivity and `/models` discovery for `connection_id` with a 10s
/// timeout, returning a secret-free [`ConnectionTestResult`].
pub(crate) fn test_connection(
    db: &Database,
    connection_id: &str,
    compat_url: Option<&str>,
) -> ConnectionTestResult {
    test_connection_with_execution(
        db,
        &RequestExecutionService::new(db),
        connection_id,
        compat_url,
    )
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn test_connection_with_execution(
    db: &Database,
    execution: &RequestExecutionService<'_>,
    connection_id: &str,
    compat_url: Option<&str>,
) -> ConnectionTestResult {
    let started = Instant::now();
    if connection_id == crate::infrastructure::providers::chatgpt_plan::PROVIDER_NAME {
        return ConnectionTestResult {
            ok: false,
            latency_ms: elapsed_ms(started),
            discovered_count: 0,
            category: ConnectionTestCategory::HttpError,
            hint: "Use ChatGPT OAuth status or refresh in Settings to verify this subscription connection.".to_string(),
        };
    }
    if crate::infrastructure::providers::catalog::local::is_local_provider(connection_id) {
        let setup_probe = super::local_models::begin_setup_probe(db, connection_id, compat_url);
        let credential = execution
            .resolve_credential(connection_id)
            .ok()
            .filter(|c| !c.is_empty());
        return super::local_models::test_local_connection(
            db,
            connection_id,
            compat_url,
            credential.as_deref(),
            setup_probe,
        );
    }

    let target = match resolve_test_compat_target(db, connection_id, compat_url) {
        Ok(target) => target,
        Err(err) => {
            let (category, hint) = classify_probe_error(err);
            return ConnectionTestResult {
                ok: false,
                latency_ms: elapsed_ms(started),
                discovered_count: 0,
                category,
                hint: hint.to_string(),
            };
        }
    };

    let credential = if let Ok(cred) = execution.resolve_credential(connection_id) {
        Some(cred)
    } else {
        let allow_anonymous = connection_id == "openai_compat"
            && target
                .compat_url
                .as_deref()
                .is_some_and(is_loopback_http_url);
        if allow_anonymous {
            None
        } else {
            let (category, hint) = classify_probe_error(MetadataProbeError::AuthFailed);
            return ConnectionTestResult {
                ok: false,
                latency_ms: elapsed_ms(started),
                discovered_count: 0,
                category,
                hint: hint.to_string(),
            };
        }
    };

    match probe_connection_metadata(
        connection_id,
        credential.as_deref(),
        target.compat_url.as_deref(),
        &target.compat_headers,
    ) {
        Ok(discovered) => {
            let count = discovered.len();
            cache_api_metadata(connection_id, &discovered);
            ConnectionTestResult {
                ok: true,
                latency_ms: elapsed_ms(started),
                discovered_count: count,
                category: ConnectionTestCategory::Ok,
                hint: format!("Connected ({count} models discovered)."),
            }
        }
        Err(err) => {
            let (category, hint) = classify_probe_error(err);
            ConnectionTestResult {
                ok: false,
                latency_ms: elapsed_ms(started),
                discovered_count: 0,
                category,
                hint: hint.to_string(),
            }
        }
    }
}

#[cfg(test)]
pub(crate) static TEST_CACHE_MUTEX: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::application::execution::ExecutionSources;
    use crate::infrastructure::database;
    use crate::infrastructure::providers::openai::CompatConfig;
    use nexora_core::provider::{CredentialError, CredentialSource, ExecutorRegistry};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn in_memory_db() -> Database {
        let mut conn = rusqlite::Connection::open_in_memory().expect("open memory db");
        database::configure(&conn).expect("configure memory db");
        database::migrate(&mut conn).expect("migrate memory db");
        Database::new(conn)
    }

    struct StubCredentialSource {
        secret: Option<String>,
        lookups: AtomicUsize,
    }

    impl StubCredentialSource {
        fn new(secret: Option<&str>) -> Self {
            Self {
                secret: secret.map(ToString::to_string),
                lookups: AtomicUsize::new(0),
            }
        }

        fn lookup_count(&self) -> usize {
            self.lookups.load(Ordering::SeqCst)
        }
    }

    impl CredentialSource for StubCredentialSource {
        fn exists(&self, _provider: &str) -> std::result::Result<bool, CredentialError> {
            self.lookups.fetch_add(1, Ordering::SeqCst);
            Ok(self.secret.is_some())
        }

        fn read(&self, _provider: &str) -> std::result::Result<Option<String>, CredentialError> {
            self.lookups.fetch_add(1, Ordering::SeqCst);
            Ok(self.secret.clone())
        }
    }

    #[test]
    fn capability_precedence_is_manual_override_gt_api_metadata_gt_builtin_gt_unknown() {
        // Keep the cache write separate from the model used by context statistics tests.
        let model_id = "gpt-5";
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // 1. Unknown model -> Unknown provenance, no supported efforts.
        let unknown = resolve_model_capabilities(&db, "openai_compat", "local-custom-llama");
        assert_eq!(unknown.provenance, CapabilityProvenance::Unknown);
        assert_eq!(unknown.context_window, None);
        assert_eq!(unknown.max_output_tokens, None);
        assert!(unknown.supported_efforts.is_empty());
        assert!(!unknown.supports_thinking);

        // 2. Built-in verified catalog -> BuiltInCatalog provenance.
        // `gemini-2.5-flash-lite` supports optional thinking with no named effort levels.
        let builtin = resolve_model_capabilities(&db, "gemini", "gemini-2.5-flash-lite");
        assert_eq!(builtin.provenance, CapabilityProvenance::BuiltInCatalog);
        assert_eq!(builtin.max_output_tokens, Some(65_536));
        assert!(builtin.supported_efforts.is_empty());
        assert!(builtin.supports_thinking);

        let builtin_thinking = resolve_model_capabilities(&db, "openai", model_id);
        assert_eq!(
            builtin_thinking.provenance,
            CapabilityProvenance::BuiltInCatalog
        );
        assert_eq!(builtin_thinking.context_window, Some(400_000));
        assert_eq!(builtin_thinking.max_output_tokens, Some(128_000));
        assert!(builtin_thinking.supports_thinking);
        assert_eq!(
            builtin_thinking.supported_efforts,
            vec!["low", "medium", "high", "xhigh"]
        );

        // 3. API Metadata overrides BuiltInCatalog & Unknown.
        cache_api_metadata(
            "openai",
            &[ApiModelMetadata {
                model_id: model_id.to_string(),
                context_window: Some(512_000),
                context_window_semantics: Some(ContextWindowSemantics::Combined),
                max_output_tokens: Some(64_000),
                supported_efforts: Some(vec!["low".to_string(), "high".to_string()]),
                reported_effort_evidence: None,
                supports_thinking: Some(true),
                supports_attachments: Some(true),
                supports_tools: Some(true),
                ..ApiModelMetadata::default()
            }],
        );
        let api_resolved = resolve_model_capabilities(&db, "openai", model_id);
        assert_eq!(api_resolved.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(api_resolved.context_window, Some(512_000));
        assert_eq!(api_resolved.max_output_tokens, Some(64_000));
        assert_eq!(api_resolved.supported_efforts, vec!["low", "high"]);

        // 4. Manual Override (`app_settings`) strictly beats API Metadata and BuiltInCatalog.
        let manual = set_manual_override(
            &db,
            "openai",
            model_id,
            Some(ModelCapabilityOverride {
                context_window: Some(128_000),
                max_output_tokens: Some(16_384),
                supported_efforts: Some(vec!["medium".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: None,
                supports_tools: None,
            }),
        )
        .expect("set manual override");
        assert_eq!(manual.provenance, CapabilityProvenance::ManualOverride);
        assert!(manual.has_manual_override);
        assert_eq!(manual.context_window, Some(128_000));
        assert_eq!(manual.max_output_tokens, Some(16_384));
        assert_eq!(manual.supported_efforts, vec!["medium"]);
        assert!(manual.supports_thinking);

        // Clearing Manual Override restores ApiMetadata provenance cleanly.
        let cleared =
            set_manual_override(&db, "openai", model_id, None).expect("clear manual override");
        assert_eq!(cleared.provenance, CapabilityProvenance::ApiMetadata);
        assert!(!cleared.has_manual_override);
        assert_eq!(cleared.context_window, Some(512_000));
        assert_eq!(cleared.max_output_tokens, Some(64_000));
        clear_api_metadata_cache();
    }

    #[test]
    fn refresh_connection_metadata_rejects_invalid_openai_compat_before_credential_or_http() {
        use std::io::ErrorKind;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind listener");
        listener.set_nonblocking(true).expect("set nonblocking");
        let addr = listener.local_addr().expect("local addr");

        // Case 1: unconfigured / missing URL fails validation without credential lookup.
        let empty_db = in_memory_db();
        assert!(matches!(
            refresh_connection_metadata(&empty_db, "openai_compat"),
            Err(ExecutorError::InvalidRequest)
        ));

        // Case 2: invalid URL scheme or embedded credentials fail before credential lookup or HTTP.
        for bad_url in [
            format!("ftp://{addr}/v1/chat/completions"),
            format!("https://user:secret@{addr}/v1/chat/completions"),
        ] {
            let db = in_memory_db();
            db.lock()
                .expect("db lock")
                .execute(
                    "INSERT INTO providers (name, display_name) VALUES ('openai_compat', 'OpenAI-Compatible')",
                    [],
                )
                .expect("seed provider");
            let settings = SettingsService::new(&db);
            settings
                .write("openai_compat.base_url", Some(&bad_url))
                .expect("write bad url");
            settings
                .write("openai_compat.model", Some("custom-model"))
                .expect("write model");

            assert!(matches!(
                refresh_connection_metadata(&db, "openai_compat"),
                Err(ExecutorError::InvalidRequest)
            ));

            let creds = Arc::new(StubCredentialSource::new(Some("sk-compat-secret")));
            let sources = ExecutionSources::with_test_sources(
                Arc::new(ExecutorRegistry::new()),
                Arc::clone(&creds) as Arc<dyn CredentialSource>,
            );
            let execution = RequestExecutionService::with_sources(&db, sources);
            let res = refresh_connection_metadata_with_execution(&db, &execution, "openai_compat");
            assert!(matches!(res, Err(ExecutorError::InvalidRequest)));
            assert_eq!(creds.lookup_count(), 0);
            assert!(matches!(listener.accept(), Err(ref e) if e.kind() == ErrorKind::WouldBlock));
        }

        // Case 3: reserved header fails validation before credential lookup or HTTP.
        let db = in_memory_db();
        db.lock()
            .expect("db lock")
            .execute(
                "INSERT INTO providers (name, display_name) VALUES ('openai_compat', 'OpenAI-Compatible')",
                [],
            )
            .expect("seed provider");
        let settings = SettingsService::new(&db);
        settings
            .write(
                "openai_compat.base_url",
                Some(&format!("http://{addr}/v1/chat/completions")),
            )
            .expect("write valid url");
        settings
            .write("openai_compat.model", Some("custom-model"))
            .expect("write model");
        settings
            .write(
                "openai_compat.headers_json",
                Some(r#"[["Authorization","Bearer overridden"]]"#),
            )
            .expect("write reserved header");

        let creds = Arc::new(StubCredentialSource::new(Some("sk-compat-secret")));
        let sources = ExecutionSources::with_test_sources(
            Arc::new(ExecutorRegistry::new()),
            Arc::clone(&creds) as Arc<dyn CredentialSource>,
        );
        let execution = RequestExecutionService::with_sources(&db, sources);
        let res = refresh_connection_metadata_with_execution(&db, &execution, "openai_compat");
        assert!(matches!(res, Err(ExecutorError::InvalidRequest)));
        assert_eq!(creds.lookup_count(), 0);
        assert!(matches!(listener.accept(), Err(ref e) if e.kind() == ErrorKind::WouldBlock));
    }

    #[test]
    fn refresh_connection_metadata_forwards_openai_compat_organization_header() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let addr = listener.local_addr().expect("local addr");
        let server = std::thread::spawn(move || -> String {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            while let Ok(n) = stream.read(&mut buf) {
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let body = r#"{"data":[{"id":"discovered-llama","context_length":65536}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).expect("write response");
            stream.flush().expect("flush response");
            String::from_utf8_lossy(&raw).into_owned()
        });

        let db = in_memory_db();
        db.lock()
            .expect("db lock")
            .execute(
                "INSERT INTO providers (name, display_name) VALUES ('openai_compat', 'OpenAI-Compatible')",
                [],
            )
            .expect("seed provider");
        CompatEndpointService::new(&db)
            .write_config(&CompatConfig {
                base_url: format!("http://{addr}/v1/chat/completions"),
                model: "compat-default".to_string(),
                organization: Some("org-compat-42".to_string()),
                headers: vec![("X-Custom".to_string(), "hdr-val".to_string())],
                supports_tools: true,
            })
            .expect("write compat config");

        let creds = Arc::new(StubCredentialSource::new(Some("sk-compat-secret")));
        let sources = ExecutionSources::with_test_sources(
            Arc::new(ExecutorRegistry::new()),
            Arc::clone(&creds) as Arc<dyn CredentialSource>,
        );
        let execution = RequestExecutionService::with_sources(&db, sources);
        let caps = refresh_connection_metadata_with_execution(&db, &execution, "openai_compat")
            .expect("refresh compat metadata succeeds");
        let head = server.join().expect("server thread joins");

        assert!(
            head.starts_with("GET /v1/models "),
            "unexpected req: {head}"
        );
        let has_header = |name: &str, value: &str| {
            head.lines().any(|line| {
                line.split_once(':')
                    .is_some_and(|(k, v)| k.eq_ignore_ascii_case(name) && v.trim() == value)
            })
        };
        assert!(has_header("Authorization", "Bearer sk-compat-secret"));
        assert!(has_header("OpenAI-Organization", "org-compat-42"));
        assert!(has_header("X-Custom", "hdr-val"));
        assert_eq!(caps.len(), 1);
        assert_eq!(caps[0].connection_id, "openai_compat");
        assert_eq!(caps[0].model_id, "discovered-llama");
        assert_eq!(caps[0].context_window, Some(65_536));
        assert_eq!(caps[0].provenance, CapabilityProvenance::ApiMetadata);
        clear_api_metadata_cache();
    }

    struct ExpectedPresetBaseline {
        conn: &'static str,
        model: &'static str,
        window: u32,
        max_out: u32,
        efforts: &'static [&'static str],
        thinking: bool,
        attachments: bool,
        tools: bool,
    }

    #[allow(clippy::too_many_arguments)]
    const fn expected_baseline(
        conn: &'static str,
        model: &'static str,
        window: u32,
        max_out: u32,
        efforts: &'static [&'static str],
        thinking: bool,
        attachments: bool,
        tools: bool,
    ) -> ExpectedPresetBaseline {
        ExpectedPresetBaseline {
            conn,
            model,
            window,
            max_out,
            efforts,
            thinking,
            attachments,
            tools,
        }
    }

    const EXPECTED_PRESET_BASELINES: &[ExpectedPresetBaseline] = &[
        expected_baseline(
            "nvidia",
            "nvidia/nemotron-3-ultra-550b-a55b",
            131_072,
            16_384,
            &["medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "nvidia",
            "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
            131_072,
            16_384,
            &[],
            true,
            true,
            true,
        ),
        expected_baseline(
            "deepseek",
            "deepseek-flash",
            128_000,
            8_192,
            &[],
            true,
            false,
            true,
        ),
        expected_baseline(
            "deepseek",
            "deepseek-v4-pro",
            128_000,
            64_000,
            &["low", "high"],
            true,
            false,
            true,
        ),
        expected_baseline("qwen", "qwen-max", 128_000, 8_192, &[], false, false, true),
        expected_baseline(
            "qwen",
            "qwq-plus",
            131_072,
            16_384,
            &["low", "medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "qwen",
            "qwen-vl-max",
            128_000,
            8_192,
            &[],
            false,
            true,
            true,
        ),
        expected_baseline(
            "zai",
            "glm-4.5",
            128_000,
            96_000,
            &["low", "medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "minimax",
            "MiniMax-M1",
            1_000_000,
            40_000,
            &["low", "medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "moonshot",
            "kimi-thinking-preview",
            128_000,
            16_384,
            &["low", "medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "moonshot",
            "moonshot-v1-128k-vision-preview",
            128_000,
            8_192,
            &[],
            false,
            true,
            true,
        ),
        expected_baseline(
            "groq",
            "llama-3.3-70b-versatile",
            131_072,
            32_768,
            &[],
            false,
            false,
            true,
        ),
        expected_baseline(
            "groq",
            "openai/gpt-oss-120b",
            131_072,
            65_536,
            &["low", "medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "xai",
            "grok-3-mini",
            131_072,
            32_768,
            &["low", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "xai",
            "grok-4.7",
            256_000,
            65_536,
            &["low", "medium", "high", "xhigh"],
            true,
            true,
            true,
        ),
        expected_baseline(
            "mistral",
            "codestral-latest",
            256_000,
            32_768,
            &[],
            false,
            false,
            true,
        ),
        expected_baseline(
            "mistral",
            "magistral-medium-latest",
            128_000,
            40_960,
            &["low", "medium", "high"],
            true,
            false,
            true,
        ),
        expected_baseline(
            "mistral",
            "pixtral-large-latest",
            131_072,
            16_384,
            &[],
            false,
            true,
            true,
        ),
    ];

    #[test]
    fn all_eight_new_presets_have_verified_baseline_capabilities() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        for row in EXPECTED_PRESET_BASELINES {
            let resolved = resolve_model_capabilities(&db, row.conn, row.model);
            assert_eq!(resolved.provenance, CapabilityProvenance::BuiltInCatalog);
            assert_eq!(
                resolved.context_window,
                Some(row.window),
                "{}/{}",
                row.conn,
                row.model
            );
            assert_eq!(
                resolved.max_output_tokens,
                Some(row.max_out),
                "{}/{}",
                row.conn,
                row.model
            );
            let expected_efforts: Vec<String> =
                row.efforts.iter().map(|s| (*s).to_string()).collect();
            assert_eq!(
                resolved.supported_efforts, expected_efforts,
                "{}/{} efforts",
                row.conn, row.model
            );
            assert_eq!(
                resolved.supports_thinking, row.thinking,
                "{}/{}",
                row.conn, row.model
            );
            assert_eq!(
                resolved.supports_attachments, row.attachments,
                "{}/{}",
                row.conn, row.model
            );
            assert_eq!(
                resolved.supports_tools, row.tools,
                "{}/{}",
                row.conn, row.model
            );
        }
    }

    #[test]
    fn pr01_reviewed_catalog_capabilities_and_direct_only_gemini_baselines() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Anthropic Haiku 4.5: extended thinking true, no output_config.effort levels.
        let haiku = resolve_model_capabilities(&db, "anthropic", "claude-haiku-4-5-20251001");
        assert_eq!(haiku.provenance, CapabilityProvenance::BuiltInCatalog);
        assert_eq!(haiku.context_window, Some(200_000));
        assert_eq!(haiku.max_output_tokens, Some(64_000));
        assert!(haiku.supports_thinking);
        assert!(haiku.supported_efforts.is_empty());
        assert!(haiku.supports_attachments);
        assert!(haiku.supports_tools);

        // Direct-only Gemini baselines resolve via exact native spec without appearing
        // in the selectable shortlist.
        let listed = list_all_model_capabilities(&db);
        for model in ["gemini-3.5-flash-lite", "gemini-3.8-flash"] {
            assert!(
                !listed
                    .iter()
                    .any(|c| c.connection_id == "gemini" && c.model_id == model),
                "direct-only {model} must not appear in list_all_model_capabilities()"
            );
            let caps = resolve_model_capabilities(&db, "gemini", model);
            assert_eq!(caps.provenance, CapabilityProvenance::BuiltInCatalog);
            assert_eq!(caps.context_window, Some(1_048_576));
            assert_eq!(caps.max_output_tokens, Some(65_536));
            assert_eq!(caps.supported_efforts, vec!["low", "medium", "high"]);
            assert!(caps.supports_thinking);
            assert!(caps.supports_attachments);
            assert!(caps.supports_tools);
        }

        // Retired saved IDs stay resolvable without silent substitution.
        for (conn, model) in [
            ("openai", "o3"),
            ("openai", "o4-mini"),
            ("anthropic", "claude-opus-4-20250514"),
            ("qwen", "qwq-plus"),
            ("qwen", "qwen-vl-max"),
            ("mistral", "magistral-medium-latest"),
            ("mistral", "pixtral-large-latest"),
        ] {
            let caps = resolve_model_capabilities(&db, conn, model);
            assert_eq!(caps.provenance, CapabilityProvenance::BuiltInCatalog);
            assert_eq!(caps.connection_id, conn);
            assert_eq!(caps.model_id, model);
        }
    }

    #[test]
    fn new_preset_respects_manual_override_gt_api_metadata_gt_builtin() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Verify ManualOverride > ApiMetadata > BuiltInCatalog precedence on a new preset.
        cache_api_metadata(
            "deepseek",
            &[ApiModelMetadata {
                model_id: "deepseek-v4-pro".to_string(),
                context_window: Some(256_000),
                context_window_semantics: Some(ContextWindowSemantics::Combined),
                max_output_tokens: Some(32_000),
                supported_efforts: Some(vec!["low".to_string(), "high".to_string()]),
                reported_effort_evidence: None,
                supports_thinking: Some(true),
                supports_attachments: Some(false),
                supports_tools: Some(true),
                ..ApiModelMetadata::default()
            }],
        );
        let from_api = resolve_model_capabilities(&db, "deepseek", "deepseek-v4-pro");
        assert_eq!(from_api.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(from_api.context_window, Some(256_000));
        assert_eq!(from_api.max_output_tokens, Some(32_000));

        set_manual_override(
            &db,
            "deepseek",
            "deepseek-v4-pro",
            Some(ModelCapabilityOverride {
                context_window: Some(64_000),
                max_output_tokens: None,
                supported_efforts: Some(vec!["medium".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: Some(false),
                supports_tools: Some(true),
            }),
        )
        .expect("set manual override");
        let from_override = resolve_model_capabilities(&db, "deepseek", "deepseek-v4-pro");
        assert_eq!(
            from_override.provenance,
            CapabilityProvenance::ManualOverride
        );
        assert_eq!(from_override.context_window, Some(64_000));
        // Unspecified override field falls through from ApiMetadata.
        assert_eq!(from_override.max_output_tokens, Some(32_000));
        assert_eq!(from_override.supported_efforts, vec!["medium".to_string()]);
        clear_api_metadata_cache();
    }

    #[test]
    fn project_capability_override_precedes_personal_and_scoped_clear_falls_back() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();
        let scratch_base = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("nexora-test-tmp");
        std::fs::create_dir_all(&scratch_base).expect("mkdir scratch");
        let ws = scratch_base.join(format!("stage4-caps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(&ws).expect("create temp ws");
        let canon_ws =
            crate::application::workspace::validate_workspace_root(&ws.to_string_lossy())
                .expect("valid workspace root");
        crate::application::settings::SettingsService::new(&db)
            .write(
                nexora_core::config::WORKSPACE_ROOT_KEY,
                Some(&canon_ws.to_string_lossy()),
            )
            .expect("persist workspace root");

        // Personal override = 32_000 context window.
        set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Personal,
            "openai",
            "gpt-5.2",
            Some(ModelCapabilityOverride {
                context_window: Some(32_000),
                max_output_tokens: None,
                supported_efforts: Some(vec!["low".to_string()]),
                supports_thinking: Some(false),
                supports_attachments: Some(true),
                supports_tools: Some(true),
            }),
        )
        .expect("set personal override");

        // Project override = 64_000 context window takes precedence over Personal.
        let proj = set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Project,
            "openai",
            "gpt-5.2",
            Some(ModelCapabilityOverride {
                context_window: Some(64_000),
                max_output_tokens: Some(16_384),
                supported_efforts: Some(vec!["low".to_string(), "high".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: Some(true),
                supports_tools: Some(true),
            }),
        )
        .expect("set project override");
        assert_eq!(proj.context_window, Some(64_000));
        assert_eq!(proj.max_output_tokens, Some(16_384));
        assert_eq!(proj.provenance, CapabilityProvenance::ManualOverride);

        // Clearing the Project override falls back cleanly to Personal 32_000.
        let cleared = set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Project,
            "openai",
            "gpt-5.2",
            None,
        )
        .expect("clear project override");
        assert_eq!(cleared.context_window, Some(32_000));
        assert_eq!(cleared.provenance, CapabilityProvenance::ManualOverride);

        let _ = std::fs::remove_dir_all(&ws);
        clear_api_metadata_cache();
    }

    #[test]
    fn thin_api_metadata_falls_through_per_field_to_verified_catalog_and_keeps_family_rules_as_hints_only(
    ) {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Thin /v1/models entry (all None) for an exact catalog model (`gpt-4o`)
        // must NOT overwrite BuiltInCatalog fields or provenance.
        cache_api_metadata(
            "openai",
            &[
                ApiModelMetadata {
                    model_id: "gpt-4o".to_string(),
                    ..ApiModelMetadata::default()
                },
                // Thin entry for an unlisted dated variant stays honest Unknown in effective
                // fields while exposing the heuristic family rule strictly as a hint.
                ApiModelMetadata {
                    model_id: "gpt-4o-2024-11-20".to_string(),
                    ..ApiModelMetadata::default()
                },
                // Partial API metadata supplies context_window only; omitted fields stay
                // Unknown (with Unknown per-field provenance) instead of silently inheriting
                // heuristic family capabilities.
                ApiModelMetadata {
                    model_id: "claude-sonnet-4-20260101".to_string(),
                    context_window: Some(1_000_000),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
            ],
        );

        let exact = resolve_model_capabilities(&db, "openai", "gpt-4o");
        assert_eq!(exact.provenance, CapabilityProvenance::BuiltInCatalog);
        assert_eq!(
            exact.field_provenance,
            CapabilityFieldProvenance::all(CapabilityProvenance::BuiltInCatalog)
        );
        assert_eq!(exact.context_window, Some(128_000));
        assert_eq!(exact.max_output_tokens, Some(16_384));
        assert!(exact.supports_tools);
        assert!(exact.supports_attachments);
        assert!(!exact.supports_thinking);

        let dated = resolve_model_capabilities(&db, "openai", "gpt-4o-2024-11-20");
        assert_eq!(dated.provenance, CapabilityProvenance::Unknown);
        assert_eq!(dated.context_window, None);
        assert_eq!(dated.max_output_tokens, None);
        assert!(!dated.supports_tools);
        assert!(!dated.supports_attachments);
        assert!(dated.supported_efforts.is_empty());
        let dated_hint = dated.heuristic_hints.as_ref().expect("remote family hint");
        assert_eq!(dated_hint.family, "gpt-4o");
        assert_eq!(dated_hint.context_window, 128_000);

        let partial = resolve_model_capabilities(&db, "openai", "claude-sonnet-4-20260101");
        assert_eq!(partial.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(
            partial.field_provenance.context_window,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            partial.field_provenance.max_output_tokens,
            CapabilityProvenance::Unknown
        );
        assert_eq!(
            partial.field_provenance.supported_efforts,
            CapabilityProvenance::Unknown
        );
        assert_eq!(partial.context_window, Some(1_000_000));
        assert_eq!(partial.max_output_tokens, None);
        assert!(!partial.supports_thinking);
        assert!(partial.supported_efforts.is_empty());
        assert!(partial.heuristic_hints.is_some());

        clear_api_metadata_cache();
    }

    #[test]
    fn explicit_api_false_and_empty_efforts_win_per_field_over_catalog_and_manual_override_wins_all(
    ) {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Verified catalog says `openai / gpt-5` supports tools, thinking, attachments,
        // and `[low, medium, high, xhigh]`. Explicit API `false` must override those
        // fields while omitted limit fields still preserve `BuiltInCatalog` provenance.
        cache_api_metadata(
            "openai",
            &[ApiModelMetadata {
                model_id: "gpt-5".to_string(),
                context_window: None,
                context_window_semantics: None,
                max_output_tokens: None,
                supported_efforts: None,
                reported_effort_evidence: None,
                supports_thinking: Some(false),
                supports_attachments: Some(false),
                supports_tools: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        let api_false = resolve_model_capabilities(&db, "openai", "gpt-5");
        assert_eq!(api_false.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(
            api_false.field_provenance.context_window,
            CapabilityProvenance::BuiltInCatalog
        );
        assert_eq!(
            api_false.field_provenance.max_output_tokens,
            CapabilityProvenance::BuiltInCatalog
        );
        assert_eq!(
            api_false.field_provenance.supports_thinking,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            api_false.field_provenance.supported_efforts,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(api_false.context_window, Some(400_000));
        assert_eq!(api_false.max_output_tokens, Some(128_000));
        assert!(!api_false.supports_thinking);
        assert!(api_false.supported_efforts.is_empty());
        assert!(!api_false.supports_attachments);
        assert!(!api_false.supports_tools);

        // ManualOverride strictly beats API false for the overridden field only.
        let manual = set_manual_override(
            &db,
            "openai",
            "gpt-5",
            Some(ModelCapabilityOverride {
                supports_tools: Some(true),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("manual override");
        assert_eq!(manual.provenance, CapabilityProvenance::ManualOverride);
        assert_eq!(
            manual.field_provenance.supports_tools,
            CapabilityProvenance::ManualOverride
        );
        assert_eq!(
            manual.field_provenance.supports_thinking,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            manual.field_provenance.context_window,
            CapabilityProvenance::BuiltInCatalog
        );
        assert!(manual.supports_tools);
        assert!(!manual.supports_thinking);

        clear_api_metadata_cache();
    }

    #[test]
    fn test_connection_classifies_all_error_categories() {
        use crate::infrastructure::providers::transport::{
            classify_probe_error_details, TransportProbeError,
        };
        use std::io::ErrorKind;

        assert_eq!(
            classify_probe_error_details(true, false, None, ""),
            TransportProbeError::Timeout
        );
        assert_eq!(
            classify_probe_error_details(false, true, Some(ErrorKind::ConnectionRefused), ""),
            TransportProbeError::NotRunning
        );
        assert_eq!(
            classify_probe_error_details(false, true, None, "rustls invalid peer certificate"),
            TransportProbeError::TlsError
        );
        assert_eq!(
            classify_probe_error_details(false, true, None, "failed to lookup address information"),
            TransportProbeError::DnsOrProxy
        );

        for (err, expected) in [
            (
                MetadataProbeError::AuthFailed,
                ConnectionTestCategory::AuthFailed,
            ),
            (MetadataProbeError::Timeout, ConnectionTestCategory::Timeout),
            (
                MetadataProbeError::DnsOrProxy,
                ConnectionTestCategory::DnsOrProxy,
            ),
            (
                MetadataProbeError::TlsError,
                ConnectionTestCategory::TlsError,
            ),
            (
                MetadataProbeError::NotRunning,
                ConnectionTestCategory::NotRunning,
            ),
            (
                MetadataProbeError::HttpStatus(502),
                ConnectionTestCategory::HttpError,
            ),
            (
                MetadataProbeError::UnexpectedResponse,
                ConnectionTestCategory::HttpError,
            ),
            (
                MetadataProbeError::InvalidConfig,
                ConnectionTestCategory::HttpError,
            ),
        ] {
            assert_eq!(classify_probe_error(err).0, expected);
        }
    }

    #[test]
    fn test_connection_loopback_probe_and_secret_free_hints() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();

        let db = in_memory_db();
        let creds = Arc::new(StubCredentialSource::new(Some("sk-top-secret-key-999")));
        let sources = ExecutionSources::with_test_sources(
            Arc::new(ExecutorRegistry::new()),
            Arc::clone(&creds) as Arc<dyn CredentialSource>,
        );
        let execution = RequestExecutionService::with_sources(&db, sources);

        // Embedded userinfo URL is rejected without echoing URL or credentials.
        let bad = test_connection_with_execution(
            &db,
            &execution,
            "openai_compat",
            Some("https://alice:supersecret@example.com/v1"),
        );
        assert!(!bad.ok);
        assert_eq!(bad.category, ConnectionTestCategory::HttpError);
        assert!(!bad.hint.contains("supersecret"));
        assert!(!bad.hint.contains("alice"));
        assert!(!bad.hint.contains("sk-top-secret-key-999"));

        // Live loopback 200 OK returns ok=true + discovered_count, and 401 returns
        // auth_failed without echoing raw HTTP body or secret.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let addr = listener.local_addr().expect("local addr");
        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 1024];
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                let _ = stream.read(&mut buf);
                let (status_line, body) = if idx == 0 {
                    (
                        "HTTP/1.1 200 OK",
                        r#"{"data":[{"id":"gpt-5"},{"id":"gpt-4o"}]}"#,
                    )
                } else {
                    (
                        "HTTP/1.1 401 Unauthorized",
                        r#"{"error":"RAW_LEAK_MARKER_401"}"#,
                    )
                };
                let resp = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let ok_res = test_connection_with_execution(
            &db,
            &execution,
            "openai_compat",
            Some(&format!("http://{addr}/v1")),
        );
        assert!(ok_res.ok);
        assert_eq!(ok_res.category, ConnectionTestCategory::Ok);
        assert_eq!(ok_res.discovered_count, 2);

        let auth_res = test_connection_with_execution(
            &db,
            &execution,
            "openai_compat",
            Some(&format!("http://{addr}/v1")),
        );
        assert!(!auth_res.ok);
        assert_eq!(auth_res.category, ConnectionTestCategory::AuthFailed);
        assert_eq!(auth_res.discovered_count, 0);
        assert!(!auth_res.hint.contains("RAW_LEAK_MARKER_401"));
        assert!(!auth_res.hint.contains("sk-top-secret-key-999"));

        server.join().expect("server thread joins");
        clear_api_metadata_cache();
    }

    #[test]
    fn local_provider_capabilities_skip_cloud_family_rules_and_merge_provenance() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        crate::application::local_models::clear_local_inventory_cache();

        let db = in_memory_db();

        // Even when the model ID matches a cloud FamilyRule prefix (`qwen3`),
        // a local runtime with thin metadata (no fields) MUST stay honest `Unknown`
        // (never fabricated `BuiltInCatalog` context window or `supports_tools: true`).
        cache_api_metadata(
            "ollama",
            &[
                ApiModelMetadata {
                    model_id: "qwen3:8b".to_string(),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "gemma4:latest".to_string(),
                    context_window: Some(8192),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    supports_thinking: Some(true),
                    supports_attachments: Some(true),
                    supports_tools: Some(true),
                    ..ApiModelMetadata::default()
                },
            ],
        );

        let all = list_all_model_capabilities(&db);
        let thin = all
            .iter()
            .find(|c| c.connection_id == "ollama" && c.model_id == "qwen3:8b")
            .expect("thin local model present");
        assert_eq!(thin.provenance, CapabilityProvenance::Unknown);
        assert_eq!(thin.context_window, None);
        assert!(!thin.supports_tools);
        assert_eq!(
            thin.heuristic_hints, None,
            "local servers must never receive heuristic family hints"
        );

        let rich = all
            .iter()
            .find(|c| c.connection_id == "ollama" && c.model_id == "gemma4:latest")
            .expect("rich local model present");
        assert_eq!(rich.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(rich.context_window, Some(8192));
        assert!(rich.supports_tools);
        assert!(rich.supports_attachments);
        assert!(rich.supports_thinking);
        assert!(rich.supported_efforts.is_empty());
        assert_eq!(rich.heuristic_hints, None);

        // Manual override takes highest precedence over Unknown/ApiMetadata.
        set_manual_override(
            &db,
            "ollama",
            "qwen3:8b",
            Some(ModelCapabilityOverride {
                context_window: Some(16_384),
                supports_tools: Some(true),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("override");
        let after = list_all_model_capabilities(&db);
        let overridden = after
            .iter()
            .find(|c| c.connection_id == "ollama" && c.model_id == "qwen3:8b")
            .expect("overridden local model present");
        assert_eq!(overridden.provenance, CapabilityProvenance::ManualOverride);
        assert_eq!(overridden.context_window, Some(16_384));
        assert!(overridden.supports_tools);
        assert_eq!(overridden.heuristic_hints, None);

        clear_api_metadata_cache();
        crate::application::local_models::clear_local_inventory_cache();
    }

    #[test]
    fn pr03_per_field_provenance_unknown_effort_evidence_and_cross_layer_contradiction() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // 1. Rich Kimi row on NVIDIA (not in NVIDIA_SPECS): top-level context_window,
        //    supports_tools, supports_thinking come from ApiMetadata; omitted fields stay Unknown.
        cache_api_metadata(
            "nvidia",
            &[
                ApiModelMetadata {
                    model_id: "moonshotai/kimi-k3.1-pro".to_string(),
                    context_window: Some(1_048_576),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    supports_thinking: Some(true),
                    supports_tools: Some(true),
                    ..ApiModelMetadata::default()
                },
                // 2. Sparse unlisted NVIDIA row stays completely Unknown with no guessed effort.
                ApiModelMetadata {
                    model_id: "nvidia/unlisted-ultra-candidate".to_string(),
                    ..ApiModelMetadata::default()
                },
                // 3. Cross-layer contradiction: API reports hosted 8k combined window on a catalog
                //    model whose baseline `max_output_tokens` was 16_384 -> drop stale output cap.
                ApiModelMetadata {
                    model_id: "nvidia/nemotron-3-ultra-550b-a55b".to_string(),
                    context_window: Some(8_192),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
            ],
        );

        let kimi = resolve_model_capabilities(&db, "nvidia", "moonshotai/kimi-k3.1-pro");
        assert_eq!(kimi.context_window, Some(1_048_576));
        assert!(kimi.supports_tools);
        assert!(kimi.supports_thinking);
        assert!(kimi.supported_efforts.is_empty());
        assert_eq!(
            kimi.field_provenance.context_window,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            kimi.field_provenance.supports_tools,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            kimi.field_provenance.supports_thinking,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            kimi.field_provenance.max_output_tokens,
            CapabilityProvenance::Unknown
        );
        assert_eq!(
            kimi.field_provenance.supported_efforts,
            CapabilityProvenance::Unknown
        );

        let sparse = resolve_model_capabilities(&db, "nvidia", "nvidia/unlisted-ultra-candidate");
        assert_eq!(sparse.provenance, CapabilityProvenance::Unknown);
        assert_eq!(
            sparse.field_provenance,
            CapabilityFieldProvenance::all(CapabilityProvenance::Unknown)
        );
        assert_eq!(sparse.context_window, None);
        assert!(sparse.supported_efforts.is_empty());

        let contra = resolve_model_capabilities(&db, "nvidia", "nvidia/nemotron-3-ultra-550b-a55b");
        assert_eq!(contra.context_window, Some(8_192));
        assert_eq!(
            contra.field_provenance.context_window,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            contra.max_output_tokens, None,
            "stale catalog max_output_tokens >= hosted combined window must be dropped"
        );
        assert_eq!(
            contra.field_provenance.max_output_tokens,
            CapabilityProvenance::Unknown
        );

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_unknown_provider_effort_strings_preserved_as_evidence_never_sent() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Unknown provider effort strings preserved as evidence while filtered out of sendable efforts.
        cache_api_metadata(
            "moonshot",
            &[ApiModelMetadata {
                model_id: "kimi-k3.1-pro".to_string(),
                context_window: Some(262_144),
                context_window_semantics: Some(ContextWindowSemantics::Combined),
                max_output_tokens: Some(32_768),
                supported_efforts: Some(vec![
                    "low".to_string(),
                    "high".to_string(),
                    "max".to_string(),
                    "vendor_turbo".to_string(),
                    "xhigh".to_string(),
                ]),
                reported_effort_evidence: None,
                supports_thinking: Some(true),
                supports_attachments: Some(false),
                supports_tools: Some(true),
                ..ApiModelMetadata::default()
            }],
        );
        let direct_kimi = resolve_model_capabilities(&db, "moonshot", "kimi-k3.1-pro");
        assert_eq!(
            direct_kimi.reported_effort_evidence,
            vec!["low", "high", "max", "vendor_turbo", "xhigh"]
        );
        // Moonshot adapter accepts `low`, `high`, `max` — never `vendor_turbo` or `xhigh`.
        assert_eq!(direct_kimi.supported_efforts, vec!["low", "high", "max"]);

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_effective_input_budget_combined_vs_separate_vs_unknown() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // 1. Combined context window reserves requested output (or max_output_tokens) + prompt overhead.
        let openai_caps = resolve_model_capabilities(&db, "openai", "gpt-5");
        let combined_default = openai_caps.effective_input_budget(None, 4_000);
        assert_eq!(
            combined_default.semantics,
            Some(ContextWindowSemantics::Combined)
        );
        assert_eq!(combined_default.reserved_output_tokens, 128_000);
        assert_eq!(combined_default.safe_input_capacity, Some(272_000));
        assert_eq!(combined_default.available_prompt_tokens, Some(268_000));

        let combined_requested = openai_caps.effective_input_budget(Some(16_384), 4_000);
        assert_eq!(combined_requested.reserved_output_tokens, 16_384);
        assert_eq!(combined_requested.safe_input_capacity, Some(383_616));
        assert_eq!(combined_requested.available_prompt_tokens, Some(379_616));

        // 2. Separate input limit (Gemini `inputTokenLimit`) does NOT subtract output twice.
        let gemini_caps = resolve_model_capabilities(&db, "gemini", "gemini-2.5-pro");
        let separate = gemini_caps.effective_input_budget(Some(32_768), 4_000);
        assert_eq!(
            separate.semantics,
            Some(ContextWindowSemantics::SeparateInput)
        );
        assert_eq!(separate.reserved_output_tokens, 0);
        assert_eq!(separate.safe_input_capacity, Some(1_048_576));
        assert_eq!(separate.available_prompt_tokens, Some(1_044_576));

        // 3. Unknown limits preserve compaction safety (`safe_input_capacity: None`).
        let unknown_caps = resolve_model_capabilities(&db, "openai_compat", "unlisted-model");
        let unknown = unknown_caps.effective_input_budget(Some(8_192), 4_000);
        assert_eq!(unknown.safe_input_capacity, None);
        assert_eq!(unknown.available_prompt_tokens, None);
        assert_eq!(unknown.reserved_output_tokens, 0);
        assert_eq!(unknown.semantics, None);

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r3_contradictory_denials_in_api_and_manual_layers_clear_sendable_efforts() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // API layer: supports_thinking=false with explicit supported_efforts=["high"] must yield empty.
        cache_api_metadata(
            "openai",
            &[ApiModelMetadata {
                model_id: "gpt-5".to_string(),
                supported_efforts: Some(vec!["high".to_string()]),
                supports_thinking: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        let api_caps = resolve_model_capabilities(&db, "openai", "gpt-5");
        assert!(!api_caps.supports_thinking);
        assert!(api_caps.supported_efforts.is_empty());
        assert_eq!(
            prepare_connection_policy(&db, "openai", None)
                .for_model("gpt-5")
                .resolve_wire_effort(Some("high")),
            None
        );

        // Manual override layer: supports_thinking=false + supported_efforts=["high"] must yield empty.
        let manual = set_manual_override(
            &db,
            "openai",
            "gpt-5",
            Some(ModelCapabilityOverride {
                supported_efforts: Some(vec!["high".to_string()]),
                supports_thinking: Some(false),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("set contradictory manual override");
        assert!(!manual.supports_thinking);
        assert!(manual.supported_efforts.is_empty());
        assert!(prepare_connection_policy(&db, "openai", None)
            .for_model("gpt-5")
            .sendable_efforts
            .is_empty());

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r3_manual_window_and_output_overrides_clamp_to_known_hosted_limits() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Hosted model with known 131_072 context window and 16_384 max output.
        cache_api_metadata(
            "nvidia",
            &[ApiModelMetadata {
                model_id: "hosted-model-131k".to_string(),
                context_window: Some(131_072),
                context_window_semantics: Some(ContextWindowSemantics::Combined),
                max_output_tokens: Some(16_384),
                supports_tools: Some(true),
                ..ApiModelMetadata::default()
            }],
        );

        // Manual 1M window & 500k output must clamp to known hosted limits (131_072 and 16_384).
        let clamped = set_manual_override(
            &db,
            "nvidia",
            "hosted-model-131k",
            Some(ModelCapabilityOverride {
                context_window: Some(1_000_000),
                max_output_tokens: Some(500_000),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("set clamped override");
        assert_eq!(clamped.context_window, Some(131_072));
        assert_eq!(clamped.max_output_tokens, Some(16_384));

        // Narrowing below known hosted limit is preserved.
        let narrowed = set_manual_override(
            &db,
            "nvidia",
            "hosted-model-131k",
            Some(ModelCapabilityOverride {
                context_window: Some(65_536),
                max_output_tokens: Some(8_192),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("set narrowed override");
        assert_eq!(narrowed.context_window, Some(65_536));
        assert_eq!(narrowed.max_output_tokens, Some(8_192));

        // Unknown model (no known hosted ceiling) accepts manual window and output verbatim.
        let custom = set_manual_override(
            &db,
            "openai_compat",
            "custom-local-1m",
            Some(ModelCapabilityOverride {
                context_window: Some(1_000_000),
                max_output_tokens: Some(32_768),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("set custom override");
        assert_eq!(custom.context_window, Some(1_000_000));
        assert_eq!(custom.max_output_tokens, Some(32_768));

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r3_small_combined_window_unknown_output_and_anthropic_default_output_budget() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // Known 8192 combined window with unknown output must NOT reserve 20000 -> Some(0).
        cache_api_metadata(
            "ollama",
            &[ApiModelMetadata {
                model_id: "small-8k:latest".to_string(),
                context_window: Some(8_192),
                context_window_semantics: Some(ContextWindowSemantics::Combined),
                ..ApiModelMetadata::default()
            }],
        );
        let small = resolve_model_capabilities(&db, "ollama", "small-8k:latest");
        let small_budget = small.effective_input_budget(None, 0);
        assert_eq!(small_budget.reserved_output_tokens, 2_048);
        assert_eq!(small_budget.safe_input_capacity, Some(6_144));
        assert_eq!(small_budget.available_prompt_tokens, Some(6_144));

        // Anthropic default wire max_tokens (1024) reserves 1024 instead of catalog ceiling.
        let req_out = effective_requested_output_tokens("anthropic", None);
        assert_eq!(req_out, Some(1_024));
        let anthropic_model = crate::infrastructure::providers::anthropic::SUPPORTED_MODELS[0];
        let claude = resolve_model_capabilities(&db, "anthropic", anthropic_model);
        let claude_budget = claude.effective_input_budget(req_out, 0);
        assert_eq!(claude_budget.reserved_output_tokens, 1_024);
        assert_eq!(
            claude_budget.safe_input_capacity,
            claude.context_window.map(|w| u64::from(w) - 1_024)
        );

        clear_api_metadata_cache();
    }

    /// Shared P1 fixture (owner #89): exact sparse NVIDIA Ultra row + rich NVIDIA Kimi row
    /// + sparse unlisted NVIDIA row.
    pub(crate) const P1_NVIDIA_FIXTURE_JSON: &[u8] = br#"{
        "data": [
            {
                "id": "nvidia/nemotron-3-ultra-550b-a55b"
            },
            {
                "id": "moonshotai/kimi-k3.1-pro",
                "context_window": 1048576,
                "supports_tools": true,
                "supports_thinking": true
            },
            {
                "id": "nvidia/unlisted-sparse-model"
            }
        ]
    }"#;

    #[test]
    #[allow(clippy::too_many_lines)]
    fn pr03_r3_shared_p1_fixture_sparse_ultra_and_rich_kimi_end_to_end() {
        use crate::application::execution::{AiMessage, AiRequest, AiRole, ToolDefinition};
        use crate::infrastructure::providers::openai::OpenAiExecutor;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        let parsed = crate::infrastructure::providers::metadata::parse_openai_models_metadata(
            P1_NVIDIA_FIXTURE_JSON,
        )
        .expect("parse P1 fixture");
        // Sparse Ultra row in API payload has no limits or effort fields.
        let parsed_ultra = parsed
            .iter()
            .find(|m| m.model_id == "nvidia/nemotron-3-ultra-550b-a55b")
            .expect("sparse Ultra parsed");
        assert_eq!(parsed_ultra.context_window, None);
        assert_eq!(parsed_ultra.supported_efforts, None);
        assert_eq!(parsed_ultra.supports_tools, None);
        cache_api_metadata("nvidia", &parsed);

        // 1. Resolution:
        //    - Exact sparse Ultra preserves BuiltInCatalog hosted limits (131k/16k, NOT 1M model-card
        //      ceiling) and BuiltInCatalog provenance (thin `{ id }` never overwrites to ApiMetadata).
        let ultra = resolve_model_capabilities(&db, "nvidia", "nvidia/nemotron-3-ultra-550b-a55b");
        assert_eq!(ultra.context_window, Some(131_072));
        assert_eq!(ultra.max_output_tokens, Some(16_384));
        assert_eq!(
            ultra.field_provenance.context_window,
            CapabilityProvenance::BuiltInCatalog
        );
        assert!(ultra.supports_tools);
        assert_eq!(ultra.supported_efforts, vec!["medium", "high"]);

        //    - Rich Kimi gets ApiMetadata for window, tools, thinking and Unknown for omitted fields.
        let kimi = resolve_model_capabilities(&db, "nvidia", "moonshotai/kimi-k3.1-pro");
        assert_eq!(kimi.context_window, Some(1_048_576));
        assert_eq!(
            kimi.field_provenance.context_window,
            CapabilityProvenance::ApiMetadata
        );
        assert!(kimi.supports_tools);
        assert!(kimi.supports_thinking);
        assert!(kimi.supported_efforts.is_empty());

        //    - Sparse unlisted NVIDIA model stays completely Unknown.
        let unlisted = resolve_model_capabilities(&db, "nvidia", "nvidia/unlisted-sparse-model");
        assert_eq!(unlisted.context_window, None);
        assert_eq!(
            unlisted.field_provenance.context_window,
            CapabilityProvenance::Unknown
        );
        assert!(!unlisted.supports_tools);
        assert!(unlisted.supported_efforts.is_empty());

        // 2. Wire tools resolution & serialization parity:
        let nvidia_policy = prepare_connection_policy(&db, "nvidia", None);
        assert!(
            nvidia_policy
                .for_model("nvidia/nemotron-3-ultra-550b-a55b")
                .supports_tools
        );
        assert!(
            nvidia_policy
                .for_model("moonshotai/kimi-k3.1-pro")
                .supports_tools
        );
        assert!(
            !nvidia_policy
                .for_model("nvidia/unlisted-sparse-model")
                .supports_tools
        );
        let nvidia_exec = OpenAiExecutor::compatible(
            "nvidia",
            "https://integrate.api.nvidia.com/v1/chat/completions".to_string(),
        )
        .with_execution_policy(nvidia_policy);
        let sample_tools = std::sync::Arc::new(vec![ToolDefinition {
            name: "read_file".to_string(),
            description: "Read a file".to_string(),
            parameters: serde_json::json!({"type": "object"}),
        }]);
        let sample_messages = std::sync::Arc::new(vec![AiMessage {
            role: AiRole::User,
            content: "hello".to_string(),
            attachments: Vec::new(),
            tool_calls: Vec::new(),
            tool_result: None,
        }]);
        let ultra_req = AiRequest {
            provider: "nvidia".to_string(),
            model: "nvidia/nemotron-3-ultra-550b-a55b".to_string(),
            messages: std::sync::Arc::clone(&sample_messages),
            tools: std::sync::Arc::clone(&sample_tools),
            model_config: None,
            request_timeout: None,
        };
        let (ultra_ns, ultra_st) = nvidia_exec.serialize_wire_requests_for_test(&ultra_req);
        assert!(
            ultra_ns.get("tools").is_some(),
            "exact catalog Ultra preserves BuiltInCatalog tools on sparse API row"
        );
        assert_eq!(ultra_ns.get("tools"), ultra_st.get("tools"));

        let kimi_req = AiRequest {
            provider: "nvidia".to_string(),
            model: "moonshotai/kimi-k3.1-pro".to_string(),
            messages: std::sync::Arc::clone(&sample_messages),
            tools: std::sync::Arc::clone(&sample_tools),
            model_config: None,
            request_timeout: None,
        };
        let (kimi_ns, kimi_st) = nvidia_exec.serialize_wire_requests_for_test(&kimi_req);
        assert!(
            kimi_ns.get("tools").is_some(),
            "rich Kimi must serialize tools"
        );
        assert_eq!(kimi_ns.get("tools"), kimi_st.get("tools"));

        let unlisted_req = AiRequest {
            provider: "nvidia".to_string(),
            model: "nvidia/unlisted-sparse-model".to_string(),
            messages: sample_messages,
            tools: sample_tools,
            model_config: None,
            request_timeout: None,
        };
        let (unlisted_ns, unlisted_st) =
            nvidia_exec.serialize_wire_requests_for_test(&unlisted_req);
        assert!(
            unlisted_ns.get("tools").is_none(),
            "sparse unlisted model must omit tools"
        );
        assert!(
            unlisted_st.get("tools").is_none(),
            "streaming sparse unlisted model must omit tools"
        );

        // 3. Budgeting & Context Ring stats:
        let conv_id =
            crate::infrastructure::repository::conversations::ConversationRepository::new(&db)
                .create("P1 fixture", "active")
                .expect("create conversation");
        let ultra_stats =
            crate::application::context_stats::conversation_context_stats_for_selection(
                &db,
                conv_id,
                Some("nvidia"),
                Some("nvidia/nemotron-3-ultra-550b-a55b"),
            )
            .expect("ultra stats");
        assert_eq!(ultra_stats.context_window, Some(131_072));
        assert_eq!(ultra_stats.safe_input_capacity, Some(114_688));
        assert_eq!(
            ultra.effective_input_budget(None, 0).safe_input_capacity,
            ultra_stats.safe_input_capacity
        );

        let kimi_stats =
            crate::application::context_stats::conversation_context_stats_for_selection(
                &db,
                conv_id,
                Some("nvidia"),
                Some("moonshotai/kimi-k3.1-pro"),
            )
            .expect("kimi stats");
        assert_eq!(kimi_stats.context_window, Some(1_048_576));
        assert_eq!(kimi_stats.safe_input_capacity, Some(1_028_576));
        assert_eq!(
            kimi.effective_input_budget(None, 0).safe_input_capacity,
            kimi_stats.safe_input_capacity
        );

        let unlisted_stats =
            crate::application::context_stats::conversation_context_stats_for_selection(
                &db,
                conv_id,
                Some("nvidia"),
                Some("nvidia/unlisted-sparse-model"),
            )
            .expect("unlisted stats");
        assert_eq!(unlisted_stats.context_window, None);
        assert_eq!(unlisted_stats.context_limit, 0);
        assert_eq!(unlisted_stats.safe_input_capacity, None);

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r4_mixed_layer_denial_outranks_manual_effort_list_in_resolution_and_wire() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // API explicitly denies thinking (`supports_thinking: false`).
        cache_api_metadata(
            "openai",
            &[ApiModelMetadata {
                model_id: "gpt-5".to_string(),
                supports_thinking: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        // Manual override supplies ONLY an effort list (`supports_thinking: None`).
        let manual = set_manual_override(
            &db,
            "openai",
            "gpt-5",
            Some(ModelCapabilityOverride {
                supported_efforts: Some(vec!["high".to_string()]),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("set manual effort-only override");

        // Mixed-layer denial must keep sendable efforts empty in resolution,
        // DB-extracted manual override map, and direct wire resolution.
        assert!(!manual.supports_thinking);
        assert!(
            manual.supported_efforts.is_empty(),
            "manual effort list alone must not resurrect efforts after API supports_thinking=false"
        );
        let conn_policy = prepare_connection_policy(&db, "openai", None);
        assert!(conn_policy.for_model("gpt-5").sendable_efforts.is_empty());
        assert_eq!(
            conn_policy
                .for_model("gpt-5")
                .resolve_wire_effort(Some("high")),
            None,
            "wire serialization must reject effort when API explicitly denied supports_thinking"
        );

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r4_combined_unknown_output_reserve_is_continuous_across_20000_boundary() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        cache_api_metadata(
            "openai",
            &[
                ApiModelMetadata {
                    model_id: "win-19999".to_string(),
                    context_window: Some(19_999),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "win-20000".to_string(),
                    context_window: Some(20_000),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "win-20001".to_string(),
                    context_window: Some(20_001),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "win-80000".to_string(),
                    context_window: Some(80_000),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "win-80004".to_string(),
                    context_window: Some(80_004),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
            ],
        );

        let cap_19999 =
            resolve_model_capabilities(&db, "openai", "win-19999").effective_input_budget(None, 0);
        let cap_20000 =
            resolve_model_capabilities(&db, "openai", "win-20000").effective_input_budget(None, 0);
        let cap_20001 =
            resolve_model_capabilities(&db, "openai", "win-20001").effective_input_budget(None, 0);
        let cap_80000 =
            resolve_model_capabilities(&db, "openai", "win-80000").effective_input_budget(None, 0);
        let cap_80004 =
            resolve_model_capabilities(&db, "openai", "win-80004").effective_input_budget(None, 0);
        assert_eq!(cap_19999.safe_input_capacity, Some(15_000));
        assert_eq!(cap_20000.safe_input_capacity, Some(15_000));
        assert_eq!(cap_20000.reserved_output_tokens, 5_000);
        assert_eq!(cap_20001.safe_input_capacity, Some(15_001));
        assert_eq!(cap_20001.reserved_output_tokens, 5_000);
        assert_eq!(cap_80000.safe_input_capacity, Some(60_000));
        assert_eq!(cap_80000.reserved_output_tokens, 20_000);
        assert_eq!(cap_80004.safe_input_capacity, Some(60_004));
        assert_eq!(cap_80004.reserved_output_tokens, 20_000);
        assert!(
            cap_19999.safe_input_capacity <= cap_20000.safe_input_capacity
                && cap_20000.safe_input_capacity <= cap_20001.safe_input_capacity
                && cap_80000.safe_input_capacity <= cap_80004.safe_input_capacity,
            "usable input must be monotonic across 20_000 -> 20_001 and 80_000 cap boundaries"
        );

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r4_denial_preserves_provider_effort_evidence_while_clearing_sendable() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        let openai_raw = br#"{
            "data": [{
                "id": "gpt-denied-with-evidence",
                "supports_thinking": false,
                "supported_efforts": ["low", "high", "vendor_turbo"]
            }]
        }"#;
        let openai_parsed =
            crate::infrastructure::providers::metadata::parse_openai_models_metadata(openai_raw)
                .expect("parse openai");
        cache_api_metadata("openai", &openai_parsed);
        let resolved_openai = resolve_model_capabilities(&db, "openai", "gpt-denied-with-evidence");
        assert!(resolved_openai.supported_efforts.is_empty());
        assert_eq!(
            resolved_openai.reported_effort_evidence,
            vec!["low", "high", "vendor_turbo"]
        );

        let anthropic_raw = br#"{
            "data": [{
                "id": "claude-denied-with-evidence",
                "supported_efforts": ["low", "max"],
                "capabilities": {
                    "thinking": { "supported": true },
                    "effort": { "supported": false, "high": true }
                }
            }]
        }"#;
        let anthropic_parsed =
            crate::infrastructure::providers::metadata::parse_anthropic_models_metadata(
                anthropic_raw,
            )
            .expect("parse anthropic");
        cache_api_metadata("anthropic", &anthropic_parsed);
        let resolved_anthropic =
            resolve_model_capabilities(&db, "anthropic", "claude-denied-with-evidence");
        assert!(resolved_anthropic.supported_efforts.is_empty());
        assert_eq!(
            resolved_anthropic.reported_effort_evidence,
            vec!["low", "max", "high"]
        );

        clear_api_metadata_cache();
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn anthropic_effort_denial_survives_manual_list_through_production_execution() {
        use crate::application::execution::{
            AiMessage, AiRequest, AiRole, ExecutionSources, RequestExecutionService,
        };
        use crate::infrastructure::providers::registry::NexoraProviderExecutors;
        use nexora_core::provider::CancellationToken;
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;
        use std::sync::Arc;

        fn capture_anthropic_ns_and_stream(
            db: &Database,
            model_id: &str,
            effort: Option<&str>,
        ) -> (serde_json::Value, serde_json::Value) {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
            let addr = listener.local_addr().expect("addr");
            let bodies = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
            let bodies_srv = Arc::clone(&bodies);
            let srv = std::thread::spawn(move || {
                for is_stream in [false, true] {
                    let (mut sock, _) = listener.accept().expect("accept");
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    loop {
                        let n = sock.read(&mut buf).expect("read");
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            let len = hdr
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            if raw.len() >= pos + 4 + len {
                                bodies_srv.lock().unwrap().push(
                                    serde_json::from_slice(&raw[pos + 4..pos + 4 + len])
                                        .expect("json"),
                                );
                                break;
                            }
                        }
                    }
                    if is_stream {
                        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"m\",\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":2}}\n\n";
                        let http = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                            sse.len()
                        );
                        sock.write_all(http.as_bytes()).expect("write sse");
                    } else {
                        let body = r#"{"model":"m","content":[{"type":"text","text":"ok"}]}"#;
                        let http = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        sock.write_all(http.as_bytes()).expect("write json");
                    }
                }
            });

            let creds = Arc::new(StubCredentialSource::new(Some("sk-ant-test")));
            let sources = ExecutionSources::with_test_sources(
                Arc::new(NexoraProviderExecutors::new().with_test_endpoint(
                    "anthropic",
                    format!("http://127.0.0.1:{}/v1/messages", addr.port()),
                )),
                creds,
            );
            let exec = RequestExecutionService::with_sources(db, sources)
                .resolve_executor_for("anthropic")
                .expect("resolve anthropic executor");
            let req = AiRequest {
                provider: "anthropic".to_string(),
                model: model_id.to_string(),
                messages: Arc::new(vec![AiMessage {
                    role: AiRole::User,
                    content: "hello".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                }]),
                tools: Arc::new(Vec::new()),
                model_config: effort
                    .map(|e| ModelConfig::new(model_id).with_effort(Some(e.to_string()))),
                request_timeout: Some(std::time::Duration::from_secs(5)),
            };
            exec.execute(&req, "sk-ant-test", &CancellationToken::new())
                .expect("nonstream");
            exec.execute_stream_events(&req, "sk-ant-test", &CancellationToken::new(), &|_| {})
                .expect("stream");
            srv.join().expect("server");
            let mut vec = bodies.lock().unwrap().clone();
            let st = vec.pop().expect("st");
            let ns = vec.pop().expect("ns");
            (ns, st)
        }

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();
        crate::application::providers::ProviderService::new(&db)
            .create("anthropic", "Anthropic")
            .ok();

        let raw = br#"{
            "data": [
                {
                    "id": "claude-effort-denied-mixed",
                    "supported_efforts": ["low", "max"],
                    "capabilities": {
                        "thinking": { "supported": true },
                        "effort": { "supported": false, "high": true }
                    }
                },
                {
                    "id": "claude-explicit-empty-no-denial",
                    "supported_efforts": [],
                    "capabilities": {
                        "thinking": { "supported": true }
                    }
                },
                {
                    "id": "claude-absent-list",
                    "capabilities": {
                        "thinking": { "supported": true }
                    }
                },
                {
                    "id": "claude-thinking-false",
                    "supported_efforts": ["high"],
                    "capabilities": {
                        "thinking": { "supported": false }
                    }
                }
            ]
        }"#;
        let parsed =
            crate::infrastructure::providers::metadata::parse_anthropic_models_metadata(raw)
                .expect("parse anthropic rows");
        cache_api_metadata("anthropic", &parsed);

        // 1. Independent effort denial survives a manual effort-only list override across
        //    resolution, requested-effort selection, and streaming/non-streaming execution.
        let denied = set_manual_override(
            &db,
            "anthropic",
            "claude-effort-denied-mixed",
            Some(ModelCapabilityOverride {
                supported_efforts: Some(vec!["high".to_string()]),
                ..Default::default()
            }),
        )
        .expect("set effort-only override");
        assert!(denied.supports_thinking);
        assert_eq!(denied.effort_support, EffortSupport::Denied);
        assert!(denied.supported_efforts.is_empty());
        assert_eq!(
            denied.reported_effort_evidence,
            vec!["low", "max", "high"],
            "provider evidence must remain intact behind manual list override"
        );
        assert_eq!(
            resolve_requested_effort(&db, "anthropic", "claude-effort-denied-mixed", "high"),
            None
        );
        let (ns_denied, st_denied) =
            capture_anthropic_ns_and_stream(&db, "claude-effort-denied-mixed", Some("high"));
        assert!(ns_denied.get("output_config").is_none());
        assert!(st_denied.get("output_config").is_none());

        // 2. Control A: ordinary explicit-empty `supported_efforts: []` WITHOUT independent
        //    effort denial allows a same-field manual list override.
        let empty_replaced = set_manual_override(
            &db,
            "anthropic",
            "claude-explicit-empty-no-denial",
            Some(ModelCapabilityOverride {
                supported_efforts: Some(vec!["high".to_string()]),
                ..Default::default()
            }),
        )
        .expect("replace ordinary empty list");
        assert_eq!(empty_replaced.supported_efforts, vec!["high"]);
        let (ns_empty_ok, st_empty_ok) =
            capture_anthropic_ns_and_stream(&db, "claude-explicit-empty-no-denial", Some("high"));
        assert_eq!(
            ns_empty_ok.get("output_config"),
            Some(&serde_json::json!({"effort": "high"}))
        );
        assert_eq!(
            ns_empty_ok.get("output_config"),
            st_empty_ok.get("output_config")
        );

        // 3. Control B: absent list with thinking=true never invents levels without override,
        //    and accepts a manual effort list.
        assert!(
            resolve_model_capabilities(&db, "anthropic", "claude-absent-list")
                .supported_efforts
                .is_empty()
        );
        set_manual_override(
            &db,
            "anthropic",
            "claude-absent-list",
            Some(ModelCapabilityOverride {
                supported_efforts: Some(vec!["max".to_string()]),
                ..Default::default()
            }),
        )
        .expect("set manual max");
        let (ns_abs, st_abs) =
            capture_anthropic_ns_and_stream(&db, "claude-absent-list", Some("max"));
        assert_eq!(
            ns_abs.get("output_config"),
            Some(&serde_json::json!({"effort": "max"}))
        );
        assert_eq!(ns_abs.get("output_config"), st_abs.get("output_config"));

        // 4. Control C: thinking=false rejects a bare manual effort list.
        let tf = set_manual_override(
            &db,
            "anthropic",
            "claude-thinking-false",
            Some(ModelCapabilityOverride {
                supported_efforts: Some(vec!["high".to_string()]),
                ..Default::default()
            }),
        )
        .expect("bare list over thinking=false");
        assert!(!tf.supports_thinking);
        assert!(tf.supported_efforts.is_empty());
        let (ns_tf, st_tf) =
            capture_anthropic_ns_and_stream(&db, "claude-thinking-false", Some("high"));
        assert!(ns_tf.get("output_config").is_none());
        assert!(st_tf.get("output_config").is_none());

        clear_api_metadata_cache();
    }

    #[test]
    fn provider_effort_evidence_survives_competing_sources_and_manual_overrides() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // 1. Anthropic competing top-level + nested + vendor value + denial.
        let ant_raw = br#"{
            "data": [{
                "id": "claude-evidence-retention",
                "supported_efforts": ["low", "max"],
                "capabilities": {
                    "thinking": { "supported": true },
                    "effort": { "supported": false, "high": true, "vendor_reasoning_plus": true }
                }
            }]
        }"#;
        let ant_parsed =
            crate::infrastructure::providers::metadata::parse_anthropic_models_metadata(ant_raw)
                .expect("parse anthropic");
        cache_api_metadata("anthropic", &ant_parsed);
        let ant_base = resolve_model_capabilities(&db, "anthropic", "claude-evidence-retention");
        assert!(ant_base.supported_efforts.is_empty());
        assert_eq!(
            ant_base.reported_effort_evidence,
            vec!["low", "max", "high", "vendor_reasoning_plus"]
        );

        // 2. OpenAI competing top-level + nested + vendor value with thinking=false,
        //    followed by manual empty / subset / high overrides: provider evidence NEVER
        //    disappears or gets overwritten, manual override is separately observable, and
        //    no effort is sent.
        let oai_raw = br#"{
            "data": [{
                "id": "gpt-evidence-retention",
                "supports_thinking": false,
                "supported_efforts": ["low", "vendor_turbo"],
                "capabilities": {
                    "reasoning_efforts": ["high", "vendor_extreme"]
                }
            }]
        }"#;
        let oai_parsed =
            crate::infrastructure::providers::metadata::parse_openai_models_metadata(oai_raw)
                .expect("parse openai");
        cache_api_metadata("openai", &oai_parsed);

        for manual_list in [
            Vec::<String>::new(),
            vec!["low".to_string()],
            vec!["high".to_string()],
        ] {
            let resolved = set_manual_override(
                &db,
                "openai",
                "gpt-evidence-retention",
                Some(ModelCapabilityOverride {
                    supported_efforts: Some(manual_list.clone()),
                    ..Default::default()
                }),
            )
            .expect("apply manual list");
            assert_eq!(
                resolved.reported_effort_evidence,
                vec!["low", "vendor_turbo", "high", "vendor_extreme"],
                "manual effort list {manual_list:?} must not overwrite provider effort evidence"
            );
            assert_eq!(resolved.manual_effort_override, Some(manual_list));
            assert!(resolved.supported_efforts.is_empty());
            assert_eq!(
                prepare_connection_policy(&db, "openai", None)
                    .for_model("gpt-evidence-retention")
                    .resolve_wire_effort(Some("high")),
                None
            );
        }

        clear_api_metadata_cache();
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn explicit_manual_thinking_enable_has_resolution_wire_parity() {
        use crate::application::execution::{
            AiMessage, AiRequest, AiRole, ExecutionSources, RequestExecutionService,
        };
        use crate::infrastructure::providers::registry::NexoraProviderExecutors;
        use nexora_core::provider::CancellationToken;
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;
        use std::sync::Arc;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();
        for (name, label) in [
            ("openai", "OpenAI"),
            ("anthropic", "Anthropic"),
            ("gemini", "Gemini"),
            ("chatgpt_subscription", "ChatGPT subscription"),
        ] {
            crate::application::providers::ProviderService::new(&db)
                .create(name, label)
                .ok();
        }

        // Seed API supports_thinking=false across OpenAI, Anthropic, Gemini, and Plan.
        cache_api_metadata(
            "openai",
            &[ApiModelMetadata {
                model_id: "gpt-api-nonthinking".to_string(),
                supports_thinking: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        cache_api_metadata(
            "anthropic",
            &[ApiModelMetadata {
                model_id: "claude-api-nonthinking".to_string(),
                supports_thinking: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        cache_api_metadata(
            "gemini",
            &[ApiModelMetadata {
                model_id: "gemini-api-nonthinking".to_string(),
                supports_thinking: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        cache_api_metadata(
            "chatgpt_subscription",
            &[ApiModelMetadata {
                model_id: "gpt-5".to_string(),
                supports_thinking: Some(false),
                ..ApiModelMetadata::default()
            }],
        );

        // Explicit manual `{ supports_thinking: true, supported_efforts: ["high"] }` over BOTH
        // API false AND BuiltInCatalog false (`openai/gpt-4o`).
        for (conn, model) in [
            ("openai", "gpt-api-nonthinking"),
            ("openai", "gpt-4o"),
            ("anthropic", "claude-api-nonthinking"),
            ("gemini", "gemini-api-nonthinking"),
            ("chatgpt_subscription", "gpt-5"),
        ] {
            let resolved = set_manual_override(
                &db,
                conn,
                model,
                Some(ModelCapabilityOverride {
                    supports_thinking: Some(true),
                    supported_efforts: Some(vec!["high".to_string()]),
                    ..Default::default()
                }),
            )
            .expect("explicit manual thinking enable");
            assert!(
                resolved.supports_thinking,
                "{conn}/{model} thinking must enable"
            );
            assert_eq!(resolved.supported_efforts, vec!["high"]);
            assert_eq!(
                resolve_requested_effort(&db, conn, model, "high").as_deref(),
                Some("high"),
                "{conn}/{model} requested effort must select high"
            );
        }

        // Verify real configured OpenAI adapter wire parity (both nonstream & stream) for
        // API-false (`gpt-api-nonthinking`) and Catalog-false (`gpt-4o`).
        for model in ["gpt-api-nonthinking", "gpt-4o"] {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().expect("addr");
            let bodies = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
            let bodies_srv = Arc::clone(&bodies);
            let srv = std::thread::spawn(move || {
                for is_stream in [false, true] {
                    let (mut sock, _) = listener.accept().expect("accept");
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    loop {
                        let n = sock.read(&mut buf).expect("read");
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            let len = hdr
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            if raw.len() >= pos + 4 + len {
                                bodies_srv.lock().unwrap().push(
                                    serde_json::from_slice(&raw[pos + 4..pos + 4 + len])
                                        .expect("json"),
                                );
                                break;
                            }
                        }
                    }
                    if is_stream {
                        let sse = "data: {\"model\":\"m\",\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n";
                        let http = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                            sse.len()
                        );
                        sock.write_all(http.as_bytes()).expect("write sse");
                    } else {
                        let body = r#"{"model":"m","choices":[{"message":{"role":"assistant","content":"ok"}}]}"#;
                        let http = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        sock.write_all(http.as_bytes()).expect("write json");
                    }
                }
            });
            let creds = Arc::new(StubCredentialSource::new(Some("sk-test")));
            let exec = RequestExecutionService::with_sources(
                &db,
                ExecutionSources::with_test_sources(
                    Arc::new(NexoraProviderExecutors::new().with_test_endpoint(
                        "openai",
                        format!("http://127.0.0.1:{}/v1/chat/completions", addr.port()),
                    )),
                    creds,
                ),
            )
            .resolve_executor_for("openai")
            .expect("resolve openai");
            let run_policy = prepare_run_execution_policy(
                Some(&db),
                None,
                "openai",
                model,
                EffortSelection::Explicit(Some("high")),
                None,
            );
            let req = AiRequest {
                provider: "openai".to_string(),
                model: model.to_string(),
                messages: Arc::new(vec![AiMessage {
                    role: AiRole::User,
                    content: "hi".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                }]),
                tools: Arc::new(Vec::new()),
                model_config: run_policy.build_model_config(model),
                request_timeout: Some(std::time::Duration::from_secs(5)),
            };
            exec.execute(&req, "sk-test", &CancellationToken::new())
                .expect("openai nonstream");
            exec.execute_stream_events(&req, "sk-test", &CancellationToken::new(), &|_| {})
                .expect("openai stream");
            srv.join().expect("join openai");
            let captured = bodies.lock().unwrap();
            assert_eq!(captured[0]["reasoning_effort"], "high");
            assert_eq!(captured[1]["reasoning_effort"], "high");
        }

        // Verify Plan, Anthropic, and Gemini configured executors also serialize `high`
        // (and do NOT reject with InvalidRequest on Plan).
        let listener_plan = TcpListener::bind("127.0.0.1:0").expect("bind plan");
        let addr_plan = listener_plan.local_addr().expect("addr plan");
        let plan_body = Arc::new(Mutex::new(None::<serde_json::Value>));
        let plan_body_srv = Arc::clone(&plan_body);
        let srv_plan = std::thread::spawn(move || {
            let (mut sock, _) = listener_plan.accept().expect("accept plan");
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = sock.read(&mut buf).expect("read");
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let hdr = String::from_utf8_lossy(&raw[..pos]);
                    let len = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    if raw.len() >= pos + 4 + len {
                        *plan_body_srv.lock().unwrap() =
                            serde_json::from_slice(&raw[pos + 4..pos + 4 + len]).ok();
                        break;
                    }
                }
            }
            let sse = "data: {\"type\":\"response.completed\",\"response\":{\"model\":\"gpt-5\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}]}}\n\n";
            let http = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                sse.len()
            );
            sock.write_all(http.as_bytes()).expect("write plan sse");
        });
        let exec_plan = RequestExecutionService::with_sources(
            &db,
            ExecutionSources::with_test_sources(
                Arc::new(NexoraProviderExecutors::new().with_test_plan_transport(
                    format!("http://127.0.0.1:{}/v1/responses", addr_plan.port()),
                    "plan-bearer",
                )),
                Arc::new(StubCredentialSource::new(Some("sk-test"))),
            ),
        )
        .resolve_executor_for("chatgpt_subscription")
        .expect("resolve plan");
        let plan_req = AiRequest {
            provider: "chatgpt_subscription".to_string(),
            model: "gpt-5".to_string(),
            messages: Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "hi".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: Arc::new(Vec::new()),
            model_config: Some(ModelConfig::new("gpt-5").with_effort(Some("high".into()))),
            request_timeout: Some(std::time::Duration::from_secs(5)),
        };
        exec_plan
            .execute(&plan_req, "sk-test", &CancellationToken::new())
            .expect("plan execute with manual thinking enable");
        srv_plan.join().expect("join plan");
        assert_eq!(
            plan_body.lock().unwrap().as_ref().expect("plan json")["reasoning"]["effort"],
            "high"
        );

        assert_eq!(
            prepare_connection_policy(&db, "anthropic", None)
                .for_model("claude-api-nonthinking")
                .resolve_wire_effort(Some("high")),
            Some(ReasoningEffort::High)
        );
        assert_eq!(
            prepare_connection_policy(&db, "gemini", None)
                .for_model("gemini-api-nonthinking")
                .resolve_wire_effort(Some("high")),
            Some(ReasoningEffort::High)
        );

        // Control: explicit manual `supports_thinking: false` suppresses effort even with a list.
        let suppressed = set_manual_override(
            &db,
            "openai",
            "gpt-4o",
            Some(ModelCapabilityOverride {
                supports_thinking: Some(false),
                supported_efforts: Some(vec!["high".to_string()]),
                ..Default::default()
            }),
        )
        .expect("manual false suppresses");
        assert!(!suppressed.supports_thinking);
        assert!(suppressed.supported_efforts.is_empty());
        assert_eq!(
            prepare_connection_policy(&db, "openai", None)
                .for_model("gpt-4o")
                .resolve_wire_effort(Some("high")),
            None
        );

        clear_api_metadata_cache();
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn pr03_r5_project_scoped_capability_overrides_stay_identical_between_run_and_connection_policies(
    ) {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        let scratch_base = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("nexora-test-tmp");
        std::fs::create_dir_all(&scratch_base).expect("mkdir scratch");
        let ws1 = scratch_base.join(format!("pr03-r5-fix1-ws1-{}", std::process::id()));
        let ws2 = scratch_base.join(format!("pr03-r5-fix1-ws2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ws1);
        let _ = std::fs::remove_dir_all(&ws2);
        std::fs::create_dir_all(&ws1).expect("create ws1");
        std::fs::create_dir_all(&ws2).expect("create ws2");
        let canon_ws1 =
            crate::application::workspace::validate_workspace_root(&ws1.to_string_lossy())
                .expect("validate ws1");
        let canon_ws2 =
            crate::application::workspace::validate_workspace_root(&ws2.to_string_lossy())
                .expect("validate ws2");

        // Seed `ws2/.nexora/config.json` via real scoped writers with conflicting
        // capability overrides + project `selected_effort = "high"`, then switch
        // active `workspace.root` in `db` to `ws1` so `ws2` simulates an alternate
        // conversation-bound workspace folder.
        crate::application::settings::SettingsService::new(&db)
            .write(
                nexora_core::config::WORKSPACE_ROOT_KEY,
                Some(&canon_ws2.to_string_lossy()),
            )
            .expect("persist ws2 temporarily");
        set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Project,
            "openai",
            "gpt-5.2",
            Some(ModelCapabilityOverride {
                context_window: Some(64_000),
                max_output_tokens: Some(2_048),
                supported_efforts: Some(Vec::new()),
                supports_thinking: Some(false),
                supports_attachments: Some(true),
                supports_tools: Some(true),
            }),
        )
        .expect("seed conflicting ws2 project override");
        save_scoped_setting(
            &db,
            Some(&canon_ws2),
            crate::application::settings::SettingScope::Project,
            SELECTED_EFFORT_KEY,
            Some("high"),
            None,
        )
        .expect("seed ws2 project selected_effort");

        crate::application::settings::SettingsService::new(&db)
            .write(
                nexora_core::config::WORKSPACE_ROOT_KEY,
                Some(&canon_ws1.to_string_lossy()),
            )
            .expect("persist workspace root");

        // Personal override on catalog model `gpt-5.2`.
        set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Personal,
            "openai",
            "gpt-5.2",
            Some(ModelCapabilityOverride {
                context_window: Some(64_000),
                max_output_tokens: Some(4_096),
                supported_efforts: Some(vec!["low".to_string()]),
                supports_thinking: Some(false),
                supports_attachments: Some(true),
                supports_tools: Some(true),
            }),
        )
        .expect("set personal override");

        // Project-scoped override in `ws1/.nexora/config.json` overrides tools,
        // thinking/efforts, and max_output_tokens on `gpt-5.2`, AND introduces a
        // project-only custom model slug.
        set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Project,
            "openai",
            "gpt-5.2",
            Some(ModelCapabilityOverride {
                context_window: Some(32_000),
                max_output_tokens: Some(512),
                supported_efforts: Some(vec!["high".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: Some(true),
                supports_tools: Some(false),
            }),
        )
        .expect("set project override on gpt-5.2");
        set_scoped_manual_override(
            &db,
            crate::application::settings::SettingScope::Project,
            "openai",
            "project-only-custom-slug",
            Some(ModelCapabilityOverride {
                context_window: Some(16_384),
                max_output_tokens: Some(768),
                supported_efforts: Some(vec!["medium".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: Some(false),
                supports_tools: Some(true),
            }),
        )
        .expect("set project-only custom model override");

        let conn_policy = prepare_connection_policy(&db, "openai", None);

        // 1. Active workspace `ws1`: both run policy and connection policy resolve
        //    identical project-over-personal tools, efforts, and max_output_tokens.
        let run_gpt52 = prepare_run_execution_policy(
            Some(&db),
            Some(&canon_ws1),
            "openai",
            "gpt-5.2",
            EffortSelection::RunOrWorkspace(None),
            None,
        );
        let wire_gpt52 = conn_policy.for_model("gpt-5.2");
        assert_eq!(&run_gpt52.model_policy, wire_gpt52);
        assert!(!wire_gpt52.supports_tools);
        assert_eq!(wire_gpt52.max_output_tokens, Some(512));
        assert_eq!(wire_gpt52.sendable_efforts, vec![ReasoningEffort::High]);

        // 2. Project-only custom slug is present in `conn_policy.models` (not
        //    degraded to `unlisted_default`) and matches `prepare_run_execution_policy`.
        let run_custom = prepare_run_execution_policy(
            Some(&db),
            Some(&canon_ws1),
            "openai",
            "project-only-custom-slug",
            EffortSelection::Explicit(Some("medium")),
            None,
        );
        let wire_custom = conn_policy.for_model("project-only-custom-slug");
        assert_eq!(&run_custom.model_policy, wire_custom);
        assert!(wire_custom.supports_tools);
        assert_eq!(wire_custom.max_output_tokens, Some(768));
        assert_eq!(wire_custom.sendable_efforts, vec![ReasoningEffort::Medium]);
        assert_eq!(run_custom.selected_effort.as_deref(), Some("medium"));

        // 3. Passing `Some(&canon_ws2)` keeps `model_policy` 100% aligned with
        //    `prepare_connection_policy` (no runner vs serializer split), while
        //    still honoring `ws2`'s `SELECTED_EFFORT_KEY` ("high") against the
        //    single authoritative `model_policy`.
        let run_ws2 = prepare_run_execution_policy(
            Some(&db),
            Some(&canon_ws2),
            "openai",
            "gpt-5.2",
            EffortSelection::RunOrWorkspace(None),
            None,
        );
        assert_eq!(&run_ws2.model_policy, wire_gpt52);
        assert_eq!(run_ws2.selected_effort.as_deref(), Some("high"));

        let _ = std::fs::remove_dir_all(&ws1);
        let _ = std::fs::remove_dir_all(&ws2);
        clear_api_metadata_cache();
    }
}
