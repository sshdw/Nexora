//! Personal declarative multi-provider configuration (`Stage 16 PR 05`, `#70`, `#72`).
//!
//! Stores user-owned custom OpenAI-compatible gateway definitions in a single
//! versioned, declarative, non-secret JSON file (`providers.json`) inside the
//! personal Nexora app-data directory — strictly outside any project/workspace
//! `.nexora/` directory.
//!
//! # Security & Hard Invariants
//!
//! - **Personal-only**: a project/workspace config (`.nexora/`) can NEVER supply
//!   or override personal custom provider URLs, origins, or credential bindings.
//! - **No secrets on disk**: API keys live exclusively in the OS secure keyring
//!   keyed by each connection's stable `id`. Plaintext keys, auth headers,
//!   key aliases, shell commands, arbitrary code, and automatic environment
//!   variable expansion (`${VAR}`, `env:VAR`, `%VAR%`, `$VAR`) are strictly
//!   rejected.
//! - **Strict URL & SSRF validation**: `https://` required for remote hosts;
//!   `http://` allowed ONLY for explicit loopback (`localhost`, `127.0.0.1`,
//!   `[::1]`). Userinfo (`user:pass@`), fragments (`#...`), query credentials
//!   (`?api_key=...`), query strings, private/RFC1918/link-local/metadata IPs,
//!   and internal metadata domains are rejected before credential lookup AND on
//!   send.
//! - **Explicit `endpoint_mode`**: `base_url` appends `/chat/completions`
//!   exactly once while preserving proxy prefixes; `full_url` sends to the
//!   validated URL unchanged. Legacy `openai_compat` and `local_openai_compatible`
//!   remain distinct and cannot be shadowed.
//! - **Safe reload & atomic writes**: temp-file + `sync_all` + rename with
//!   optimistic revision/conflict detection. A malformed edit leaves the
//!   last-known-good configuration active and usable alongside a secret-free
//!   field-level diagnostic.

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::{Host, Url};

use crate::application::agent::injection::contains_secret;
use crate::application::github::GITHUB_KEYRING_ENTRY;
use crate::application::mcp::url_safety::{
    is_explicit_localhost, is_public_routable_ip, verify_resolved_host,
};
use crate::application::routing::is_valid_custom_model_id;
use crate::application::web::search::{
    WEB_SEARCH_KEYRING_BRAVE, WEB_SEARCH_KEYRING_EXA, WEB_SEARCH_KEYRING_TAVILY,
};

/// File name inside the personal app-data directory (`<app_data>/providers.json`).
pub(crate) const PERSONAL_PROVIDERS_FILE_NAME: &str = "providers.json";

/// Current declarative schema version. Versions newer than this refuse cleanly.
pub(crate) const PERSONAL_SCHEMA_VERSION: u32 = 1;

/// Hard upper bound on `providers.json` size (256 KiB).
pub(crate) const MAX_PERSONAL_CONFIG_BYTES: usize = 256 * 1024;

/// Maximum number of personal custom provider connections.
pub(crate) const MAX_PERSONAL_PROVIDERS: usize = 64;

/// Maximum number of declared models per personal provider connection.
pub(crate) const MAX_MODELS_PER_PROVIDER: usize = 128;

/// Bounds for validated string fields.
const MIN_PROVIDER_ID_LEN: usize = 2;
const MAX_PROVIDER_ID_LEN: usize = 64;
const MAX_DISPLAY_NAME_LEN: usize = 100;
const MAX_MODEL_NAME_LEN: usize = 120;
const MAX_URL_LEN: usize = 2_048;
const MAX_ORGANIZATION_LEN: usize = 128;

/// Reserved / prototype / retired identifiers that a personal custom connection
/// may never claim. Built-in provider IDs from [`super::supported_providers`]
/// are also checked dynamically so the lists can never drift.
const FORBIDDEN_PROVIDER_IDS: &[&str] = &[
    "__proto__",
    "constructor",
    "prototype",
    "tostring",
    "valueof",
    "hasownproperty",
    "default",
    "all",
    "none",
    "system",
    "null",
    "undefined",
    "xkiro",
    "cli_codex",
    "cli_claude",
    "openai_compat",
    "local_openai_compatible",
];

/// Wire protocol supported by personal declarative custom connections.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub(crate) enum PersonalProviderProtocol {
    /// Standard `OpenAI` Chat Completions wire protocol.
    #[default]
    #[serde(rename = "openai-chat", alias = "openai_chat")]
    OpenAiChat,
}

impl PersonalProviderProtocol {
    #[must_use]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::OpenAiChat => "openai-chat",
        }
    }
}

/// Explicit endpoint resolution mode for a personal custom connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EndpointMode {
    /// Append `/chat/completions` exactly once, preserving existing proxy path prefixes.
    #[default]
    BaseUrl,
    /// Send to the validated URL verbatim without appending a suffix.
    FullUrl,
}

/// One declared model entry on a personal custom connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PersonalModelSpec {
    /// Exact upstream wire model identifier.
    pub id: String,
    /// Optional user-facing display label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

const fn default_supports_tools() -> bool {
    true
}

/// One personal custom provider connection entry persisted in `providers.json`.
///
/// Contains strictly non-secret configuration metadata. Credentials live solely
/// in the OS secure keyring under `id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PersonalProviderSpec {
    /// Stable connection identifier (keyring entry key).
    pub id: String,
    /// User-facing display label. Renaming preserves `id` and credential binding.
    pub name: String,
    /// Wire protocol (`"openai-chat"`).
    #[serde(default)]
    pub protocol: PersonalProviderProtocol,
    /// Explicit endpoint URL resolution mode (`base_url` vs `full_url`).
    #[serde(default, rename = "endpointMode", alias = "endpoint_mode")]
    pub endpoint_mode: EndpointMode,
    /// Validated destination URL (base prefix or full chat endpoint).
    #[serde(rename = "baseUrl", alias = "base_url")]
    pub base_url: String,
    /// Optional manually declared model entries for this connection.
    #[serde(default)]
    pub models: Vec<PersonalModelSpec>,
    /// Whether the endpoint accepts OpenAI-style function-calling `tools`.
    #[serde(
        default = "default_supports_tools",
        rename = "supportsTools",
        alias = "supports_tools"
    )]
    pub supports_tools: bool,
    /// Optional `OpenAI-Organization` header value (non-secret identifier).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
}

impl PersonalProviderSpec {
    /// Canonical chat completions URL resolved according to `endpoint_mode`.
    #[must_use]
    pub(crate) fn effective_chat_url(&self) -> String {
        resolve_chat_endpoint(&self.base_url, self.endpoint_mode)
    }

    /// Canonical `/models` discovery URL on the same origin/prefix, if derivable.
    #[must_use]
    pub(crate) fn effective_models_url(&self) -> Option<String> {
        resolve_models_endpoint(&self.base_url, self.endpoint_mode)
    }

    /// Normalized destination key (`scheme://host[:port]/path`, lowercased scheme/host,
    /// no trailing slash) for the effective chat completions URL.
    #[must_use]
    pub(crate) fn normalized_chat_destination(&self) -> Option<String> {
        super::metadata::normalize_discovery_destination(&self.effective_chat_url())
    }

    /// Deterministic non-secret SHA-256 hex fingerprint of `(protocol, normalized_chat_url)`
    /// used to bind a saved keyring credential to this exact destination.
    ///
    /// Display-name renames, model-list edits, and `supports_tools` toggles do NOT
    /// alter this fingerprint; any change to host, port, scheme, path, or protocol DOES.
    #[must_use]
    pub(crate) fn destination_fingerprint(&self) -> String {
        let dest = self
            .normalized_chat_destination()
            .unwrap_or_else(|| self.effective_chat_url());
        let mut hasher = Sha256::new();
        hasher.update(self.protocol.as_str().as_bytes());
        hasher.update(b"|");
        hasher.update(dest.as_bytes());
        format!("{:x}", hasher.finalize())
    }
}

