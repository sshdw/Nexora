//! Tauri commands over the existing [`SettingsService`]
//! (Phase 10.2 вЂ” Tauri Command Layer).
//!
//! Each command is a thin translation of Tauri inputs/outputs: it delegates to
//! the existing application-layer settings service (FR-012) and converts its
//! classified errors into safe [`CommandError`] values. Settings are key/value
//! pairs; provider credentials are never stored here (ARCHITECTURE.md В§12).
//!
//! FR-012 requires that invalid values are rejected. The generic key/value
//! store therefore validates at this command boundary before any persistence
//! happens: only the explicitly supported setting keys may be written, and
//! their values must belong to the domains defined by the existing
//! implementation (themes; the build's supported providers/models). Clearing
//! a value (`None`) is always allowed вЂ” it restores the documented default
//! state and never persists an invalid value. This validation does not affect
//! `clear_application_data`, which clears through the repositories directly.

// Tauri command handlers must take ownership of their deserialized
// arguments: serde cannot borrow into the wire payload, so passing by
// value here is a framework requirement, not a review defect.
#![allow(clippy::needless_pass_by_value)]

use std::collections::BTreeMap;

use tauri::State;

use crate::application::settings::{
    desktop_config_registry, resolve_settings, save_scoped_setting as app_save_scoped_setting,
    ResolvedSettingsSnapshot, SettingScope, SettingsService,
};
use crate::infrastructure::database::Database;

use super::error::{CommandError, ErrorKind};

// ---------------------------------------------------------------------------
// Shared validation spine (issue #160, brief §2.3/§2.4)
// ---------------------------------------------------------------------------
//
// The allowlist, the registry-free value domains, and the exact rejection
// messages moved to the Tauri-free `nexora-core` crate so the CLI accepts,
// rejects, and *words* a setting identically (brief §3.1: one system, two
// interfaces). The build-dependent domains — which providers/models exist,
// whether a routing profile or MCP server list parses, which flags are
// registered — stayed here, and are injected as predicates. What moved is the
// rule; what stays is the business knowledge it is applied to.
//
// Every key *name* now has exactly one definition, in `nexora_core::config`.
// The application modules that own a key (`import`, `routing`, `workspace`,
// `agent::service`) re-export it; this module no longer defines or re-exports
// any of them, because the gate below matches on the shared table rather than
// on a local `match`.

/// The application-owned halves of [`nexora_core::config::ConfigRegistry`].
///
/// Each closure delegates to the single existing source of truth, so the
/// command gate and the service/import paths cannot drift:
///
/// - [`SELECTED_PROVIDER_KEY`] accepts only names returned by the build's
///   `supported_providers()` registry.
/// - [`SELECTED_MODEL_KEY`] accepts a model listed for a supported provider
///   (union across providers; the writer orders model before provider when
///   switching, so per-provider coupling is not assumed) or a custom model ID.
/// - `agent.spend_limit_micro_usd` / `agent.approval_timeout_secs` accept
///   exactly the domains `resolve_spend_limit` / `resolve_approval_timeout`
///   resolve.
/// - [`CHAT_PROFILE_KEY`] / [`AGENT_PROFILE_KEY`] funnel through
///   `RoutingProfile::from_json`, the single shared validity definition.
/// - [`WORKSPACE_RECENT_KEY`] / [`WORKSPACE_ROOTS_KEY`] must additionally
///   round-trip through the tolerant `parse_recent` / `parse_registry`: a
///   truncation or corrupt-input mismatch means the value is out of domain.
/// - [`MCP_SERVERS_KEY`] funnels through `McpServerList::from_json`, shared
///   with the setup import. Its rejection is value-free, because MCP
///   environment values may carry secrets.
fn desktop_config_registry_impl() -> nexora_core::config::ConfigRegistry<'static> {
    desktop_config_registry()
}

