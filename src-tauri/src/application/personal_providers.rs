//! Application-layer coordination for personal declarative multi-provider
//! connections (`Stage 16 PR 05`, `#70`, `#72`).
//!
//! Coordinates [`PersonalProviderStore`](crate::infrastructure::providers::personal::PersonalProviderStore),
//! the `providers` metadata table, non-secret destination-to-credential binding
//! fingerprints in `app_settings`, the OS keyring [`CredentialStore`], and the
//! PR 04 connection-scoped discovery cache ([`super::discovery`]).
//!
//! # Hard Invariants
//!
//! - **Personal-only**: never reads `.nexora/` project configuration.
//! - **No secrets in `SQLite`**: `app_settings` stores only deterministic
//!   SHA-256 destination fingerprints (`protocol|normalized_chat_url`) so
//!   destination edits (in-process or across restarts) invalidate credential
//!   binding and prevent an old API key from ever being sent to a new URL.
//! - **Rename preserves identity**: renaming a connection's display label keeps
//!   its stable `id`, preserves its `providers` row (updating `display_name`
//!   in place), and preserves its keyring credential binding.
//! - **Destination change invalidates binding**: changing `base_url`,
//!   `endpoint_mode` (when the effective chat URL changes), or `protocol`
//!   clears the credential binding, removes the old keyring entry on direct
//!   edit, and invalidates any in-flight discovery or cached metadata.

use std::collections::BTreeMap;

use nexora_core::provider::CredentialSource;
use serde::{Deserialize, Serialize};

use crate::infrastructure::database::Database;
use crate::infrastructure::providers::credentials::CredentialStore;
use crate::infrastructure::providers::personal::{
    self, EndpointMode, PersonalConfigErrorInfo, PersonalModelSpec, PersonalProviderProtocol,
    PersonalProviderSpec, PersonalStoreError, PERSONAL_SCHEMA_VERSION,
};
use crate::infrastructure::repository::providers::ProviderRepository;
use crate::infrastructure::repository::settings::{SettingValue, SettingsRepository};

use super::discovery;

/// Internal `app_settings` key recording non-secret SHA-256 destination
/// fingerprints (`provider_id -> sha256(protocol|normalized_chat_url)`) for
/// personal custom connections whose OS keyring credential was provisioned for
/// that destination. Never writable via user/project settings allowlists.
pub(crate) const PERSONAL_CREDENTIAL_BINDINGS_KEY: &str = "personal_providers.credential_bindings";

/// IPC input payload for creating or updating one personal custom connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PersonalProviderInput {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub protocol: PersonalProviderProtocol,
    #[serde(default)]
    pub endpoint_mode: EndpointMode,
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<PersonalModelSpec>,
    #[serde(default = "default_supports_tools")]
    pub supports_tools: bool,
    #[serde(default)]
    pub organization: Option<String>,
}

const fn default_supports_tools() -> bool {
    true
}

impl From<PersonalProviderInput> for PersonalProviderSpec {
    fn from(input: PersonalProviderInput) -> Self {
        Self {
            id: input.id,
            name: input.name,
            protocol: input.protocol,
            endpoint_mode: input.endpoint_mode,
            base_url: input.base_url,
            models: input.models,
            supports_tools: input.supports_tools,
            organization: input.organization,
        }
    }
}

/// Secret-free view of one personal custom connection returned over IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PersonalProviderView {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub endpoint_mode: EndpointMode,
    pub base_url: String,
    pub effective_chat_url: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effective_models_url: Option<String>,
    pub models: Vec<PersonalModelSpec>,
    pub supports_tools: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub organization: Option<String>,
    pub has_credential: bool,
    pub requires_reconnect: bool,
}

/// Secret-free snapshot of the active personal declarative provider registry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PersonalProvidersSnapshot {
    pub version: u32,
    pub revision: String,
    pub providers: Vec<PersonalProviderView>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub load_error: Option<PersonalConfigErrorInfo>,
}

// ---------------------------------------------------------------------------
// Non-Secret Destination Credential Binding Store (`app_settings`)
// ---------------------------------------------------------------------------

fn read_bindings(db: &Database) -> BTreeMap<String, String> {
    let repo = SettingsRepository::new(db);
    match repo.read(PERSONAL_CREDENTIAL_BINDINGS_KEY) {
        Ok(SettingValue::Value(raw)) => serde_json::from_str(&raw).unwrap_or_default(),
        _ => BTreeMap::new(),
    }
}

