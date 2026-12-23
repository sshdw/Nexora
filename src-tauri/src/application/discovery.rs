//! Connection-scoped model discovery, identity-bound process cache, and
//! credential status projection (Stage 16 PR 04 — reports #73 and #89).
//!
//! # Freshness and restart behavior
//!
//! - All discovered `/models` metadata and verification states live strictly
//!   in process memory (no new `SQLite` persistence or schema migration).
//! - On application restart (or reinstall/upgrade with a retained OS keyring
//!   credential), remote API-key connections start in [`ConnectionDiscoveryStatus::Saved`]
//!   rather than [`ConnectionDiscoveryStatus::Verified`], ensuring a retained
//!   key is never mistaken for a verified provider session (#73).
//! - Cached API metadata entries expire into a visibly stale state after
//!   [`METADATA_FRESHNESS_TTL_SECS`] (1 hour), or immediately when a subsequent
//!   transient failure (`429`, timeout, offline, 5xx) occurs for the **same**
//!   connection identity. Last-known-good metadata never survives across a
//!   different connection identity, destination change, key rotation, logout,
//!   or authorization rejection (`401`/`403`).

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nexora_core::provider::{
    CancellationToken, CredentialSource, ExecutorError, OPENAI_COMPAT_NAME,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::infrastructure::database::Database;
use crate::infrastructure::providers::catalog::local::{
    is_local_provider, LLAMACPP_NAME, LMSTUDIO_NAME, LOCAL_OPENAI_COMPAT_NAME, OLLAMA_NAME,
};
use crate::infrastructure::providers::chatgpt_oauth::{
    ChatGptOAuthProblem, ChatGptOAuthStatus, ChatGptOAuthStore,
};
use crate::infrastructure::providers::chatgpt_plan::PROVIDER_NAME as CHATGPT_PLAN_PROVIDER;
use crate::infrastructure::providers::credentials::CredentialStore;
use crate::infrastructure::providers::local::{
    is_validated_loopback_endpoint, LocalDiscoveryError,
};
use crate::infrastructure::providers::metadata::{
    discover_connection_metadata_cancellable, normalize_discovery_destination,
    resolve_remote_discovery_url, ApiModelMetadata, DiscoveryCompleteness, DiscoveryFetchOutcome,
    MetadataProbeError, METADATA_TIMEOUT,
};
use crate::infrastructure::providers::openai::CompatConfig;
use crate::infrastructure::providers::supported_providers;

use super::capabilities::{
    classify_probe_error, read_effective_overrides, resolve_model_capabilities_with_overrides,
    ConnectionModelCapabilities, ConnectionTestCategory, ConnectionTestResult,
};
use super::compat::CompatEndpointService;
use super::execution::RequestExecutionService;

/// Freshness TTL (seconds) after which cached API metadata is surfaced as visibly stale.
pub(crate) const METADATA_FRESHNESS_TTL_SECS: u64 = 3_600;

/// Authentication mechanism category for a connection (kept distinct per PR 04).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConnectionAuthKind {
    RemoteApiKey,
    #[serde(rename = "oauth")]
    OAuth,
    LocalServer,
}

/// Complete ten-state connection & credential discovery status taxonomy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConnectionDiscoveryStatus {
    #[default]
    NoCredentials,
    Saved,
    Checking,
    CatalogReachable,
    Verified,
    RejectedCredentials,
    ForbiddenScope,
    RateLimited,
    Offline,
    UnsupportedDiscovery,
}

/// Completeness state of the latest discovery attempt for a connection identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiscoveryCompletenessState {
    #[default]
    None,
    Complete,
    Partial,
    Unsupported,
}

/// Strictly non-secret connection identity binding for discovery and cache rows.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub(crate) struct ConnectionIdentity {
    pub connection_id: String,
    pub normalized_destination: String,
    pub credential_generation: u64,
    pub protocol: String,
    pub account_scope: String,
}

/// Secret-free snapshot of a connection's discovery, freshness, and auth state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ConnectionDiscoverySnapshot {
    pub connection_id: String,
    pub auth_kind: ConnectionAuthKind,
    pub identity: ConnectionIdentity,
    pub status: ConnectionDiscoveryStatus,
    pub completeness: DiscoveryCompletenessState,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub authoritative_models: Option<Vec<String>>,
    pub discovered_count: usize,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub fetched_at: Option<u64>,
    pub is_stale: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retry_after_secs: Option<u64>,
    pub origin_requires_reconnect: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub hint: Option<String>,
}

/// Full result returned by `discover_provider_models` for atomic UI reconciliation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ConnectionDiscoveryOutcome {
    pub snapshot: ConnectionDiscoverySnapshot,
    pub capabilities: Vec<ConnectionModelCapabilities>,
    pub discarded_stale: bool,
}

/// Internal cache binding key combining the non-secret [`ConnectionIdentity`]
/// with an ephemeral per-process salted digest of the active credential so
/// cross-account keyring swaps can never reuse cached metadata.
#[derive(Clone, PartialEq, Eq)]
struct CacheBindingKey {
    identity: ConnectionIdentity,
    /// Ephemeral process-salted SHA-256 of credential value (never serialized/logged).
    secret_epoch: Option<[u8; 32]>,
}

fn process_salt() -> &'static [u8; 16] {
    static SALT: OnceLock<[u8; 16]> = OnceLock::new();
    SALT.get_or_init(|| *uuid::Uuid::new_v4().as_bytes())
}

fn compute_secret_epoch(credential: Option<&str>) -> Option<[u8; 32]> {
    let secret = credential.filter(|s| !s.is_empty())?;
    let mut hasher = Sha256::new();
    hasher.update(process_salt());
    hasher.update(b":");
    hasher.update(secret.as_bytes());
    Some(hasher.finalize().into())
}

pub(crate) fn unix_now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[must_use]
pub(crate) fn connection_auth_kind(connection_id: &str) -> ConnectionAuthKind {
    if connection_id == CHATGPT_PLAN_PROVIDER {
        ConnectionAuthKind::OAuth
    } else if is_local_provider(connection_id) {
        ConnectionAuthKind::LocalServer
    } else {
        ConnectionAuthKind::RemoteApiKey
    }
}

