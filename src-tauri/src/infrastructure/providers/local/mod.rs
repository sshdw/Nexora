//! Local model runtime adapters: endpoint validation, timeouts, model ID
//! validation, and native discovery for Ollama, LM Studio, `llama.cpp`, and
//! generic local OpenAI-compatible servers (Stage 12).
//!
//! Security invariants:
//! - Explicit loopback HTTP (`http://127.0.0.1`, `http://localhost`,
//!   `http://[::1]`) is permitted ONLY for dedicated local provider
//!   connections.
//! - Non-loopback endpoints require `https://` AND must pass
//!   `verify_resolved_host` (blocking RFC1918/link-local/metadata/DNS-rebinding
//!   targets).
//! - Embedded userinfo (`user:pass@`) and URL fragments (`#...`) are rejected.
//! - Discovered model IDs are validated against length, control chars,
//!   whitespace, path separators (`/` and `\`), and `..` traversal sequences.

#![allow(clippy::doc_markdown)]

pub mod generic;
pub mod llamacpp;
pub mod lmstudio;
pub mod ollama;
pub(crate) mod setup_evidence;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use nexora_core::provider::{LocalEndpoint, PreparedConnectionPolicy, SharedExecutor};
use url::Url;

use crate::application::mcp::url_safety::{
    is_explicit_localhost, validate_mcp_url, verify_resolved_host,
};

use super::catalog::local::find_local_provider;
use super::metadata::ApiModelMetadata;
use super::openai::OpenAiExecutor;
use super::transport::TransportProbeError;

/// Maximum accepted length of a local endpoint URL (bytes).
pub(crate) const MAX_LOCAL_ENDPOINT_LEN: usize = 2_048;

/// Maximum accepted length of a discovered or custom local model identifier.
pub(crate) const MAX_LOCAL_MODEL_ID_LEN: usize = 256;

/// Connect timeout for local model discovery and `/api/show` probes (3s).
pub(crate) const LOCAL_DISCOVERY_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Request timeout for local model discovery endpoints (15s).
pub(crate) const LOCAL_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);

pub(crate) fn remaining(deadline: std::time::Instant) -> Result<Duration, LocalDiscoveryError> {
    deadline
        .checked_duration_since(std::time::Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or(LocalDiscoveryError::Transport(TransportProbeError::Timeout))
}

/// Request timeout for Ollama `/api/show` enrichment (10s).
pub(crate) const LOCAL_SHOW_TIMEOUT: Duration = Duration::from_secs(10);

/// Connect timeout for local inference requests (5s).
pub(crate) const LOCAL_INFERENCE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Default total/TTFT timeout for local inference requests (300s / 5m).
pub(crate) const LOCAL_INFERENCE_DEFAULT_TIMEOUT: Duration = Duration::from_mins(5);

/// Maximum configurable timeout for local inference requests (600s / 10m).
pub(crate) const LOCAL_INFERENCE_MAX_TIMEOUT: Duration = Duration::from_mins(10);

/// Inter-chunk stream idle timeout for local inference (120s / 2m), applied only
/// after the first SSE/stream line has been received.
pub(crate) const LOCAL_STREAM_IDLE_TIMEOUT: Duration = Duration::from_mins(2);

/// Clamp an optional user-configured local inference timeout to `1s..=600s`,
/// defaulting to `300s`.
#[must_use]
pub(crate) fn clamp_local_inference_timeout(requested: Option<Duration>) -> Duration {
    match requested {
        Some(duration) if duration.is_zero() => LOCAL_INFERENCE_DEFAULT_TIMEOUT,
        Some(duration) => duration.min(LOCAL_INFERENCE_MAX_TIMEOUT),
        None => LOCAL_INFERENCE_DEFAULT_TIMEOUT,
    }
}

/// Validated local runtime endpoint metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedLocalEndpoint {
    /// Normalized base URL with trailing slashes removed.
    pub base_url: String,
    /// True only when the host is an explicit loopback host (`127.0.0.1`,
    /// `localhost`, or `::1`). Keyless execution is allowed ONLY when true.
    pub is_loopback: bool,
    /// Verified DNS pin `(domain, addrs)` for non-loopback `https://` domain
    /// endpoints, preventing DNS rebinding between validation and connect.
    pub pinned_host: Option<(String, Vec<SocketAddr>)>,
}

/// Secret-free validation errors for local runtime endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocalEndpointError {
    EmptyOrTooLong,
    ControlChars,
    InvalidSyntax,
    UserinfoForbidden,
    FragmentForbidden,
    UnsupportedScheme,
    MissingHost,
    InsecureNonLoopbackHttp,
    BlockedOrUnresolvableHost,
}

impl LocalEndpointError {
    #[must_use]
    pub(crate) const fn message(self) -> &'static str {
        match self {
            Self::EmptyOrTooLong => "local endpoint URL must be non-empty and at most 2048 bytes",
            Self::ControlChars => "local endpoint URL contains control characters or whitespace",
            Self::InvalidSyntax => "local endpoint URL is not a valid absolute URL",
            Self::UserinfoForbidden => "local endpoint URL must not embed credentials",
            Self::FragmentForbidden => "local endpoint URL must not include a fragment",
            Self::UnsupportedScheme => "local endpoint URL must use http:// (loopback) or https://",
            Self::MissingHost => "local endpoint URL must specify a host",
            Self::InsecureNonLoopbackHttp => {
                "plain http:// is allowed only for explicit loopback hosts; use https:// for remote endpoints"
            }
            Self::BlockedOrUnresolvableHost => {
                "non-loopback endpoint host is blocked by SSRF policy or could not be resolved"
            }
        }
    }
}