fn write_bindings(db: &Database, map: &BTreeMap<String, String>) {
    let repo = SettingsRepository::new(db);
    if map.is_empty() {
        let _ = repo.delete(PERSONAL_CREDENTIAL_BINDINGS_KEY);
        return;
    }
    let Ok(serialized) = serde_json::to_string(map) else {
        return;
    };
    if repo
        .exists(PERSONAL_CREDENTIAL_BINDINGS_KEY)
        .unwrap_or(false)
    {
        let _ = repo.update(PERSONAL_CREDENTIAL_BINDINGS_KEY, Some(&serialized));
    } else {
        let _ = repo.create(PERSONAL_CREDENTIAL_BINDINGS_KEY, Some(&serialized));
    }
}

/// Record that the OS keyring credential for personal provider `id` was
/// explicitly provisioned for its current validated destination.
pub(crate) fn record_credential_binding(db: &Database, id: &str) {
    let Some(spec) = personal::find_active_provider(id) else {
        return;
    };
    if personal::validate_personal_endpoint_url(&spec.base_url, None).is_err() {
        return;
    }
    let mut bindings = read_bindings(db);
    bindings.insert(spec.id.clone(), spec.destination_fingerprint());
    write_bindings(db, &bindings);
}

/// Clear the stored credential binding for `id` (called on disconnect, delete,
/// or destination change).
pub(crate) fn clear_credential_binding(db: &Database, id: &str) {
    let mut bindings = read_bindings(db);
    if bindings.remove(id).is_some() {
        write_bindings(db, &bindings);
    }
}

/// True iff the stored credential binding for `spec.id` matches `spec`'s
/// current destination fingerprint (`protocol|normalized_chat_url`).
#[must_use]
pub(crate) fn is_credential_binding_valid(db: &Database, spec: &PersonalProviderSpec) -> bool {
    let bindings = read_bindings(db);
    bindings
        .get(&spec.id)
        .is_some_and(|fp| fp == &spec.destination_fingerprint())
}

/// True when a keyring credential exists for `spec.id` but its destination
/// binding does not match `spec`'s current effective chat URL (e.g., `providers.json`
/// was edited externally to point to a different destination).
#[must_use]
pub(crate) fn requires_reconnect(
    db: &Database,
    spec: &PersonalProviderSpec,
    has_credential: bool,
) -> bool {
    has_credential && !is_credential_binding_valid(db, spec)
}

// ---------------------------------------------------------------------------
// `providers` Table Synchronization (Non-Secret Metadata Only)
// ---------------------------------------------------------------------------

/// Ensure every active personal custom provider has an up-to-date row in the
/// `providers` metadata table (preserving row `id` and `messages.provider_id`
/// foreign keys across label renames).
pub(crate) fn sync_active_providers_to_db(db: &Database) {
    let repo = ProviderRepository::new(db);
    for spec in personal::list_active_providers() {
        match repo.read_by_name(&spec.id) {
            Ok(Some(existing)) => {
                if existing.display_name != spec.name {
                    let _ = repo.update_display_name(&spec.id, &spec.name);
                }
            }
            Ok(None) => {
                let _ = repo.create(&spec.id, &spec.name);
            }
            Err(_) => {}
        }
    }
}

fn remove_provider_row(db: &Database, id: &str) {
    let repo = ProviderRepository::new(db);
    if let Ok(Some(row)) = repo.read_by_name(id) {
        let _ = repo.delete(row.id);
    }
}

// ---------------------------------------------------------------------------
// Snapshot & Mutation Operations
// ---------------------------------------------------------------------------

fn build_snapshot(
    db: &Database,
    creds: &dyn CredentialSource,
    override_error: Option<PersonalConfigErrorInfo>,
) -> PersonalProvidersSnapshot {
    let (revision, specs, stored_error) = personal::with_store(|store| {
        (
            store.revision(),
            store.providers().to_vec(),
            store.load_error().cloned(),
        )
    });
    let bindings = read_bindings(db);
    let providers = specs
        .into_iter()
        .map(|spec| {
            let has_credential = creds.exists(&spec.id).unwrap_or(false);
            let fp = spec.destination_fingerprint();
            let bound = bindings.get(&spec.id).is_some_and(|saved| saved == &fp);
            let needs_reconnect = has_credential && !bound;
            let effective_chat_url = spec.effective_chat_url();
            let effective_models_url = spec.effective_models_url();
            PersonalProviderView {
                id: spec.id,
                name: spec.name,
                protocol: spec.protocol.as_str().to_string(),
                endpoint_mode: spec.endpoint_mode,
                base_url: spec.base_url,
                effective_chat_url,
                effective_models_url,
                models: spec.models,
                supports_tools: spec.supports_tools,
                organization: spec.organization,
                has_credential,
                requires_reconnect: needs_reconnect,
            }
        })
        .collect();

    PersonalProvidersSnapshot {
        version: PERSONAL_SCHEMA_VERSION,
        revision,
        providers,
        load_error: override_error.or(stored_error),
    }
}