#[must_use]
pub(crate) fn connection_protocol(connection_id: &str) -> &'static str {
    match connection_id {
        "anthropic" => "anthropic",
        "gemini" => "gemini",
        CHATGPT_PLAN_PROVIDER => "chatgpt_oauth",
        OLLAMA_NAME => "ollama",
        LMSTUDIO_NAME => "lmstudio",
        LLAMACPP_NAME => "llama_cpp",
        LOCAL_OPENAI_COMPAT_NAME => "local_openai_compatible",
        _ => "openai",
    }
}

type Rows = HashMap<String, (ApiModelMetadata, u64)>;

#[derive(Clone)]
struct Flight {
    token: CancellationToken,
    result: Arc<(Mutex<Option<Receipt>>, Condvar)>,
}

#[derive(Clone)]
struct Receipt {
    outcome: ConnectionDiscoveryOutcome,
    diagnostic: ConnectionTestResult,
}

#[derive(Default)]
struct ConnectionCacheSlot {
    generation: u64,
    binding: Option<CacheBindingKey>,
    models: Rows,
    // None means no complete response yet. A later partial response can add
    // to a previous complete baseline, but cannot resurrect retired defaults.
    listed: Option<Vec<String>>,
    show_cache: HashMap<String, ApiModelMetadata>,
    status: ConnectionDiscoveryStatus,
    completeness: DiscoveryCompletenessState,
    fetched_at: Option<u64>,
    stale: bool,
    retry_at: Option<u64>,
    in_flight: Option<Flight>,
    owner: Option<usize>,
    #[cfg(test)]
    fixture: bool,
}

impl ConnectionCacheSlot {
    fn invalidate(&mut self) {
        if let Some(flight) = self.in_flight.take() {
            let _guard = flight
                .result
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            flight.token.cancel();
            flight.result.1.notify_all();
        }
        *self = Self {
            generation: self.generation.wrapping_add(1),
            ..Self::default()
        };
    }

    fn matches(&self, identity: &ConnectionIdentity) -> bool {
        #[cfg(test)]
        if self.fixture {
            return true;
        }
        self.binding
            .as_ref()
            .is_some_and(|b| &b.identity == identity)
    }

    fn snapshot(&self, identity: ConnectionIdentity, has_key: bool) -> ConnectionDiscoverySnapshot {
        let current = self.matches(&identity);
        let status = if current {
            self.status
        } else if has_key {
            ConnectionDiscoveryStatus::Saved
        } else {
            ConnectionDiscoveryStatus::NoCredentials
        };
        let now = unix_now_seconds();
        let fetched_at = self.fetched_at.filter(|_| current);
        ConnectionDiscoverySnapshot {
            connection_id: identity.connection_id.clone(),
            auth_kind: connection_auth_kind(&identity.connection_id),
            identity,
            status,
            completeness: if current {
                self.completeness
            } else {
                DiscoveryCompletenessState::None
            },
            authoritative_models: self.listed.clone().filter(|_| current),
            discovered_count: if current { self.models.len() } else { 0 },
            fetched_at,
            is_stale: current && (self.stale || expired(fetched_at, now)),
            retry_after_secs: self
                .retry_at
                .filter(|_| current)
                .map(|ts| ts.saturating_sub(now)),
            origin_requires_reconnect: false,
            hint: None,
        }
    }

    fn merge(&mut self, result: DiscoveryFetchOutcome, has_key: bool) {
        let now = unix_now_seconds();
        self.fetched_at = Some(now);
        self.retry_at = None;
        self.status = if result.is_public_catalog || !has_key {
            ConnectionDiscoveryStatus::CatalogReachable
        } else {
            ConnectionDiscoveryStatus::Verified
        };
        self.stale = result.completeness == DiscoveryCompleteness::Partial;
        if self.stale {
            self.completeness = DiscoveryCompletenessState::Partial;
        } else {
            self.completeness = DiscoveryCompletenessState::Complete;
            self.models.clear();
            self.listed = Some(Vec::with_capacity(result.items.len()));
        }
        for item in result.items {
            let id = item.model_id.clone();
            if self.models.insert(id.clone(), (item, now)).is_none() {
                if let Some(listed) = &mut self.listed {
                    listed.push(id);
                }
            }
        }
        if let Some(err) = result.truncated_error {
            self.record_error(err);
        }
    }

    fn record_error(&mut self, error: MetadataProbeError) {
        use ConnectionDiscoveryStatus as Status;
        use MetadataProbeError as Error;
        self.retry_at = None;
        self.stale = self.fetched_at.is_some();
        self.status = match error {
            Error::Forbidden | Error::AuthFailed => {
                self.models.clear();
                self.listed = None;
                self.show_cache.clear();
                self.completeness = DiscoveryCompletenessState::None;
                self.fetched_at = None;
                self.stale = false;
                if error == Error::Forbidden {
                    Status::ForbiddenScope
                } else {
                    Status::RejectedCredentials
                }
            }
            Error::RateLimited { retry_after_secs } => {
                self.retry_at =
                    retry_after_secs.map(|wait| unix_now_seconds().saturating_add(wait));
                Status::RateLimited
            }
            Error::UnsupportedDiscovery => {
                self.completeness = DiscoveryCompletenessState::Unsupported;
                Status::UnsupportedDiscovery
            }
            Error::InvalidConfig => Status::Saved,
            _ => Status::Offline,
        };
    }
}

fn expired(ts: Option<u64>, now: u64) -> bool {
    ts.is_some_and(|ts| now.saturating_sub(ts) >= METADATA_FRESHNESS_TTL_SECS)
}

fn registry() -> std::sync::MutexGuard<'static, HashMap<String, ConnectionCacheSlot>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, ConnectionCacheSlot>>> = OnceLock::new();
    REGISTRY
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

// Serialize destination validation + persistence with keyring edits. No HTTP,
// DNS or background wait may run while a mutation guard is held.
pub(crate) fn mutation_guard() -> std::sync::MutexGuard<'static, ()> {
    static MUTATIONS: Mutex<()> = Mutex::new(());
    MUTATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn on_connection_invalidated(id: &str) {
    registry().entry(id.to_owned()).or_default().invalidate();
}

fn db_owner(db: &Database) -> Option<usize> {
    db.lock()
        .ok()
        .map(|conn| std::ptr::from_ref(&*conn) as usize)
}

pub(crate) fn on_endpoint_changed(db: &Database, id: &str) {
    let owner = db_owner(db);
    if let Some(slot) = registry().get_mut(id) {
        if slot.owner == owner {
            slot.invalidate();
        }
    }
}