impl std::fmt::Display for LocalEndpointError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for LocalEndpointError {}

/// Validate a local runtime endpoint URL.
///
/// - Explicit loopback (`localhost`, `127.0.0.1`, `[::1]`) may use `http://` or `https://`.
/// - Non-loopback hosts MUST use `https://` AND pass `validate_mcp_url` +
///   `verify_resolved_host` (preventing SSRF/DNS-rebinding to private/metadata IPs).
/// - Userinfo (`user:pass@`) and fragments (`#...`) are always rejected.
pub(crate) fn validate_local_endpoint(
    raw: &str,
) -> Result<ValidatedLocalEndpoint, LocalEndpointError> {
    let trimmed = raw.trim();
    let is_loopback = classify_local_url(trimmed)?;
    let mut pinned_host: Option<(String, Vec<SocketAddr>)> = None;
    if !is_loopback {
        // Non-loopback endpoints require HTTPS + SSRF/DNS host verification.
        let safe_url =
            validate_mcp_url(trimmed).map_err(|_| LocalEndpointError::BlockedOrUnresolvableHost)?;
        let resolved = verify_resolved_host(&safe_url)
            .map_err(|_| LocalEndpointError::BlockedOrUnresolvableHost)?;
        if let Some(url::Host::Domain(domain)) = safe_url.host() {
            pinned_host = Some((domain.to_string(), resolved));
        }
    }

    let base_url = trimmed.trim_end_matches('/').to_string();
    Ok(ValidatedLocalEndpoint {
        base_url,
        is_loopback,
        pinned_host,
    })
}

// Pure syntax/classification; do not resolve hosts from a setup status read.
fn classify_local_url(trimmed: &str) -> Result<bool, LocalEndpointError> {
    if trimmed.is_empty() || trimmed.len() > MAX_LOCAL_ENDPOINT_LEN {
        return Err(LocalEndpointError::EmptyOrTooLong);
    }
    if trimmed
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(LocalEndpointError::ControlChars);
    }
    let parsed = Url::parse(trimmed).map_err(|_| LocalEndpointError::InvalidSyntax)?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LocalEndpointError::UserinfoForbidden);
    }
    if parsed.fragment().is_some() {
        return Err(LocalEndpointError::FragmentForbidden);
    }
    let Some(host) = parsed.host() else {
        return Err(LocalEndpointError::MissingHost);
    };
    let is_loopback = is_explicit_localhost(&host);
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        "http" => return Err(LocalEndpointError::InsecureNonLoopbackHttp),
        _ => return Err(LocalEndpointError::UnsupportedScheme),
    }

    Ok(is_loopback)
}

/// Return true only when `raw` is a valid explicit loopback endpoint.
#[must_use]
pub(crate) fn is_validated_loopback_endpoint(raw: &str) -> bool {
    classify_local_url(raw.trim()).unwrap_or(false)
}

/// Strip `/v1/chat/completions`, `/chat/completions`, or `/v1` suffix to obtain
/// the runtime root base URL (used for native endpoints like `/api/tags`,
/// `/api/v1/models`, and `/props`).
#[must_use]
pub(crate) fn root_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let without_chat = trimmed
        .strip_suffix("/chat/completions")
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    let without_v1 = without_chat
        .strip_suffix("/v1")
        .unwrap_or(without_chat)
        .trim_end_matches('/');
    without_v1.to_string()
}

/// Derive the OpenAI-compatible `/v1/chat/completions` endpoint URL from a
/// local runtime base URL.
#[must_use]
pub(crate) fn chat_completions_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/chat/completions")
    } else {
        format!("{trimmed}/v1/chat/completions")
    }
}

/// Validate a discovered or user-supplied local model identifier.
///
/// Rejects empty strings, leading/trailing whitespace, control characters,
/// ASCII whitespace, path separators (`/` and `\`), path traversal (`..`),
/// and identifiers exceeding [`MAX_LOCAL_MODEL_ID_LEN`].
#[must_use]
pub(crate) fn is_valid_local_model_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_LOCAL_MODEL_ID_LEN || id.trim() != id {
        return false;
    }
    if id
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return false;
    }
    if id.contains('/') || id.contains('\\') || id.contains("..") {
        return false;
    }
    true
}

/// One model discovered from a local runtime, carrying optional digest and
/// normalized [`ApiModelMetadata`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveredLocalModel {
    pub model_id: String,
    pub display_name: Option<String>,
    pub digest: Option<String>,
    pub metadata: ApiModelMetadata,
}

/// Secret-free error category for local runtime discovery probes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocalDiscoveryError {
    InvalidEndpoint(LocalEndpointError),
    Transport(TransportProbeError),
    AuthFailed,
    HttpStatus(u16),
    UnexpectedResponse,
}

/// Construct a local [`OpenAiExecutor`] for a validated local endpoint and
/// provider identity, configured with `policy`. Keyless execution is enabled
/// ONLY when `endpoint.is_loopback` is true. Non-loopback endpoints pin their
/// verified DNS addresses so DNS rebinding cannot bypass SSRF policy.
#[must_use]
pub(crate) fn build_local_executor_with_policy(
    provider: &str,
    endpoint: &LocalEndpoint,
    policy: PreparedConnectionPolicy,
) -> Option<SharedExecutor> {
    let descriptor = find_local_provider(provider)?;
    let chat_url = chat_completions_url(&endpoint.base_url);
    Some(Arc::new(
        OpenAiExecutor::local_with_policy(
            descriptor.name,
            chat_url,
            endpoint.timeout,
            endpoint.is_loopback,
            endpoint.pinned_host.clone(),
        )
        .with_execution_policy(policy),
    ))
}