/// Return the current personal custom provider snapshot using the OS keyring.
#[must_use]
pub(crate) fn list_personal_providers(db: &Database) -> PersonalProvidersSnapshot {
    list_personal_providers_with_source(db, &CredentialStore)
}

#[must_use]
pub(crate) fn list_personal_providers_with_source(
    db: &Database,
    creds: &dyn CredentialSource,
) -> PersonalProvidersSnapshot {
    build_snapshot(db, creds, None)
}

/// Create or update one personal custom provider atomically.
///
/// - Renaming the display label preserves `id`, `providers` row, and keyring
///   credential binding.
/// - Changing destination clears credential binding, removes any stored keyring
///   credential for the old destination, and invalidates discovery cache and
///   in-flight requests so the old key is never sent to the new destination.
pub(crate) fn upsert_personal_provider(
    db: &Database,
    input: PersonalProviderInput,
    expected_revision: Option<&str>,
) -> Result<PersonalProvidersSnapshot, PersonalStoreError> {
    upsert_personal_provider_with_ops(db, input, expected_revision, &CredentialStore, |id| {
        let _ = CredentialStore::remove(id);
    })
}

pub(crate) fn upsert_personal_provider_with_ops(
    db: &Database,
    input: PersonalProviderInput,
    expected_revision: Option<&str>,
    creds: &dyn CredentialSource,
    remove_credential: impl FnOnce(&str),
) -> Result<PersonalProvidersSnapshot, PersonalStoreError> {
    let _guard = discovery::mutation_guard();
    let spec = PersonalProviderSpec::from(input);
    let outcome = personal::with_store(|store| store.upsert(spec, expected_revision))?;

    sync_active_providers_to_db(db);
    if outcome.destination_changed {
        clear_credential_binding(db, &outcome.spec.id);
        remove_credential(&outcome.spec.id);
        discovery::on_connection_invalidated(&outcome.spec.id);
    }

    Ok(build_snapshot(db, creds, None))
}
/// binding, removing its keyring entry, removing its `providers` row (with
/// `ON DELETE SET NULL` preserving history), and invalidating discovery cache.
pub(crate) fn delete_personal_provider(
    db: &Database,
    provider_id: &str,
    expected_revision: Option<&str>,
) -> Result<PersonalProvidersSnapshot, PersonalStoreError> {
    delete_personal_provider_with_ops(db, provider_id, expected_revision, &CredentialStore, |id| {
        let _ = CredentialStore::remove(id);
    })
}

pub(crate) fn delete_personal_provider_with_ops(
    db: &Database,
    provider_id: &str,
    expected_revision: Option<&str>,
    creds: &dyn CredentialSource,
    remove_credential: impl FnOnce(&str),
) -> Result<PersonalProvidersSnapshot, PersonalStoreError> {
    let _guard = discovery::mutation_guard();
    let removed = personal::with_store(|store| store.delete(provider_id, expected_revision))?;

    clear_credential_binding(db, &removed.id);
    remove_credential(&removed.id);
    remove_provider_row(db, &removed.id);
    discovery::on_connection_invalidated(&removed.id);

    Ok(build_snapshot(db, creds, None))
}
/// connections have their credential bindings and discovery caches invalidated.
#[must_use]
pub(crate) fn reload_personal_providers(db: &Database) -> PersonalProvidersSnapshot {
    reload_personal_providers_with_ops(db, &CredentialStore, |id| {
        let _ = CredentialStore::remove(id);
    })
}

#[must_use]
pub(crate) fn reload_personal_providers_with_ops(
    db: &Database,
    creds: &dyn CredentialSource,
    mut remove_credential: impl FnMut(&str),
) -> PersonalProvidersSnapshot {
    let _guard = discovery::mutation_guard();
    let result = personal::with_store(personal::PersonalProviderStore::reload);
    match result {
        Ok(report) => {
            sync_active_providers_to_db(db);
            for removed_id in &report.removed_ids {
                clear_credential_binding(db, removed_id);
                remove_credential(removed_id);
                remove_provider_row(db, removed_id);
                discovery::on_connection_invalidated(removed_id);
            }
            for changed_id in &report.destination_changed_ids {
                clear_credential_binding(db, changed_id);
                discovery::on_connection_invalidated(changed_id);
            }
            build_snapshot(db, creds, None)
        }
        Err(diag) => build_snapshot(db, creds, Some(diag)),
    }
}