pub(crate) fn guard_endpoint_edit(
    db: &Database,
    key: &str,
    next: Option<&str>,
    credentials: &dyn CredentialSource,
) -> Result<Option<std::sync::MutexGuard<'static, ()>>, &'static str> {
    let id = if key == "openai_compat.base_url" {
        OPENAI_COMPAT_NAME
    } else if let Some(local) = key
        .strip_prefix("local.")
        .and_then(|k| k.strip_suffix(".base_url"))
        .filter(|id| is_local_provider(id))
    {
        local
    } else {
        return Ok(None);
    };
    if next
        .is_some_and(|url| !url.trim().is_empty() && normalize_discovery_destination(url).is_none())
    {
        return Err("Use a provider URL without credentials, query parameters or fragments.");
    }
    let lock = mutation_guard();
    let current = super::settings::SettingsService::new(db)
        .read(key)
        .map_err(|_| "Cannot read the current provider destination.")?;
    let default_url = crate::infrastructure::providers::catalog::local::find_local_provider(id)
        .and_then(|local| local.default_base_url);
    let normalized = |url: Option<&str>| {
        url.filter(|u| !u.trim().is_empty())
            .or(default_url)
            .and_then(normalize_discovery_destination)
    };
    if normalized(current.as_deref()) != normalized(next) && credentials.exists(id).unwrap_or(true)
    {
        return Err(
            "Disconnect the saved API key before changing this destination, then reconnect.",
        );
    }
    Ok(Some(lock))
}

fn identity(db: Option<&Database>, id: &str, generation: u64) -> ConnectionIdentity {
    let mut account_scope = "default".to_owned();
    let destination = if id == CHATGPT_PLAN_PROVIDER {
        "oauth".clone_into(&mut account_scope);
        Some("https://chatgpt.com/backend-api".to_owned())
    } else if is_local_provider(id) {
        "local".clone_into(&mut account_scope);
        db.and_then(|db| super::local_models::effective_local_base_url(db, id).ok())
    } else if id == OPENAI_COMPAT_NAME {
        db.and_then(|db| CompatEndpointService::new(db).read_config().ok())
            .and_then(|cfg| {
                cfg.validate().ok()?;
                // Scope includes organization and any caller-supplied account headers.
                // Never expose their raw values in snapshots, hints, logs or errors.
                let scope = serde_json::to_vec(&(&cfg.organization, &cfg.headers)).ok()?;
                let mut hash = Sha256::new();
                hash.update(process_salt());
                hash.update(scope);
                account_scope = format!("{:x}", hash.finalize());
                resolve_remote_discovery_url(id, Some(&cfg.normalized_endpoint()))
            })
    } else {
        resolve_remote_discovery_url(id, None)
    };
    ConnectionIdentity {
        connection_id: id.to_owned(),
        normalized_destination: destination
            .as_deref()
            .and_then(normalize_discovery_destination)
            .unwrap_or_default(),
        credential_generation: generation,
        protocol: connection_protocol(id).to_owned(),
        account_scope,
    }
}

fn cached<T>(
    db: Option<&Database>,
    id: &str,
    read: impl FnOnce(&ConnectionCacheSlot) -> T,
) -> Option<T> {
    let generation = {
        let guard = registry();
        let slot = guard.get(id)?;
        if slot.models.is_empty() {
            return None;
        }
        slot.generation
    };
    let current = identity(db, id, generation);
    let guard = registry();
    let slot = guard.get(id)?;
    slot.matches(&current).then(|| read(slot))
}

pub(crate) fn get_cached_api_metadata(
    db: Option<&Database>,
    id: &str,
    model: &str,
) -> Option<(ApiModelMetadata, Option<u64>, bool)> {
    cached(db, id, |slot| {
        let (metadata, ts) = slot.models.get(model)?;
        Some((
            metadata.clone(),
            Some(*ts),
            slot.stale || expired(Some(*ts), unix_now_seconds()),
        ))
    })?
}

pub(crate) fn list_valid_cached_models_for_connection(
    db: Option<&Database>,
    id: &str,
) -> Vec<String> {
    cached(db, id, |slot| slot.models.keys().cloned().collect()).unwrap_or_default()
}

pub(crate) fn list_valid_cached_model_keys(db: Option<&Database>) -> Vec<(String, String)> {
    let ids: Vec<_> = registry().keys().cloned().collect();
    ids.into_iter()
        .flat_map(|id| {
            list_valid_cached_models_for_connection(db, &id)
                .into_iter()
                .map(move |model| (id.clone(), model))
        })
        .collect()
}

#[cfg(test)]
pub(crate) fn cache_api_metadata_for_connection(id: &str, items: &[ApiModelMetadata]) {
    let mut guard = registry();
    let slot = guard.entry(id.to_owned()).or_default();
    slot.invalidate();
    slot.fixture = true;
    slot.models = items
        .iter()
        .map(|item| (item.model_id.clone(), (item.clone(), unix_now_seconds())))
        .collect();
}

#[cfg(test)]
pub(crate) fn clear_discovery_registry() {
    let mut guard = registry();
    for slot in guard.values_mut() {
        slot.invalidate();
    }
    guard.clear();
}

pub(crate) fn list_discovery_snapshots(db: &Database) -> Vec<ConnectionDiscoverySnapshot> {
    list_discovery_snapshots_with_source(db, &CredentialStore, || ChatGptOAuthStore::status().ok())
}