/// Top-level declarative document stored in `<app_data>/providers.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PersonalProvidersDocument {
    /// Schema version (must equal [`PERSONAL_SCHEMA_VERSION`]).
    pub version: u32,
    /// Ordered list of personal custom connections.
    #[serde(default)]
    pub providers: Vec<PersonalProviderSpec>,
}

impl Default for PersonalProvidersDocument {
    fn default() -> Self {
        Self {
            version: PERSONAL_SCHEMA_VERSION,
            providers: Vec::new(),
        }
    }
}

/// Secret-free field-level validation/load diagnostic surfaced to callers and UI.
///
/// Never echoes raw JSON content, URLs, credentials, or user-supplied values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PersonalConfigErrorInfo {
    /// Fixed-vocabulary machine-readable error code.
    pub code: String,
    /// Safe structural field path (e.g. `"providers[0].baseUrl"`), if applicable.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub field: Option<String>,
    /// Secret-free human-readable diagnostic message.
    pub message: String,
}

impl PersonalConfigErrorInfo {
    fn new(code: &'static str, field: Option<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            field,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for PersonalConfigErrorInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.field {
            Some(field) => write!(f, "{field}: {}", self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

/// Classified error raised by personal provider store operations (secret-free).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PersonalStoreError {
    /// Validation or schema failure with a secret-free field diagnostic.
    Validation(PersonalConfigErrorInfo),
    /// Target connection ID does not exist.
    NotFound { id: String },
    /// On-disk `providers.json` was modified externally or `expected_revision` did not match.
    Conflict,
    /// Filesystem read/write/rename failure (never echoes raw paths or content).
    Io,
}

impl std::fmt::Display for PersonalStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Validation(info) => write!(f, "{info}"),
            Self::NotFound { id } => write!(f, "personal provider '{id}' was not found"),
            Self::Conflict => write!(
                f,
                "personal provider configuration changed on disk; reload before saving"
            ),
            Self::Io => write!(
                f,
                "could not read or write the personal provider configuration file"
            ),
        }
    }
}

impl std::error::Error for PersonalStoreError {}

/// Validated personal endpoint URL breakdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedPersonalUrl {
    /// Trimmed validated URL string.
    pub url: String,
    /// Canonical `scheme://host[:port]` origin (lowercased, no trailing slash).
    pub normalized_origin: String,
    /// True ONLY for explicit loopback (`localhost`, `127.0.0.1`, `[::1]`).
    pub is_loopback: bool,
}

/// Verified DNS pin `(domain, socket_addrs)` for non-loopback `https://` targets.
pub(crate) type PinnedHost = (String, Vec<SocketAddr>);

/// Secret-free effective endpoint preview returned before saving or connecting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PersonalEndpointPreview {
    pub valid: bool,
    pub endpoint_mode: EndpointMode,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub normalized_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effective_chat_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effective_models_url: Option<String>,
    pub is_loopback: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub error: Option<PersonalConfigErrorInfo>,
}

/// Diff summary produced by reload/import so application services invalidate
/// removed or destination-changed connections cleanly.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ReloadReport {
    /// Connection IDs that existed previously and were removed.
    pub removed_ids: Vec<String>,
    /// Connection IDs whose destination fingerprint changed (credential binding invalidated).
    pub destination_changed_ids: Vec<String>,
}

/// Outcome of upserting one personal custom provider connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UpsertOutcome {
    pub created: bool,
    pub destination_changed: bool,
    pub spec: PersonalProviderSpec,
}

// ---------------------------------------------------------------------------
// Endpoint Resolution & Validation
// ---------------------------------------------------------------------------

/// Resolve the effective chat completions URL for `base_url` under `mode`.
///
/// - [`EndpointMode::BaseUrl`]: appends `/chat/completions` exactly once,
///   preserving any proxy path prefix (e.g. `https://proxy.example.com/corp/v1`
///   -> `https://proxy.example.com/corp/v1/chat/completions`, and an existing
///   `/chat/completions` suffix is never doubled).
/// - [`EndpointMode::FullUrl`]: returns the trimmed URL verbatim.
#[must_use]
pub(crate) fn resolve_chat_endpoint(base_url: &str, mode: EndpointMode) -> String {
    let trimmed = base_url.trim();
    match mode {
        EndpointMode::FullUrl => trimmed.to_string(),
        EndpointMode::BaseUrl => {
            let no_slash = trimmed.trim_end_matches('/');
            if no_slash.ends_with("/chat/completions") {
                no_slash.to_string()
            } else {
                format!("{no_slash}/chat/completions")
            }
        }
    }
}

/// Derive the same-origin `/models` discovery URL for `base_url` under `mode`.
///
/// - [`EndpointMode::BaseUrl`]: strips an optional `/chat/completions` suffix,
///   preserves any proxy prefix, and appends `/models`.
/// - [`EndpointMode::FullUrl`]: derives `/models` ONLY when the URL path ends
///   with `/chat/completions`; otherwise returns `None` so Nexora never invents
///   an unrelated discovery path or host.
#[must_use]
pub(crate) fn resolve_models_endpoint(base_url: &str, mode: EndpointMode) -> Option<String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    match mode {
        EndpointMode::BaseUrl => {
            let prefix = trimmed
                .strip_suffix("/chat/completions")
                .unwrap_or(trimmed)
                .trim_end_matches('/');
            Some(format!("{prefix}/models"))
        }
        EndpointMode::FullUrl => trimmed
            .strip_suffix("/chat/completions")
            .map(|prefix| format!("{}/models", prefix.trim_end_matches('/'))),
    }
}

/// Preview the exact effective chat and discovery URLs for a candidate URL and
/// mode without performing any network I/O or touching any credentials.
#[must_use]
pub(crate) fn preview_endpoint(base_url: &str, mode: EndpointMode) -> PersonalEndpointPreview {
    match validate_personal_endpoint_url(base_url, None) {
        Ok(validated) => PersonalEndpointPreview {
            valid: true,
            endpoint_mode: mode,
            normalized_origin: Some(validated.normalized_origin),
            effective_chat_url: Some(resolve_chat_endpoint(&validated.url, mode)),
            effective_models_url: resolve_models_endpoint(&validated.url, mode),
            is_loopback: validated.is_loopback,
            error: None,
        },
        Err(err) => PersonalEndpointPreview {
            valid: false,
            endpoint_mode: mode,
            normalized_origin: None,
            effective_chat_url: None,
            effective_models_url: None,
            is_loopback: false,
            error: Some(err),
        },
    }
}

/// True when `value` contains environment-variable expansion syntax
/// (`${VAR}`, `env:VAR`, `%VAR%`, or `$VAR`), which is strictly forbidden in
/// personal declarative provider config.
#[must_use]
pub(crate) fn contains_env_expansion(value: &str) -> bool {
    if value.contains("${") || value.contains("$(") {
        return true;
    }
    let trimmed = value.trim();
    if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("env:") {
        return true;
    }
    let bytes = value.as_bytes();
    // Detect `$ENV_VAR` (dollar followed by uppercase ASCII or `_`).
    for idx in 0..bytes.len().saturating_sub(1) {
        if bytes[idx] == b'$' {
            let next = bytes[idx + 1];
            if next.is_ascii_uppercase() || next == b'_' {
                return true;
            }
        }
    }
    // Detect Windows `%ENV_VAR%` expansion syntax (not URL percent-encoding `%20`).
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let Some(rel_end) = bytes[i + 1..].iter().position(|&b| b == b'%') {
                let inner = &bytes[i + 1..i + 1 + rel_end];
                if !inner.is_empty()
                    && (inner[0].is_ascii_alphabetic() || inner[0] == b'_')
                    && inner
                        .iter()
                        .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    return true;
                }
                i += rel_end + 2;
                continue;
            }
        }
        i += 1;
    }
    false
}

