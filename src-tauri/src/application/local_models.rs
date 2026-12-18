//! Local model runtime orchestration, native discovery, and digest-keyed
//! in-memory inventory cache (Stage 12).
//!
//! - Keeps discovered models strictly in memory (no SQLite migration); only
//!   endpoint URL, timeout, and manual capability overrides persist in
//!   `app_settings`.
//! - Retains the last-good in-memory inventory whenever a refresh fails.
//! - Permits keyless execution ONLY for dedicated `is_local` providers whose
//!   effective endpoint is a validated explicit loopback URL.

#![allow(clippy::doc_markdown)]

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use nexora_core::provider::{ExecutorError, SharedExecutor};

use crate::infrastructure::database::Database;
use crate::infrastructure::providers::catalog::local::{
    find_local_provider, is_local_provider, LLAMACPP_NAME, LMSTUDIO_NAME, LOCAL_OPENAI_COMPAT_NAME,
    LOCAL_PROVIDERS, OLLAMA_NAME,
};
use crate::infrastructure::providers::local::setup_evidence;
use crate::infrastructure::providers::local::{
    build_local_executor, clamp_local_inference_timeout, generic, is_validated_loopback_endpoint,
    llamacpp, lmstudio, ollama, validate_local_endpoint, DiscoveredLocalModel, LocalDiscoveryError,
    LocalEndpointError, ValidatedLocalEndpoint,
};
use crate::infrastructure::providers::metadata::ApiModelMetadata;
use crate::infrastructure::providers::transport::TransportProbeError;

use super::capabilities::{
    cache_api_metadata, manual_tools_overrides_for_connection, ConnectionTestCategory,
    ConnectionTestResult,
};
use super::providers::ProviderService;
use super::settings::SettingsService;

/// Return the `app_settings` key storing an optional custom base URL for a
/// local provider identity (e.g. `local.ollama.base_url`).
#[must_use]
pub(crate) fn local_base_url_key(provider: &str) -> String {
    format!("local.{provider}.base_url")
}

/// Return the `app_settings` key storing an optional inference timeout in
/// seconds for a local provider identity (e.g. `local.ollama.timeout_secs`).
#[must_use]
pub(crate) fn local_timeout_secs_key(provider: &str) -> String {
    format!("local.{provider}.timeout_secs")
}

/// Resolve and validate the effective endpoint for a local provider identity.
///
/// Uses `local.<provider>.base_url` from `app_settings` when configured,
/// otherwise falls back to the runtime's default loopback URL (`11434`,
/// `1234`, `8080`). `local_openai_compatible` has no default URL and requires
/// an explicit configured endpoint.
pub(crate) fn effective_local_endpoint(
    db: &Database,
    provider: &str,
) -> Result<ValidatedLocalEndpoint, LocalEndpointError> {
    validate_local_endpoint(&effective_local_base_url(db, provider)?)
}

fn effective_local_base_url(db: &Database, provider: &str) -> Result<String, LocalEndpointError> {
    let descriptor = find_local_provider(provider).ok_or(LocalEndpointError::InvalidSyntax)?;
    let configured = SettingsService::new(db)
        .read(&local_base_url_key(provider))
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    configured
        .or_else(|| descriptor.default_base_url.map(str::to_owned))
        .ok_or(LocalEndpointError::EmptyOrTooLong)
}

/// True when the user configured a custom base URL, timeout, or manual
/// `supports_tools` override for `provider` in `app_settings`.
#[must_use]
pub(crate) fn has_custom_local_settings(db: &Database, provider: &str) -> bool {
    let settings = SettingsService::new(db);
    let has_url = settings
        .read(&local_base_url_key(provider))
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let has_timeout = settings
        .read(&local_timeout_secs_key(provider))
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let has_tools_override = !manual_tools_overrides_for_connection(db, provider).is_empty();
    has_url || has_timeout || has_tools_override
}

/// Resolve the effective inference timeout for a local provider identity
/// (default `300s`, clamped up to `600s`).
#[must_use]
pub(crate) fn effective_local_timeout(db: &Database, provider: &str) -> Duration {
    let configured_secs = SettingsService::new(db)
        .read(&local_timeout_secs_key(provider))
        .ok()
        .flatten()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|&secs| secs > 0);
    clamp_local_inference_timeout(configured_secs.map(Duration::from_secs))
}

/// True ONLY when `provider` is a dedicated `is_local` identity AND its
/// effective endpoint is a validated explicit loopback URL.
///
/// Remote `openai_compat` and non-loopback `local_openai_compatible` endpoints
/// ALWAYS return `false`.
#[must_use]
pub(crate) fn is_keyless_eligible(db: &Database, provider: &str) -> bool {
    if !is_local_provider(provider) {
        return false;
    }
    effective_local_endpoint(db, provider).is_ok_and(|ep| ep.is_loopback)
}

/// Build a validated dynamic local executor for `provider` from `app_settings`.
pub(crate) fn build_local_executor_for(
    db: &Database,
    provider: &str,
) -> Result<SharedExecutor, LocalEndpointError> {
    let endpoint = effective_local_endpoint(db, provider)?;
    let timeout = effective_local_timeout(db, provider);
    let tools_overrides = manual_tools_overrides_for_connection(db, provider);
    build_local_executor(provider, &endpoint, Some(timeout), tools_overrides)
        .ok_or(LocalEndpointError::InvalidSyntax)
}

#[derive(Debug, Clone)]
struct CachedLocalInventory {
    models: Vec<DiscoveredLocalModel>,
    #[allow(dead_code)]
    refreshed_at: Instant,
}