fn list_discovery_snapshots_with_source(
    db: &Database,
    creds: &dyn CredentialSource,
    oauth_reader: impl FnOnce() -> Option<ChatGptOAuthStatus>,
) -> Vec<ConnectionDiscoverySnapshot> {
    let _guard = mutation_guard();
    let oauth = oauth_reader();
    supported_providers()
        .into_iter()
        .map(|provider| {
            let id = &provider.name;
            let generation = registry().get(id).map_or(0, |slot| slot.generation);
            let mut current = identity(Some(db), id, generation);
            if id == CHATGPT_PLAN_PROVIDER {
                // OAuth owns its own account catalog. Never persist a second copy
                // in the API-key cache or merge in non-visible capability slugs.
                let mut result = ConnectionCacheSlot::default().snapshot(current, false);
                if let Some(st) = &oauth {
                    if st.connected {
                        result.status = ConnectionDiscoveryStatus::Saved;
                        result.authoritative_models =
                            Some(st.models.iter().map(|m| m.slug().to_owned()).collect());
                        result.discovered_count = st.models.len();
                        result.completeness = DiscoveryCompletenessState::Complete;
                    } else if st.problem == Some(ChatGptOAuthProblem::ReauthorizationRequired) {
                        result.status = ConnectionDiscoveryStatus::RejectedCredentials;
                    }
                }
                return result;
            }
            let keyless = is_local_provider(id)
                && is_validated_loopback_endpoint(&current.normalized_destination);
            let bound = registry().get(id).and_then(|s| s.binding.clone());
            let has_key = if keyless {
                false
            } else if let Some(binding) = bound {
                if let Ok(secret) = creds.read(id) {
                    let epoch = compute_secret_epoch(secret.as_deref());
                    if binding.identity != current || binding.secret_epoch != epoch {
                        let mut guard = registry();
                        let slot = guard.entry(id.clone()).or_default();
                        if slot.binding.as_ref() == Some(&binding) {
                            slot.invalidate();
                            current.credential_generation = slot.generation;
                        }
                    }
                    epoch.is_some()
                } else {
                    let mut snapshot = registry()
                        .entry(id.clone())
                        .or_default()
                        .snapshot(current, false);
                    snapshot.status = ConnectionDiscoveryStatus::Offline;
                    snapshot.is_stale = snapshot.fetched_at.is_some();
                    return snapshot;
                }
            } else {
                creds.exists(id).unwrap_or(false)
            };
            registry()
                .entry(id.clone())
                .or_default()
                .snapshot(current, has_key)
        })
        .collect()
}

struct Target {
    url: Option<String>,
    headers: Vec<(String, String)>,
    anonymous: bool,
    draft: bool,
}

/// Key provisioning for configurable endpoints requires a saved, validated target.
/// Keep the guard alive until the keyring write and generation bump complete.
pub(crate) fn guard_credential_save(
    db: &Database,
    id: &str,
) -> Result<std::sync::MutexGuard<'static, ()>, &'static str> {
    let guard = mutation_guard();
    if id == OPENAI_COMPAT_NAME || is_local_provider(id) {
        prepare(db, id, None)
            .map_err(|_| "Save a valid provider endpoint before connecting an API key.")?;
    }
    Ok(guard)
}

fn prepare(
    db: &Database,
    id: &str,
    url_override: Option<&str>,
) -> Result<Target, MetadataProbeError> {
    let mut target = Target {
        url: None,
        headers: Vec::new(),
        anonymous: false,
        draft: false,
    };
    let requested = url_override.map(str::trim).filter(|url| !url.is_empty());
    if is_local_provider(id) || id == OPENAI_COMPAT_NAME {
        let mut cfg = if id == OPENAI_COMPAT_NAME {
            CompatEndpointService::new(db)
                .read_config()
                .map_err(|_| MetadataProbeError::InvalidConfig)?
        } else {
            CompatConfig {
                base_url: super::local_models::effective_local_base_url(db, id).unwrap_or_default(),
                ..CompatConfig::default()
            }
        };
        let raw = requested.unwrap_or(&cfg.base_url);
        let destination =
            normalize_discovery_destination(raw).ok_or(MetadataProbeError::InvalidConfig)?;
        let loopback = is_validated_loopback_endpoint(raw);
        target.draft = Some(destination) != normalize_discovery_destination(&cfg.base_url);
        if target.draft && !loopback {
            return Err(MetadataProbeError::InvalidConfig);
        }
        target.anonymous = loopback && (is_local_provider(id) || target.draft);
        if is_local_provider(id) {
            target.url = Some(raw.to_string());
        } else {
            if target.draft {
                cfg = CompatConfig {
                    base_url: raw.to_owned(),
                    model: "probe".to_owned(),
                    ..CompatConfig::default()
                };
            }
            cfg.validate()
                .map_err(|_| MetadataProbeError::InvalidConfig)?;
            target.url = Some(cfg.normalized_endpoint());
            target.headers = cfg.headers;
            if let Some(org) = cfg.organization.filter(|org| !org.trim().is_empty()) {
                target.headers.push(("OpenAI-Organization".to_owned(), org));
            }
        }
    } else if resolve_remote_discovery_url(id, None).is_none() || requested.is_some() {
        return Err(MetadataProbeError::InvalidConfig);
    }
    Ok(target)
}

fn fetch(
    id: &str,
    target: &Target,
    token: &CancellationToken,
    credential: Option<&str>,
    timeout: Duration,
    show_cache: &mut HashMap<String, ApiModelMetadata>,
) -> Result<DiscoveryFetchOutcome, MetadataProbeError> {
    if is_local_provider(id) {
        let items = super::local_models::discover_local_models(
            id,
            target
                .url
                .as_deref()
                .ok_or(MetadataProbeError::InvalidConfig)?,
            credential,
            token,
            show_cache,
        )
        .map_err(|err| match err {
            LocalDiscoveryError::AuthFailed | LocalDiscoveryError::HttpStatus(401) => {
                MetadataProbeError::AuthFailed
            }
            LocalDiscoveryError::HttpStatus(403) => MetadataProbeError::Forbidden,
            LocalDiscoveryError::HttpStatus(404 | 405 | 501) => {
                MetadataProbeError::UnsupportedDiscovery
            }
            LocalDiscoveryError::HttpStatus(429) => MetadataProbeError::RateLimited {
                retry_after_secs: None,
            },
            LocalDiscoveryError::HttpStatus(code) => MetadataProbeError::HttpStatus(code),
            LocalDiscoveryError::Transport(err) => err.into(),
            LocalDiscoveryError::InvalidEndpoint(_) => MetadataProbeError::InvalidConfig,
            LocalDiscoveryError::UnexpectedResponse => MetadataProbeError::UnexpectedResponse,
        })?;
        return Ok(DiscoveryFetchOutcome {
            items,
            completeness: DiscoveryCompleteness::Complete,
            pages_fetched: 1,
            truncated_error: None,
            is_public_catalog: true,
        });
    }
    discover_connection_metadata_cancellable(
        token,
        id,
        credential,
        target.url.as_deref(),
        &target.headers,
        timeout,
    )
}
fn resolved_capabilities_for_connection(
    db: &Database,
    connection_id: &str,
) -> Vec<ConnectionModelCapabilities> {
    let overrides = read_effective_overrides(db);
    let mut model_ids: BTreeSet<String> = BTreeSet::new();

    for model in list_valid_cached_models_for_connection(Some(db), connection_id) {
        model_ids.insert(model);
    }
    if let Some(definition) = supported_providers()
        .into_iter()
        .find(|p| p.name == connection_id)
    {
        model_ids.extend(definition.models);
    }
    let prefix = format!("{connection_id}::");
    for key in overrides.keys() {
        if let Some(model) = key.strip_prefix(&prefix) {
            if !model.is_empty() {
                model_ids.insert(model.to_string());
            }
        }
    }
    if connection_id == OPENAI_COMPAT_NAME {
        if let Ok(cfg) = CompatEndpointService::new(db).read_config() {
            let trimmed = cfg.model.trim();
            if !trimmed.is_empty() {
                model_ids.insert(trimmed.to_string());
            }
        }
    }
    if let Ok(Some(selected_provider)) =
        super::settings::SettingsService::new(db).read(nexora_core::config::SELECTED_PROVIDER_KEY)
    {
        if selected_provider == connection_id {
            if let Ok(Some(selected_model)) = super::settings::SettingsService::new(db)
                .read(nexora_core::config::SELECTED_MODEL_KEY)
            {
                let trimmed = selected_model.trim();
                if !trimmed.is_empty() {
                    model_ids.insert(trimmed.to_string());
                }
            }
        }
    }

    model_ids
        .into_iter()
        .map(|model_id| {
            resolve_model_capabilities_with_overrides(
                Some(db),
                connection_id,
                &model_id,
                &overrides,
            )
        })
        .collect()
}