/// Validate one setting write against the domains defined by the existing
/// implementation (FR-012: invalid values are rejected before persistence).
///
/// Rules (all preserved exactly; see `nexora_core::config::validate_setting`
/// for the normative description):
///
/// - Only the explicitly supported setting keys may be written: the twelve
///   base keys, plus the `flags.*` feature-flag keys.
/// - A `None` value (clearing back to the default state) is always valid.
/// - [`THEME_KEY`] accepts only the implemented themes (`dark`, `light`).
/// - [`SELECTED_PROVIDER_KEY`] accepts only names returned by the build's
///   `supported_providers()` registry (the single source of truth).
/// - [`SELECTED_MODEL_KEY`] accepts model identifiers listed for a
///   supported provider (union across providers) or a custom model ID
///   (1..=200 chars of `A-Za-z0-9._/:-+`, no `..`).
/// - [`AUTONOMY_KEY`] accepts only the three autonomy modes.
/// - `agent.spend_limit_micro_usd` accepts a trimmed `u64` greater than zero.
/// - `agent.approval_timeout_secs` accepts a trimmed `u64` within
///   `MIN_APPROVAL_TIMEOUT_SECS..=MAX_APPROVAL_TIMEOUT_SECS`.
/// - [`CHAT_PROFILE_KEY`] / [`AGENT_PROFILE_KEY`] accept a JSON array of
///   1..=16 `{provider, model}` entries. Resolution-time `recommended_models`
///   gating still applies at use; the stored profile only records explicit
///   user order.
/// - `flags.*` feature-flag keys accept only `true` / `false`
///   (case-insensitive, trimmed).
/// - [`WORKSPACE_ROOT_KEY`] accepts a non-empty path up to 1024 chars with no
///   null byte. Full filesystem guard (existence, `C:\Windows`, drive roots,
///   canonicalization) lives in the workspace commands.
/// - [`WORKSPACE_RECENT_KEY`] accepts at most 5 non-empty strings, each up to
///   1024 chars; [`WORKSPACE_ROOTS_KEY`] the same with NO length cap.
/// - [`MCP_SERVERS_KEY`] accepts a JSON array of MCP server entries that
///   passes `McpServerList::from_json`. Rejection is value-free.
///
/// No credential, payload, or path value can appear here beyond the workspace
/// root strings and non-secret MCP environment material: only the supported
/// keys above reach persistence, and secret-like values are rejected before
/// persistence.
fn validate_setting(key: &str, value: Option<&str>) -> Result<(), CommandError> {
    refuse_context_internal_setting(key)?;
    // The tolerant workspace parsers are the one place where the desktop's
    // rule is stricter than the shared syntactic check: a value that parses
    // but does not round-trip is corrupt and must not be stored. They are
    // folded in as an extra guard on top of the shared gate so the ordering of
    // the shared checks (clear -> secret-adjacent -> allowlist -> domain)
    // stays exactly as documented.
    if let Some(raw) = value {
        let round_trips = match nexora_core::config::classify_key(key) {
            Some(nexora_core::config::ConfigKey::WorkspaceRecent) => {
                is_valid_root_list(raw, Some(nexora_core::config::WORKSPACE_RECENT_MAX))
            }
            Some(nexora_core::config::ConfigKey::WorkspaceRoots) => is_valid_root_list(raw, None),
            Some(nexora_core::config::ConfigKey::WebSearxngUrl) => {
                crate::application::web::search::searxng::validate_searxng_base_url(raw).is_ok()
            }
            Some(
                nexora_core::config::ConfigKey::LocalOllamaBaseUrl
                | nexora_core::config::ConfigKey::LocalLmStudioBaseUrl
                | nexora_core::config::ConfigKey::LocalLlamaCppBaseUrl
                | nexora_core::config::ConfigKey::LocalOpenAiCompatBaseUrl,
            ) => crate::infrastructure::providers::local::validate_local_endpoint(raw).is_ok(),
            _ => true,
        };
        if !round_trips {
            if key == nexora_core::config::WEB_SEARXNG_URL_KEY {
                let rejection = nexora_core::config::Rejection {
                    reason: nexora_core::config::RejectionReason::InvalidWebSearxngUrl {
                        key: key.to_string(),
                    },
                };
                return Err(CommandError::new(rejection.kind(), rejection.message()));
            }
            if matches!(
                nexora_core::config::classify_key(key),
                Some(
                    nexora_core::config::ConfigKey::LocalOllamaBaseUrl
                        | nexora_core::config::ConfigKey::LocalLmStudioBaseUrl
                        | nexora_core::config::ConfigKey::LocalLlamaCppBaseUrl
                        | nexora_core::config::ConfigKey::LocalOpenAiCompatBaseUrl
                )
            ) {
                let rejection = nexora_core::config::Rejection {
                    reason: nexora_core::config::RejectionReason::InvalidLocalEndpointUrl {
                        key: key.to_string(),
                    },
                };
                return Err(CommandError::new(rejection.kind(), rejection.message()));
            }
            return Err(CommandError::new(
                ErrorKind::InvalidInput,
                format!("value '{raw}' is not a valid '{key}' setting"),
            ));
        }
    }

    nexora_core::config::validate_setting(&desktop_config_registry_impl(), key, value)
        .map_err(|rejection| CommandError::new(rejection.kind(), rejection.message()))
}