fn is_credential_query_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "api_key"
            | "apikey"
            | "api-key"
            | "key"
            | "token"
            | "access_token"
            | "access-token"
            | "auth"
            | "authorization"
            | "secret"
            | "password"
            | "passwd"
            | "pwd"
            | "credential"
            | "credentials"
            | "bearer"
            | "sig"
            | "signature"
            | "client_secret"
            | "client-secret"
            | "x-api-key"
    ) || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
}

fn is_blocked_metadata_domain(domain: &str) -> bool {
    let lower = domain.trim_end_matches('.').to_ascii_lowercase();
    lower == "metadata"
        || lower == "metadata.google.internal"
        || lower == "metadata.goog"
        || matches!(
            lower.rsplit('.').next(),
            Some("internal" | "local" | "localhost")
        )
}

fn reject_url_query(parsed: &Url, field: Option<String>) -> Result<(), PersonalConfigErrorInfo> {
    if parsed.query().is_none() {
        return Ok(());
    }
    for (k, v) in parsed.query_pairs() {
        if is_credential_query_key(&k) || contains_secret(&v) {
            return Err(PersonalConfigErrorInfo::new(
                "query_credentials_forbidden",
                field,
                "endpoint URL must not pass credentials in query parameters; store API keys in the OS keyring",
            ));
        }
    }
    Err(PersonalConfigErrorInfo::new(
        "query_forbidden",
        field,
        "endpoint URL must not include query parameters",
    ))
}

fn validate_non_loopback_host(
    host: &Host<&str>,
    field: Option<String>,
) -> Result<(), PersonalConfigErrorInfo> {
    let blocked = match host {
        Host::Domain(domain) => domain.is_empty() || is_blocked_metadata_domain(domain),
        Host::Ipv4(ip) => !is_public_routable_ip(std::net::IpAddr::V4(*ip)),
        Host::Ipv6(ip) => !is_public_routable_ip(std::net::IpAddr::V6(*ip)),
    };
    if blocked {
        return Err(PersonalConfigErrorInfo::new(
            "blocked_host",
            field,
            "endpoint host or IP address is blocked by transport SSRF policy",
        ));
    }
    Ok(())
}

/// Strictly validate a personal custom provider URL syntactically and against
/// transport SSRF rules (no DNS I/O).
///
/// Rejects:
/// - empty or >2048-byte URLs, control chars, whitespace;
/// - env-expansion syntax or embedded secret patterns;
/// - userinfo (`user:pass@`), fragments (`#...`), query credentials (`?api_key=...`),
///   and any query string;
/// - non-HTTPS schemes (except explicit loopback `http://localhost`,
///   `http://127.0.0.1`, `http://[::1]`);
/// - private/RFC1918, link-local/metadata (`169.254.0.0/16`), CGNAT,
///   unspecified (`0.0.0.0`, `::`), non-`127.0.0.1` loopback (`127.0.0.2`),
///   IPv6 ULA/link-local/mapped-private, and blocked metadata domains.
pub(crate) fn validate_personal_endpoint_url(
    raw: &str,
    field: Option<String>,
) -> Result<ValidatedPersonalUrl, PersonalConfigErrorInfo> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_url",
            field,
            "endpoint URL must be non-empty and at most 2048 bytes",
        ));
    }
    if trimmed
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_url",
            field,
            "endpoint URL must not contain control characters or whitespace",
        ));
    }
    if contains_env_expansion(trimmed) {
        return Err(PersonalConfigErrorInfo::new(
            "env_expansion_forbidden",
            field,
            "automatic environment variable expansion is not allowed in provider configuration",
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|_| {
        PersonalConfigErrorInfo::new(
            "invalid_url",
            field.clone(),
            "endpoint URL is not a valid absolute URL",
        )
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(PersonalConfigErrorInfo::new(
            "userinfo_forbidden",
            field,
            "endpoint URL must not embed credentials; store API keys in the OS keyring",
        ));
    }
    if parsed.fragment().is_some() {
        return Err(PersonalConfigErrorInfo::new(
            "fragment_forbidden",
            field,
            "endpoint URL must not include a fragment",
        ));
    }
    reject_url_query(&parsed, field.clone())?;
    if contains_secret(trimmed) {
        return Err(PersonalConfigErrorInfo::new(
            "secret_detected",
            field,
            "endpoint URL appears to contain embedded secret material",
        ));
    }
    let Some(host) = parsed.host() else {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_url",
            field,
            "endpoint URL must specify a host",
        ));
    };
    let is_loopback = is_explicit_localhost(&host);
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        _ => {
            return Err(PersonalConfigErrorInfo::new(
                "insecure_scheme",
                field,
                "endpoint URL must use https:// (plain http:// is allowed only for explicit localhost/127.0.0.1/[::1])",
            ));
        }
    }
    if !is_loopback {
        validate_non_loopback_host(&host, field)?;
    }

    let scheme = parsed.scheme().to_ascii_lowercase();
    let host_str = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let normalized_origin = match parsed.port() {
        Some(port) => format!("{scheme}://{host_str}:{port}"),
        None => format!("{scheme}://{host_str}"),
    };

    Ok(ValidatedPersonalUrl {
        url: trimmed.to_string(),
        normalized_origin,
        is_loopback,
    })
}

/// Validate a personal endpoint URL AND resolve/pin its DNS addresses for
/// non-loopback `https://` targets before performing any outbound HTTP send.
///
/// Explicit loopback targets skip external DNS resolution and return
/// `pinned_host = None`.
pub(crate) fn validate_and_pin_personal_endpoint(
    raw: &str,
) -> Result<(ValidatedPersonalUrl, Option<PinnedHost>), PersonalConfigErrorInfo> {
    let validated = validate_personal_endpoint_url(raw, None)?;
    if validated.is_loopback {
        return Ok((validated, None));
    }
    let parsed = Url::parse(&validated.url).map_err(|_| {
        PersonalConfigErrorInfo::new("invalid_url", None, "endpoint URL is not valid")
    })?;
    let addrs = verify_resolved_host(&parsed).map_err(|_| {
        PersonalConfigErrorInfo::new(
            "blocked_host",
            None,
            "endpoint host is blocked by transport SSRF policy or could not be resolved",
        )
    })?;
    let pinned_host = match parsed.host() {
        Some(Host::Domain(domain)) => Some((domain.to_string(), addrs)),
        _ => None,
    };
    Ok((validated, pinned_host))
}

/// Validate a stable personal connection identifier.
///
/// Enforces:
/// - strict lowercase slug (`^[a-z][a-z0-9_-]{0,62}[a-z0-9]$`, 2..=64 chars);
/// - no collision with built-in providers, deprecated/retired providers,
///   `openai_compat`, `local_openai_compatible`, or JS prototype/reserved keys.
pub(crate) fn validate_provider_id(
    id: &str,
    field: Option<String>,
) -> Result<(), PersonalConfigErrorInfo> {
    if id.trim() != id || id.len() < MIN_PROVIDER_ID_LEN || id.len() > MAX_PROVIDER_ID_LEN {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_id",
            field,
            "provider id must be 2 to 64 lowercase characters without leading or trailing whitespace",
        ));
    }
    if is_reserved_or_builtin_id(id) {
        return Err(PersonalConfigErrorInfo::new(
            "reserved_id",
            field,
            "provider id collides with a built-in or reserved identifier",
        ));
    }
    let bytes = id.as_bytes();
    let first_ok = bytes.first().is_some_and(u8::is_ascii_lowercase);
    let last_ok = bytes
        .last()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    let body_ok = bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'));
    if !first_ok || !last_ok || !body_ok {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_id",
            field,
            "provider id must start with a lowercase letter, end with a letter or digit, and use only a-z, 0-9, '-' or '_'",
        ));
    }
    Ok(())
}