fn diagnostic(
    snapshot: &ConnectionDiscoverySnapshot,
    started: Instant,
    result: Result<usize, MetadataProbeError>,
) -> ConnectionTestResult {
    let (category, hint) = match result {
        Ok(count) => {
            let text = if snapshot.completeness == DiscoveryCompletenessState::Partial {
                format!("Partial list ({count} models). Existing models retained.")
            } else if snapshot.status == ConnectionDiscoveryStatus::Verified {
                format!("Verified access to the model list ({count} models).")
            } else {
                format!("Catalog reachable ({count} models). Key validity was not verified.")
            };
            (ConnectionTestCategory::Ok, text)
        }
        Err(err) => {
            let (category, hint) = classify_probe_error(err);
            let hint = if err == MetadataProbeError::NotRunning
                && is_local_provider(&snapshot.connection_id)
            {
                super::local_models::local_not_running_hint(&snapshot.connection_id)
            } else {
                hint
            };
            (category, hint.to_owned())
        }
    };
    ConnectionTestResult {
        ok: result.is_ok(),
        latency_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        discovered_count: result.unwrap_or(0),
        category,
        hint,
        auth_status: snapshot.status,
        completeness: snapshot.completeness,
        is_stale: snapshot.is_stale,
    }
}

fn unsuccessful(
    current: ConnectionIdentity,
    started: Instant,
    err: MetadataProbeError,
    has_key: bool,
) -> Receipt {
    let mut snapshot = ConnectionCacheSlot::default().snapshot(current, has_key);
    if err == MetadataProbeError::InvalidConfig {
        snapshot.status = ConnectionDiscoveryStatus::UnsupportedDiscovery;
        snapshot.completeness = DiscoveryCompletenessState::Unsupported;
    }
    let diagnostic = diagnostic(&snapshot, started, Err(err));
    Receipt {
        outcome: ConnectionDiscoveryOutcome {
            snapshot,
            capabilities: Vec::new(),
            discarded_stale: err == MetadataProbeError::Cancelled,
        },
        diagnostic,
    }
}

fn await_flight(
    flight: &Flight,
    current: ConnectionIdentity,
    started: Instant,
    timeout: Duration,
) -> Receipt {
    let (lock, condvar) = &*flight.result;
    let guard = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (result, _) = condvar
        .wait_timeout_while(guard, timeout, |result| {
            result.is_none() && !flight.token.is_cancelled()
        })
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    result
        .clone()
        .unwrap_or_else(|| unsuccessful(current, started, MetadataProbeError::Cancelled, false))
}

fn probe_draft(
    id: &str,
    current: ConnectionIdentity,
    target: &Target,
    started: Instant,
    timeout: Duration,
) -> Receipt {
    let mut snapshot = ConnectionCacheSlot::default().snapshot(current, false);
    let result = fetch(
        id,
        target,
        &CancellationToken::new(),
        None,
        timeout,
        &mut HashMap::new(),
    )
    .map(|result| {
        snapshot.status = ConnectionDiscoveryStatus::CatalogReachable;
        result.items.len()
    });
    let diagnostic = diagnostic(&snapshot, started, result);
    Receipt {
        outcome: ConnectionDiscoveryOutcome {
            snapshot,
            capabilities: Vec::new(),
            discarded_stale: false,
        },
        diagnostic,
    }
}