#[derive(Default)]
struct LocalInventoryState {
    /// Last-good discovered models per `connection_id`.
    inventories: HashMap<String, CachedLocalInventory>,
    /// Digest-keyed cache for Ollama `/api/show` enrichment responses.
    ollama_show_cache: HashMap<String, ApiModelMetadata>,
}

fn inventory_state() -> &'static Mutex<LocalInventoryState> {
    static STATE: OnceLock<Mutex<LocalInventoryState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(LocalInventoryState::default()))
}

/// Invalidate setup proof only when probing the actual saved endpoint.
pub(crate) fn begin_setup_probe(
    db: &Database,
    provider: &str,
    url_override: Option<&str>,
) -> Option<setup_evidence::Probe> {
    let generation = setup_evidence::current_generation(provider)?;
    let saved = effective_local_base_url(db, provider).ok()?;
    if url_override
        .map(str::trim)
        .filter(|endpoint| !endpoint.is_empty())
        .is_some_and(|endpoint| !setup_evidence::same_endpoint(endpoint, &saved))
    {
        return None;
    }
    setup_evidence::begin_probe(provider, generation)
}

fn local_setup_ready(
    provider: &str,
    endpoint: &str,
    has_credential: impl FnOnce() -> bool,
) -> bool {
    is_validated_loopback_endpoint(endpoint)
        || setup_evidence::verified_with_key(provider, endpoint, has_credential)
}

/// Setup projection only; never contacts a server or resolves DNS. External
/// endpoints require a matching native validation receipt and trusted key
/// presence. No credential material is exposed to the UI or logged.
pub(crate) fn ready_local_providers(db: &Database) -> Vec<String> {
    let providers = ProviderService::new(db);
    LOCAL_PROVIDERS
        .iter()
        .filter_map(|descriptor| {
            let name = descriptor.name;
            providers.read_by_name(name).ok()??;
            let endpoint = effective_local_base_url(db, name).ok()?;
            local_setup_ready(name, &endpoint, || {
                ProviderService::has_credentials(name).unwrap_or(false)
            })
            .then(|| name.to_string())
        })
        .collect()
}

/// Return the last-good in-memory discovered models for `connection_id`.
#[must_use]
pub(crate) fn cached_local_models(connection_id: &str) -> Vec<DiscoveredLocalModel> {
    let guard = inventory_state()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard
        .inventories
        .get(connection_id)
        .map(|inv| inv.models.clone())
        .unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn clear_local_inventory_cache() {
    let mut guard = inventory_state()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard.inventories.clear();
    guard.ollama_show_cache.clear();
}

/// Discover models from a local runtime endpoint, updating the in-memory
/// inventory and capability metadata cache on success while preserving the
/// last-good inventory on failure.
pub(crate) fn discover_and_cache_local_models(
    connection_id: &str,
    raw_base_url: &str,
    credential: Option<&str>,
) -> Result<Vec<ApiModelMetadata>, LocalDiscoveryError> {
    let validated =
        validate_local_endpoint(raw_base_url).map_err(LocalDiscoveryError::InvalidEndpoint)?;

    let effective_cred = credential.filter(|c| !c.is_empty());
    if !validated.is_loopback && effective_cred.is_none() {
        return Err(LocalDiscoveryError::AuthFailed);
    }

    let discovered = match connection_id {
        OLLAMA_NAME => {
            let mut show_cache = {
                let guard = inventory_state()
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard.ollama_show_cache.clone()
            };
            let result =
                ollama::discover_ollama_models(&validated, effective_cred, &mut show_cache);
            if result.is_ok() {
                let mut guard = inventory_state()
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard.ollama_show_cache = show_cache;
            }
            result?
        }
        LMSTUDIO_NAME => lmstudio::discover_lmstudio_models(&validated, effective_cred)?,
        LLAMACPP_NAME => llamacpp::discover_llamacpp_models(&validated, effective_cred)?,
        LOCAL_OPENAI_COMPAT_NAME => {
            generic::discover_generic_local_models(&validated, effective_cred)?
        }
        _ => {
            return Err(LocalDiscoveryError::InvalidEndpoint(
                LocalEndpointError::InvalidSyntax,
            ))
        }
    };

    let metadata: Vec<ApiModelMetadata> = discovered.iter().map(|m| m.metadata.clone()).collect();
    {
        let mut guard = inventory_state()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.inventories.insert(
            connection_id.to_string(),
            CachedLocalInventory {
                models: discovered,
                refreshed_at: Instant::now(),
            },
        );
    }
    cache_api_metadata(connection_id, &metadata);
    Ok(metadata)
}

/// Refresh a local provider connection using its configured (or default)
/// endpoint and optional credential.
pub(crate) fn refresh_local_connection(
    db: &Database,
    connection_id: &str,
    credential: Option<&str>,
    setup_probe: Option<setup_evidence::Probe>,
) -> Result<Vec<ApiModelMetadata>, ExecutorError> {
    let endpoint =
        effective_local_endpoint(db, connection_id).map_err(|_| ExecutorError::InvalidRequest)?;
    let models = discover_and_cache_local_models(connection_id, &endpoint.base_url, credential)
        .map_err(map_discovery_error_to_executor)?;
    if let Some(probe) = setup_probe {
        setup_evidence::record_success(&probe, &endpoint.base_url, &endpoint.base_url);
    }
    Ok(models)
}

fn map_discovery_error_to_executor(err: LocalDiscoveryError) -> ExecutorError {
    match err {
        LocalDiscoveryError::InvalidEndpoint(_) => ExecutorError::InvalidRequest,
        LocalDiscoveryError::AuthFailed | LocalDiscoveryError::HttpStatus(401 | 403) => {
            ExecutorError::Authentication
        }
        LocalDiscoveryError::Transport(TransportProbeError::Cancelled) => ExecutorError::Cancelled,
        LocalDiscoveryError::Transport(_) => ExecutorError::Network,
        LocalDiscoveryError::HttpStatus(429) => ExecutorError::RateLimited {
            retry_after_secs: None,
        },
        LocalDiscoveryError::HttpStatus(500..=599) => ExecutorError::ProviderUnavailable,
        LocalDiscoveryError::HttpStatus(_) => ExecutorError::Failure,
        LocalDiscoveryError::UnexpectedResponse => ExecutorError::UnexpectedResponse,
    }
}

fn local_not_running_hint(connection_id: &str) -> &'static str {
    match connection_id {
        OLLAMA_NAME => "Local server not reachable — start `ollama serve` and retry.",
        LMSTUDIO_NAME => "Local server not reachable — start the LM Studio local server and retry.",
        LLAMACPP_NAME => "Local server not reachable — start `llama-server` and retry.",
        _ => "Local server not reachable — verify the local runtime is running and listening.",
    }
}