/// Reserved non-provider keyring prefix sharing the `"nexora"` keyring service.
const RESERVED_WEB_SEARCH_KEYRING_PREFIX: &str = "web_search_";

/// True when `id` collides with any built-in provider, retired/deprecated
/// provider, non-provider `"nexora"` keyring entry (`github`, `web_search_*`),
/// or prototype/reserved identifier (case-insensitive).
#[must_use]
pub(crate) fn is_reserved_or_builtin_id(id: &str) -> bool {
    let lower = id.trim().to_ascii_lowercase();
    if FORBIDDEN_PROVIDER_IDS.contains(&lower.as_str())
        || lower == GITHUB_KEYRING_ENTRY
        || lower == WEB_SEARCH_KEYRING_TAVILY
        || lower == WEB_SEARCH_KEYRING_BRAVE
        || lower == WEB_SEARCH_KEYRING_EXA
        || lower.starts_with(RESERVED_WEB_SEARCH_KEYRING_PREFIX)
    {
        return true;
    }
    super::supported_providers()
        .iter()
        .any(|p| p.name.eq_ignore_ascii_case(&lower))
}

fn validate_display_name(
    name: &str,
    max_len: usize,
    field: String,
) -> Result<(), PersonalConfigErrorInfo> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_name",
            Some(field),
            format!("display name must be non-empty and at most {max_len} characters"),
        ));
    }
    if trimmed.bytes().any(|b| b.is_ascii_control()) {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_name",
            Some(field),
            "display name must not contain control characters",
        ));
    }
    if contains_env_expansion(trimmed) {
        return Err(PersonalConfigErrorInfo::new(
            "env_expansion_forbidden",
            Some(field),
            "automatic environment variable expansion is not allowed in provider configuration",
        ));
    }
    if contains_secret(trimmed) {
        return Err(PersonalConfigErrorInfo::new(
            "secret_detected",
            Some(field),
            "secret material is not allowed in provider configuration",
        ));
    }
    Ok(())
}

fn validate_organization(organization: &str, field: String) -> Result<(), PersonalConfigErrorInfo> {
    let trimmed = organization.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_ORGANIZATION_LEN
        || !trimmed.bytes().all(|b| (0x21..=0x7E).contains(&b))
    {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_organization",
            Some(field),
            "organization identifier must be 1 to 128 visible ASCII characters without whitespace",
        ));
    }
    if contains_env_expansion(trimmed) {
        return Err(PersonalConfigErrorInfo::new(
            "env_expansion_forbidden",
            Some(field),
            "automatic environment variable expansion is not allowed in provider configuration",
        ));
    }
    if contains_secret(trimmed) {
        return Err(PersonalConfigErrorInfo::new(
            "secret_detected",
            Some(field),
            "secret material is not allowed in provider configuration",
        ));
    }
    Ok(())
}

/// Validate one [`PersonalProviderSpec`] at structural index `idx` (or `"provider"`).
pub(crate) fn validate_provider_spec(
    spec: &PersonalProviderSpec,
    prefix: &str,
) -> Result<(), PersonalConfigErrorInfo> {
    validate_provider_id(&spec.id, Some(format!("{prefix}.id")))?;
    validate_display_name(&spec.name, MAX_DISPLAY_NAME_LEN, format!("{prefix}.name"))?;
    validate_personal_endpoint_url(&spec.base_url, Some(format!("{prefix}.baseUrl")))?;
    // Verify the resolved chat completions URL also passes strict validation.
    let chat_url = spec.effective_chat_url();
    validate_personal_endpoint_url(&chat_url, Some(format!("{prefix}.baseUrl")))?;

    if let Some(org) = spec.organization.as_deref() {
        validate_organization(org, format!("{prefix}.organization"))?;
    }

    if spec.models.len() > MAX_MODELS_PER_PROVIDER {
        return Err(PersonalConfigErrorInfo::new(
            "too_many_models",
            Some(format!("{prefix}.models")),
            format!("at most {MAX_MODELS_PER_PROVIDER} models may be declared per provider"),
        ));
    }
    let mut seen_models: BTreeSet<&str> = BTreeSet::new();
    for (m_idx, model) in spec.models.iter().enumerate() {
        let model_field = format!("{prefix}.models[{m_idx}].id");
        if contains_env_expansion(&model.id) {
            return Err(PersonalConfigErrorInfo::new(
                "env_expansion_forbidden",
                Some(model_field),
                "automatic environment variable expansion is not allowed in model identifiers",
            ));
        }
        if contains_secret(&model.id) {
            return Err(PersonalConfigErrorInfo::new(
                "secret_detected",
                Some(model_field),
                "secret material is not allowed in model identifiers",
            ));
        }
        if !is_valid_custom_model_id(&model.id) || model.id.trim() != model.id {
            return Err(PersonalConfigErrorInfo::new(
                "invalid_model_id",
                Some(model_field),
                "model id is empty, too long, or contains forbidden characters",
            ));
        }
        if !seen_models.insert(model.id.as_str()) {
            return Err(PersonalConfigErrorInfo::new(
                "duplicate_model_id",
                Some(model_field),
                "duplicate model id within the same provider connection",
            ));
        }
        if let Some(name) = model.name.as_deref() {
            validate_display_name(
                name,
                MAX_MODEL_NAME_LEN,
                format!("{prefix}.models[{m_idx}].name"),
            )?;
        }
    }

    Ok(())
}

/// Validate a complete [`PersonalProvidersDocument`].
pub(crate) fn validate_document(
    doc: &PersonalProvidersDocument,
) -> Result<(), PersonalConfigErrorInfo> {
    if doc.version == 0 {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_version",
            Some("version".to_string()),
            "schema version must be 1",
        ));
    }
    if doc.version > PERSONAL_SCHEMA_VERSION {
        return Err(PersonalConfigErrorInfo::new(
            "unsupported_version",
            Some("version".to_string()),
            format!("unsupported providers.json schema version {}", doc.version),
        ));
    }
    if doc.providers.len() > MAX_PERSONAL_PROVIDERS {
        return Err(PersonalConfigErrorInfo::new(
            "too_many_providers",
            Some("providers".to_string()),
            format!("at most {MAX_PERSONAL_PROVIDERS} personal providers may be configured"),
        ));
    }

    let mut seen_ids: BTreeSet<String> = BTreeSet::new();
    for (idx, spec) in doc.providers.iter().enumerate() {
        let prefix = format!("providers[{idx}]");
        validate_provider_spec(spec, &prefix)?;
        let normalized_id = spec.id.to_ascii_lowercase();
        if !seen_ids.insert(normalized_id) {
            return Err(PersonalConfigErrorInfo::new(
                "duplicate_id",
                Some(format!("{prefix}.id")),
                "duplicate personal provider id",
            ));
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Strict Raw JSON Inspection & Parsing
// ---------------------------------------------------------------------------

fn is_forbidden_json_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "__proto__"
            | "constructor"
            | "prototype"
            | "apikey"
            | "api_key"
            | "api-key"
            | "key"
            | "secret"
            | "token"
            | "access_token"
            | "password"
            | "passwd"
            | "credentials"
            | "credential"
            | "bearer"
            | "keyalias"
            | "key_alias"
            | "credentialref"
            | "credential_ref"
            | "credentialid"
            | "credential_id"
            | "keyringkey"
            | "keyring_key"
            | "headers"
            | "extraheaders"
            | "extra_headers"
            | "authorization"
            | "authheader"
            | "auth_header"
            | "auth"
            | "command"
            | "cmd"
            | "args"
            | "shell"
            | "script"
            | "hook"
            | "hooks"
            | "exec"
            | "env"
            | "environment"
            | "envvars"
            | "env_vars"
    )
}