#[allow(clippy::too_many_lines)]
fn discover_connection_with_execution(
    db: &Database,
    execution: &RequestExecutionService<'_>,
    id: &str,
    url_override: Option<&str>,
    timeout: Duration,
) -> Receipt {
    let started = Instant::now();
    let mutation = mutation_guard();
    let generation = registry().get(id).map_or(0, |slot| slot.generation);
    let mut current = identity(Some(db), id, generation);
    let Ok(target) = prepare(db, id, url_override) else {
        let mut receipt = unsuccessful(current, started, MetadataProbeError::InvalidConfig, false);
        receipt.outcome.capabilities = resolved_capabilities_for_connection(db, id);
        return receipt;
    };
    drop(mutation);
    if target.draft {
        return probe_draft(id, current, &target, started, timeout);
    }
    let credential = if target.anonymous {
        None
    } else {
        execution
            .resolve_credential(id)
            .ok()
            .filter(|credential| !credential.is_empty())
    };
    let has_key = credential.is_some();
    let owner = db_owner(db);
    let epoch = compute_secret_epoch(credential.as_deref());
    let cancelled = || {
        unsuccessful(
            identity(Some(db), id, generation),
            started,
            MetadataProbeError::Cancelled,
            false,
        )
    };
    let admission = mutation_guard();
    if identity(Some(db), id, generation) != current {
        return cancelled();
    }
    let (flight, mut show_cache) = {
        let mut guard = registry();
        let slot = guard.entry(id.to_owned()).or_default();
        if slot.generation != generation {
            drop(guard);
            return cancelled();
        }
        if !has_key && !target.anonymous {
            slot.invalidate();
            current.credential_generation = slot.generation;
            drop(guard);
            let mut receipt = unsuccessful(current, started, MetadataProbeError::AuthFailed, false);
            receipt.outcome.capabilities = resolved_capabilities_for_connection(db, id);
            return receipt;
        }
        if slot
            .binding
            .as_ref()
            .is_some_and(|b| b.identity != current || b.secret_epoch != epoch)
        {
            slot.invalidate();
            current.credential_generation = slot.generation;
        }
        if let Some(flight) = slot.in_flight.clone() {
            drop(guard);
            drop(admission);
            return await_flight(&flight, current, started, timeout);
        }
        if let Some(retry) = slot.retry_at.filter(|ts| *ts > unix_now_seconds()) {
            let snapshot = slot.snapshot(current, has_key);
            drop(guard);
            let error = MetadataProbeError::RateLimited {
                retry_after_secs: Some(retry.saturating_sub(unix_now_seconds())),
            };
            return Receipt {
                diagnostic: diagnostic(&snapshot, started, Err(error)),
                outcome: ConnectionDiscoveryOutcome {
                    snapshot,
                    capabilities: resolved_capabilities_for_connection(db, id),
                    discarded_stale: false,
                },
            };
        }
        slot.owner = owner;
        slot.binding = Some(CacheBindingKey {
            identity: current.clone(),
            secret_epoch: epoch,
        });
        slot.status = ConnectionDiscoveryStatus::Checking;
        let flight = Flight {
            token: CancellationToken::new(),
            result: Arc::new((Mutex::new(None), Condvar::new())),
        };
        slot.in_flight = Some(flight.clone());
        (flight, slot.show_cache.clone())
    };
    drop(admission);
    let probe = is_local_provider(id)
        .then(|| super::local_models::begin_setup_probe(db, id, None))
        .flatten();
    let result = fetch(
        id,
        &target,
        &flight.token,
        credential.as_deref(),
        timeout,
        &mut show_cache,
    );
    // The generation invalidates concurrent writes from Nexora. Re-read the
    // source as well to catch account changes outside this process.
    let after_epoch = if has_key {
        compute_secret_epoch(execution.resolve_credential(id).ok().as_deref())
    } else {
        None
    };
    let mutation = mutation_guard();
    let destination = identity(Some(db), id, current.credential_generation);
    let (snapshot, diagnostic) = {
        let mut guard = registry();
        let slot = guard.entry(id.to_owned()).or_default();
        if flight.token.is_cancelled() || slot.generation != current.credential_generation {
            drop(guard);
            return cancelled();
        }
        if destination != current || after_epoch != epoch {
            slot.invalidate();
            drop(guard);
            return cancelled();
        }
        let summary = match result {
            Ok(outcome) => {
                if let (Some(probe), Some(url)) = (&probe, &target.url) {
                    crate::infrastructure::providers::local::setup_evidence::record_success(
                        probe, url, url,
                    );
                }
                slot.show_cache = show_cache;
                let count = outcome.items.len();
                let summary = outcome.truncated_error.map_or(Ok(count), Err);
                slot.merge(outcome, has_key);
                summary
            }
            Err(error) => {
                slot.record_error(error);
                Err(error)
            }
        };
        let snapshot = slot.snapshot(current, has_key);
        let diag = diagnostic(&snapshot, started, summary);
        (snapshot, diag)
    };
    let capabilities = resolved_capabilities_for_connection(db, id);
    let mut guard = registry();
    if flight.token.is_cancelled() {
        drop(guard);
        return cancelled();
    }
    let receipt = Receipt {
        outcome: ConnectionDiscoveryOutcome {
            snapshot,
            capabilities,
            discarded_stale: false,
        },
        diagnostic,
    };
    let (lock, condvar) = &*flight.result;
    *lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(receipt.clone());
    condvar.notify_all();
    guard.entry(id.to_owned()).or_default().in_flight = None;
    drop(guard);
    drop(mutation);
    receipt
}

pub(crate) fn discover_connection(db: &Database, id: &str) -> ConnectionDiscoveryOutcome {
    discover_connection_with_execution(
        db,
        &RequestExecutionService::new(db),
        id,
        None,
        METADATA_TIMEOUT,
    )
    .outcome
}

pub(crate) fn test_connection_unified(
    db: &Database,
    execution: &RequestExecutionService<'_>,
    id: &str,
    url_override: Option<&str>,
) -> ConnectionTestResult {
    discover_connection_with_execution(db, execution, id, url_override, METADATA_TIMEOUT).diagnostic
}

