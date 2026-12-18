//! `(connection_id, model_id)` Capability Catalog & Provenance (`M06` / P10, P11).
//!
//! Enforces strict precedence:
//! `User Manual Override (app_settings)` > `Provider API Metadata (zero-token /models)`
//! > `Built-in Verified Catalog` > `Unknown`.

pub(crate) mod discovery;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use nexora_core::config::MODEL_CAPABILITY_OVERRIDES_KEY;
use nexora_core::provider::{ExecutorError, ReasoningEffort};
use serde::{Deserialize, Serialize};

use crate::infrastructure::database::Database;
use crate::infrastructure::providers::catalog::gemini::GEMINI_LITE_MODELS;
use crate::infrastructure::providers::metadata::{
    fetch_connection_metadata, probe_connection_metadata, ApiModelMetadata, MetadataProbeError,
};
use crate::infrastructure::providers::supported_providers;

use super::compat::CompatEndpointService;
use super::context_stats::context_limit_for;
use super::execution::RequestExecutionService;
use super::project_dir;
use super::settings::{
    configured_workspace_root, resolve_effective_setting, save_scoped_setting, ScopedSaveError,
    SettingScope, SettingsService,
};

/// Origin of an effective field or (for legacy consumers) the highest-priority row layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CapabilityProvenance {
    ManualOverride,
    ApiMetadata,
    BuiltInCatalog,
    FallbackHint,
    Unknown,
}

/// Effective source for each field, independent of the legacy row label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct CapabilityFieldSources {
    pub context_window: CapabilityProvenance,
    pub max_output_tokens: CapabilityProvenance,
    pub supported_efforts: CapabilityProvenance,
    pub supports_thinking: CapabilityProvenance,
    pub supports_attachments: CapabilityProvenance,
    pub supports_tools: CapabilityProvenance,
}

impl CapabilityFieldSources {
    fn uniform(source: CapabilityProvenance) -> Self {
        Self {
            context_window: source,
            max_output_tokens: source,
            supported_efforts: source,
            supports_thinking: source,
            supports_attachments: source,
            supports_tools: source,
        }
    }
}

/// Resolved capability matrix for a single `(connection_id, model_id)` pair.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ConnectionModelCapabilities {
    pub connection_id: String,
    pub model_id: String,
    pub context_window: Option<u32>,
    pub max_output_tokens: Option<u32>,
    pub supported_efforts: Vec<String>,
    pub supports_thinking: bool,
    pub supports_attachments: bool,
    pub supports_tools: bool,
    pub provenance: CapabilityProvenance,
    pub field_sources: CapabilityFieldSources,
    pub has_manual_override: bool,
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
    Forbidden,
    RateLimited,
    ListingUnavailable,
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

fn normalize_efforts(efforts: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in efforts {
        if let Some(parsed) = ReasoningEffort::parse(raw) {
            let s = parsed.as_str().to_string();
            if !out.contains(&s) {
                out.push(s);
            }
        }
    }
    out
}