fn classify_local_discovery_error(
    connection_id: &str,
    err: LocalDiscoveryError,
) -> (ConnectionTestCategory, &'static str) {
    match err {
        LocalDiscoveryError::InvalidEndpoint(_) => (
            ConnectionTestCategory::HttpError,
            "Local endpoint URL is invalid. Use loopback http:// or verified https:// with no userinfo or fragment.",
        ),
        LocalDiscoveryError::AuthFailed | LocalDiscoveryError::HttpStatus(401 | 403) => (
            ConnectionTestCategory::AuthFailed,
            "Authentication required for non-loopback endpoint or rejected by server (HTTP 401/403).",
        ),
        LocalDiscoveryError::Transport(TransportProbeError::NotRunning) => (
            ConnectionTestCategory::NotRunning,
            local_not_running_hint(connection_id),
        ),
        LocalDiscoveryError::Transport(TransportProbeError::Timeout) => (
            ConnectionTestCategory::Timeout,
            "Local runtime probe timed out. Check that the server is responsive.",
        ),
        LocalDiscoveryError::Transport(TransportProbeError::TlsError) => (
            ConnectionTestCategory::TlsError,
            "TLS handshake failed for local/remote endpoint.",
        ),
        LocalDiscoveryError::Transport(
            TransportProbeError::DnsOrProxy | TransportProbeError::Cancelled,
        ) => (
            ConnectionTestCategory::DnsOrProxy,
            "Could not reach endpoint through network or DNS.",
        ),
        LocalDiscoveryError::HttpStatus(_) => (
            ConnectionTestCategory::HttpError,
            "Local runtime returned an unexpected HTTP error status.",
        ),
        LocalDiscoveryError::UnexpectedResponse | LocalDiscoveryError::Transport(TransportProbeError::ResponseTooLarge) => (
            ConnectionTestCategory::HttpError,
            "Local runtime responded, but the model listing payload was invalid JSON.",
        ),
    }
}

