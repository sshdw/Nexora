//! Tauri commands over the existing [`ProviderService`]
//! (Phase 10.2 вЂ” Tauri Command Layer).
//!
//! Each command is a thin translation of Tauri inputs/outputs: it delegates to
//! the existing application-layer provider-metadata service and converts its
//! classified errors into safe [`CommandError`] values. Provider credentials
//! are never returned here вЂ” only metadata and credential *presence*
//! (FR-014), never the secret value (ARCHITECTURE.md В§12; DATABASE.md В§14).

// Tauri command handlers must take ownership of their deserialized
// arguments: serde cannot borrow into the wire payload, so passing by
// value here is a framework requirement, not a review defect.
#![allow(clippy::needless_pass_by_value)]

use tauri::{AppHandle, Manager, State};

use crate::application::capabilities::{
    list_all_model_capabilities, refresh_connection_metadata, resolve_model_capabilities,
    set_manual_override, set_scoped_manual_override, test_connection, ConnectionModelCapabilities,
    ConnectionTestResult, ModelCapabilityOverride,
};
use crate::application::discovery::{
    discover_connection, list_discovery_snapshots, on_connection_invalidated,
    ConnectionDiscoveryOutcome, ConnectionDiscoverySnapshot,
};
use crate::application::personal_providers::{
    self, PersonalProviderInput, PersonalProvidersSnapshot,
};
use crate::application::providers::ProviderHealth;
use crate::application::providers::ProviderService;
use crate::application::settings::SettingScope;
use crate::infrastructure::database::Database;
use crate::infrastructure::providers::personal::{
    self as personal_store, EndpointMode, PersonalEndpointPreview,
};
use crate::infrastructure::providers::{is_retired_cli_provider, SupportedProvider};
use crate::infrastructure::repository::providers::Provider;

use super::error::{CommandError, ErrorKind};

/// Return every provider supported by this build, with its supported models
/// (DATABASE.md В§7.5: model lists are hardcoded in the MVP). This is the
/// read-only source of truth for provider/model selection; the UI never invents
/// providers or models. Carries metadata only вЂ” never a credential.
#[tauri::command]
pub(crate) fn supported_providers() -> Vec<SupportedProvider> {
    crate::infrastructure::providers::all_supported_providers()
}

/// List all active personal declarative custom providers from `<app_data>/providers.json`,
/// including credential presence, reconnect status, effective endpoint previews,
/// and any secret-free load diagnostic while preserving last-known-good state.
#[tauri::command]
pub(crate) fn list_personal_providers(db: State<'_, Database>) -> PersonalProvidersSnapshot {
    personal_providers::list_personal_providers(db.inner())
}

/// Validate and atomically create or update one personal custom provider connection.
///
/// Renaming the display label preserves the stable ID and credential binding;
/// changing the destination clears credential binding and invalidates discovery.
#[tauri::command]
pub(crate) fn upsert_personal_provider(
    provider: PersonalProviderInput,
    expected_revision: Option<String>,
    db: State<'_, Database>,
) -> Result<PersonalProvidersSnapshot, CommandError> {
    personal_providers::upsert_personal_provider(db.inner(), provider, expected_revision.as_deref())
        .map_err(Into::into)
}

/// Atomically delete one personal custom provider connection by stable ID,
/// removing its credential binding, keyring entry, and discovery cache.
#[tauri::command]
pub(crate) fn delete_personal_provider(
    provider_id: String,
    expected_revision: Option<String>,
    db: State<'_, Database>,
) -> Result<PersonalProvidersSnapshot, CommandError> {
    if provider_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "provider_id is required",
        ));
    }
    personal_providers::delete_personal_provider(
        db.inner(),
        provider_id.trim(),
        expected_revision.as_deref(),
    )
    .map_err(Into::into)
}

/// Safely reload `<app_data>/providers.json` from disk.
///
/// A malformed file preserves the last-known-good configuration and surfaces a
/// secret-free field diagnostic in `snapshot.load_error`.
#[tauri::command]
pub(crate) fn reload_personal_providers(db: State<'_, Database>) -> PersonalProvidersSnapshot {
    personal_providers::reload_personal_providers(db.inner())
}