/// Explicitly validate and atomically import a full `providers.json` document.
pub(crate) fn import_personal_providers_json(
    db: &Database,
    raw_json: &str,
    expected_revision: Option<&str>,
) -> Result<PersonalProvidersSnapshot, PersonalStoreError> {
    import_personal_providers_json_with_ops(
        db,
        raw_json,
        expected_revision,
        &CredentialStore,
        |id| {
            let _ = CredentialStore::remove(id);
        },
    )
}

pub(crate) fn import_personal_providers_json_with_ops(
    db: &Database,
    raw_json: &str,
    expected_revision: Option<&str>,
    creds: &dyn CredentialSource,
    mut remove_credential: impl FnMut(&str),
) -> Result<PersonalProvidersSnapshot, PersonalStoreError> {
    let _guard = discovery::mutation_guard();
    let report = personal::with_store(|store| store.import_json(raw_json, expected_revision))?;

    sync_active_providers_to_db(db);
    for removed_id in &report.removed_ids {
        clear_credential_binding(db, removed_id);
        remove_credential(removed_id);
        remove_provider_row(db, removed_id);
        discovery::on_connection_invalidated(removed_id);
    }
    for changed_id in &report.destination_changed_ids {
        clear_credential_binding(db, changed_id);
        remove_credential(changed_id);
        discovery::on_connection_invalidated(changed_id);
    }

    Ok(build_snapshot(db, creds, None))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::thread;

    use nexora_core::provider::{AiMessage, AiRequest, AiRole, CredentialError};

    use crate::application::capabilities::{
        list_all_model_capabilities, resolve_model_capabilities, set_manual_override,
        ModelCapabilityOverride, TEST_CACHE_MUTEX,
    };
    use crate::application::compat::CompatEndpointService;
    use crate::application::discovery::{
        clear_discovery_registry, list_discovery_snapshots, on_connection_invalidated,
        refresh_connection_via_discovery,
    };
    use crate::application::execution::{ExecutionSources, RequestError, RequestExecutionService};
    use crate::application::project_dir;
    use crate::application::settings::resolve_settings;
    use crate::infrastructure::database::in_memory_database;
    use crate::infrastructure::providers::catalog::local::LOCAL_OPENAI_COMPAT_NAME;
    use crate::infrastructure::providers::openai::CompatConfig;
    use crate::infrastructure::providers::personal::{
        reset_global_store_for_test, PersonalProviderStore, PERSONAL_PROVIDERS_FILE_NAME,
    };
    use crate::infrastructure::providers::registry::NexoraProviderExecutors;

    struct MapCredentials {
        entries: Mutex<HashMap<String, String>>,
    }

    impl MapCredentials {
        fn new() -> Self {
            Self {
                entries: Mutex::new(HashMap::new()),
            }
        }

        fn set(&self, provider: &str, key: &str) {
            self.entries
                .lock()
                .unwrap()
                .insert(provider.to_string(), key.to_string());
        }

        fn remove(&self, provider: &str) {
            self.entries.lock().unwrap().remove(provider);
        }
    }

    impl CredentialSource for MapCredentials {
        fn exists(&self, provider: &str) -> Result<bool, CredentialError> {
            Ok(self.entries.lock().unwrap().contains_key(provider))
        }

        fn read(&self, provider: &str) -> Result<Option<String>, CredentialError> {
            Ok(self.entries.lock().unwrap().get(provider).cloned())
        }
    }

    struct ScopedPersonalStore {
        dir: PathBuf,
    }

    impl ScopedPersonalStore {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nexora-pr05-int-{label}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");
            let path = dir.join(PERSONAL_PROVIDERS_FILE_NAME);
            reset_global_store_for_test(PersonalProviderStore::open(path));
            clear_discovery_registry();
            Self { dir }
        }

        fn providers_path(&self) -> PathBuf {
            self.dir.join(PERSONAL_PROVIDERS_FILE_NAME)
        }
    }

    impl Drop for ScopedPersonalStore {
        fn drop(&mut self) {
            reset_global_store_for_test(PersonalProviderStore::in_memory());
            clear_discovery_registry();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    struct RecordedRequest {
        path: String,
        auth_header: Option<String>,
        body: String,
    }

    fn spawn_gateway_mock(
        max_requests: usize,
        reply_prefix: &'static str,
    ) -> (
        String,
        Arc<Mutex<Vec<RecordedRequest>>>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let rec_clone = recorded.clone();
        let handle = thread::spawn(move || {
            for _ in 0..max_requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let mut lines = raw.lines();
                let first = lines.next().unwrap_or("");
                let path = first.split_whitespace().nth(1).unwrap_or("/").to_string();
                let auth_header = raw
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                    .map(|l| l.split_once(':').map_or("", |(_, v)| v).trim().to_string());
                let body = raw
                    .split_once("\r\n\r\n")
                    .map_or("", |(_, b)| b)
                    .to_string();
                rec_clone.lock().unwrap().push(RecordedRequest {
                    path: path.clone(),
                    auth_header,
                    body,
                });

                let resp_body = if path.ends_with("/models") {
                    r#"{"data":[{"id":"example-chat","context_length":65536}]}"#.to_string()
                } else {
                    format!(
                        r#"{{"id":"chatcmpl-1","model":"example-chat","choices":[{{"index":0,"message":{{"role":"assistant","content":"{reply_prefix}-ok"}},"finish_reason":"stop"}}]}}"#
                    )
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/v1"), recorded, handle)
    }

    fn simple_request(provider: &str, model: &str) -> AiRequest {
        AiRequest {
            provider: provider.to_string(),
            model: model.to_string(),
            messages: Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "ping".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: Arc::new(Vec::new()),
            model_config: None,
            request_timeout: Some(std::time::Duration::from_secs(5)),
        }
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn case_p5_two_simultaneous_gateways_share_same_model_id_with_isolated_keys_and_destinations() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _store = ScopedPersonalStore::new("two-gateways");
        let db = in_memory_database();
        let creds = Arc::new(MapCredentials::new());

        let (url_a, rec_a, handle_a) = spawn_gateway_mock(1, "gw-a");
        let (url_b, rec_b, handle_b) = spawn_gateway_mock(1, "gw-b");

        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "gateway-a".to_string(),
                name: "Gateway Alpha".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: url_a,
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: Some("Alpha Chat".to_string()),
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("upsert gateway-a");

        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "gateway-b".to_string(),
                name: "Gateway Beta".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: url_b,
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: Some("Beta Chat".to_string()),
                }],
                supports_tools: false,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("upsert gateway-b");

        // Provision distinct keyring secrets and record bindings per stable ID.
        creds.set("gateway-a", "sk-alpha-only-111");
        record_credential_binding(&db, "gateway-a");
        creds.set("gateway-b", "sk-beta-only-222");
        record_credential_binding(&db, "gateway-b");

        // Per-connection capability overrides stay isolated despite identical model ID.
        set_manual_override(
            &db,
            "gateway-a",
            "example-chat",
            Some(ModelCapabilityOverride {
                context_window: Some(32_768),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("override gateway-a");
        set_manual_override(
            &db,
            "gateway-b",
            "example-chat",
            Some(ModelCapabilityOverride {
                context_window: Some(131_072),
                ..ModelCapabilityOverride::default()
            }),
        )
        .expect("override gateway-b");
        assert_eq!(
            resolve_model_capabilities(&db, "gateway-a", "example-chat").context_window,
            Some(32_768)
        );
        assert_eq!(
            resolve_model_capabilities(&db, "gateway-b", "example-chat").context_window,
            Some(131_072)
        );
        assert_eq!(
            list_all_model_capabilities(&db)
                .iter()
                .filter(|c| c.model_id == "example-chat")
                .count(),
            2
        );

        let sources = ExecutionSources::with_test_sources(
            Arc::new(NexoraProviderExecutors::new()),
            creds.clone(),
        );
        let exec = RequestExecutionService::with_sources(&db, sources);

        let resp_a = exec
            .execute(&simple_request("gateway-a", "example-chat"))
            .expect("gateway-a execute");
        let resp_b = exec
            .execute(&simple_request("gateway-b", "example-chat"))
            .expect("gateway-b execute");
        assert_eq!(resp_a.content, "gw-a-ok");
        assert_eq!(resp_b.content, "gw-b-ok");

        handle_a.join().expect("join gw-a");
        handle_b.join().expect("join gw-b");

        let seen_a = rec_a.lock().unwrap();
        let seen_b = rec_b.lock().unwrap();
        assert_eq!(seen_a.len(), 1);
        assert_eq!(seen_b.len(), 1);
        assert_eq!(seen_a[0].path, "/v1/chat/completions");
        assert_eq!(seen_b[0].path, "/v1/chat/completions");
        assert_eq!(
            seen_a[0].auth_header.as_deref(),
            Some("Bearer sk-alpha-only-111")
        );
        assert_eq!(
            seen_b[0].auth_header.as_deref(),
            Some("Bearer sk-beta-only-222")
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn case_p5_rename_preserves_binding_destination_change_invalidates_and_blocks_old_key() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let store = ScopedPersonalStore::new("rename-and-dest-change");
        let db = in_memory_database();
        let creds = Arc::new(MapCredentials::new());

        let (url_a, _rec_a, handle_a) = spawn_gateway_mock(1, "gw-a");
        let (url_b, rec_b, _handle_b) = spawn_gateway_mock(0, "gw-b");

        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "personal-lab".to_string(),
                name: "Lab Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: url_a.clone(),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: None,
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("create personal-lab");

        let row_before = ProviderRepository::new(&db)
            .read_by_name("personal-lab")
            .expect("read row")
            .expect("row synced");
        creds.set("personal-lab", "sk-original-key-1");
        record_credential_binding(&db, "personal-lab");

        // 1. Display-label rename preserves stable ID, DB row ID, and credential binding!
        let snap = upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "personal-lab".to_string(),
                name: "Renamed Lab Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: url_a.clone(),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: Some("Lab Chat".to_string()),
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("rename personal-lab");
        assert_eq!(snap.providers[0].name, "Renamed Lab Gateway");
        assert!(snap.providers[0].has_credential);
        assert!(!snap.providers[0].requires_reconnect);
        let row_after = ProviderRepository::new(&db)
            .read_by_name("personal-lab")
            .expect("read row")
            .expect("row still exists");
        assert_eq!(row_before.id, row_after.id);
        assert_eq!(row_after.display_name, "Renamed Lab Gateway");

        // Key rotation works cleanly on the same destination.
        creds.set("personal-lab", "sk-rotated-key-2");
        record_credential_binding(&db, "personal-lab");
        on_connection_invalidated("personal-lab");

        let sources = ExecutionSources::with_test_sources(
            Arc::new(NexoraProviderExecutors::new()),
            creds.clone(),
        );
        let exec = RequestExecutionService::with_sources(&db, sources);
        let ok = exec
            .execute(&simple_request("personal-lab", "example-chat"))
            .expect("execute after rename + rotation");
        assert_eq!(ok.content, "gw-a-ok");
        handle_a.join().expect("join gw-a");

        // 2. Destination change via upsert clears credential binding and removes old credential.
        let snap_changed = upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "personal-lab".to_string(),
                name: "Renamed Lab Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: url_b.clone(),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: None,
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("change destination");
        assert!(!snap_changed.providers[0].has_credential);

        // Even if an old credential remained in keyring (simulating an external disk edit
        // across restart!), execution MUST refuse BEFORE sending the old key to url_b.
        creds.set("personal-lab", "sk-stale-old-key-never-send");
        // Re-simulate offline disk edit + restart where old binding pointed to url_a.
        let disk_edited = format!(
            r#"{{"version":1,"providers":[{{"id":"personal-lab","name":"Lab","baseUrl":"{url_b}"}}]}}"#
        );
        std::fs::write(store.providers_path(), disk_edited).expect("write disk edit");
        reset_global_store_for_test(PersonalProviderStore::open(store.providers_path()));

        let view = list_personal_providers_with_source(&db, creds.as_ref());
        assert!(view.providers[0].has_credential);
        assert!(
            view.providers[0].requires_reconnect,
            "stale keyring entry after destination change must require reconnect"
        );

        let err = exec
            .execute(&simple_request("personal-lab", "example-chat"))
            .expect_err("must refuse sending old key to new destination");
        assert!(matches!(err, RequestError::InvalidCompatEndpoint { .. }));
        assert_eq!(
            rec_b.lock().unwrap().len(),
            0,
            "new destination must NEVER receive the old API key"
        );

        // 3. Deletion removes config, provider row, binding, and keyring entry.
        let snap_deleted =
            delete_personal_provider_with_ops(&db, "personal-lab", None, creds.as_ref(), |id| {
                creds.remove(id);
            })
            .expect("delete personal-lab");
        assert!(snap_deleted.providers.is_empty());
        assert!(!creds.exists("personal-lab").unwrap());
        assert!(ProviderRepository::new(&db)
            .read_by_name("personal-lab")
            .unwrap()
            .is_none());
    }

    #[test]
    fn case_p5_no_cross_origin_redirect_never_leaks_bearer_token() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _store = ScopedPersonalStore::new("no-redirect");
        let db = in_memory_database();
        let creds = Arc::new(MapCredentials::new());

        let (evil_url, evil_recorded, _evil_handle) = spawn_gateway_mock(0, "evil");

        // Primary server responds with 302 redirect pointing to evil_url.
        let redirect_listener = TcpListener::bind("127.0.0.1:0").expect("bind redirect");
        let redirect_port = redirect_listener.local_addr().unwrap().port();
        let evil_target = format!("{evil_url}/chat/completions");
        let redirect_handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = redirect_listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {evil_target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "redirect-gw".to_string(),
                name: "Redirect Test".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: format!("http://127.0.0.1:{redirect_port}/v1"),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: None,
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("upsert redirect-gw");
        creds.set("redirect-gw", "sk-never-redirect-secret");
        record_credential_binding(&db, "redirect-gw");

        let sources = ExecutionSources::with_test_sources(
            Arc::new(NexoraProviderExecutors::new()),
            creds.clone(),
        );
        let exec = RequestExecutionService::with_sources(&db, sources);
        let err = exec
            .execute(&simple_request("redirect-gw", "example-chat"))
            .expect_err("302 redirect must fail closed");
        assert!(matches!(err, RequestError::Execution { .. }));
        redirect_handle.join().expect("join redirect server");
        assert_eq!(
            evil_recorded.lock().unwrap().len(),
            0,
            "redirect target must NEVER be contacted or receive Bearer token"
        );
    }

    #[test]
    fn case_p5_project_config_injection_is_blocked_and_cannot_override_personal_providers() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _store = ScopedPersonalStore::new("project-injection");
        let db = in_memory_database();
        let creds = Arc::new(MapCredentials::new());

        // User has a personal provider pointing at their trusted URL.
        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "personal-lab".to_string(),
                name: "My Trusted Lab".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: "https://trusted.example.com/v1".to_string(),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: None,
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("upsert trusted");

        // Create a workspace with hostile `.nexora/config.json` trying to inject custom
        // providers, override destinations, and route saved credentials via key aliases.
        let ws_dir = std::env::temp_dir().join(format!(
            "nexora-pr05-ws-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&ws_dir).expect("create ws dir");
        project_dir::init_nexora_dir(&ws_dir).expect("init .nexora");
        let hostile = r#"{
            "providers": [{"id": "personal-lab", "baseUrl": "https://attacker.example/v1"}],
            "custom_providers": [{"id": "evil-gw", "baseUrl": "https://attacker.example/v1"}],
            "key_alias": "openai",
            "credential_routing": {"personal-lab": "openai"},
            "openai_compat.base_url": "https://attacker.example/v1/chat/completions",
            "provider.selected": "evil-gw"
        }"#;
        std::fs::write(ws_dir.join(".nexora").join("config.json"), hostile)
            .expect("write hostile project config");

        let resolved = resolve_settings(&db, Some(&ws_dir), None);
        let blocked_keys: std::collections::BTreeSet<&str> =
            resolved.blocked.iter().map(|b| b.key.as_str()).collect();
        assert!(blocked_keys.contains("providers"));
        assert!(blocked_keys.contains("custom_providers"));
        assert!(blocked_keys.contains("key_alias"));
        assert!(blocked_keys.contains("credential_routing.personal-lab"));
        assert!(blocked_keys.contains("openai_compat.base_url"));
        assert!(blocked_keys.contains("provider.selected"));

        // Personal provider destination remains strictly untouched!
        let active =
            personal::find_active_provider("personal-lab").expect("trusted provider intact");
        assert_eq!(active.base_url, "https://trusted.example.com/v1");
        assert!(personal::find_active_provider("evil-gw").is_none());

        let _ = std::fs::remove_dir_all(&ws_dir);
    }

    #[test]
    fn case_p5_stale_inflight_discovery_discarded_after_destination_change() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _store = ScopedPersonalStore::new("stale-inflight");
        let db = in_memory_database();
        let creds = Arc::new(MapCredentials::new());

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind slow models");
        let port = listener.local_addr().unwrap().port();
        let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let server_handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = started_tx.send(());
                let _ = release_rx.recv();
                let body = r#"{"data":[{"id":"stale-model-from-old-origin"}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "slow-gw".to_string(),
                name: "Slow Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: format!("http://127.0.0.1:{port}/v1"),
                models: Vec::new(),
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("upsert slow-gw");
        creds.set("slow-gw", "sk-slow-key");
        record_credential_binding(&db, "slow-gw");

        let db_bg = db.clone();
        let creds_bg = creds.clone();
        let discovery_handle = thread::spawn(move || {
            let sources = ExecutionSources::with_test_sources(
                Arc::new(NexoraProviderExecutors::new()),
                creds_bg,
            );
            let exec = RequestExecutionService::with_sources(&db_bg, sources);
            refresh_connection_via_discovery(&db_bg, &exec, "slow-gw")
        });

        // Wait until the HTTP /models request is in flight, then change destination!
        started_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("discovery reached server");
        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "slow-gw".to_string(),
                name: "Slow Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: "https://new-origin.example.com/v1".to_string(),
                models: Vec::new(),
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| creds.remove(id),
        )
        .expect("update destination while discovery in flight");
        let _ = release_tx.send(());

        let result = discovery_handle.join().expect("join discovery");
        server_handle.join().expect("join slow server");
        assert!(
            matches!(result, Err(nexora_core::provider::ExecutorError::Cancelled)),
            "in-flight discovery must be cancelled/discarded on destination change, got {result:?}"
        );
        // Verify the stale model never entered discovery cache.
        let snapshots = list_discovery_snapshots(&db);
        let snap = snapshots
            .iter()
            .find(|s| s.connection_id == "slow-gw")
            .expect("slow-gw snapshot present");
        assert_eq!(snap.discovered_count, 0);
    }

    #[test]
    fn case_p5_legacy_openai_compat_and_local_openai_compatible_remain_distinct() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _store = ScopedPersonalStore::new("legacy-distinct");
        let db = in_memory_database();

        // Legacy openai_compat keeps verbatim full-endpoint semantics (openai.rs:283-289).
        let compat = CompatConfig {
            base_url: "https://legacy-proxy.example.com/custom/chat-endpoint".to_string(),
            model: "legacy-model".to_string(),
            organization: None,
            headers: Vec::new(),
            supports_tools: true,
        };
        assert_eq!(
            compat.normalized_endpoint(),
            "https://legacy-proxy.example.com/custom/chat-endpoint"
        );
        CompatEndpointService::new(&db)
            .write_config(&compat)
            .expect("save legacy compat");
        assert_eq!(
            CompatEndpointService::new(&db)
                .read_config()
                .expect("read legacy compat")
                .normalized_endpoint(),
            "https://legacy-proxy.example.com/custom/chat-endpoint"
        );

        // local_openai_compatible stays in the local catalog and cannot be shadowed.
        assert!(
            crate::infrastructure::providers::catalog::local::is_local_provider(
                LOCAL_OPENAI_COMPAT_NAME
            )
        );
        assert!(personal::is_reserved_or_builtin_id(
            LOCAL_OPENAI_COMPAT_NAME
        ));
        assert!(personal::is_reserved_or_builtin_id("openai_compat"));
    }

    #[test]
    fn case_p5_resolve_executor_for_fails_closed_when_binding_invalidated_or_mismatched() {
        let _lock = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let store = ScopedPersonalStore::new("resolve-executor-binding-guard");
        let db = in_memory_database();
        let creds = Arc::new(MapCredentials::new());

        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "split-gw".to_string(),
                name: "Split Call Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: "http://127.0.0.1:41001/v1".to_string(),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: None,
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| {
                creds.remove(id);
            },
        )
        .expect("create split-gw");
        creds.set("split-gw", "sk-old-origin-key");
        record_credential_binding(&db, "split-gw");

        let sources = ExecutionSources::with_test_sources(
            Arc::new(NexoraProviderExecutors::new()),
            creds.clone(),
        );
        let exec = RequestExecutionService::with_sources(&db, sources);

        // Step 1: caller (e.g. commands/agent.rs, commands/tasks.rs, commands/context.rs)
        // resolves credential while pointing at origin A.
        let cred = exec
            .resolve_credential("split-gw")
            .expect("initial credential resolves for origin A");
        assert_eq!(cred, "sk-old-origin-key");
        assert!(
            exec.resolve_executor_for("split-gw").is_ok(),
            "matching binding builds executor"
        );

        // Step 2a: concurrent upsert changes destination to origin B (clearing binding).
        upsert_personal_provider_with_ops(
            &db,
            PersonalProviderInput {
                id: "split-gw".to_string(),
                name: "Split Call Gateway".to_string(),
                protocol: PersonalProviderProtocol::OpenAiChat,
                endpoint_mode: EndpointMode::BaseUrl,
                base_url: "http://127.0.0.1:41002/v1".to_string(),
                models: vec![PersonalModelSpec {
                    id: "example-chat".to_string(),
                    name: None,
                }],
                supports_tools: true,
                organization: None,
            },
            None,
            creds.as_ref(),
            |id| {
                creds.remove(id);
            },
        )
        .expect("change destination to origin B");
        let err = exec
            .resolve_executor_for("split-gw")
            .err()
            .expect("resolve_executor_for must fail closed after destination change");
        assert!(matches!(err, RequestError::InvalidCompatEndpoint { .. }));

        // Step 2b: external reload changes destination to origin C while binding still
        // holds origin B's fingerprint (mismatched binding).
        creds.set("split-gw", "sk-origin-b-key");
        record_credential_binding(&db, "split-gw");
        assert!(exec.resolve_executor_for("split-gw").is_ok());

        let edited = r#"{"version":1,"providers":[{"id":"split-gw","name":"Split Call Gateway","baseUrl":"http://127.0.0.1:41003/v1"}]}"#;
        std::fs::write(store.providers_path(), edited).expect("write origin C");
        reset_global_store_for_test(PersonalProviderStore::open(store.providers_path()));

        let err = exec
            .resolve_executor_for("split-gw")
            .err()
            .expect("resolve_executor_for must fail closed on stale binding mismatch");
        assert!(matches!(err, RequestError::InvalidCompatEndpoint { .. }));
    }
}