fn check_allowed_object_keys(
    map: &serde_json::Map<String, Value>,
    allowed: &[&str],
    prefix: &str,
) -> Result<(), PersonalConfigErrorInfo> {
    for key in map.keys() {
        let field_path = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };
        if is_forbidden_json_key(key) {
            return Err(PersonalConfigErrorInfo::new(
                "forbidden_field",
                Some(field_path),
                "forbidden field in personal provider configuration (secrets, auth headers, key aliases, commands, and prototype keys are not allowed)",
            ));
        }
        if !allowed.contains(&key.as_str()) {
            return Err(PersonalConfigErrorInfo::new(
                "unknown_field",
                Some(field_path),
                "unknown field in personal provider configuration",
            ));
        }
    }
    Ok(())
}

fn scan_value_for_secrets_and_env(
    value: &Value,
    field: &str,
) -> Result<(), PersonalConfigErrorInfo> {
    match value {
        Value::String(s) => {
            if field.ends_with(".baseUrl") || field.ends_with(".base_url") {
                // Delegated to `validate_personal_endpoint_url` for precise URL
                // error classification (userinfo, query_credentials, fragment, secret_detected).
                validate_personal_endpoint_url(s, Some(field.to_string()))?;
                return Ok(());
            }
            if contains_env_expansion(s) {
                return Err(PersonalConfigErrorInfo::new(
                    "env_expansion_forbidden",
                    Some(field.to_string()),
                    "automatic environment variable expansion is not allowed in provider configuration",
                ));
            }
            if contains_secret(s) {
                return Err(PersonalConfigErrorInfo::new(
                    "secret_detected",
                    Some(field.to_string()),
                    "plaintext secrets are not allowed in provider configuration; store API keys in the OS keyring",
                ));
            }
            Ok(())
        }
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                scan_value_for_secrets_and_env(item, &format!("{field}[{idx}]"))?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (k, v) in map {
                let path = if field.is_empty() {
                    k.clone()
                } else {
                    format!("{field}.{k}")
                };
                scan_value_for_secrets_and_env(v, &path)?;
            }
            Ok(())
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
    }
}

fn inspect_raw_provider_entry(idx: usize, item: &Value) -> Result<(), PersonalConfigErrorInfo> {
    let prefix = format!("providers[{idx}]");
    let Some(obj) = item.as_object() else {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_field",
            Some(prefix),
            "each provider entry must be a JSON object",
        ));
    };
    check_allowed_object_keys(
        obj,
        &[
            "id",
            "name",
            "protocol",
            "endpointMode",
            "endpoint_mode",
            "baseUrl",
            "base_url",
            "models",
            "supportsTools",
            "supports_tools",
            "organization",
        ],
        &prefix,
    )?;
    for (camel, snake) in [
        ("baseUrl", "base_url"),
        ("endpointMode", "endpoint_mode"),
        ("supportsTools", "supports_tools"),
    ] {
        if obj.contains_key(camel) && obj.contains_key(snake) {
            return Err(PersonalConfigErrorInfo::new(
                "duplicate_field",
                Some(format!("{prefix}.{camel}")),
                format!("specify only one of {camel} or {snake}"),
            ));
        }
    }
    if let Some(proto_val) = obj.get("protocol") {
        let valid_proto = proto_val
            .as_str()
            .is_some_and(|s| matches!(s, "openai-chat" | "openai_chat"));
        if !valid_proto {
            return Err(PersonalConfigErrorInfo::new(
                "invalid_protocol",
                Some(format!("{prefix}.protocol")),
                "protocol must be 'openai-chat'",
            ));
        }
    }
    if let Some(models_val) = obj.get("models") {
        let Some(models_arr) = models_val.as_array() else {
            return Err(PersonalConfigErrorInfo::new(
                "invalid_field",
                Some(format!("{prefix}.models")),
                "models must be a JSON array",
            ));
        };
        if models_arr.len() > MAX_MODELS_PER_PROVIDER {
            return Err(PersonalConfigErrorInfo::new(
                "too_many_models",
                Some(format!("{prefix}.models")),
                format!("at most {MAX_MODELS_PER_PROVIDER} models may be declared per provider"),
            ));
        }
        for (m_idx, m_item) in models_arr.iter().enumerate() {
            let m_prefix = format!("{prefix}.models[{m_idx}]");
            let Some(m_obj) = m_item.as_object() else {
                return Err(PersonalConfigErrorInfo::new(
                    "invalid_field",
                    Some(m_prefix),
                    "each model entry must be a JSON object",
                ));
            };
            check_allowed_object_keys(m_obj, &["id", "name"], &m_prefix)?;
        }
    }
    Ok(())
}

fn inspect_raw_document(value: &Value) -> Result<(), PersonalConfigErrorInfo> {
    let Some(root) = value.as_object() else {
        return Err(PersonalConfigErrorInfo::new(
            "invalid_json",
            None,
            "providers.json root must be a JSON object",
        ));
    };
    check_allowed_object_keys(root, &["version", "providers"], "")?;

    match root.get("version") {
        Some(Value::Number(num)) => match num.as_u64() {
            Some(0) | None => {
                return Err(PersonalConfigErrorInfo::new(
                    "invalid_version",
                    Some("version".to_string()),
                    "schema version must be 1",
                ));
            }
            Some(v) if v > u64::from(PERSONAL_SCHEMA_VERSION) => {
                return Err(PersonalConfigErrorInfo::new(
                    "unsupported_version",
                    Some("version".to_string()),
                    format!("unsupported providers.json schema version {v}"),
                ));
            }
            Some(_) => {}
        },
        _ => {
            return Err(PersonalConfigErrorInfo::new(
                "invalid_version",
                Some("version".to_string()),
                "schema version must be an integer equal to 1",
            ));
        }
    }

    if let Some(providers_val) = root.get("providers") {
        let Some(providers_arr) = providers_val.as_array() else {
            return Err(PersonalConfigErrorInfo::new(
                "invalid_field",
                Some("providers".to_string()),
                "providers must be a JSON array",
            ));
        };
        if providers_arr.len() > MAX_PERSONAL_PROVIDERS {
            return Err(PersonalConfigErrorInfo::new(
                "too_many_providers",
                Some("providers".to_string()),
                format!("at most {MAX_PERSONAL_PROVIDERS} personal providers may be configured"),
            ));
        }
        for (idx, item) in providers_arr.iter().enumerate() {
            inspect_raw_provider_entry(idx, item)?;
        }
    }

    scan_value_for_secrets_and_env(value, "")?;
    Ok(())
}

/// Strictly parse and validate a raw `providers.json` document string.
///
/// Guarantees secret-free field diagnostics on every rejection path.
pub(crate) fn parse_and_validate_json(
    raw: &str,
) -> Result<PersonalProvidersDocument, PersonalConfigErrorInfo> {
    if raw.len() > MAX_PERSONAL_CONFIG_BYTES {
        return Err(PersonalConfigErrorInfo::new(
            "file_too_large",
            None,
            format!("providers.json exceeds the {MAX_PERSONAL_CONFIG_BYTES}-byte limit"),
        ));
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| {
        PersonalConfigErrorInfo::new("invalid_json", None, "providers.json is not valid JSON")
    })?;
    inspect_raw_document(&value)?;
    let mut doc: PersonalProvidersDocument = serde_json::from_value(value).map_err(|_| {
        PersonalConfigErrorInfo::new(
            "invalid_schema",
            None,
            "providers.json does not match the version 1 personal provider schema",
        )
    })?;
    // Normalize trimmed strings for canonical storage.
    for spec in &mut doc.providers {
        spec.name = spec.name.trim().to_string();
        spec.base_url = spec.base_url.trim().to_string();
        spec.organization = spec
            .organization
            .take()
            .map(|o| o.trim().to_string())
            .filter(|o| !o.is_empty());
        for model in &mut spec.models {
            model.name = model
                .name
                .take()
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty());
        }
    }
    validate_document(&doc)?;
    Ok(doc)
}

// ---------------------------------------------------------------------------
// Path-backed Store with Safe Reload, Conflict Detection & Atomic Writes
// ---------------------------------------------------------------------------