/// Explicitly validate and atomically import a complete declarative `providers.json` document.
#[tauri::command]
pub(crate) fn import_personal_providers_json(
    raw_json: String,
    expected_revision: Option<String>,
    db: State<'_, Database>,
) -> Result<PersonalProvidersSnapshot, CommandError> {
    personal_providers::import_personal_providers_json(
        db.inner(),
        &raw_json,
        expected_revision.as_deref(),
    )
    .map_err(Into::into)
}

/// Preview the exact effective chat and discovery destinations for a candidate
/// personal provider URL and endpoint mode without performing any network I/O.
#[tauri::command]
pub(crate) fn preview_personal_provider_endpoint(
    base_url: String,
    endpoint_mode: EndpointMode,
) -> PersonalEndpointPreview {
    personal_store::preview_endpoint(&base_url, endpoint_mode)
}

/// List all configured providers (metadata only, ordered by `id`).
#[tauri::command]
pub(crate) fn list_providers(db: State<'_, Database>) -> Result<Vec<Provider>, CommandError> {
    ProviderService::new(db.inner()).list().map_err(Into::into)
}

/// List the providers that are configured **and** have stored credentials.
#[tauri::command]
pub(crate) fn list_available_providers(
    db: State<'_, Database>,
) -> Result<Vec<Provider>, CommandError> {
    ProviderService::new(db.inner())
        .available()
        .map_err(Into::into)
}

/// Report whether a provider is configured and has stored credentials.
#[tauri::command]
pub(crate) fn is_provider_available(
    name: String,
    db: State<'_, Database>,
) -> Result<bool, CommandError> {
    ProviderService::new(db.inner())
        .is_available(&name)
        .map_err(Into::into)
}

/// Probe the local health of one provider (WS-A.5).
///
/// Thin translation over [`ProviderService::health`]: local-only probe (no
/// network) returning the readiness verdict, presence booleans, and a
/// `last_checked` Unix-seconds timestamp. Carries metadata only — never a
/// credential value.
#[tauri::command]
pub(crate) fn provider_health(
    name: String,
    db: State<'_, Database>,
) -> Result<ProviderHealth, CommandError> {
    ProviderService::new(db.inner())
        .health(&name)
        .map_err(Into::into)
}

/// Report the supported local runtimes ready for setup without probing them.
#[tauri::command]
pub(crate) async fn list_ready_local_providers(
    app: AppHandle,
) -> Result<Vec<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Database>();
        crate::application::local_models::ready_local_providers(db.inner())
    })
    .await
    .map_err(|_| CommandError::new(ErrorKind::Io, "Local setup status is unavailable."))
}

/// Register a new provider definition.
#[tauri::command]
pub(crate) fn create_provider(
    name: String,
    display_name: String,
    db: State<'_, Database>,
) -> Result<i64, CommandError> {
    if is_retired_cli_provider(&name)
        || name.trim() == crate::infrastructure::providers::chatgpt_plan::PROVIDER_NAME
    {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "this provider requires its dedicated setup flow",
        ));
    }
    ProviderService::new(db.inner())
        .create(&name, &display_name)
        .map_err(Into::into)
}

/// Remove a provider definition.
#[tauri::command]
pub(crate) fn remove_provider(id: i64, db: State<'_, Database>) -> Result<(), CommandError> {
    let service = ProviderService::new(db.inner());
    let existing = service.read_by_id(id)?;
    service.remove(id)?;
    if let Some(provider) = existing {
        on_connection_invalidated(&provider.name);
    }
    Ok(())
}

/// Resolve capabilities for `(connection_id, model_id)` using strict precedence:
/// `ManualOverride > ApiMetadata > BuiltInCatalog > Unknown`.
#[tauri::command]
pub(crate) fn get_model_capabilities(
    connection_id: String,
    model_id: String,
    db: State<'_, Database>,
) -> Result<ConnectionModelCapabilities, CommandError> {
    if connection_id.trim().is_empty() || model_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "connection_id and model_id are required",
        ));
    }
    Ok(resolve_model_capabilities(
        db.inner(),
        connection_id.trim(),
        model_id.trim(),
    ))
}