/// Probe a local runtime connection and return a secret-free
/// [`ConnectionTestResult`] with actionable diagnostics.
pub(crate) fn test_local_connection(
    db: &Database,
    connection_id: &str,
    url_override: Option<&str>,
    credential: Option<&str>,
    setup_probe: Option<setup_evidence::Probe>,
) -> ConnectionTestResult {
    let started = Instant::now();
    let elapsed_ms = || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    let raw_url = match url_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(override_url) => override_url.to_string(),
        None => match effective_local_endpoint(db, connection_id) {
            Ok(ep) => ep.base_url,
            Err(err) => {
                let (category, hint) = classify_local_discovery_error(
                    connection_id,
                    LocalDiscoveryError::InvalidEndpoint(err),
                );
                return ConnectionTestResult {
                    ok: false,
                    latency_ms: elapsed_ms(),
                    discovered_count: 0,
                    category,
                    hint: hint.to_string(),
                };
            }
        },
    };

    match discover_and_cache_local_models(connection_id, &raw_url, credential) {
        Ok(models) => {
            if let (Some(probe), Ok(saved)) =
                (setup_probe, effective_local_base_url(db, connection_id))
            {
                setup_evidence::record_success(&probe, &raw_url, &saved);
            }
            let count = models.len();
            ConnectionTestResult {
                ok: true,
                latency_ms: elapsed_ms(),
                discovered_count: count,
                category: ConnectionTestCategory::Ok,
                hint: format!("Connected ({count} local models discovered)."),
            }
        }
        Err(err) => {
            let (category, hint) = classify_local_discovery_error(connection_id, err);
            ConnectionTestResult {
                ok: false,
                latency_ms: elapsed_ms(),
                discovered_count: 0,
                category,
                hint: hint.to_string(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn setup_readiness_requires_exact_remote_validation_and_key_presence() {
        const LOCAL: &str = LLAMACPP_NAME;
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let saved = "https://configured.example/v1";
        let changed = "https://different.example/v1";
        let db = database::in_memory_database();
        SettingsService::new(&db)
            .write(&local_base_url_key(LOCAL), Some(saved))
            .unwrap();

        assert!(local_setup_ready(LOCAL, "http://127.0.0.1:11434", || {
            panic!("loopback must not query credential storage")
        }));
        assert!(!local_setup_ready(LOCAL, saved, || {
            panic!("unverified endpoint must not query credential storage")
        }));
        let generation = setup_evidence::current_generation(LOCAL).expect("stable test proof");
        let probe = setup_evidence::begin_probe(LOCAL, generation).expect("start test proof");
        setup_evidence::record_success(&probe, saved, saved);
        assert!(!local_setup_ready(LOCAL, changed, || {
            panic!("changed endpoint must not query credential storage")
        }));
        assert!(!local_setup_ready(LOCAL, saved, || false));
        assert!(local_setup_ready(LOCAL, saved, || true));
        assert!(begin_setup_probe(&db, LOCAL, Some(changed)).is_none());
        assert!(local_setup_ready(LOCAL, saved, || true));
        let _failed = begin_setup_probe(&db, LOCAL, Some(saved)).expect("saved endpoint test");
        assert!(!local_setup_ready(LOCAL, saved, || true));
        let probe = begin_setup_probe(&db, LOCAL, None).expect("recheck saved endpoint");
        setup_evidence::record_success(&probe, saved, saved);
        assert!(!local_setup_ready(LOCAL, saved, || {
            let _changed = setup_evidence::begin_mutation(LOCAL);
            true
        }));
    }

    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    use nexora_core::provider::{
        AiMessage, AiRequest, AiRole, CancellationToken, CredentialError, CredentialSource,
        ExecutorRegistry, ProviderExecutor,
    };

    use crate::application::execution::{ExecutionSources, RequestError, RequestExecutionService};
    use crate::application::providers::ProviderService;
    use crate::infrastructure::database;
    use crate::infrastructure::providers::local::{
        is_valid_local_model_id, validate_local_endpoint, LocalEndpointError,
    };
    use crate::infrastructure::providers::openai::{CompatConfig, OpenAiExecutor};
    use crate::infrastructure::providers::transport::{Credential, HttpClient, PostRequest};

    use crate::application::capabilities::TEST_CACHE_MUTEX as LOCAL_TEST_LOCK;

    fn in_memory_db() -> Database {
        let mut conn = rusqlite::Connection::open_in_memory().expect("open memory db");
        database::configure(&conn).expect("configure memory db");
        database::migrate(&mut conn).expect("migrate memory db");
        Database::new(conn)
    }

    struct EmptyCreds;
    impl CredentialSource for EmptyCreds {
        fn exists(&self, _provider: &str) -> Result<bool, CredentialError> {
            Ok(false)
        }
        fn read(&self, _provider: &str) -> Result<Option<String>, CredentialError> {
            Ok(None)
        }
    }

    /// Minimal mock HTTP/1.1 server for deterministic local-runtime tests.
    fn spawn_mock_http_server<F>(
        max_requests: usize,
        handler: F,
    ) -> (String, thread::JoinHandle<()>)
    where
        F: Fn(&str, &str, &str) -> (u16, &'static str, String) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let handle = thread::spawn(move || {
            for _ in 0..max_requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = vec![0u8; 16_384];
                let n = stream.read(&mut buf).unwrap_or(0);
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let mut lines = raw.lines();
                let request_line = lines.next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let (status, content_type, body) = handler(method, path, &raw);
                let reason = match status {
                    200 => "OK",
                    401 => "Unauthorized",
                    404 => "Not Found",
                    500 => "Internal Server Error",
                    _ => "Error",
                };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    #[test]
    fn local_discovery_does_not_turn_thinking_support_into_graded_effort() {
        use crate::application::capabilities::{resolve_model_capabilities, CapabilityProvenance};
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let db = in_memory_db();
        let model = "local-fixture-thinking";
        let (base_url, handle) = spawn_mock_http_server(3, |_method, path, _raw| {
            let body = match path {
                "/api/tags" => {
                    r#"{"models":[{"name":"local-fixture-thinking","digest":"stage16-thinking-fixture"}]}"#
                }
                "/api/show" => {
                    r#"{"capabilities":["completion"],"thinking":{"values":[false,true]}}"#
                }
                "/api/v1/models" => {
                    r#"{"models":[{"type":"llm","key":"local-fixture-thinking","capabilities":{"reasoning":true,"vision":false}}]}"#
                }
                _ => unreachable!("unexpected request path {path}"),
            };
            (200, "application/json", body.to_owned())
        });
        let discovered: Vec<_> = [OLLAMA_NAME, LMSTUDIO_NAME]
            .into_iter()
            .map(|conn| {
                let metadata = discover_and_cache_local_models(conn, &base_url, None)
                    .expect("loopback discovery");
                (conn, metadata, resolve_model_capabilities(&db, conn, model))
            })
            .collect();
        handle.join().expect("fixture server");
        for (conn, raw, resolved) in discovered {
            assert_eq!(raw[0].supports_thinking, Some(true), "{conn}");
            assert_eq!(raw[0].supported_efforts, None, "{conn}");
            assert_eq!(raw[0].supports_attachments, None, "{conn}");
            assert!(resolved.supports_thinking, "{conn}");
            assert!(resolved.supported_efforts.is_empty(), "{conn}");
            assert_eq!(
                resolved.field_sources.supports_thinking,
                CapabilityProvenance::ApiMetadata,
                "{conn}"
            );
            assert_eq!(
                resolved.field_sources.supported_efforts,
                CapabilityProvenance::Unknown,
                "{conn}"
            );
            assert_eq!(
                resolved.field_sources.supports_attachments,
                CapabilityProvenance::Unknown,
                "{conn}"
            );
        }
    }

    #[test]
    fn ollama_discovery_enriches_num_ctx_capabilities_and_caches_by_digest() {
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();

        let show_calls = Arc::new(AtomicUsize::new(0));
        let digest_phase = Arc::new(AtomicUsize::new(0));
        let show_calls_srv = Arc::clone(&show_calls);
        let digest_phase_srv = Arc::clone(&digest_phase);

        // 3 discovery rounds:
        // Round 1: /api/tags + /api/show (digest-v1, num_ctx 8192 < 131072 -> 8192)
        // Round 2: /api/tags only (same digest-v1 -> cache hit, 0 /api/show calls!)
        // Round 3: /api/tags + /api/show (digest-v2 -> cache miss, new num_ctx 32768)
        let (base_url, handle) = spawn_mock_http_server(5, move |method, path, _raw| {
            if method == "GET" && path == "/api/tags" {
                let phase = digest_phase_srv.load(Ordering::SeqCst);
                let digest = if phase < 2 {
                    "sha256:aaa111"
                } else {
                    "sha256:bbb222"
                };
                let body = format!(
                    r#"{{"models":[
                        {{"name":"gemma4:latest","model":"gemma4:latest","digest":"{digest}"}},
                        {{"name":"../evil/model","model":"../evil/model","digest":"sha256:bad"}}
                    ]}}"#
                );
                (200, "application/json", body)
            } else if method == "POST" && path == "/api/show" {
                let count = show_calls_srv.fetch_add(1, Ordering::SeqCst);
                let num_ctx = if count == 0 { 8192 } else { 32768 };
                let body = format!(
                    r#"{{
                        "parameters": "temperature 0.7\nnum_ctx {num_ctx}",
                        "model_info": {{ "gemma4.context_length": 131072 }},
                        "capabilities": ["completion", "thinking", "vision", "tools"],
                        "thinking": {{ "values": [false, true], "default": true }}
                    }}"#
                );
                (200, "application/json", body)
            } else {
                (404, "application/json", "{}".to_string())
            }
        });

        // Round 1: populates cache, filters malicious model ID.
        let r1 = discover_and_cache_local_models(OLLAMA_NAME, &base_url, None).expect("round 1");
        assert_eq!(r1.len(), 1);
        assert_eq!(r1[0].model_id, "gemma4:latest");
        assert_eq!(r1[0].context_window, Some(8192));
        assert_eq!(r1[0].supports_tools, Some(true));
        assert_eq!(r1[0].supports_thinking, Some(true));
        assert_eq!(r1[0].supports_attachments, Some(true));
        assert_eq!(show_calls.load(Ordering::SeqCst), 1);

        // Round 2: same digest -> cache hit (no additional /api/show call).
        digest_phase.store(1, Ordering::SeqCst);
        let r2 = discover_and_cache_local_models(OLLAMA_NAME, &base_url, None).expect("round 2");
        assert_eq!(r2[0].context_window, Some(8192));
        assert_eq!(show_calls.load(Ordering::SeqCst), 1);

        // Round 3: changed digest -> forces /api/show refresh.
        digest_phase.store(2, Ordering::SeqCst);
        let r3 = discover_and_cache_local_models(OLLAMA_NAME, &base_url, None).expect("round 3");
        assert_eq!(r3[0].context_window, Some(32768));
        assert_eq!(show_calls.load(Ordering::SeqCst), 2);

        handle.join().expect("server thread");
    }

    #[test]
    fn lmstudio_filters_embedding_prefers_loaded_ctx_and_falls_back_to_v1_models() {
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();

        let (base_url, handle) = spawn_mock_http_server(1, move |_method, path, _raw| {
            assert_eq!(path, "/api/v1/models");
            let body = r#"{
                "models": [
                    {
                        "type": "embedding",
                        "key": "text-embedding-nomic",
                        "max_context_length": 8192
                    },
                    {
                        "type": "llm",
                        "key": "qwen2.5-coder-7b-instruct",
                        "display_name": "Qwen2.5 Coder 7B",
                        "max_context_length": 32768,
                        "loaded_instances": [{ "id": "i1", "config": { "context_length": 8192 } }],
                        "capabilities": { "vision": false, "trained_for_tool_use": true, "reasoning": false }
                    },
                    {
                        "type": "llm",
                        "key": "unloaded-reasoner",
                        "max_context_length": 65536,
                        "loaded_instances": [],
                        "capabilities": { "vision": true, "trained_for_tool_use": false, "reasoning": true }
                    }
                ]
            }"#;
            (200, "application/json", body.to_string())
        });

        let models =
            discover_and_cache_local_models(LMSTUDIO_NAME, &base_url, None).expect("lmstudio v1");
        assert_eq!(models.len(), 2, "embedding model must be filtered out");
        assert_eq!(models[0].model_id, "qwen2.5-coder-7b-instruct");
        assert_eq!(models[0].context_window, Some(8192));
        assert_eq!(models[0].supports_tools, Some(true));
        assert_eq!(models[0].supports_thinking, Some(false));
        assert_eq!(models[0].supports_attachments, None);

        assert_eq!(models[1].model_id, "unloaded-reasoner");
        assert_eq!(models[1].context_window, Some(65536));
        assert_eq!(models[1].supports_tools, Some(false));
        assert_eq!(models[1].supports_thinking, Some(true));
        assert_eq!(models[1].supports_attachments, Some(true));
        handle.join().expect("server thread");

        // Fallback test: /api/v1/models returns 404 -> falls back to /v1/models.
        let (fb_url, fb_handle) = spawn_mock_http_server(2, move |_method, path, _raw| {
            if path == "/api/v1/models" {
                (404, "application/json", "{}".to_string())
            } else {
                assert_eq!(path, "/v1/models");
                (
                    200,
                    "application/json",
                    r#"{"data":[{"id":"fallback-llm"}]}"#.to_string(),
                )
            }
        });
        let fb_models =
            discover_and_cache_local_models(LMSTUDIO_NAME, &fb_url, None).expect("fallback");
        assert_eq!(fb_models.len(), 1);
        assert_eq!(fb_models[0].model_id, "fallback-llm");
        fb_handle.join().expect("fallback server");
    }

    #[test]
    fn llamacpp_discovers_v1_models_and_props_n_ctx() {
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();

        let (base_url, handle) = spawn_mock_http_server(2, move |_method, path, _raw| {
            if path == "/v1/models" {
                (
                    200,
                    "application/json",
                    r#"{"data":[{"id":"llama-3.3-8b-q4"}]}"#.to_string(),
                )
            } else if path == "/props" {
                (
                    200,
                    "application/json",
                    r#"{"total_slots":4,"default_generation_settings":{"n_ctx":16384,"n_predict":-1}}"#
                        .to_string(),
                )
            } else {
                (404, "application/json", "{}".to_string())
            }
        });

        let models =
            discover_and_cache_local_models(LLAMACPP_NAME, &base_url, None).expect("llamacpp");
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model_id, "llama-3.3-8b-q4");
        assert_eq!(models[0].context_window, Some(16384));
        assert_eq!(models[0].supports_tools, None);
        handle.join().expect("server thread");
    }

    #[test]
    fn generic_local_discovers_v1_models_and_keeps_last_good_on_failure() {
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();

        let (base_url, handle) = spawn_mock_http_server(2, move |_method, path, _raw| {
            assert_eq!(path, "/v1/models");
            (
                200,
                "application/json",
                r#"{"data":[{"id":"vllm-local-7b","context_length":32768}]}"#.to_string(),
            )
        });
        // First request succeeds and populates in-memory inventory.
        let ok = discover_and_cache_local_models(LOCAL_OPENAI_COMPAT_NAME, &base_url, None)
            .expect("generic local discovery");
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].model_id, "vllm-local-7b");
        assert_eq!(cached_local_models(LOCAL_OPENAI_COMPAT_NAME).len(), 1);

        // Second request fails against an unreachable port -> last-good inventory is preserved.
        let err =
            discover_and_cache_local_models(LOCAL_OPENAI_COMPAT_NAME, "http://127.0.0.1:1", None);
        assert!(err.is_err());
        let kept = cached_local_models(LOCAL_OPENAI_COMPAT_NAME);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].model_id, "vllm-local-7b");
        drop(handle);
    }

    #[test]
    fn endpoint_validation_and_malicious_model_ids() {
        // Explicit loopback HTTP & HTTPS allowed.
        assert!(
            validate_local_endpoint("http://127.0.0.1:11434")
                .expect("v4 loopback")
                .is_loopback
        );
        assert!(
            validate_local_endpoint("http://localhost:1234")
                .expect("localhost")
                .is_loopback
        );
        assert!(
            validate_local_endpoint("http://[::1]:8080")
                .expect("v6 loopback")
                .is_loopback
        );
        assert!(
            validate_local_endpoint("https://127.0.0.1:8443")
                .expect("https loopback")
                .is_loopback
        );

        // Non-loopback plain HTTP rejected.
        assert_eq!(
            validate_local_endpoint("http://192.168.1.50:11434").unwrap_err(),
            LocalEndpointError::InsecureNonLoopbackHttp
        );
        assert_eq!(
            validate_local_endpoint("http://example.com:11434").unwrap_err(),
            LocalEndpointError::InsecureNonLoopbackHttp
        );
        // Non-loopback private/RFC1918 HTTPS rejected by SSRF/DNS policy.
        assert_eq!(
            validate_local_endpoint("https://192.168.1.50:11434").unwrap_err(),
            LocalEndpointError::BlockedOrUnresolvableHost
        );
        assert_eq!(
            validate_local_endpoint("https://169.254.169.254").unwrap_err(),
            LocalEndpointError::BlockedOrUnresolvableHost
        );
        // Userinfo and fragments rejected.
        assert_eq!(
            validate_local_endpoint("http://user:pass@127.0.0.1:11434").unwrap_err(),
            LocalEndpointError::UserinfoForbidden
        );
        assert_eq!(
            validate_local_endpoint("http://127.0.0.1:11434#frag").unwrap_err(),
            LocalEndpointError::FragmentForbidden
        );

        // Malicious model IDs rejected.
        assert!(is_valid_local_model_id("gemma4:latest"));
        assert!(is_valid_local_model_id("qwen2.5-coder-7b-instruct"));
        assert!(!is_valid_local_model_id(""));
        assert!(!is_valid_local_model_id("../etc/passwd"));
        assert!(!is_valid_local_model_id("foo/bar"));
        assert!(!is_valid_local_model_id("foo\\bar"));
        assert!(!is_valid_local_model_id("model\nname"));
        assert!(!is_valid_local_model_id(&"a".repeat(257)));
    }

    #[test]
    fn keyless_execution_allowed_only_for_local_loopback_and_omits_auth_header() {
        let db = in_memory_db();
        ProviderService::new(&db)
            .create(OLLAMA_NAME, "Ollama")
            .expect("create ollama");
        ProviderService::new(&db)
            .create("openai_compat", "OpenAI Compatible")
            .expect("create openai_compat");
        crate::application::compat::CompatEndpointService::new(&db)
            .write_config(&CompatConfig {
                base_url: "https://api.example.com/v1/chat/completions".to_string(),
                model: "remote-model".to_string(),
                organization: None,
                headers: Vec::new(),
                supports_tools: true,
            })
            .expect("write compat config");

        let sources = ExecutionSources::with_test_sources(
            Arc::new(ExecutorRegistry::new()),
            Arc::new(EmptyCreds),
        );
        let service = RequestExecutionService::with_sources(&db, sources);

        // 1. Local loopback provider resolves keyless credential (empty string).
        assert_eq!(
            service
                .resolve_credential(OLLAMA_NAME)
                .expect("ollama keyless"),
            ""
        );

        // 2. Remote `openai_compat` STILL requires credentials (regression guard).
        assert!(matches!(
            service.resolve_credential("openai_compat"),
            Err(RequestError::MissingCredentials { .. })
        ));

        // 3. Even a local provider configured with a non-loopback endpoint rejects keyless.
        assert!(!is_keyless_eligible(&db, "openai_compat"));
        SettingsService::new(&db)
            .write(
                &local_base_url_key(LOCAL_OPENAI_COMPAT_NAME),
                Some("https://192.168.1.5:8443"),
            )
            .expect("write invalid lan url");
        assert!(!is_keyless_eligible(&db, LOCAL_OPENAI_COMPAT_NAME));

        // 4. Keyless local OpenAiExecutor sends NO Authorization header on the wire.
        let saw_auth = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw_auth_srv = Arc::clone(&saw_auth);
        let (base_url, handle) = spawn_mock_http_server(1, move |_method, path, raw| {
            assert_eq!(path, "/v1/chat/completions");
            if raw.to_ascii_lowercase().contains("\nauthorization:") {
                saw_auth_srv.store(true, Ordering::SeqCst);
            }
            (
                200,
                "application/json",
                r#"{"model":"gemma4:latest","choices":[{"message":{"role":"assistant","content":"hi"}}]}"#
                    .to_string(),
            )
        });
        let exec = OpenAiExecutor::local(
            OLLAMA_NAME,
            format!("{base_url}/v1/chat/completions"),
            None,
            true,
        );
        let req = AiRequest {
            provider: OLLAMA_NAME.to_string(),
            model: "gemma4:latest".to_string(),
            messages: Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "hello".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };
        let resp = exec
            .execute(&req, "", &CancellationToken::new())
            .expect("keyless local execution");
        assert_eq!(resp.content, "hi");
        assert!(
            !saw_auth.load(Ordering::SeqCst),
            "keyless local request must NOT send an Authorization header"
        );
        handle.join().expect("server thread");

        // 5. Non-local OpenAiExecutor rejects empty credential fail-closed.
        let remote_exec = OpenAiExecutor::compatible(
            "openai_compat",
            "https://api.example.com/v1/chat/completions".to_string(),
        );
        assert!(matches!(
            remote_exec.execute(&req, "", &CancellationToken::new()),
            Err(ExecutorError::Authentication)
        ));
    }

    #[test]
    fn inter_chunk_stream_idle_timeout_applies_only_after_first_sse_line() {
        // Server delays 150ms BEFORE first SSE line (exceeds 80ms inter-chunk idle timeout,
        // proving inter-chunk timeout is NOT armed before first SSE line), then emits
        // first SSE line and stalls for 250ms -> trips 80ms inter-chunk timeout!
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
                );
                let _ = stream.flush();
                // Wait 150ms BEFORE sending the first SSE line (> 80ms idle limit).
                thread::sleep(Duration::from_millis(150));
                let _ = stream.write_all(b"data: {\"ok\":true}\n\n");
                let _ = stream.flush();
                // Now stall 300ms AFTER the first SSE line -> must trip 80ms idle timeout.
                thread::sleep(Duration::from_millis(300));
            }
        });

        let client = HttpClient::with_connect_timeout(Duration::from_secs(3));
        let token = CancellationToken::new();
        let mut frames = Vec::new();
        let res = client.post_stream_with_idle_timeout::<()>(
            &token,
            &PostRequest {
                url: format!("http://127.0.0.1:{port}/v1/chat/completions"),
                credential: Credential::None,
                extra_headers: &[],
                extra_headers_owned: &[],
                body: b"{}",
                timeout: Some(Duration::from_secs(5)),
            },
            Some(Duration::from_millis(80)),
            &mut |frame| {
                frames.push(frame.data);
                Ok(())
            },
        );
        // First frame MUST have arrived (proving 150ms pre-first-line wait did not trip 80ms idle),
        // and the subsequent 300ms stall MUST have aborted with Network error.
        assert_eq!(frames.len(), 1);
        assert!(res.is_err());
        let _ = handle.join();
    }

    #[test]
    fn local_discovery_and_inference_do_not_follow_302_redirects() {
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();

        let target_hits = Arc::new(AtomicUsize::new(0));
        let target_hits_srv = Arc::clone(&target_hits);
        let (target_url, target_handle) = spawn_mock_http_server(1, move |_method, _path, _raw| {
            target_hits_srv.fetch_add(1, Ordering::SeqCst);
            (200, "application/json", r#"{"models":[]}"#.to_string())
        });

        let redirect_listener = TcpListener::bind("127.0.0.1:0").expect("bind redirect server");
        let redirect_port = redirect_listener.local_addr().expect("addr").port();
        let target_location = format!("{target_url}/api/tags");
        let redirect_handle = thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = redirect_listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {target_location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        let redirect_base = format!("http://127.0.0.1:{redirect_port}");

        // 1. Discovery probe must NOT follow 302 redirect.
        let disc_err = discover_and_cache_local_models(OLLAMA_NAME, &redirect_base, None)
            .expect_err("302 redirect must not succeed");
        assert_eq!(disc_err, LocalDiscoveryError::HttpStatus(302));

        // 2. Inference POST must NOT follow 302 redirect.
        let exec = OpenAiExecutor::local(
            OLLAMA_NAME,
            format!("{redirect_base}/v1/chat/completions"),
            None,
            true,
        );
        let req = AiRequest {
            provider: OLLAMA_NAME.to_string(),
            model: "gemma4:latest".to_string(),
            messages: Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "hi".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };
        assert!(exec.execute(&req, "", &CancellationToken::new()).is_err());

        // Redirect target server must never have received any request.
        assert_eq!(target_hits.load(Ordering::SeqCst), 0);
        let _ = redirect_handle.join();
        drop(target_handle);
    }

    #[test]
    fn local_executor_gates_tools_on_supports_tools_true_only() {
        use nexora_core::provider::ToolDefinition;
        use std::sync::Mutex as StdMutex;

        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();
        crate::application::capabilities::clear_api_metadata_cache();

        let meta = |id: &str, supports_tools: Option<bool>| ApiModelMetadata {
            model_id: id.to_string(),
            context_window: Some(8192),
            max_output_tokens: None,
            supported_efforts: None,
            supports_thinking: None,
            supports_attachments: None,
            supports_tools,
        };
        cache_api_metadata(
            OLLAMA_NAME,
            &[
                meta("tool-yes", Some(true)),
                meta("tool-no", Some(false)),
                meta("tool-unknown", None),
            ],
        );

        let bodies: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let bodies_srv = Arc::clone(&bodies);
        let (base_url, handle) = spawn_mock_http_server(4, move |_method, path, raw| {
            assert_eq!(path, "/v1/chat/completions");
            let body = raw
                .split_once("\r\n\r\n")
                .map_or("", |(_, b)| b)
                .to_string();
            bodies_srv
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(body);
            (
                200,
                "application/json",
                r#"{"model":"m","choices":[{"message":{"role":"assistant","content":"ok"}}]}"#
                    .to_string(),
            )
        });

        let exec = OpenAiExecutor::local(
            OLLAMA_NAME,
            format!("{base_url}/v1/chat/completions"),
            None,
            true,
        );
        let tool = ToolDefinition {
            name: "read_file".to_string(),
            description: "Read a file".to_string(),
            parameters: serde_json::json!({ "type": "object" }),
        };
        let make_req = |model: &str| AiRequest {
            provider: OLLAMA_NAME.to_string(),
            model: model.to_string(),
            messages: Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "hi".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: Arc::new(vec![tool.clone()]),
            model_config: None,
            request_timeout: None,
        };

        for model in ["tool-yes", "tool-no", "tool-unknown", "uncached-model"] {
            exec.execute(&make_req(model), "", &CancellationToken::new())
                .expect("local execute");
        }
        handle.join().expect("server thread");

        let captured = bodies
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(captured.len(), 4);

        let v0: serde_json::Value = serde_json::from_str(&captured[0]).expect("json 0");
        let v1: serde_json::Value = serde_json::from_str(&captured[1]).expect("json 1");
        let v2: serde_json::Value = serde_json::from_str(&captured[2]).expect("json 2");
        let v3: serde_json::Value = serde_json::from_str(&captured[3]).expect("json 3");

        assert!(
            v0.get("tools").is_some(),
            "supports_tools=true must send tools"
        );
        assert!(
            v1.get("tools").is_none(),
            "supports_tools=false must omit tools"
        );
        assert!(
            v2.get("tools").is_none(),
            "supports_tools=None must omit tools"
        );
        assert!(
            v3.get("tools").is_none(),
            "uncached Unknown model must omit tools"
        );
    }

    #[test]
    fn successful_local_refresh_prunes_deleted_models_from_capabilities_cache() {
        let _guard = LOCAL_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_local_inventory_cache();
        crate::application::capabilities::clear_api_metadata_cache();
        let db = in_memory_db();

        // Seed another connection to confirm pruning is scoped strictly to `connection_id`.
        cache_api_metadata(
            LMSTUDIO_NAME,
            &[ApiModelMetadata {
                model_id: "lmstudio-keep".to_string(),
                context_window: Some(8192),
                max_output_tokens: None,
                supported_efforts: None,
                supports_thinking: None,
                supports_attachments: None,
                supports_tools: Some(true),
            }],
        );

        let phase = Arc::new(AtomicUsize::new(0));
        let phase_srv = Arc::clone(&phase);
        let (base_url, handle) = spawn_mock_http_server(2, move |_method, path, _raw| {
            assert_eq!(path, "/v1/models");
            let body = if phase_srv.load(Ordering::SeqCst) == 0 {
                r#"{"data":[{"id":"model-alpha"},{"id":"model-beta"}]}"#
            } else {
                r#"{"data":[{"id":"model-beta"}]}"#
            };
            (200, "application/json", body.to_string())
        });

        // Round 1: discovers alpha + beta.
        discover_and_cache_local_models(LOCAL_OPENAI_COMPAT_NAME, &base_url, None)
            .expect("round 1");
        let all_r1 = crate::application::capabilities::list_all_model_capabilities(&db);
        assert!(all_r1
            .iter()
            .any(|c| c.connection_id == LOCAL_OPENAI_COMPAT_NAME && c.model_id == "model-alpha"));
        assert!(all_r1
            .iter()
            .any(|c| c.connection_id == LOCAL_OPENAI_COMPAT_NAME && c.model_id == "model-beta"));

        // Round 2: alpha was deleted from runtime -> must disappear from list_all_model_capabilities.
        phase.store(1, Ordering::SeqCst);
        discover_and_cache_local_models(LOCAL_OPENAI_COMPAT_NAME, &base_url, None)
            .expect("round 2");
        let all_r2 = crate::application::capabilities::list_all_model_capabilities(&db);
        assert!(
            !all_r2
                .iter()
                .any(|c| c.connection_id == LOCAL_OPENAI_COMPAT_NAME && c.model_id == "model-alpha"),
            "deleted model must be pruned after successful refresh"
        );
        assert!(all_r2
            .iter()
            .any(|c| c.connection_id == LOCAL_OPENAI_COMPAT_NAME && c.model_id == "model-beta"));
        assert!(
            all_r2
                .iter()
                .any(|c| c.connection_id == LMSTUDIO_NAME && c.model_id == "lmstudio-keep"),
            "other connections must not be pruned"
        );

        handle.join().expect("server thread");
    }
}