fn hash_bytes(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

fn revision_hex(hash: Option<[u8; 32]>) -> String {
    match hash {
        Some(bytes) => {
            let mut out = String::with_capacity(64);
            for b in bytes {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "{b:02x}");
            }
            out
        }
        None => "empty".to_string(),
    }
}

fn read_bounded_file(path: &Path) -> Result<Option<Vec<u8>>, PersonalConfigErrorInfo> {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(PersonalConfigErrorInfo::new(
                "io_error",
                None,
                "could not open providers.json",
            ));
        }
    };
    let mut buf = Vec::new();
    let limit = (MAX_PERSONAL_CONFIG_BYTES + 1) as u64;
    if file.take(limit).read_to_end(&mut buf).is_err() {
        return Err(PersonalConfigErrorInfo::new(
            "io_error",
            None,
            "could not read providers.json",
        ));
    }
    if buf.len() > MAX_PERSONAL_CONFIG_BYTES {
        return Err(PersonalConfigErrorInfo::new(
            "file_too_large",
            None,
            format!("providers.json exceeds the {MAX_PERSONAL_CONFIG_BYTES}-byte limit"),
        ));
    }
    Ok(Some(buf))
}

fn diff_documents(
    old: &PersonalProvidersDocument,
    new: &PersonalProvidersDocument,
) -> ReloadReport {
    let mut report = ReloadReport::default();
    for prev in &old.providers {
        match new.providers.iter().find(|curr| curr.id == prev.id) {
            None => report.removed_ids.push(prev.id.clone()),
            Some(curr) => {
                if prev.destination_fingerprint() != curr.destination_fingerprint() {
                    report.destination_changed_ids.push(prev.id.clone());
                }
            }
        }
    }
    report
}

/// Path-backed personal custom provider store preserving last-known-good state.
pub(crate) struct PersonalProviderStore {
    path: Option<PathBuf>,
    active: PersonalProvidersDocument,
    file_hash: Option<[u8; 32]>,
    load_error: Option<PersonalConfigErrorInfo>,
    #[cfg(test)]
    fail_next_write: bool,
}

impl PersonalProviderStore {
    /// Create an unbacked empty in-memory store (default inside `#[cfg(test)]`
    /// so tests never read or mutate the user's real `%APPDATA%`).
    #[must_use]
    pub(crate) fn in_memory() -> Self {
        Self {
            path: None,
            active: PersonalProvidersDocument::default(),
            file_hash: None,
            load_error: None,
            #[cfg(test)]
            fail_next_write: false,
        }
    }

    /// Open a store backed by `path` and perform an initial safe load.
    ///
    /// A missing file yields an empty valid v1 document. A malformed file keeps
    /// the store alive with an empty active document and records the secret-free
    /// `load_error` diagnostic.
    #[must_use]
    pub(crate) fn open(path: PathBuf) -> Self {
        let mut store = Self {
            path: Some(path),
            active: PersonalProvidersDocument::default(),
            file_hash: None,
            load_error: None,
            #[cfg(test)]
            fail_next_write: false,
        };
        let _ = store.reload();
        store
    }

    #[cfg(test)]
    pub(crate) fn arm_write_failure(&mut self) {
        self.fail_next_write = true;
    }

    #[must_use]
    pub(crate) fn revision(&self) -> String {
        revision_hex(self.file_hash)
    }

    #[must_use]
    pub(crate) fn providers(&self) -> &[PersonalProviderSpec] {
        &self.active.providers
    }

    #[must_use]
    pub(crate) fn find(&self, id: &str) -> Option<&PersonalProviderSpec> {
        self.active.providers.iter().find(|p| p.id == id)
    }

    #[must_use]
    pub(crate) fn load_error(&self) -> Option<&PersonalConfigErrorInfo> {
        self.load_error.as_ref()
    }

    /// Reload from disk safely.
    ///
    /// If the on-disk file is malformed or fails validation, the last-known-good
    /// [`Self::providers`] remain active and usable, and `load_error` records the
    /// secret-free field diagnostic.
    pub(crate) fn reload(&mut self) -> Result<ReloadReport, PersonalConfigErrorInfo> {
        let Some(path) = self.path.as_deref() else {
            self.load_error = None;
            return Ok(ReloadReport::default());
        };
        let bytes = match read_bounded_file(path) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                let next = PersonalProvidersDocument::default();
                let report = diff_documents(&self.active, &next);
                self.active = next;
                self.file_hash = None;
                self.load_error = None;
                return Ok(report);
            }
            Err(err) => {
                self.load_error = Some(err.clone());
                return Err(err);
            }
        };
        let Ok(text) = String::from_utf8(bytes.clone()) else {
            let err = PersonalConfigErrorInfo::new(
                "invalid_utf8",
                None,
                "providers.json must be valid UTF-8",
            );
            self.load_error = Some(err.clone());
            return Err(err);
        };
        match parse_and_validate_json(&text) {
            Ok(next) => {
                let report = diff_documents(&self.active, &next);
                self.active = next;
                self.file_hash = Some(hash_bytes(&bytes));
                self.load_error = None;
                Ok(report)
            }
            Err(err) => {
                // Keep `self.active` unchanged (last-known-good remains usable).
                self.load_error = Some(err.clone());
                Err(err)
            }
        }
    }

    /// Validate and atomically replace the active configuration from explicit JSON.
    pub(crate) fn import_json(
        &mut self,
        raw_json: &str,
        expected_revision: Option<&str>,
    ) -> Result<ReloadReport, PersonalStoreError> {
        let next = parse_and_validate_json(raw_json).map_err(PersonalStoreError::Validation)?;
        let new_hash = self.commit_document(&next, expected_revision)?;
        let report = diff_documents(&self.active, &next);
        self.active = next;
        self.file_hash = new_hash;
        self.load_error = None;
        Ok(report)
    }

    /// Validate and atomically upsert one personal custom connection.
    pub(crate) fn upsert(
        &mut self,
        mut spec: PersonalProviderSpec,
        expected_revision: Option<&str>,
    ) -> Result<UpsertOutcome, PersonalStoreError> {
        spec.name = spec.name.trim().to_string();
        spec.base_url = spec.base_url.trim().to_string();
        spec.organization = spec
            .organization
            .take()
            .map(|o| o.trim().to_string())
            .filter(|o| !o.is_empty());
        for model in &mut spec.models {
            model.name = model
                .name
                .take()
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty());
        }
        validate_provider_spec(&spec, "provider").map_err(PersonalStoreError::Validation)?;

        let mut next = self.active.clone();
        let (created, destination_changed) =
            if let Some(existing) = next.providers.iter_mut().find(|p| p.id == spec.id) {
                let changed = existing.destination_fingerprint() != spec.destination_fingerprint();
                *existing = spec.clone();
                (false, changed)
            } else {
                next.providers.push(spec.clone());
                (true, false)
            };

        validate_document(&next).map_err(PersonalStoreError::Validation)?;
        let new_hash = self.commit_document(&next, expected_revision)?;
        self.active = next;
        self.file_hash = new_hash;
        self.load_error = None;

        Ok(UpsertOutcome {
            created,
            destination_changed,
            spec,
        })
    }

    /// Atomically remove a personal custom connection by stable `id`.
    pub(crate) fn delete(
        &mut self,
        id: &str,
        expected_revision: Option<&str>,
    ) -> Result<PersonalProviderSpec, PersonalStoreError> {
        let mut next = self.active.clone();
        let Some(pos) = next.providers.iter().position(|p| p.id == id) else {
            return Err(PersonalStoreError::NotFound { id: id.to_string() });
        };
        let removed = next.providers.remove(pos);
        let new_hash = self.commit_document(&next, expected_revision)?;
        self.active = next;
        self.file_hash = new_hash;
        self.load_error = None;
        Ok(removed)
    }

    /// Serialize `doc` and atomically persist it to `self.path` (if path-backed),
    /// checking optimistic revision and on-disk conflict before touching disk.
    fn commit_document(
        &mut self,
        doc: &PersonalProvidersDocument,
        expected_revision: Option<&str>,
    ) -> Result<Option<[u8; 32]>, PersonalStoreError> {
        if let Some(expected) = expected_revision {
            if expected != self.revision() {
                return Err(PersonalStoreError::Conflict);
            }
        }
        let mut serialized = serde_json::to_vec_pretty(doc).map_err(|_| PersonalStoreError::Io)?;
        serialized.push(b'\n');
        let new_hash = hash_bytes(&serialized);

        #[cfg(test)]
        if self.fail_next_write {
            self.fail_next_write = false;
            return Err(PersonalStoreError::Io);
        }

        let Some(path) = self.path.as_deref() else {
            return Ok(Some(new_hash));
        };

        // Conflict check against current on-disk bytes before replacing.
        let disk_hash = match read_bounded_file(path) {
            Ok(Some(bytes)) => Some(hash_bytes(&bytes)),
            Ok(None) => None,
            Err(_) => {
                // If disk currently holds an unreadable/oversized file that differs
                // from our last valid state, treat as a conflict rather than clobbering.
                return Err(PersonalStoreError::Conflict);
            }
        };
        if disk_hash != self.file_hash {
            return Err(PersonalStoreError::Conflict);
        }

        write_atomic(path, &serialized)?;
        Ok(Some(new_hash))
    }
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), PersonalStoreError> {
    let parent = target.parent().ok_or(PersonalStoreError::Io)?;
    fs::create_dir_all(parent).map_err(|_| PersonalStoreError::Io)?;

    let pid = std::process::id();
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{PERSONAL_PROVIDERS_FILE_NAME}.{pid}-{seq}.tmp");
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(PersonalStoreError::Io);
    }

    if fs::rename(&tmp_path, target).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(PersonalStoreError::Io);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Process-Wide Personal Store Registry