/// Strict JSON-array-of-paths check with the desktop's round-trip guard:
/// every entry non-empty and within the length bound, and the tolerant parse
/// must preserve every entry (a truncation or corrupt-input mismatch means the
/// value is out of domain). `Some(max)` enforces a length cap (the 5-entry
/// picker-history ring); `None` leaves the length unbounded (the registry
/// never evicts).
fn is_valid_root_list(value: &str, cap: Option<usize>) -> bool {
    use crate::application::workspace::{parse_recent, parse_registry};

    let items = match cap {
        Some(_) => parse_recent(Some(value)),
        None => parse_registry(Some(value)),
    };
    match serde_json::from_str::<Vec<String>>(value) {
        Ok(list) => {
            let within_cap = match cap {
                Some(max) => list.len() <= max,
                None => true,
            };
            within_cap
                && list.iter().all(|s| {
                    !s.trim().is_empty() && s.len() <= nexora_core::config::WORKSPACE_ROOT_MAX_LEN
                })
                && items.len() == list.len()
        }
        Err(_) => false,
    }
}

/// Read one setting by `key` (`None` when absent).
#[tauri::command]
pub(crate) fn get_setting(
    key: String,
    db: State<'_, Database>,
) -> Result<Option<String>, CommandError> {
    SettingsService::new(db.inner())
        .read(&key)
        .map_err(Into::into)
}

/// Write one setting by `key` (`value` may be `None` to store a `NULL`).
///
/// FR-012: the write is rejected with [`ErrorKind::InvalidInput`] before any
/// persistence happens unless the key/value pair belongs to the domains
/// defined by [`validate_setting`].
#[tauri::command]
pub(crate) fn set_setting(
    key: String,
    value: Option<String>,
    db: State<'_, Database>,
) -> Result<(), CommandError> {
    validate_setting(&key, value.as_deref())?;
    if key == nexora_core::config::ACCESS_PROFILE_KEY
        && value.as_deref() == Some("full_access")
        && !crate::application::settings::is_full_access_acknowledged(db.inner())
    {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "full access requires explicit user risk acknowledgment",
        ));
    }
    let _guard = guard_endpoint_edit(db.inner(), &key, value.as_deref())?;
    SettingsService::new(db.inner())
        .write(&key, value.as_deref())
        .map_err(Into::into)
}

fn refuse_context_internal_setting(key: &str) -> Result<(), CommandError> {
    if crate::application::prompt_context::internal_setting(key) {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "Use the dedicated skill controls.",
        ));
    }
    Ok(())
}

fn guard_endpoint_edit(
    db: &Database,
    key: &str,
    value: Option<&str>,
) -> Result<Option<std::sync::MutexGuard<'static, ()>>, CommandError> {
    crate::application::discovery::guard_endpoint_edit(
        db,
        key,
        value,
        &crate::infrastructure::providers::credentials::CredentialStore,
    )
    .map_err(|message| CommandError::new(ErrorKind::InvalidInput, message))
}

/// Delete one setting by `key` (a no-op when it does not exist).
#[tauri::command]
pub(crate) fn delete_setting(key: String, db: State<'_, Database>) -> Result<(), CommandError> {
    refuse_context_internal_setting(&key)?;
    let _guard = guard_endpoint_edit(db.inner(), &key, None)?;
    SettingsService::new(db.inner())
        .delete(&key)
        .map_err(Into::into)
}

/// List every setting as `(key, value)` pairs, ordered by `key`.
#[tauri::command]
pub(crate) fn list_settings(
    db: State<'_, Database>,
) -> Result<Vec<(String, Option<String>)>, CommandError> {
    SettingsService::new(db.inner()).list().map_err(Into::into)
}

/// Resolve every layered setting following
/// `Session > Project (.nexora/) > Personal (SQLite) > Default` with
/// untrusted-repo security filtering and per-setting source provenance.
#[tauri::command]
pub(crate) fn get_resolved_settings(
    session_overrides: Option<BTreeMap<String, String>>,
    db: State<'_, Database>,
) -> ResolvedSettingsSnapshot {
    resolve_settings(db.inner(), None, session_overrides.as_ref())
}