/// List resolved capabilities across all supported connections & models.
#[tauri::command]
pub(crate) fn list_model_capabilities(db: State<'_, Database>) -> Vec<ConnectionModelCapabilities> {
    list_all_model_capabilities(db.inner())
}

/// Persist or clear a user manual capability override for `(connection_id, model_id)`.
#[tauri::command]
pub(crate) fn set_model_capability_override(
    connection_id: String,
    model_id: String,
    override_spec: Option<ModelCapabilityOverride>,
    scope: Option<String>,
    db: State<'_, Database>,
) -> Result<ConnectionModelCapabilities, CommandError> {
    if connection_id.trim().is_empty() || model_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "connection_id and model_id are required",
        ));
    }
    if let Some(raw_scope) = scope {
        let parsed = SettingScope::parse(&raw_scope).ok_or_else(|| {
            CommandError::new(
                ErrorKind::InvalidInput,
                "setting scope must be 'personal' or 'project'",
            )
        })?;
        return set_scoped_manual_override(
            db.inner(),
            parsed,
            connection_id.trim(),
            model_id.trim(),
            override_spec,
        )
        .map_err(Into::into);
    }
    set_manual_override(
        db.inner(),
        connection_id.trim(),
        model_id.trim(),
        override_spec,
    )
    .map_err(Into::into)
}

/// Clear a manual capability override for `(connection_id, model_id)` from
/// Personal `app_settings` or active Project `.nexora/config.json`.
#[tauri::command]
pub(crate) fn clear_model_capability_override(
    connection_id: String,
    model_id: String,
    scope: Option<String>,
    db: State<'_, Database>,
) -> Result<ConnectionModelCapabilities, CommandError> {
    set_model_capability_override(connection_id, model_id, None, scope, db)
}

/// Refresh zero-token `/models` metadata from the provider API for `connection_id`.
#[tauri::command]
pub(crate) async fn refresh_provider_model_metadata(
    app: AppHandle,
    connection_id: String,
) -> Result<Vec<ConnectionModelCapabilities>, CommandError> {
    if connection_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "connection_id is required",
        ));
    }
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        refresh_connection_metadata(db.inner(), connection_id.trim())
            .map_err(|err| CommandError::new(ErrorKind::Request, err.to_string()))
    })
    .await;
    match outcome {
        Ok(res) => res,
        Err(_) => Err(CommandError::new(
            ErrorKind::Request,
            "provider metadata refresh failed",
        )),
    }
}

/// Return local-only (zero HTTP) connection discovery, freshness, and
/// credential status snapshots for all build-supported connections.
#[tauri::command]
pub(crate) async fn list_connection_discovery_states(
    app: AppHandle,
) -> Result<Vec<ConnectionDiscoverySnapshot>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Database>();
        list_discovery_snapshots(db.inner())
    })
    .await
    .map_err(|_| {
        CommandError::new(
            ErrorKind::Request,
            "connection discovery status is unavailable",
        )
    })
}

/// Run one bounded, cancellable, coalesced zero-token discovery for
/// `connection_id`, binding cached metadata strictly to the active connection
/// identity and returning a secret-free [`ConnectionDiscoveryOutcome`].
#[tauri::command]
pub(crate) async fn discover_provider_models(
    app: AppHandle,
    connection_id: String,
) -> Result<ConnectionDiscoveryOutcome, CommandError> {
    if connection_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "connection_id is required",
        ));
    }
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        discover_connection(db.inner(), connection_id.trim())
    })
    .await;
    match outcome {
        Ok(res) => Ok(res),
        Err(_) => Err(CommandError::new(
            ErrorKind::Request,
            "provider model discovery failed",
        )),
    }
}