// Runtime claims are evidence, not saved user input: do not trim, alias or
// case-fold advertised IDs into a different wire token. Legacy manual settings
// continue to use their existing normalization. Anthropic's legacy xhigh codec
// writes "max"; it cannot implement an advertised literal "xhigh".
fn encodable_api_efforts(connection_id: &str, efforts: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in efforts {
        if ReasoningEffort::parse(raw).is_some_and(|effort| effort.as_str() == raw)
            && !(matches!(connection_id, "anthropic" | "gemini") && raw == "xhigh")
            && !out.contains(raw)
        {
            out.push(raw.clone());
        }
    }
    out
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

/// Read the cached zero-token API `supports_tools` verdict for
/// `(connection_id, model_id)`, if known.
#[must_use]
pub(crate) fn cached_api_supports_tools(connection_id: &str, model_id: &str) -> Option<bool> {
    let guard = metadata_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard
        .get(&(connection_id.to_string(), model_id.to_string()))
        .and_then(|meta| meta.supports_tools)
}

/// Extract explicit manual `supports_tools` overrides for `connection_id`
/// (`model_id -> bool`) from effective settings (`Project > Personal`).
#[must_use]
pub(crate) fn manual_tools_overrides_for_connection(
    db: &Database,
    connection_id: &str,
) -> BTreeMap<String, bool> {
    let prefix = format!("{connection_id}::");
    read_effective_overrides(db)
        .into_iter()
        .filter_map(|(key, ov)| {
            let model = key.strip_prefix(&prefix)?;
            let supports_tools = ov.supports_tools?;
            (!model.is_empty()).then_some((model.to_string(), supports_tools))
        })
        .collect()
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
                ov.supported_efforts = Some(normalize_efforts(&efforts));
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
                ov.supported_efforts = Some(normalize_efforts(&efforts));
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

fn from_baseline_spec(
    connection_id: &str,
    model_id: &str,
    spec: &crate::infrastructure::providers::catalog::BaselineModelSpec,
) -> ConnectionModelCapabilities {
    ConnectionModelCapabilities {
        connection_id: connection_id.to_string(),
        model_id: model_id.to_string(),
        context_window: Some(spec.context_window),
        max_output_tokens: Some(spec.max_output_tokens),
        supported_efforts: spec
            .supported_efforts
            .iter()
            .copied()
            .map(ToString::to_string)
            .collect(),
        supports_thinking: spec.supports_thinking,
        supports_attachments: spec.supports_attachments,
        supports_tools: spec.supports_tools,
        field_sources: CapabilityFieldSources::uniform(CapabilityProvenance::BuiltInCatalog),
        provenance: CapabilityProvenance::BuiltInCatalog,
        has_manual_override: false,
    }
}

fn built_in_catalog_entry(
    connection_id: &str,
    model_id: &str,
) -> Option<ConnectionModelCapabilities> {
    if let Some(spec) = crate::infrastructure::providers::catalog::openai::find_builtin_model_spec(
        connection_id,
        model_id,
    ) {
        return Some(from_baseline_spec(connection_id, model_id, spec));
    }

    let is_listed = supported_providers()
        .iter()
        .any(|p| p.name == connection_id && p.models.iter().any(|m| m == model_id));
    if !is_listed {
        return None;
    }

    let limit_u64 = context_limit_for(Some(connection_id), Some(model_id));
    let context_window = u32::try_from(limit_u64).ok();

    let (supported_efforts, supports_thinking, supports_attachments, supports_tools) =
        match connection_id {
            "openai" => (
                vec![
                    "low".to_string(),
                    "medium".to_string(),
                    "high".to_string(),
                    "xhigh".to_string(),
                ],
                true,
                true,
                true,
            ),
            "anthropic" => {
                let efforts = if model_id.contains("haiku") {
                    vec!["low".to_string(), "medium".to_string(), "high".to_string()]
                } else {
                    vec![
                        "low".to_string(),
                        "medium".to_string(),
                        "high".to_string(),
                        "xhigh".to_string(),
                    ]
                };
                (efforts, true, true, true)
            }
            "gemini" => {
                let is_lite = GEMINI_LITE_MODELS.contains(&model_id);
                if is_lite {
                    (Vec::new(), false, true, true)
                } else {
                    (
                        vec!["low".to_string(), "medium".to_string(), "high".to_string()],
                        true,
                        true,
                        true,
                    )
                }
            }
            _ => {
                let thinking_capable = model_id.contains("r1")
                    || model_id.contains("claude")
                    || model_id.contains("gpt-5")
                    || model_id.contains("qwen3")
                    || model_id.contains("gemini")
                    || model_id.contains("reasoning");
                let efforts = if thinking_capable {
                    vec!["low".to_string(), "medium".to_string(), "high".to_string()]
                } else {
                    Vec::new()
                };
                (efforts, thinking_capable, true, true)
            }
        };

    Some(ConnectionModelCapabilities {
        connection_id: connection_id.to_string(),
        model_id: model_id.to_string(),
        context_window,
        max_output_tokens: None,
        supported_efforts,
        supports_thinking,
        supports_attachments,
        supports_tools,
        field_sources: CapabilityFieldSources {
            context_window: if context_window.is_some() {
                CapabilityProvenance::FallbackHint
            } else {
                CapabilityProvenance::Unknown
            },
            max_output_tokens: CapabilityProvenance::Unknown,
            ..CapabilityFieldSources::uniform(CapabilityProvenance::FallbackHint)
        },
        provenance: CapabilityProvenance::BuiltInCatalog,
        has_manual_override: false,
    })
}

/// Prefix/pattern family rules applied strictly as a lower-precedence fallback
/// behind `ManualOverride` and concrete `ApiMetadata` fields. Never overrides
/// explicit `ApiMetadata` `false` or `ManualOverride`.
fn family_rules_entry(connection_id: &str, model_id: &str) -> Option<ConnectionModelCapabilities> {
    let normalized = model_id.trim().to_ascii_lowercase();
    let bare = normalized
        .rsplit_once('/')
        .map_or(normalized.as_str(), |(_, tail)| tail);
    let bare = bare.split(':').next().unwrap_or(bare);

    let spec = match_family_rule(bare)?;
    Some(ConnectionModelCapabilities {
        connection_id: connection_id.to_string(),
        model_id: model_id.to_string(),
        context_window: Some(spec.context_window),
        max_output_tokens: Some(spec.max_output_tokens),
        supported_efforts: spec
            .supported_efforts
            .iter()
            .copied()
            .map(ToString::to_string)
            .collect(),
        supports_thinking: spec.supports_thinking,
        supports_attachments: spec.supports_attachments,
        supports_tools: spec.supports_tools,
        field_sources: CapabilityFieldSources::uniform(CapabilityProvenance::FallbackHint),
        provenance: CapabilityProvenance::BuiltInCatalog,
        has_manual_override: false,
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

fn match_family_rule(bare: &str) -> Option<FamilyRuleSpec> {
    FAMILY_RULES
        .iter()
        .find(|(prefix, _)| bare.starts_with(prefix))
        .map(|(_, spec)| *spec)
}

fn unknown_capabilities(connection_id: &str, model_id: &str) -> ConnectionModelCapabilities {
    ConnectionModelCapabilities {
        connection_id: connection_id.to_string(),
        model_id: model_id.to_string(),
        context_window: None,
        max_output_tokens: None,
        supported_efforts: Vec::new(),
        supports_thinking: false,
        supports_attachments: false,
        supports_tools: false,
        field_sources: CapabilityFieldSources::uniform(CapabilityProvenance::Unknown),
        provenance: CapabilityProvenance::Unknown,
        has_manual_override: false,
    }
}

/// A user preference may narrow an authoritative ceiling, never raise it.
/// Only exact curated hard limits count; family hints do not.
fn constrain_manual_limit(
    limit: &mut Option<u32>,
    source: &mut CapabilityProvenance,
    requested: u32,
    exact_published_bound: bool,
) {
    if (*source == CapabilityProvenance::ApiMetadata
        || (exact_published_bound && *source == CapabilityProvenance::BuiltInCatalog))
        && limit.is_some_and(|advertised| requested >= advertised)
    {
        return;
    }
    *limit = Some(requested);
    *source = CapabilityProvenance::ManualOverride;
}

fn resolve_capabilities_with_overrides(
    connection_id: &str,
    model_id: &str,
    overrides: &BTreeMap<String, ModelCapabilityOverride>,
) -> ConnectionModelCapabilities {
    let exact_limits = crate::infrastructure::providers::catalog::gemini::verified_separate_limits(
        connection_id,
        model_id,
    );
    // 1. Built-in verified catalog, then prefix FamilyRules (cloud/compat only),
    //    then honest Unknown. Dedicated local runtimes must never inherit cloud
    //    family-rule defaults because served `num_ctx` and tool support depend
    //    strictly on runtime metadata or explicit manual overrides.
    let is_local =
        crate::infrastructure::providers::catalog::local::is_local_provider(connection_id);
    let mut resolved = built_in_catalog_entry(connection_id, model_id)
        .or_else(|| {
            (!is_local)
                .then(|| family_rules_entry(connection_id, model_id))
                .flatten()
        })
        .unwrap_or_else(|| unknown_capabilities(connection_id, model_id));

    // 2. Zero-token Provider API Metadata merges per-field: `Some(v)` overrides
    //    lower layers (including explicit `false`), while `None` falls through to
    //    `BuiltInCatalog` / `FamilyRules`. Thin `{ id }` responses with all fields
    //    `None` do not clobber lower-layer values or provenance.
    let api_meta = {
        let guard = metadata_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard
            .get(&(connection_id.to_string(), model_id.to_string()))
            .cloned()
    };
    if let Some(meta) = api_meta {
        // Exact published limits are safe cold-start ceilings; a currently
        // served account may report a smaller ceiling, including zero.
        if let Some(cw) = meta
            .context_window
            .filter(|cw| exact_limits.is_none_or(|spec| *cw <= spec.context_window))
        {
            resolved.context_window = Some(cw);
            resolved.field_sources.context_window = CapabilityProvenance::ApiMetadata;
        }
        if let Some(mot) = meta
            .max_output_tokens
            .filter(|mot| exact_limits.is_none_or(|spec| *mot <= spec.max_output_tokens))
        {
            resolved.max_output_tokens = Some(mot);
            resolved.field_sources.max_output_tokens = CapabilityProvenance::ApiMetadata;
        }
        if let Some(efforts) = &meta.supported_efforts {
            resolved.supported_efforts = encodable_api_efforts(connection_id, efforts);
            resolved.field_sources.supported_efforts = CapabilityProvenance::ApiMetadata;
        } else if meta.supports_thinking == Some(false) {
            resolved.supported_efforts.clear();
            resolved.field_sources.supported_efforts = CapabilityProvenance::ApiMetadata;
        }
        if let Some(thinking) = meta.supports_thinking {
            resolved.supports_thinking = thinking;
            resolved.field_sources.supports_thinking = CapabilityProvenance::ApiMetadata;
        }
        if let Some(attachments) = meta.supports_attachments {
            resolved.supports_attachments = attachments;
            resolved.field_sources.supports_attachments = CapabilityProvenance::ApiMetadata;
        }
        if let Some(tools) = meta.supports_tools {
            resolved.supports_tools = tools;
            resolved.field_sources.supports_tools = CapabilityProvenance::ApiMetadata;
        }
        if meta.has_any_field() {
            resolved.provenance = CapabilityProvenance::ApiMetadata;
        }
    }

    // 3. User preferences win subject to the exact route's API ceilings.
    if let Some(ov) = overrides.get(&override_map_key(connection_id, model_id)) {
        if !ov.is_empty() {
            if let Some(cw) = ov.context_window {
                constrain_manual_limit(
                    &mut resolved.context_window,
                    &mut resolved.field_sources.context_window,
                    cw,
                    exact_limits.is_some(),
                );
            }
            if let Some(mot) = ov.max_output_tokens {
                constrain_manual_limit(
                    &mut resolved.max_output_tokens,
                    &mut resolved.field_sources.max_output_tokens,
                    mot,
                    exact_limits.is_some(),
                );
            }
            if let Some(efforts) = &ov.supported_efforts {
                resolved.supported_efforts = normalize_efforts(efforts);
                resolved.field_sources.supported_efforts = CapabilityProvenance::ManualOverride;
            }
            if let Some(thinking) = ov.supports_thinking {
                resolved.supports_thinking = thinking;
                resolved.field_sources.supports_thinking = CapabilityProvenance::ManualOverride;
            }
            if let Some(attachments) = ov.supports_attachments {
                resolved.supports_attachments = attachments;
                resolved.field_sources.supports_attachments = CapabilityProvenance::ManualOverride;
            }
            if let Some(tools) = ov.supports_tools {
                resolved.supports_tools = tools;
                resolved.field_sources.supports_tools = CapabilityProvenance::ManualOverride;
            }
            resolved.provenance = CapabilityProvenance::ManualOverride;
            resolved.has_manual_override = true;
        }
    }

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

/// Resolve a model for the workspace that owns the current request, not
/// whatever global workspace might have been selected concurrently.
pub(crate) fn resolve_model_capabilities_for_workspace(
    db: &Database,
    workspace_root: &std::path::Path,
    connection_id: &str,
    model_id: &str,
) -> ConnectionModelCapabilities {
    let overrides = resolve_effective_setting(
        db,
        Some(workspace_root),
        MODEL_CAPABILITY_OVERRIDES_KEY,
        None,
    )
    .and_then(|raw| serde_json::from_str::<BTreeMap<String, ModelCapabilityOverride>>(&raw).ok())
    .unwrap_or_default();
    resolve_capabilities_with_overrides(connection_id, model_id, &overrides)
}

/// Use the conversation's own project whenever it is bound to one.
pub(crate) fn resolve_model_capabilities_for_conversation(
    db: &Database,
    workspace_root: Option<&str>,
    connection_id: &str,
    model_id: &str,
) -> ConnectionModelCapabilities {
    workspace_root.map_or_else(
        || resolve_model_capabilities(db, connection_id, model_id),
        |workspace| {
            resolve_model_capabilities_for_workspace(
                db,
                std::path::Path::new(workspace),
                connection_id,
                model_id,
            )
        },
    )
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
    if discovery::fixed(connection_id) {
        let rows = read_fixed_catalog(execution, connection_id).map_err(|error| match error {
            MetadataProbeError::AuthFailed | MetadataProbeError::HttpStatus(403) => {
                ExecutorError::Authentication
            }
            MetadataProbeError::RateLimited(retry_after_secs) => {
                ExecutorError::RateLimited { retry_after_secs }
            }
            MetadataProbeError::Superseded => ExecutorError::Cancelled,
            MetadataProbeError::UnexpectedResponse => ExecutorError::UnexpectedResponse,
            MetadataProbeError::InvalidConfig => ExecutorError::InvalidRequest,
            _ => ExecutorError::Network,
        })?;
        let overrides = read_effective_overrides(db);
        return Ok(rows
            .iter()
            .map(|row| {
                resolve_capabilities_with_overrides(connection_id, &row.model_id, &overrides)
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

fn read_fixed_catalog(
    execution: &RequestExecutionService<'_>,
    id: &str,
) -> Result<Vec<ApiModelMetadata>, MetadataProbeError> {
    discovery::run(id, |token| {
        let credential = execution.resolve_credential(id).map_err(|err| match err {
            super::execution::RequestError::MissingCredentials { .. } => {
                MetadataProbeError::AuthFailed
            }
            _ => MetadataProbeError::InvalidConfig,
        })?;
        probe_connection_metadata(token, id, Some(&credential), None, &[])
    })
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
            "Authentication failed (HTTP 401 or missing API key). Verify your credential in Settings.",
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
        MetadataProbeError::Superseded => (ConnectionTestCategory::HttpError, "A connection change or another discovery is in progress."),
        MetadataProbeError::HttpStatus(403) => (ConnectionTestCategory::Forbidden, "Provider denied access to this model list (HTTP 403). Check the account scope."),
        MetadataProbeError::HttpStatus(429) | MetadataProbeError::RateLimited(_) => (
            ConnectionTestCategory::RateLimited,
            "Provider returned HTTP 429 (rate limited). Wait briefly and retry.",
        ),
        MetadataProbeError::HttpStatus(404) => (
            ConnectionTestCategory::ListingUnavailable,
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
    let target =
        compat_metadata_target(db, connection_id).map_err(|_| MetadataProbeError::InvalidConfig)?;
    // A draft destination is never authority to forward the saved headers or key.
    if let Some(requested) = compat_url_override
        .map(str::trim)
        .filter(|url| !url.is_empty())
    {
        if target.compat_url.as_deref() != Some(requested) {
            return Err(MetadataProbeError::InvalidConfig);
        }
    }
    Ok(target)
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

    if discovery::fixed(connection_id) {
        return catalog_test_result(started, read_fixed_catalog(execution, connection_id));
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

    let result = probe_connection_metadata(
        &nexora_core::provider::CancellationToken::new(),
        connection_id,
        credential.as_deref(),
        target.compat_url.as_deref(),
        &target.compat_headers,
    );
    let result = result.map(|page| page.rows);
    if let Ok(rows) = &result {
        cache_api_metadata(connection_id, rows);
    }
    catalog_test_result(started, result)
}

fn catalog_test_result(
    started: Instant,
    result: Result<Vec<ApiModelMetadata>, MetadataProbeError>,
) -> ConnectionTestResult {
    match result {
        Ok(discovered) => {
            let count = discovered.len();
            ConnectionTestResult {
                ok: true,
                latency_ms: elapsed_ms(started),
                discovered_count: count,
                category: ConnectionTestCategory::Ok,
                hint: format!(
                    "Model list reachable ({count} entries). Model access was not tested."
                ),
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
mod tests {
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
    fn explicit_gemini_ceiling_resolution_stays_scoped_to_connection() {
        use crate::application::routing::{resolve_route, RouteEntry};

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let db = in_memory_db();
        for model in ["gemini-3.5-flash-lite", "gemini-3.8-flash"] {
            let native = resolve_model_capabilities(&db, "gemini", model);
            assert_eq!(
                (native.context_window, native.max_output_tokens),
                (Some(1_048_576), Some(65_536)),
                "{model} on native Gemini",
            );
            assert_eq!(native.provenance, CapabilityProvenance::BuiltInCatalog);

            let local = resolve_model_capabilities(&db, "lmstudio", model);
            assert_eq!(
                (local.context_window, local.max_output_tokens),
                (None, None)
            );
            assert_eq!(local.provenance, CapabilityProvenance::Unknown);
            let local = set_manual_override(
                &db,
                "lmstudio",
                model,
                Some(ModelCapabilityOverride {
                    context_window: Some(8_192),
                    max_output_tokens: Some(1_024),
                    ..ModelCapabilityOverride::default()
                }),
            )
            .expect("set same-slug local override");
            assert_eq!(
                (local.context_window, local.max_output_tokens),
                (Some(8_192), Some(1_024)),
            );
            assert_eq!(local.provenance, CapabilityProvenance::ManualOverride);
            assert_eq!(resolve_model_capabilities(&db, "gemini", model), native);

            // Descriptive model capabilities are not admission to an agent
            // route. These exact-ID specifications are not selectable offers.
            let entries = [RouteEntry {
                provider: String::from("gemini"),
                model: model.to_string(),
            }];
            assert_eq!(resolve_route(&entries, false), Some(&entries[0]));
            assert_eq!(resolve_route(&entries, true), None);
        }
    }

    #[test]
    fn parsed_attachment_denial_overrides_baseline_only_when_explicit() {
        use crate::infrastructure::providers::metadata::parse_openai_models_metadata;
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let db = in_memory_db();
        for (bytes, supported, source) in [
            (
                br#"{"data":[{"id":"gpt-4o","capabilities":{"input":{"image":false}}}]}"#
                    .as_slice(),
                true,
                CapabilityProvenance::BuiltInCatalog,
            ),
            (
                br#"{"data":[{"id":"gpt-4o","capabilities":{"attachments":false}}]}"#.as_slice(),
                false,
                CapabilityProvenance::ApiMetadata,
            ),
        ] {
            let metadata = parse_openai_models_metadata(bytes).expect("parse fixture metadata");
            cache_api_metadata("openai", &metadata);
            let caps = resolve_model_capabilities(&db, "openai", "gpt-4o");
            assert_eq!(caps.supports_attachments, supported);
            assert_eq!(caps.field_sources.supports_attachments, source);
        }
        cache_api_metadata("openai", &[]);
    }

    #[test]
    fn native_api_evidence_does_not_enable_unencodable_aliases() {
        let raw = ["max", "xhigh", "HIGH", "high", "high", " future "].map(str::to_string);
        assert_eq!(encodable_api_efforts("anthropic", &raw), ["high"]);
        assert_eq!(encodable_api_efforts("gemini", &raw), ["high"]);
        assert_eq!(encodable_api_efforts("xai", &raw), ["xhigh", "high"]);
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
                max_output_tokens: Some(64_000),
                supported_efforts: Some(vec!["low".to_string(), "high".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: Some(true),
                supports_tools: Some(true),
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
                supports_thinking: Some(false),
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
        assert!(!manual.supports_thinking);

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

    const EXPECTED_PRESET_BASELINES: &[(&str, &str, u32, u32, bool, bool, bool)] = &[
        (
            "deepseek",
            "deepseek-flash",
            128_000,
            8_192,
            true,
            false,
            true,
        ),
        (
            "deepseek",
            "deepseek-v4-pro",
            128_000,
            64_000,
            true,
            false,
            true,
        ),
        ("qwen", "qwen-max", 128_000, 8_192, false, false, true),
        ("qwen", "qwq-plus", 131_072, 16_384, true, false, true),
        ("qwen", "qwen-vl-max", 128_000, 8_192, false, true, true),
        ("zai", "glm-4.5", 128_000, 96_000, true, false, true),
        (
            "minimax",
            "MiniMax-M1",
            1_000_000,
            40_000,
            true,
            false,
            true,
        ),
        (
            "moonshot",
            "kimi-thinking-preview",
            128_000,
            16_384,
            true,
            false,
            true,
        ),
        (
            "moonshot",
            "moonshot-v1-128k-vision-preview",
            128_000,
            8_192,
            false,
            true,
            true,
        ),
        (
            "groq",
            "llama-3.3-70b-versatile",
            131_072,
            32_768,
            false,
            false,
            true,
        ),
        (
            "groq",
            "openai/gpt-oss-120b",
            131_072,
            65_536,
            true,
            false,
            true,
        ),
        ("xai", "grok-3-mini", 131_072, 32_768, true, false, true),
        ("xai", "grok-4.7", 256_000, 65_536, true, true, true),
        (
            "mistral",
            "codestral-latest",
            256_000,
            32_768,
            false,
            false,
            true,
        ),
        (
            "mistral",
            "magistral-medium-latest",
            128_000,
            40_960,
            true,
            false,
            true,
        ),
        (
            "mistral",
            "pixtral-large-latest",
            131_072,
            16_384,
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

        for &(conn, model, window, max_out, thinking, attachments, tools) in
            EXPECTED_PRESET_BASELINES
        {
            let resolved = resolve_model_capabilities(&db, conn, model);
            assert_eq!(resolved.provenance, CapabilityProvenance::BuiltInCatalog);
            assert_eq!(resolved.context_window, Some(window), "{conn}/{model}");
            assert_eq!(resolved.max_output_tokens, Some(max_out), "{conn}/{model}");
            assert_eq!(resolved.supports_thinking, thinking, "{conn}/{model}");
            assert_eq!(resolved.supports_attachments, attachments, "{conn}/{model}");
            assert_eq!(resolved.supports_tools, tools, "{conn}/{model}");
            let expected_efforts: &[&str] = match (conn, model) {
                ("qwen", "qwq-plus")
                | ("zai", "glm-4.5")
                | ("minimax", "MiniMax-M1")
                | ("moonshot", "kimi-thinking-preview")
                | ("groq", "openai/gpt-oss-120b")
                | ("mistral", "magistral-medium-latest") => &["low", "medium", "high"],
                ("xai", "grok-4.7") => &["low", "medium", "high", "xhigh"],
                ("deepseek", "deepseek-v4-pro") | ("xai", "grok-3-mini") => &["low", "high"],
                _ => &[],
            };
            assert_eq!(
                resolved.supported_efforts, expected_efforts,
                "{conn}/{model} efforts"
            );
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
                max_output_tokens: Some(32_000),
                supported_efforts: Some(vec!["low".to_string(), "high".to_string()]),
                supports_thinking: Some(true),
                supports_attachments: Some(false),
                supports_tools: Some(true),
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
        assert_eq!(
            from_override.field_sources.context_window,
            CapabilityProvenance::ManualOverride
        );
        assert_eq!(
            from_override.field_sources.max_output_tokens,
            CapabilityProvenance::ApiMetadata
        );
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
    fn thin_api_metadata_falls_through_per_field_to_builtin_and_family_rules() {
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
                    context_window: None,
                    max_output_tokens: None,
                    supported_efforts: None,
                    supports_thinking: None,
                    supports_attachments: None,
                    supports_tools: None,
                },
                // Thin entry for an unlisted dated variant resolved via FamilyRules.
                ApiModelMetadata {
                    model_id: "gpt-4o-2024-11-20".to_string(),
                    context_window: None,
                    max_output_tokens: None,
                    supported_efforts: None,
                    supports_thinking: None,
                    supports_attachments: None,
                    supports_tools: None,
                },
                // Partial API metadata supplies context_window only; remaining
                // fields fall through to FamilyRules while provenance upgrades to ApiMetadata.
                ApiModelMetadata {
                    model_id: "claude-sonnet-4-20260101".to_string(),
                    context_window: Some(1_000_000),
                    max_output_tokens: None,
                    supported_efforts: None,
                    supports_thinking: None,
                    supports_attachments: None,
                    supports_tools: None,
                },
            ],
        );

        let exact = resolve_model_capabilities(&db, "openai", "gpt-4o");
        assert_eq!(exact.provenance, CapabilityProvenance::BuiltInCatalog);
        assert_eq!(exact.context_window, Some(128_000));
        assert_eq!(exact.max_output_tokens, Some(16_384));
        assert!(exact.supports_tools);
        assert!(exact.supports_attachments);
        assert!(!exact.supports_thinking);

        let dated = resolve_model_capabilities(&db, "openai", "gpt-4o-2024-11-20");
        assert_eq!(dated.provenance, CapabilityProvenance::BuiltInCatalog);
        assert_eq!(dated.context_window, Some(128_000));
        assert_eq!(dated.max_output_tokens, Some(16_384));
        assert!(dated.supports_tools);
        assert!(dated.supports_attachments);

        let partial = resolve_model_capabilities(&db, "openai", "claude-sonnet-4-20260101");
        assert_eq!(partial.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(partial.context_window, Some(1_000_000));
        assert_eq!(partial.max_output_tokens, Some(64_000));
        assert_eq!(
            partial.field_sources.context_window,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            partial.field_sources.max_output_tokens,
            CapabilityProvenance::FallbackHint
        );
        assert!(partial.supports_thinking);
        assert!(partial.supports_tools);
        assert!(partial.supports_attachments);
        assert_eq!(
            partial.supported_efforts,
            vec!["low", "medium", "high", "xhigh"]
        );

        // Legacy DeepSeek aliases stay covered by FamilyRules.
        let legacy_ds = resolve_model_capabilities(&db, "deepseek", "deepseek-reasoner");
        assert_eq!(legacy_ds.provenance, CapabilityProvenance::BuiltInCatalog);
        assert_eq!(legacy_ds.context_window, Some(128_000));
        assert_eq!(legacy_ds.max_output_tokens, Some(64_000));
        assert!(legacy_ds.supports_thinking);

        clear_api_metadata_cache();
    }

    #[test]
    fn family_rules_never_override_explicit_api_false_or_manual_override() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_db();

        // FamilyRules would say `gpt-5*` supports tools=true, thinking=true, attachments=true.
        // Explicit API `false` must strictly win over FamilyRules.
        cache_api_metadata(
            "openai",
            &[ApiModelMetadata {
                model_id: "gpt-5-restricted".to_string(),
                context_window: None,
                max_output_tokens: None,
                supported_efforts: None,
                supports_thinking: Some(false),
                supports_attachments: Some(false),
                supports_tools: Some(false),
            }],
        );
        let api_false = resolve_model_capabilities(&db, "openai", "gpt-5-restricted");
        assert_eq!(api_false.provenance, CapabilityProvenance::ApiMetadata);
        // Omitted fields fall through to FamilyRules...
        assert_eq!(api_false.context_window, Some(400_000));
        assert_eq!(api_false.max_output_tokens, Some(128_000));
        // ...while explicit false is never overridden by FamilyRules, and efforts clear.
        assert!(!api_false.supports_thinking);
        assert!(api_false.supported_efforts.is_empty());
        assert!(!api_false.supports_attachments);
        assert!(!api_false.supports_tools);

        // ManualOverride strictly beats API false.
        let manual = set_manual_override(
            &db,
            "openai",
            "gpt-5-restricted",
            Some(ModelCapabilityOverride {
                supports_tools: Some(true),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("manual override");
        assert_eq!(manual.provenance, CapabilityProvenance::ManualOverride);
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
    fn public_list_is_not_verified_access() {
        let receipt = catalog_test_result(Instant::now(), Ok(Vec::new()));
        assert!(receipt.ok);
        assert_eq!(receipt.discovered_count, 0);
        assert!(receipt.hint.contains("Model access was not tested"));
        assert_eq!(
            classify_probe_error(MetadataProbeError::HttpStatus(403)).0,
            ConnectionTestCategory::Forbidden
        );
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
                let n = stream.read(&mut buf).expect("read synthetic request");
                assert!(buf[..n].starts_with(b"GET /v1/models HTTP/1.1"));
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

        CompatEndpointService::new(&db)
            .write_config(&CompatConfig {
                base_url: format!("http://{addr}/v1"),
                model: "fixture".to_string(),
                ..CompatConfig::default()
            })
            .expect("saved synthetic route");
        let other = test_connection_with_execution(
            &db,
            &execution,
            "openai_compat",
            Some("https://other.invalid/v1"),
        );
        assert!(!other.ok);
        assert_eq!(creds.lookup_count(), 0);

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
    fn d03_r4_cold_native_gemini_limits_do_not_depend_on_api_cache() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache_api_metadata("gemini", &[]);
        let db = in_memory_db();
        let model = "gemini-3.5-flash-lite";
        let requested = ModelCapabilityOverride {
            context_window: Some(2_000_000),
            max_output_tokens: Some(100_000),
            ..Default::default()
        };
        let native = set_manual_override(&db, "gemini", model, Some(requested.clone())).unwrap();
        assert_eq!(
            (native.context_window, native.max_output_tokens),
            (Some(1_048_576), Some(65_536))
        );
        assert_eq!(
            native.field_sources.context_window,
            CapabilityProvenance::BuiltInCatalog
        );
        assert_eq!(
            native.field_sources.max_output_tokens,
            CapabilityProvenance::BuiltInCatalog
        );
        assert_eq!(
            resolve_model_capabilities(&db, "lmstudio", model).context_window,
            None
        );
        let other = set_manual_override(&db, "lmstudio", model, Some(requested)).unwrap();
        assert_eq!(
            (other.context_window, other.max_output_tokens),
            (Some(2_000_000), Some(100_000))
        );

        let ws =
            std::env::temp_dir().join(format!("nexora-gemini-cold-cap-{}", std::process::id()));
        std::fs::create_dir_all(&ws).unwrap();
        project_dir::init_nexora_dir(&ws).unwrap();
        save_scoped_setting(
            &db, Some(&ws), SettingScope::Project, MODEL_CAPABILITY_OVERRIDES_KEY,
            Some(r#"{"gemini::gemini-3.5-flash-lite":{"context_window":1800000,"max_output_tokens":95000}}"#),
            None,
        ).unwrap();
        let project = resolve_model_capabilities_for_workspace(&db, &ws, "gemini", model);
        assert!(project.has_manual_override);
        assert_eq!(
            (project.context_window, project.max_output_tokens),
            (Some(1_048_576), Some(65_536))
        );
        std::fs::remove_dir_all(ws).unwrap();

        for (api_input, api_output, input, output, source) in [
            (0, 8_192, 0, 8_192, CapabilityProvenance::ApiMetadata),
            (
                2_000_000,
                100_000,
                1_048_576,
                65_536,
                CapabilityProvenance::BuiltInCatalog,
            ),
        ] {
            cache_api_metadata(
                "gemini",
                &[ApiModelMetadata {
                    model_id: model.to_string(),
                    context_window: Some(api_input),
                    max_output_tokens: Some(api_output),
                    supported_efforts: None,
                    supports_thinking: None,
                    supports_attachments: None,
                    supports_tools: None,
                }],
            );
            let warm = resolve_model_capabilities(&db, "gemini", model);
            assert_eq!(
                (warm.context_window, warm.max_output_tokens),
                (Some(input), Some(output))
            );
            assert_eq!(warm.field_sources.context_window, source);
            assert_eq!(warm.field_sources.max_output_tokens, source);
        }
        cache_api_metadata("gemini", &[]);
    }

    #[test]
    fn override_cannot_raise_current_api_limits_or_transfer_them_to_same_slug() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let db = in_memory_db();
        let model = "route-limit-fixture";
        cache_api_metadata(
            "ollama",
            &[ApiModelMetadata {
                model_id: model.to_string(),
                context_window: Some(32_768),
                max_output_tokens: Some(0),
                supported_efforts: None,
                supports_thinking: None,
                supports_attachments: None,
                supports_tools: None,
            }],
        );
        let requested = ModelCapabilityOverride {
            context_window: Some(65_536),
            max_output_tokens: Some(2_048),
            ..ModelCapabilityOverride::default()
        };
        let capped = set_manual_override(&db, "ollama", model, Some(requested.clone())).unwrap();
        assert_eq!(capped.context_window, Some(32_768));
        assert_eq!(capped.max_output_tokens, Some(0));
        assert_eq!(
            capped.field_sources.context_window,
            CapabilityProvenance::ApiMetadata
        );
        assert_eq!(
            capped.field_sources.max_output_tokens,
            CapabilityProvenance::ApiMetadata
        );
        assert!(capped.has_manual_override);
        let other = set_manual_override(&db, "lmstudio", model, Some(requested)).unwrap();
        assert_eq!(other.context_window, Some(65_536));
        assert_eq!(other.max_output_tokens, Some(2_048));
        let lower = set_manual_override(
            &db,
            "ollama",
            model,
            Some(ModelCapabilityOverride {
                context_window: Some(8_192),
                ..ModelCapabilityOverride::default()
            }),
        )
        .unwrap();
        assert_eq!(lower.context_window, Some(8_192));
        assert_eq!(
            lower.field_sources.context_window,
            CapabilityProvenance::ManualOverride
        );
        cache_api_metadata("ollama", &[]);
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
                    context_window: None,
                    max_output_tokens: None,
                    supported_efforts: None,
                    supports_thinking: None,
                    supports_attachments: None,
                    supports_tools: None,
                },
                ApiModelMetadata {
                    model_id: "gemma4:latest".to_string(),
                    context_window: Some(8192),
                    max_output_tokens: None,
                    supported_efforts: None,
                    supports_thinking: Some(true),
                    supports_attachments: Some(true),
                    supports_tools: Some(true),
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

        let rich = all
            .iter()
            .find(|c| c.connection_id == "ollama" && c.model_id == "gemma4:latest")
            .expect("rich local model present");
        assert_eq!(rich.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(rich.context_window, Some(8192));
        assert!(rich.supports_tools);
        assert!(rich.supports_attachments);
        assert!(rich.supports_thinking);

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

        clear_api_metadata_cache();
        crate::application::local_models::clear_local_inventory_cache();
    }
}