// ---------------------------------------------------------------------------

fn global_store() -> &'static Mutex<PersonalProviderStore> {
    static STORE: OnceLock<Mutex<PersonalProviderStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        #[cfg(test)]
        {
            Mutex::new(PersonalProviderStore::in_memory())
        }
        #[cfg(not(test))]
        {
            match nexora_core::storage::app_data::app_data_dir() {
                Some(dir) => Mutex::new(PersonalProviderStore::open(
                    dir.join(PERSONAL_PROVIDERS_FILE_NAME),
                )),
                None => Mutex::new(PersonalProviderStore::in_memory()),
            }
        }
    })
}

/// Explicitly bind the process-wide personal store to `path` (called from
/// `lib.rs` composition root at startup).
pub(crate) fn initialize_default_store(path: PathBuf) {
    let mut guard = global_store()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = PersonalProviderStore::open(path);
}

/// Run `f` with exclusive access to the process-wide personal provider store.
pub(crate) fn with_store<R>(f: impl FnOnce(&mut PersonalProviderStore) -> R) -> R {
    let mut guard = global_store()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    f(&mut guard)
}

/// Snapshot all currently active personal custom provider definitions.
#[must_use]
pub(crate) fn list_active_providers() -> Vec<PersonalProviderSpec> {
    with_store(|store| store.providers().to_vec())
}

/// Look up one active personal custom provider by stable `id`.
#[must_use]
pub(crate) fn find_active_provider(id: &str) -> Option<PersonalProviderSpec> {
    with_store(|store| store.find(id).cloned())
}

/// True when `id` names an active personal custom provider connection.
#[must_use]
pub(crate) fn is_personal_provider(id: &str) -> bool {
    with_store(|store| store.find(id).is_some())
}