/// Run a bounded (10s) zero-token connectivity & `/models` discovery diagnostic
/// for `connection_id` (optionally overriding `compat_url` for `openai_compat`).
///
/// Always returns a secret-free [`ConnectionTestResult`] — never echoes API
/// keys, URLs with userinfo, or raw HTTP response bodies.
#[tauri::command]
pub(crate) async fn test_provider_connection(
    app: AppHandle,
    connection_id: String,
    compat_url: Option<String>,
) -> Result<ConnectionTestResult, CommandError> {
    if connection_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorKind::InvalidInput,
            "connection_id is required",
        ));
    }
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let db = handle.state::<Database>();
        test_connection(db.inner(), connection_id.trim(), compat_url.as_deref())
    })
    .await;
    match outcome {
        Ok(res) => Ok(res),
        Err(_) => Err(CommandError::new(
            ErrorKind::Request,
            "provider connection test failed",
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use crate::application::capabilities::{
        clear_api_metadata_cache, list_all_model_capabilities, refresh_connection_metadata,
        set_manual_override, test_connection, CapabilityProvenance, ConnectionTestCategory,
        ModelCapabilityOverride, TEST_CACHE_MUTEX,
    };
    use crate::application::local_models::{clear_local_inventory_cache, local_base_url_key};
    use crate::application::settings::SettingsService;
    use crate::infrastructure::database;
    use crate::infrastructure::database::Database;
    use crate::infrastructure::providers::catalog::local::{
        LLAMACPP_NAME, LMSTUDIO_NAME, LOCAL_OPENAI_COMPAT_NAME, OLLAMA_NAME,
    };

    fn in_memory_db() -> Database {
        let mut conn = rusqlite::Connection::open_in_memory().expect("open memory db");
        database::configure(&conn).expect("configure memory db");
        database::migrate(&mut conn).expect("migrate memory db");
        Database::new(conn)
    }

    fn spawn_local_mock<F>(max_requests: usize, handler: F) -> (String, thread::JoinHandle<()>)
    where
        F: Fn(&str, &str) -> (u16, String) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let handle = thread::spawn(move || {
            for _ in 0..max_requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let raw = String::from_utf8_lossy(&buf[..n]);
                let mut parts = raw.lines().next().unwrap_or("").split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let (status, body) = handler(method, path);
                let reason = if status == 200 { "OK" } else { "Error" };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    #[test]
    fn local_refresh_and_list_capabilities_merge_provenance_without_api_key() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();
        clear_api_metadata_cache();

        let db = in_memory_db();

        // 1. Ollama: rich API metadata (ApiMetadata provenance).
        let (ollama_url, ollama_handle) = spawn_local_mock(2, |method, path| {
            if method == "GET" && path == "/api/tags" {
                (
                    200,
                    r#"{"models":[{"name":"gemma4:latest","digest":"sha256:cmd1"}]}"#.to_string(),
                )
            } else if method == "POST" && path == "/api/show" {
                (
                    200,
                    r#"{"parameters":"num_ctx 16384","model_info":{"gemma4.context_length":131072},"capabilities":["completion","tools","vision"]}"#.to_string(),
                )
            } else {
                (404, "{}".to_string())
            }
        });
        SettingsService::new(&db)
            .write(&local_base_url_key(OLLAMA_NAME), Some(&ollama_url))
            .expect("save ollama url");
        let refreshed =
            refresh_connection_metadata(&db, OLLAMA_NAME).expect("ollama refresh without api key");
        assert_eq!(refreshed.len(), 1);
        assert_eq!(refreshed[0].model_id, "gemma4:latest");
        assert_eq!(refreshed[0].context_window, Some(16_384));
        assert!(refreshed[0].supports_tools);
        assert!(refreshed[0].supports_attachments);
        assert_eq!(refreshed[0].provenance, CapabilityProvenance::ApiMetadata);
        ollama_handle.join().expect("ollama thread");

        // 2. Generic local runtime with thin `/v1/models`: must stay Unknown (never cloud BuiltInCatalog).
        let (generic_url, generic_handle) = spawn_local_mock(1, |_method, path| {
            if path == "/v1/models" {
                (200, r#"{"data":[{"id":"qwen3:8b"}]}"#.to_string())
            } else {
                (404, "{}".to_string())
            }
        });
        SettingsService::new(&db)
            .write(
                &local_base_url_key(LOCAL_OPENAI_COMPAT_NAME),
                Some(&generic_url),
            )
            .expect("save generic url");
        let thin = refresh_connection_metadata(&db, LOCAL_OPENAI_COMPAT_NAME)
            .expect("generic local refresh without api key");
        assert_eq!(thin.len(), 1);
        assert_eq!(thin[0].context_window, None);
        assert!(!thin[0].supports_tools);
        assert_eq!(thin[0].provenance, CapabilityProvenance::Unknown);
        generic_handle.join().expect("generic thread");

        // 3. Manual override on a local model takes precedence in `list_all_model_capabilities`.
        set_manual_override(
            &db,
            LOCAL_OPENAI_COMPAT_NAME,
            "qwen3:8b",
            Some(ModelCapabilityOverride {
                context_window: Some(32_768),
                supports_tools: Some(true),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("set manual override");

        let all = list_all_model_capabilities(&db);
        let ollama_cap = all
            .iter()
            .find(|c| c.connection_id == OLLAMA_NAME && c.model_id == "gemma4:latest")
            .expect("ollama model in list_all_model_capabilities");
        assert_eq!(ollama_cap.provenance, CapabilityProvenance::ApiMetadata);
        assert_eq!(ollama_cap.context_window, Some(16_384));

        let manual_cap = all
            .iter()
            .find(|c| c.connection_id == LOCAL_OPENAI_COMPAT_NAME && c.model_id == "qwen3:8b")
            .expect("generic local model in list_all_model_capabilities");
        assert_eq!(manual_cap.provenance, CapabilityProvenance::ManualOverride);
        assert_eq!(manual_cap.context_window, Some(32_768));
        assert!(manual_cap.supports_tools);

        clear_local_inventory_cache();
        clear_api_metadata_cache();
    }

    #[test]
    fn local_test_connection_returns_secret_free_diagnostics_and_actionable_hints() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();
        clear_api_metadata_cache();

        let db = in_memory_db();

        // 1. Reachable LM Studio mock returns ok=true with discovered_count.
        let (lms_url, lms_handle) = spawn_local_mock(1, |_method, path| {
            if path == "/api/v1/models" {
                (
                    200,
                    r#"{"models":[{"type":"llm","key":"qwen2.5-coder","max_context_length":32768,"capabilities":{"trained_for_tool_use":true,"vision":false,"reasoning":false}}]}"#.to_string(),
                )
            } else {
                (404, "{}".to_string())
            }
        });
        let ok = test_connection(&db, LMSTUDIO_NAME, Some(&lms_url));
        assert!(ok.ok);
        assert_eq!(ok.category, ConnectionTestCategory::Ok);
        assert_eq!(ok.discovered_count, 1);
        lms_handle.join().expect("lms thread");

        // 2. Closed loopback port returns NotRunning with actionable Ollama / llama.cpp hints.
        let closed_listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
        let closed_port = closed_listener.local_addr().expect("addr").port();
        drop(closed_listener);
        let closed_url = format!("http://127.0.0.1:{closed_port}");

        let ollama_down = test_connection(&db, OLLAMA_NAME, Some(&closed_url));
        assert!(!ollama_down.ok);
        assert_eq!(ollama_down.category, ConnectionTestCategory::NotRunning);
        assert_eq!(ollama_down.discovered_count, 0);
        assert!(ollama_down.hint.contains("ollama serve"));

        let llamacpp_down = test_connection(&db, LLAMACPP_NAME, Some(&closed_url));
        assert!(!llamacpp_down.ok);
        assert_eq!(llamacpp_down.category, ConnectionTestCategory::NotRunning);
        assert!(llamacpp_down.hint.contains("llama-server"));

        // 3. Embedded userinfo URL is rejected cleanly without echoing credentials.
        let bad = test_connection(
            &db,
            OLLAMA_NAME,
            Some("http://secretuser:topsecret@127.0.0.1:11434"),
        );
        assert!(!bad.ok);
        assert!(!bad.hint.contains("topsecret"));
        assert!(!bad.hint.contains("secretuser"));

        clear_local_inventory_cache();
        clear_api_metadata_cache();
    }
}