/// Persist or clear a setting in `scope` (`"personal"` or `"project"`),
/// enforcing validation and untrusted-repo / non-secret rules on save.
#[tauri::command]
pub(crate) fn save_scoped_setting(
    scope: String,
    key: String,
    value: Option<String>,
    session_overrides: Option<BTreeMap<String, String>>,
    db: State<'_, Database>,
) -> Result<ResolvedSettingsSnapshot, CommandError> {
    let parsed_scope = SettingScope::parse(&scope).ok_or_else(|| {
        CommandError::new(
            ErrorKind::InvalidInput,
            "setting scope must be 'personal' or 'project'",
        )
    })?;
    let _guard = guard_endpoint_edit(db.inner(), key.trim(), value.as_deref())?;
    app_save_scoped_setting(
        db.inner(),
        None,
        parsed_scope,
        &key,
        value.as_deref(),
        session_overrides.as_ref(),
    )
    .map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The key names under test come from the shared core (issue #160) under
    // their historical local aliases, so these assertions still describe the
    // same settings the Settings view writes.
    use nexora_core::config::{
        AGENT_PROFILE_KEY, APPEARANCE_THEME_KEY as THEME_KEY, AUTONOMY_KEY, CHAT_PROFILE_KEY,
        MCP_SERVERS_KEY, SELECTED_MODEL_KEY, SELECTED_PROVIDER_KEY, WORKSPACE_RECENT_KEY,
        WORKSPACE_ROOTS_KEY, WORKSPACE_ROOT_KEY,
    };

    // The application-owned halves the gate is wired to. These assertions
    // deliberately exercise the same builders the registry closures call, so
    // the gate and the service paths are proven to agree (issue #160).
    use crate::application::routing::RoutingProfile;
    use crate::infrastructure::providers::supported_providers;

    /// Theme values defined by the current implementation (no others exist).
    const VALID_THEMES: [&str; 2] = nexora_core::config::VALID_THEMES;

    /// Valid autonomy modes for [`AUTONOMY_KEY`] (Task 5.2).
    const VALID_AUTONOMY: [&str; 3] = nexora_core::config::VALID_AUTONOMY;

    fn assert_accepted(key: &str, value: &str) {
        assert!(
            validate_setting(key, Some(value)).is_ok(),
            "expected '{value}' to be accepted for '{key}'"
        );
    }

    fn assert_rejected(key: &str, value: &str) {
        match validate_setting(key, Some(value)) {
            Err(err) => assert_eq!(
                err.kind,
                ErrorKind::InvalidInput,
                "expected InvalidInput rejecting '{value}' for '{key}'"
            ),
            Ok(()) => panic!("expected '{value}' to be rejected for '{key}'"),
        }
    }

    /// Clearing (`None`) restores a documented default state and is always
    /// valid for every key — including keys that are otherwise unsupported.
    #[test]
    fn clearing_is_always_allowed() {
        for key in [
            THEME_KEY,
            SELECTED_PROVIDER_KEY,
            SELECTED_MODEL_KEY,
            AUTONOMY_KEY,
            CHAT_PROFILE_KEY,
            AGENT_PROFILE_KEY,
            WORKSPACE_ROOT_KEY,
            WORKSPACE_RECENT_KEY,
        ] {
            assert!(validate_setting(key, None).is_ok());
        }
        assert!(validate_setting("anything.else", None).is_ok());
    }

    #[test]
    fn valid_theme_values_are_accepted() {
        for theme in VALID_THEMES {
            assert_accepted(THEME_KEY, theme);
        }
    }

    #[test]
    fn invalid_theme_values_are_rejected() {
        for theme in ["system", "", "DARK", "Light", "high-contrast"] {
            assert_rejected(THEME_KEY, theme);
        }
    }

    #[test]
    fn valid_provider_values_are_accepted() {
        for provider in supported_providers() {
            assert_accepted(SELECTED_PROVIDER_KEY, &provider.name);
        }
        assert_accepted(SELECTED_PROVIDER_KEY, "ollama");
    }

    #[test]
    fn invalid_provider_values_are_rejected() {
        for provider in ["", "open ai", "unknown_provider", "OpenAI", "../openai"] {
            assert_rejected(SELECTED_PROVIDER_KEY, provider);
        }
    }

    #[test]
    fn valid_model_values_are_accepted() {
        let models: Vec<String> = supported_providers()
            .into_iter()
            .flat_map(|provider| provider.models)
            .collect();
        assert!(!models.is_empty(), "the build must define supported models");
        for model in models {
            assert_accepted(SELECTED_MODEL_KEY, &model);
        }
    }

    #[test]
    fn invalid_model_values_are_rejected() {
        let overlong = "a".repeat(201);
        for model in ["", "gpt 5", "../x", overlong.as_str()] {
            assert_rejected(SELECTED_MODEL_KEY, model);
        }
    }

    #[test]
    fn custom_model_ids_are_accepted() {
        let max_len = "a".repeat(200);
        for model in [
            "gpt-5",
            "my-custom.model:v1",
            "a",
            "vendor/model:free",
            max_len.as_str(),
        ] {
            assert_accepted(SELECTED_MODEL_KEY, model);
        }
    }

    #[test]
    fn custom_model_ids_reject_whitespace_and_overlong() {
        let overlong = "a".repeat(201);
        for model in [
            "gpt 5",
            " gpt-5",
            "gpt-5 ",
            "gpt\t5",
            "gpt\n5",
            overlong.as_str(),
        ] {
            assert_rejected(SELECTED_MODEL_KEY, model);
        }
    }

    #[test]
    fn unknown_keys_are_rejected() {
        // A provider name is not a valid value under an arbitrary key: only
        // the eight explicitly supported setting keys are writable.
        assert_rejected("appearance.mode", "dark");
        assert_rejected("export.format", "markdown");
        assert_rejected("", "dark");
    }

    #[test]
    fn valid_autonomy_values_are_accepted() {
        for mode in VALID_AUTONOMY {
            assert_accepted(AUTONOMY_KEY, mode);
        }
    }

    #[test]
    fn invalid_autonomy_values_are_rejected() {
        for mode in ["", "SemiAutonomous", "semi", "auto", "supervised "] {
            assert_rejected(AUTONOMY_KEY, mode);
        }
    }

    #[test]
    fn workspace_root_values_are_accepted_syntactically() {
        assert_accepted(WORKSPACE_ROOT_KEY, r"C:\Users\alice\work");
        assert_accepted(WORKSPACE_ROOT_KEY, "/home/alice/work");
    }

    #[test]
    fn workspace_root_junk_values_are_rejected() {
        let overlong = "a".repeat(1025);
        assert_rejected(WORKSPACE_ROOT_KEY, "");
        assert_rejected(WORKSPACE_ROOT_KEY, "   ");
        assert_rejected(WORKSPACE_ROOT_KEY, overlong.as_str());
        assert_rejected(WORKSPACE_ROOT_KEY, "a\0b");
    }

    #[test]
    fn workspace_recent_values_are_accepted() {
        assert_accepted(WORKSPACE_RECENT_KEY, r#"["C:\\a"]"#);
        assert_accepted(WORKSPACE_RECENT_KEY, r#"["a","b","c","d","e"]"#);
        assert_accepted(WORKSPACE_RECENT_KEY, "[]");
    }

    #[test]
    fn workspace_recent_overfull_or_corrupt_is_rejected() {
        assert_rejected(WORKSPACE_RECENT_KEY, "not json");
        assert_rejected(WORKSPACE_RECENT_KEY, r#"["a","b","c","d","e","f"]"#);
        assert_rejected(WORKSPACE_RECENT_KEY, r#"[""]"#);
        assert_rejected(WORKSPACE_RECENT_KEY, r#"{"a":1}"#);
    }

    #[test]
    fn workspace_roots_registry_is_uncapped_but_strict() {
        assert_accepted(WORKSPACE_ROOTS_KEY, r#"["a","b","c","d","e","f"]"#);
        assert_accepted(WORKSPACE_ROOTS_KEY, "[]");
        assert_rejected(WORKSPACE_ROOTS_KEY, "not json");
        assert_rejected(WORKSPACE_ROOTS_KEY, r#"[""]"#);
        assert_rejected(WORKSPACE_ROOTS_KEY, r#"["  "]"#);
        assert_rejected(WORKSPACE_ROOTS_KEY, r#"{"a":1}"#);
        let overlong = format!(r#"["{}"]"#, "a".repeat(1025));
        assert_rejected(WORKSPACE_ROOTS_KEY, overlong.as_str());
    }

    #[test]
    fn routing_profiles_are_accepted_for_both_tasks() {
        // Every registered provider accepts its own first listed model, and
        // multi-provider order (explicit user intent) is preserved verbatim.
        let registry = supported_providers();
        let first = &registry[0];
        let single =
            serde_json::json!([{"provider": first.name, "model": first.models[0]}]).to_string();
        assert_accepted(CHAT_PROFILE_KEY, &single);
        assert_accepted(AGENT_PROFILE_KEY, &single);
        if registry.len() > 1 && !registry[1].models.is_empty() {
            let second = &registry[1];
            let ordered = serde_json::json!([
                {"provider": first.name, "model": first.models[0]},
                {"provider": second.name, "model": second.models[0]},
            ])
            .to_string();
            assert_accepted(CHAT_PROFILE_KEY, &ordered);
            assert_accepted(AGENT_PROFILE_KEY, &ordered);
        }
        // A valid custom model ID is accepted alongside listed IDs.
        let custom = serde_json::json!([{"provider": first.name, "model": "my-custom.model:v1"}])
            .to_string();
        assert_accepted(CHAT_PROFILE_KEY, &custom);
    }

    #[test]
    fn routing_profiles_reject_malformed_or_out_of_domain_values() {
        let overlong_model = "a".repeat(201);
        let oversized = serde_json::to_string(
            &(0..=crate::application::routing::MAX_PROFILE_ENTRIES)
                .map(|_| serde_json::json!({"provider": "openai", "model": "x"}))
                .collect::<Vec<_>>(),
        )
        .expect("encode oversized profile");
        let bad = [
            "not json".to_string(),
            "[]".to_string(),
            "{}".to_string(),
            r#"[{"provider": "openai"}]"#.to_string(),
            r#"[{"provider": "ghost-provider", "model": "x"}]"#.to_string(),
            r#"[{"provider": "", "model": "x"}]"#.to_string(),
            r#"[{"provider": "openai", "model": ""}]"#.to_string(),
            r#"[{"provider": "openai", "model": "gpt 5"}]"#.to_string(),
            format!(r#"[{{"provider": "openai", "model": "{overlong_model}"}}]"#),
            oversized,
        ];
        for value in &bad {
            assert_rejected(CHAT_PROFILE_KEY, value);
            assert_rejected(AGENT_PROFILE_KEY, value);
        }
    }

    #[test]
    fn routing_gate_agrees_with_profile_validation() {
        // The command gate delegates to `RoutingProfile::from_json`, so it
        // must accept/reject exactly the same inputs as the service path.
        // Covers the pinned cases: empty profile and invalid-model-for-
        // provider rejected on both paths, valid profiles accepted on both.
        let listed = supported_providers()
            .into_iter()
            .find(|known| known.name == "openai")
            .expect("openai must be registered")
            .models
            .into_iter()
            .next()
            .expect("openai must list a model");
        let overlong = "a".repeat(201);
        let oversized = serde_json::to_string(
            &(0..=crate::application::routing::MAX_PROFILE_ENTRIES)
                .map(|_| serde_json::json!({"provider": "openai", "model": "x"}))
                .collect::<Vec<_>>(),
        )
        .expect("encode oversized profile");
        let cases = [
            (
                serde_json::json!([{"provider": "openai", "model": listed}]).to_string(),
                true,
            ),
            (
                serde_json::json!([{"provider": "openai", "model": "my-custom.model:v1"}])
                    .to_string(),
                true,
            ),
            // Compat endpoint entries (empty hardcoded list by design) with
            // a custom model validate on both paths and resolve for chat.
            (
                serde_json::json!([{"provider": "openai_compat", "model": "custom-model"}])
                    .to_string(),
                true,
            ),
            ("[]".to_string(), false),
            (
                r#"[{"provider": "openai", "model": "gpt 5"}]"#.to_string(),
                false,
            ),
            (
                r#"[{"provider": "ghost-provider", "model": "x"}]"#.to_string(),
                false,
            ),
            (
                format!(r#"[{{"provider": "openai", "model": "{overlong}"}}]"#),
                false,
            ),
            (oversized, false),
            ("not json".to_string(), false),
        ];
        for (raw, expected) in &cases {
            assert_eq!(
                RoutingProfile::from_json(raw).is_ok(),
                *expected,
                "service path verdict for {raw:?}"
            );
            for key in [CHAT_PROFILE_KEY, AGENT_PROFILE_KEY] {
                assert_eq!(
                    validate_setting(key, Some(raw)).is_ok(),
                    *expected,
                    "command gate verdict for {key} {raw:?}"
                );
            }
        }
    }

    #[test]
    fn flag_keys_accept_booleans_and_reject_other_values() {
        // Every registered flag key accepts the boolean domain (shared with
        // the flag service's `parse_global_bool`); unknown flag names and
        // non-boolean values are rejected like any unsupported key.
        for name in ["snapshots", "self_audit", "injection", "assembly"] {
            let key = format!("flags.{name}");
            for value in ["true", "false", "TRUE", "  False  "] {
                assert_accepted(&key, value);
            }
            for value in ["", "yes", "1", "0", "on", "sk-live-secret"] {
                assert_rejected(&key, value);
            }
            // Clearing restores the hardcoded default and stays allowed.
            assert!(validate_setting(&key, None).is_ok());
        }
        assert_rejected("flags.ghost-flag", "true");
        assert_rejected("flags.", "true");
    }

    #[test]
    fn flag_gate_agrees_with_flag_service_parsing() {
        // The command gate delegates to `parse_global_bool`, so it must
        // accept/reject exactly the same values as the service path.
        for value in ["true", "false", "TRUE", "False", "yes", "1", "", "sk-x"] {
            let expected = crate::application::flags::parse_global_bool(value).is_some();
            assert_eq!(
                validate_setting("flags.assembly", Some(value)).is_ok(),
                expected,
                "command gate verdict for flags.assembly {value:?}"
            );
        }
    }

    #[test]
    fn mcp_servers_key_accepts_valid_lists_and_rejects_the_rest_secret_free() {
        const VALID: &str =
            r#"[{"name":"github","command":"npx","args":["-y"],"env":{"PORT":"8080"}}]"#;
        assert_accepted(MCP_SERVERS_KEY, VALID);
        assert_accepted(MCP_SERVERS_KEY, "[]");
        // Clearing restores the default (absent) state and stays allowed.
        assert!(validate_setting(MCP_SERVERS_KEY, None).is_ok());

        // Malformed shapes are rejected.
        for value in [
            "not json",
            "{}",
            r#"[{"name":"github"}]"#,
            r#"[{"name":"github","command":""}]"#,
            r#"[{"name":"../evil","command":"x"}]"#,
        ] {
            assert_rejected(MCP_SERVERS_KEY, value);
        }

        // Secret-like environment material is rejected with a value-free
        // error: the offending value must never be echoed.
        let secret =
            r#"[{"name":"leaky","command":"x","env":{"GITHUB_TOKEN":"sk-live-sentinel-42"}}]"#;
        let err = validate_setting(MCP_SERVERS_KEY, Some(secret))
            .expect_err("secret MCP env must be rejected");
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert!(!err.message.contains("sk-live-sentinel-42"));
        assert!(!err.message.to_lowercase().contains("sk-"));
        assert!(err.message.contains(MCP_SERVERS_KEY));
    }

    #[test]
    fn gate_agrees_with_setup_import_allowlist() {
        // The setup import (`application/import.rs::is_importable_setting`)
        // mirrors this gate key for key; both paths must return identical
        // verdicts for every sampled input. Update both sides together.
        use crate::application::import::is_importable_setting;
        let listed_model = supported_providers()
            .into_iter()
            .find(|known| known.name == "openai")
            .expect("openai must be registered")
            .models
            .into_iter()
            .next()
            .expect("openai must list a model");
        let routing_single =
            serde_json::json!([{"provider": "openai", "model": listed_model}]).to_string();
        let mcp_valid =
            r#"[{"name":"github","command":"npx","args":["-y"],"env":{"PORT":"8080"}}]"#
                .to_string();
        let mcp_secret =
            r#"[{"name":"leaky","command":"x","env":{"T":"sk-live-sentinel-42"}}]"#.to_string();
        let cases = [
            (THEME_KEY, "dark".to_string(), true),
            (THEME_KEY, "light".to_string(), true),
            (THEME_KEY, "system".to_string(), false),
            (SELECTED_PROVIDER_KEY, "openai".to_string(), true),
            (SELECTED_PROVIDER_KEY, "ghost".to_string(), false),
            (SELECTED_MODEL_KEY, listed_model.clone(), true),
            (SELECTED_MODEL_KEY, "my-custom.model:v1".to_string(), true),
            (SELECTED_MODEL_KEY, "gpt 5".to_string(), false),
            (AUTONOMY_KEY, "supervised".to_string(), true),
            (AUTONOMY_KEY, "auto".to_string(), false),
            (WORKSPACE_ROOT_KEY, r"C:\Users\alice\work".to_string(), true),
            (WORKSPACE_ROOT_KEY, String::new(), false),
            (WORKSPACE_RECENT_KEY, r#"["C:\\a"]"#.to_string(), true),
            (WORKSPACE_RECENT_KEY, "not json".to_string(), false),
            (
                WORKSPACE_ROOTS_KEY,
                r#"["a","b","c","d","e","f"]"#.to_string(),
                true,
            ),
            (WORKSPACE_ROOTS_KEY, "not json".to_string(), false),
            (CHAT_PROFILE_KEY, routing_single.clone(), true),
            (AGENT_PROFILE_KEY, routing_single.clone(), true),
            (CHAT_PROFILE_KEY, "[]".to_string(), false),
            ("flags.assembly", "true".to_string(), true),
            ("flags.assembly", "yes".to_string(), false),
            ("flags.ghost-flag", "true".to_string(), false),
            (MCP_SERVERS_KEY, mcp_valid, true),
            (MCP_SERVERS_KEY, mcp_secret, false),
            (MCP_SERVERS_KEY, "not json".to_string(), false),
            ("appearance.mode", "dark".to_string(), false),
        ];
        for (key, value, expected) in &cases {
            assert_eq!(
                validate_setting(key, Some(value)).is_ok(),
                *expected,
                "command gate verdict for {key} {value:?}"
            );
            assert_eq!(
                is_importable_setting(key, value),
                *expected,
                "setup import verdict for {key} {value:?}"
            );
        }
    }

    #[test]
    fn spend_limit_key_accepts_positive_and_rejects_the_rest() {
        // Positive integers persist (and resolve to a guard); clearing
        // restores the no-limit default and stays allowed.
        for value in ["1", "250000", "1000000"] {
            assert_accepted(crate::application::agent::service::SPEND_LIMIT_KEY, value);
        }
        assert!(
            validate_setting(crate::application::agent::service::SPEND_LIMIT_KEY, None).is_ok()
        );
        // Zero, negatives, and non-numeric values are rejected secret-free.
        for value in ["0", "-5", "abc", "", "  ", "1.5"] {
            assert_rejected(crate::application::agent::service::SPEND_LIMIT_KEY, value);
        }
    }

    #[test]
    fn approval_timeout_key_accepts_in_range_seconds_and_rejects_the_rest() {
        // NEX-AGENT-004: the park deadline is a validated setting, and the
        // gate domain matches `resolve_approval_timeout` exactly.
        use crate::application::agent::service::{
            APPROVAL_TIMEOUT_KEY, MAX_APPROVAL_TIMEOUT_SECS, MIN_APPROVAL_TIMEOUT_SECS,
        };
        for value in ["1", "60", "600", "86400"] {
            assert_accepted(APPROVAL_TIMEOUT_KEY, value);
        }
        assert!(validate_setting(APPROVAL_TIMEOUT_KEY, None).is_ok());
        assert_accepted(APPROVAL_TIMEOUT_KEY, &MIN_APPROVAL_TIMEOUT_SECS.to_string());
        assert_accepted(APPROVAL_TIMEOUT_KEY, &MAX_APPROVAL_TIMEOUT_SECS.to_string());
        for value in ["0", "-5", "abc", "", "  ", "1.5", "86401"] {
            assert_rejected(APPROVAL_TIMEOUT_KEY, value);
        }
    }

    #[test]
    fn effort_and_capability_override_settings_validate_cleanly() {
        use nexora_core::config::{MODEL_CAPABILITY_OVERRIDES_KEY, SELECTED_EFFORT_KEY};

        for value in ["low", "medium", "high", "xhigh", "max"] {
            assert_accepted(SELECTED_EFFORT_KEY, value);
        }
        assert!(validate_setting(SELECTED_EFFORT_KEY, None).is_ok());
        for value in ["", "ultra", "HIGH", "MAX", "default", "0"] {
            assert_rejected(SELECTED_EFFORT_KEY, value);
        }

        assert_accepted(
            MODEL_CAPABILITY_OVERRIDES_KEY,
            r#"{"openai::gpt-5.6-terra":{"context_window":256000,"supported_efforts":["low","high"]}}"#,
        );
        assert!(validate_setting(MODEL_CAPABILITY_OVERRIDES_KEY, None).is_ok());
        assert_rejected(MODEL_CAPABILITY_OVERRIDES_KEY, "not-json");
        assert_rejected(MODEL_CAPABILITY_OVERRIDES_KEY, "[]");
    }

    #[test]
    fn searxng_url_rejection_never_echoes_url_or_credentials() {
        use nexora_core::config::WEB_SEARXNG_URL_KEY;

        for bad in [
            "https://alice:top-secret-pw@search.example.org/path",
            "https://example.com:/secret-path",
            "https://[::1]:",
            "http://192.168.1.50:8080/private",
        ] {
            let err = validate_setting(WEB_SEARXNG_URL_KEY, Some(bad))
                .expect_err("invalid SearXNG URL must be rejected");
            assert_eq!(err.kind, ErrorKind::InvalidInput);
            assert!(err.message.contains(WEB_SEARXNG_URL_KEY));
            assert!(!err.message.contains(bad));
            assert!(!err.message.contains("alice"));
            assert!(!err.message.contains("top-secret-pw"));
            assert!(!err.message.contains("secret-path"));
            assert!(!err.message.contains("192.168.1.50"));
            assert!(!err.message.contains("example.com"));
        }
    }
}