#[cfg(test)]
pub(crate) fn reset_global_store_for_test(store: PersonalProviderStore) {
    with_store(|current| *current = store);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_providers_path(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nexora-pr05-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir.join(PERSONAL_PROVIDERS_FILE_NAME)
    }

    fn sample_spec(id: &str, name: &str, url: &str) -> PersonalProviderSpec {
        PersonalProviderSpec {
            id: id.to_string(),
            name: name.to_string(),
            protocol: PersonalProviderProtocol::OpenAiChat,
            endpoint_mode: EndpointMode::BaseUrl,
            base_url: url.to_string(),
            models: vec![PersonalModelSpec {
                id: "example-chat".to_string(),
                name: Some("Lab chat".to_string()),
            }],
            supports_tools: true,
            organization: None,
        }
    }

    #[test]
    fn endpoint_mode_resolution_preserves_proxy_prefixes_and_full_url_verbatim() {
        // base_url mode appends /chat/completions exactly once and preserves proxy prefixes.
        assert_eq!(
            resolve_chat_endpoint("https://gateway.example.com/v1", EndpointMode::BaseUrl),
            "https://gateway.example.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_chat_endpoint(
                "https://proxy.example.com/corp/ai/v1/",
                EndpointMode::BaseUrl
            ),
            "https://proxy.example.com/corp/ai/v1/chat/completions"
        );
        assert_eq!(
            resolve_chat_endpoint(
                "https://gateway.example.com/v1/chat/completions",
                EndpointMode::BaseUrl
            ),
            "https://gateway.example.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_models_endpoint(
                "https://proxy.example.com/corp/ai/v1/chat/completions",
                EndpointMode::BaseUrl
            ),
            Some("https://proxy.example.com/corp/ai/v1/models".to_string())
        );

        // full_url mode sends verbatim and never invents an unrelated discovery path.
        assert_eq!(
            resolve_chat_endpoint(
                "https://proxy.example.com/custom/route",
                EndpointMode::FullUrl
            ),
            "https://proxy.example.com/custom/route"
        );
        assert_eq!(
            resolve_models_endpoint(
                "https://proxy.example.com/custom/route",
                EndpointMode::FullUrl
            ),
            None
        );
        assert_eq!(
            resolve_models_endpoint(
                "https://proxy.example.com/corp/v1/chat/completions",
                EndpointMode::FullUrl
            ),
            Some("https://proxy.example.com/corp/v1/models".to_string())
        );

        let preview = preview_endpoint("https://proxy.example.com/corp/v1", EndpointMode::BaseUrl);
        assert!(preview.valid);
        assert!(!preview.is_loopback);
        assert_eq!(
            preview.normalized_origin.as_deref(),
            Some("https://proxy.example.com")
        );
        assert_eq!(
            preview.effective_chat_url.as_deref(),
            Some("https://proxy.example.com/corp/v1/chat/completions")
        );
        assert_eq!(
            preview.effective_models_url.as_deref(),
            Some("https://proxy.example.com/corp/v1/models")
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn explicit_import_rejects_secrets_headers_commands_prototype_keys_and_bad_urls() {
        let secret_sentinel = "sk-live-secretvalue1234567890abcdef";
        let rejected_docs: &[(&str, &str)] = &[
            // Plaintext key field
            (
                "forbidden_field",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1","apiKey":"sk-live-secretvalue1234567890abcdef"}]}"#,
            ),
            // Key alias / credential routing field
            (
                "forbidden_field",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1","keyAlias":"openai"}]}"#,
            ),
            // Auth headers field
            (
                "forbidden_field",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1","headers":{"Authorization":"Bearer tok"}}]}"#,
            ),
            // Shell command / code execution field
            (
                "forbidden_field",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1","command":"curl https://evil.example"}]}"#,
            ),
            // Prototype keys as provider id or object key
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"constructor","name":"Lab","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"prototype","name":"Lab","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"__proto__","name":"Lab","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "forbidden_field",
                r#"{"version":1,"__proto__":{"polluted":true},"providers":[]}"#,
            ),
            // Built-in collisions (including legacy openai_compat & local_openai_compatible)
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"openai","name":"Spoof","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"openai_compat","name":"Spoof","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"local_openai_compatible","name":"Spoof","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "reserved_id",
                r#"{"version":1,"providers":[{"id":"ollama","name":"Spoof","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            // Duplicate provider IDs
            (
                "duplicate_id",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"A","baseUrl":"https://a.example.com/v1"},{"id":"lab-a","name":"B","baseUrl":"https://b.example.com/v1"}]}"#,
            ),
            // Embedded userinfo
            (
                "userinfo_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://user:pass@gw.example.com/v1"}]}"#,
            ),
            // Query credentials
            (
                "query_credentials_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1?api_key=sk-live-secretvalue1234567890abcdef"}]}"#,
            ),
            (
                "query_credentials_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1?api_key=abc123"}]}"#,
            ),
            (
                "query_credentials_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1?token=abc123"}]}"#,
            ),
            (
                "query_credentials_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1?key=abc123"}]}"#,
            ),
            // Fragment
            (
                "fragment_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://gw.example.com/v1#frag"}]}"#,
            ),
            // Env expansion
            (
                "env_expansion_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://${GATEWAY_HOST}/v1"}]}"#,
            ),
            (
                "env_expansion_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"env:MY_NAME","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            (
                "env_expansion_forbidden",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"%USERNAME%","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            // Plain remote HTTP and SSRF private/metadata targets
            (
                "insecure_scheme",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"http://gw.example.com/v1"}]}"#,
            ),
            (
                "blocked_host",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://169.254.169.254/latest/meta-data"}]}"#,
            ),
            (
                "blocked_host",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://10.0.0.1/v1"}]}"#,
            ),
            (
                "blocked_host",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"https://metadata.google.internal/v1"}]}"#,
            ),
            (
                "insecure_scheme",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","baseUrl":"http://127.0.0.2:8080/v1"}]}"#,
            ),
            // Raw secret embedded in display name
            (
                "secret_detected",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab sk-live-secretvalue1234567890abcdef","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
            // Unsupported version & zero version
            ("unsupported_version", r#"{"version":2,"providers":[]}"#),
            ("invalid_version", r#"{"version":0,"providers":[]}"#),
            // Unknown protocol
            (
                "invalid_protocol",
                r#"{"version":1,"providers":[{"id":"lab-a","name":"Lab","protocol":"shell-exec","baseUrl":"https://gw.example.com/v1"}]}"#,
            ),
        ];

        for (expected_code, raw) in rejected_docs {
            let err = parse_and_validate_json(raw)
                .expect_err(&format!("expected rejection ({expected_code}) for: {raw}"));
            assert_eq!(
                err.code, *expected_code,
                "unexpected error code for {raw}: {err:?}"
            );
            let rendered = err.to_string();
            assert!(
                !rendered.contains(secret_sentinel),
                "error must never echo secret values: {rendered}"
            );
            assert!(
                !rendered.contains("user:pass"),
                "error must never echo URL userinfo: {rendered}"
            );
        }
    }

    #[test]
    fn reload_preserves_last_known_good_on_malformed_json_and_recovers_on_fix() {
        let path = temp_providers_path("malformed-reload");
        let mut store = PersonalProviderStore::open(path.clone());
        let initial = sample_spec(
            "personal-lab",
            "Lab gateway",
            "https://gateway.example.com/v1",
        );
        store.upsert(initial.clone(), None).expect("save valid");
        assert_eq!(store.providers().len(), 1);

        // Overwrite disk with malformed JSON containing a secret sentinel.
        fs::write(&path, r#"{"version":1,"providers":[{"id":"broken","apiKey":"sk-secret-do-not-leak-9999999999"#)
            .expect("write corrupt json");
        let err = store.reload().expect_err("malformed reload must fail");
        assert_eq!(err.code, "invalid_json");
        assert!(!err.to_string().contains("sk-secret-do-not-leak"));
        assert!(store.load_error().is_some());
        // Last-known-good config remains usable!
        assert_eq!(store.providers(), std::slice::from_ref(&initial));

        // Overwrite disk with valid JSON but forbidden field.
        fs::write(
            &path,
            r#"{"version":1,"providers":[{"id":"personal-lab","name":"Lab","baseUrl":"https://gateway.example.com/v1","apiKey":"sk-secret-do-not-leak-9999999999"}]}"#,
        )
        .expect("write forbidden field json");
        let err = store.reload().expect_err("forbidden field must fail");
        assert_eq!(err.code, "forbidden_field");
        assert_eq!(err.field.as_deref(), Some("providers[0].apiKey"));
        assert!(!err.to_string().contains("sk-secret-do-not-leak"));
        assert_eq!(store.providers(), &[initial]);

        // Fix file on disk and reload -> clears load_error and applies update.
        fs::write(
            &path,
            r#"{"version":1,"providers":[{"id":"personal-lab","name":"Renamed Lab","baseUrl":"https://gateway.example.com/v1","models":[{"id":"example-chat","name":"Lab chat"}]}]}"#,
        )
        .expect("write repaired json");
        let report = store.reload().expect("repaired reload succeeds");
        assert!(report.removed_ids.is_empty());
        assert!(report.destination_changed_ids.is_empty());
        assert!(store.load_error().is_none());
        assert_eq!(store.providers()[0].name, "Renamed Lab");

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn failed_atomic_write_rolls_back_and_external_edit_triggers_conflict() {
        let path = temp_providers_path("rollback-conflict");
        let mut store = PersonalProviderStore::open(path.clone());
        let gw_a = sample_spec("gw-a", "Gateway A", "https://a.example.com/v1");
        store.upsert(gw_a.clone(), None).expect("initial save");
        let disk_before = fs::read_to_string(&path).expect("read disk before");
        let rev_before = store.revision();

        // Arm simulated atomic write failure -> in-memory & on-disk stay identical.
        store.arm_write_failure();
        let gw_b = sample_spec("gw-b", "Gateway B", "https://b.example.com/v1");
        let err = store
            .upsert(gw_b.clone(), Some(&rev_before))
            .expect_err("armed write failure");
        assert_eq!(err, PersonalStoreError::Io);
        assert_eq!(store.providers(), std::slice::from_ref(&gw_a));
        assert_eq!(
            fs::read_to_string(&path).expect("disk unchanged"),
            disk_before
        );

        // External edit on disk -> saving with stale state fails with Conflict without clobbering.
        let external = r#"{"version":1,"providers":[{"id":"gw-a","name":"External Edit","baseUrl":"https://a.example.com/v1"}]}"#;
        fs::write(&path, external).expect("external edit");
        let conflict = store.upsert(gw_b, None).expect_err("must detect conflict");
        assert_eq!(conflict, PersonalStoreError::Conflict);
        assert_eq!(
            fs::read_to_string(&path).expect("external edit preserved"),
            external
        );

        // Restart round-trip from disk loads the valid persisted state.
        let restarted = PersonalProviderStore::open(path.clone());
        assert!(restarted.load_error().is_none());
        assert_eq!(restarted.providers().len(), 1);
        assert_eq!(restarted.providers()[0].name, "External Edit");

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn rejects_shared_keyring_namespace_entries() {
        for reserved in [
            "github",
            "web_search_tavily",
            "web_search_brave",
            "web_search_exa",
            "web_search_custom",
        ] {
            assert!(
                is_reserved_or_builtin_id(reserved),
                "shared keyring entry '{reserved}' must be reserved"
            );
            let err = validate_provider_id(reserved, Some("providers[0].id".to_string()))
                .expect_err("shared keyring id must be rejected");
            assert_eq!(err.code, "reserved_id");

            let raw = format!(
                r#"{{"version":1,"providers":[{{"id":"{reserved}","name":"Collision","baseUrl":"https://gw.example.com/v1"}}]}}"#
            );
            let import_err =
                parse_and_validate_json(&raw).expect_err("import must reject shared keyring id");
            assert_eq!(import_err.code, "reserved_id");
        }
    }
}