pub(crate) fn refresh_connection_via_discovery(
    db: &Database,
    execution: &RequestExecutionService<'_>,
    id: &str,
) -> Result<Vec<ConnectionModelCapabilities>, ExecutorError> {
    let receipt = discover_connection_with_execution(db, execution, id, None, METADATA_TIMEOUT);
    if receipt.outcome.discarded_stale {
        return Err(ExecutorError::Cancelled);
    }
    let snapshot = receipt.outcome.snapshot;
    if receipt.diagnostic.ok {
        return Ok(receipt
            .outcome
            .capabilities
            .into_iter()
            .filter(|c| c.fetched_at.is_some())
            .collect());
    }
    Err(match snapshot.status {
        ConnectionDiscoveryStatus::RejectedCredentials
        | ConnectionDiscoveryStatus::ForbiddenScope
        | ConnectionDiscoveryStatus::NoCredentials => ExecutorError::Authentication,
        ConnectionDiscoveryStatus::RateLimited => ExecutorError::RateLimited {
            retry_after_secs: snapshot.retry_after_secs,
        },
        ConnectionDiscoveryStatus::Saved | ConnectionDiscoveryStatus::UnsupportedDiscovery => {
            ExecutorError::InvalidRequest
        }
        _ => ExecutorError::Network,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::capabilities::TEST_CACHE_MUTEX;
    use crate::application::execution::ExecutionSources;
    use crate::application::providers::ProviderService;
    use crate::infrastructure::database::in_memory_database;
    use nexora_core::provider::{CredentialError, ExecutorRegistry};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    struct Keys(Option<&'static str>);

    impl CredentialSource for Keys {
        fn exists(&self, _: &str) -> Result<bool, CredentialError> {
            Ok(self.0.is_some())
        }
        fn read(&self, _: &str) -> Result<Option<String>, CredentialError> {
            Ok(self.0.map(str::to_owned))
        }
    }

    fn execution<'a>(db: &'a Database, key: &'static str) -> RequestExecutionService<'a> {
        let sources = ExecutionSources::with_test_sources(
            Arc::new(ExecutorRegistry::new()),
            Arc::new(Keys(Some(key))),
        );
        RequestExecutionService::with_sources(db, sources)
    }

    fn configure(db: &Database, url: String) {
        ProviderService::new(db)
            .create(OPENAI_COMPAT_NAME, "Compatible")
            .unwrap();
        CompatEndpointService::new(db)
            .write_config(&CompatConfig {
                base_url: url,
                model: "manual".to_owned(),
                organization: Some("scope-fixture".to_owned()),
                headers: vec![("x-scope".to_owned(), "hidden-header".to_owned())],
                ..CompatConfig::default()
            })
            .unwrap();
    }

    fn snapshot(db: &Database, source: &Keys) -> ConnectionDiscoverySnapshot {
        list_discovery_snapshots_with_source(db, source, || None)
            .into_iter()
            .find(|s| s.connection_id == OPENAI_COMPAT_NAME)
            .unwrap()
    }

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        let guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_discovery_registry();
        guard
    }

    #[test]
    fn clean_upgrade_other_identity_and_restart_do_not_imply_verification() {
        let _guard = lock();
        let db = in_memory_database();
        configure(
            &db,
            "https://EXAMPLE.org:443/v1/chat/completions".to_owned(),
        );
        let retained = Keys(Some("retained-fixture"));
        assert_eq!(
            snapshot(&db, &Keys(None)).status,
            ConnectionDiscoveryStatus::NoCredentials
        );
        let saved = snapshot(&db, &retained);
        assert_eq!(saved.status, ConnectionDiscoveryStatus::Saved);
        assert_eq!(
            saved.identity.normalized_destination,
            "https://example.org/v1/models"
        );
        let json = serde_json::to_string(&saved).unwrap();
        assert!(json.contains("credential_generation") && json.contains("remote_api_key"));
        assert!(
            !json.contains("retained-fixture")
                && !json.contains("hidden-header")
                && !json.contains("scope-fixture")
        );
        let mut slot = ConnectionCacheSlot {
            binding: Some(CacheBindingKey {
                identity: saved.identity,
                secret_epoch: compute_secret_epoch(retained.0),
            }),
            ..ConnectionCacheSlot::default()
        };
        slot.merge(complete(&["same"]), true);
        slot.fetched_at = Some(unix_now_seconds() - METADATA_FRESHNESS_TTL_SECS);
        registry().insert(OPENAI_COMPAT_NAME.into(), slot);
        let previous = snapshot(&db, &retained);
        assert!(previous.is_stale);
        assert_eq!(previous.status, ConnectionDiscoveryStatus::Verified);
        let other = snapshot(&db, &Keys(Some("different-fixture")));
        assert_eq!(other.status, ConnectionDiscoveryStatus::Saved);
        assert_eq!(other.discovered_count, 0);
        assert!(other.identity.credential_generation > previous.identity.credential_generation);
        assert_eq!(
            snapshot(&db, &Keys(None)).status,
            ConnectionDiscoveryStatus::NoCredentials
        );
        clear_discovery_registry();
        assert_eq!(
            snapshot(&db, &retained).status,
            ConnectionDiscoveryStatus::Saved
        );
        for new_url in [
            "https://another.example/v1/chat/completions",
            "https://example.org/other/chat/completions",
        ] {
            assert!(
                guard_endpoint_edit(&db, "openai_compat.base_url", Some(new_url), &retained)
                    .is_err()
            );
            assert!(
                guard_endpoint_edit(&db, "openai_compat.base_url", Some(new_url), &Keys(None))
                    .is_ok()
            );
        }
        assert!(guard_endpoint_edit(
            &db,
            "openai_compat.base_url",
            Some("https://example.org/v1/chat/completions/"),
            &retained
        )
        .is_ok());
        assert!(guard_endpoint_edit(
            &db,
            "local.ollama.base_url",
            Some("https://another.example"),
            &retained
        )
        .is_err());
    }

    fn complete(ids: &[&str]) -> DiscoveryFetchOutcome {
        DiscoveryFetchOutcome {
            items: ids
                .iter()
                .map(|id| ApiModelMetadata {
                    model_id: (*id).to_owned(),
                    ..ApiModelMetadata::default()
                })
                .collect(),
            completeness: DiscoveryCompleteness::Complete,
            pages_fetched: 1,
            truncated_error: None,
            is_public_catalog: false,
        }
    }

    #[test]
    fn partial_after_complete_preserves_the_baseline_and_each_rows_timestamp() {
        let mut slot = ConnectionCacheSlot::default();
        slot.merge(complete(&["retired", "current"]), true);
        slot.merge(complete(&["current"]), true);
        slot.models.get_mut("current").unwrap().1 = 42;
        let mut partial = complete(&["new"]);
        partial.completeness = DiscoveryCompleteness::Partial;
        partial.truncated_error = Some(MetadataProbeError::Timeout);
        slot.merge(partial, true);
        assert_eq!(slot.status, ConnectionDiscoveryStatus::Offline);
        assert!(slot.stale);
        assert_eq!(slot.models["current"].1, 42);
        assert_eq!(slot.listed.clone().unwrap(), ["current", "new"]);
        slot.merge(complete(&[]), true);
        assert!(slot.models.is_empty() && slot.listed.as_ref().unwrap().is_empty());
        slot.record_error(MetadataProbeError::UnsupportedDiscovery);
        assert_eq!(slot.status, ConnectionDiscoveryStatus::UnsupportedDiscovery);
        assert!(slot.stale && slot.listed.is_some());
    }

    #[test]
    fn public_catalog_does_not_verify_and_rejections_revoke_prior_access() {
        for (error, status) in [
            (
                MetadataProbeError::Forbidden,
                ConnectionDiscoveryStatus::ForbiddenScope,
            ),
            (
                MetadataProbeError::AuthFailed,
                ConnectionDiscoveryStatus::RejectedCredentials,
            ),
        ] {
            let mut slot = ConnectionCacheSlot::default();
            let mut list = complete(&["same"]);
            list.is_public_catalog =
                crate::infrastructure::providers::metadata::is_public_discovery_endpoint("nvidia");
            slot.merge(list, true);
            assert_eq!(slot.status, ConnectionDiscoveryStatus::CatalogReachable);
            slot.record_error(MetadataProbeError::RateLimited {
                retry_after_secs: Some(30),
            });
            assert!(slot.retry_at.is_some() && slot.stale && slot.models.contains_key("same"));
            slot.record_error(error);
            assert_eq!(slot.status, status);
            assert!(slot.models.is_empty() && slot.listed.is_none() && slot.fetched_at.is_none());
        }
    }

    fn receive(listener: &TcpListener) -> (std::net::TcpStream, String) {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut buf = [0u8; 4096];
        let n = stream.read(&mut buf).unwrap();
        (
            stream,
            String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase(),
        )
    }

    fn respond(mut stream: std::net::TcpStream, status: u16, body: &str) {
        let _ = write!(
            stream,
            "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    }

    #[test]
    fn pagination_draft_isolation_account_rotation_and_complete_empty_list() {
        let _guard = lock();
        let db = in_memory_database();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().unwrap()
        );
        configure(&db, url.clone());
        let server = thread::spawn(move || {
            for (index, (status, body)) in [
                (200, r#"{"data":[{"id":"same","context_length":8192}],"has_more":true,"last_id":"a&b"}"#),
                (200, r#"{"data":[{"id":"second"}]}"#),
                (200, r#"{"data":[{"id":"draft"}]}"#),
                (200, r#"{"data":[{"id":"new"}],"has_more":true}"#),
                (500, r#"{"error":"private-body"}"#),
                (404, "{}"),
                (200, r#"{"data":[]}"#),
                (401, "{}"),
                (403, "{}"),
            ].into_iter().enumerate() {
                let (stream, raw) = receive(&listener);
                assert!(raw.starts_with("get /"));
                if index == 1 { assert!(raw.starts_with("get /v1/models?after=a%26b ")); }
                if index == 2 {
                    assert!(raw.starts_with("get /draft/models "));
                    assert!(!raw.contains("authorization") && !raw.contains("hidden-header") && !raw.contains("scope-fixture"));
                }
                respond(stream, status, body);
            }
        });
        let fetch = |key, url: Option<&str>| {
            discover_connection_with_execution(
                &db,
                &execution(&db, key),
                OPENAI_COMPAT_NAME,
                url,
                METADATA_TIMEOUT,
            )
        };
        let first = fetch("fixture-A", None);
        assert_eq!(first.outcome.snapshot.discovered_count, 2);
        let draft = url.replace("/v1/", "/draft/");
        assert!(fetch("fixture-A", Some(&draft)).diagnostic.ok);
        assert!(get_cached_api_metadata(Some(&db), OPENAI_COMPAT_NAME, "same").is_some());
        assert!(get_cached_api_metadata(Some(&db), OPENAI_COMPAT_NAME, "draft").is_none());
        assert!(get_cached_api_metadata(Some(&db), "openai", "same").is_none());
        assert!(get_cached_api_metadata(None, OPENAI_COMPAT_NAME, "same").is_none());
        let partial = fetch("fixture-A", None).outcome;
        assert_eq!(
            partial.snapshot.completeness,
            DiscoveryCompletenessState::Partial
        );
        assert_eq!(partial.snapshot.discovered_count, 3);
        assert!(partial.snapshot.is_stale);
        let rotated = fetch("fixture-B", None).outcome;
        assert_eq!(
            rotated.snapshot.status,
            ConnectionDiscoveryStatus::UnsupportedDiscovery
        );
        assert_eq!(rotated.snapshot.discovered_count, 0);
        assert!(
            rotated.snapshot.identity.credential_generation
                > first.outcome.snapshot.identity.credential_generation
        );
        let empty = fetch("fixture-B", None).outcome;
        assert_eq!(empty.snapshot.authoritative_models, Some(Vec::new()));
        assert!(empty.capabilities.iter().any(|c| c.model_id == "manual"));
        assert_eq!(
            fetch("fixture-B", None).outcome.snapshot.status,
            ConnectionDiscoveryStatus::RejectedCredentials
        );
        assert_eq!(
            fetch("fixture-B", None).outcome.snapshot.status,
            ConnectionDiscoveryStatus::ForbiddenScope
        );
        server.join().unwrap();
        clear_discovery_registry();
    }

    #[test]
    fn simultaneous_refreshes_coalesce_and_late_200_after_disconnect_is_discarded() {
        let _guard = lock();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let db = in_memory_database();
        configure(&db, format!("http://{}/v1", listener.local_addr().unwrap()));
        let (notify, waiting) = mpsc::channel();
        let (release, paused) = mpsc::channel();
        let server = thread::spawn(move || {
            let (stream, _) = receive(&listener);
            notify.send(()).unwrap();
            paused.recv_timeout(Duration::from_secs(4)).unwrap();
            respond(stream, 200, r#"{"data":[{"id":"late"}]}"#);
            listener.set_nonblocking(true).unwrap();
            assert!(listener.accept().is_err());
        });
        thread::scope(|scope| {
            let fetch = || {
                discover_connection_with_execution(
                    &db,
                    &execution(&db, "fixture"),
                    OPENAI_COMPAT_NAME,
                    None,
                    METADATA_TIMEOUT,
                )
            };
            let first = scope.spawn(fetch);
            waiting.recv_timeout(Duration::from_secs(4)).unwrap();
            let second = scope.spawn(fetch);
            let deadline = Instant::now() + Duration::from_secs(3);
            while Arc::strong_count(
                &registry()[OPENAI_COMPAT_NAME]
                    .in_flight
                    .as_ref()
                    .unwrap()
                    .result,
            ) < 3
            {
                assert!(Instant::now() < deadline);
                thread::yield_now();
            }
            on_connection_invalidated(OPENAI_COMPAT_NAME);
            release.send(()).unwrap();
            assert!(first.join().unwrap().outcome.discarded_stale);
            assert!(second.join().unwrap().outcome.discarded_stale);
        });
        server.join().unwrap();
        assert!(get_cached_api_metadata(Some(&db), OPENAI_COMPAT_NAME, "late").is_none());
    }
}
