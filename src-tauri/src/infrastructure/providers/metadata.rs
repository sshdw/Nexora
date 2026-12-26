//! Zero-token provider API metadata fetcher & parser (`M06` / P10).
//!
//! Queries provider `/models` metadata endpoints over HTTP `GET` without
//! generating any completion tokens, extracting context window, reasoning/thinking
//! capability, tool support, and modality/attachment flags per model id.
//!
//! All HTTP errors are mapped to secret-free categories; credentials and raw
//! URLs/error bodies never leave this module.

use std::collections::{BTreeMap, HashSet};
use std::time::{Duration, Instant};

use nexora_core::provider::{CancellationToken, ExecutorError};
use serde::{Deserialize, Serialize};
use url::Url;

use super::catalog::openai::find_preset;
use super::transport::{Credential, HttpClient, PostOutcome, TransportProbeError};

pub(crate) const METADATA_TIMEOUT: Duration = Duration::from_secs(10);
/// Hard upper bound on `/models` pagination requests per discovery pass.
pub(crate) const MAX_DISCOVERY_PAGES: usize = 10;
/// Maximum `Retry-After` delay (seconds) we will sleep in-band for a single
/// bounded retry on HTTP 429; longer waits surface `RateLimited` immediately.
const MAX_INBAND_429_RETRY_SECS: u64 = 2;
const CANCEL_SLEEP_SLICE: Duration = Duration::from_millis(20);

/// Documented token-window accounting semantics for a model's context limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ContextWindowSemantics {
    /// Combined context window shared by input and output tokens.
    #[default]
    Combined,
    /// Separate input token limit independent of `max_output_tokens`
    /// (e.g. Gemini `inputTokenLimit`, Anthropic `max_input_tokens`).
    SeparateInput,
}

/// Independent tri-state graded-effort capability status from provider metadata.
///
/// Kept separate from boolean `supports_thinking` and level-list availability
/// so an explicit provider effort denial (e.g. Anthropic `effort.supported: false`
/// alongside `thinking.supported: true`) is never erased into a plain empty list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EffortSupport {
    #[default]
    Unknown,
    Supported,
    Denied,
}

/// Capability fields discovered from a provider's zero-token `/models` endpoint.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ApiModelMetadata {
    /// Upstream model identifier.
    pub model_id: String,
    /// Reported effective input/context window in tokens (> 0), when exposed by the API.
    pub context_window: Option<u32>,
    /// Documented semantics of `context_window` (`combined` vs `separate_input`), when known.
    #[serde(default)]
    pub context_window_semantics: Option<ContextWindowSemantics>,
    /// Reported maximum output/completion tokens (> 0), when exposed by the API.
    pub max_output_tokens: Option<u32>,
    /// Independent graded-effort capability verdict, when exposed separately from `supports_thinking`.
    #[serde(default)]
    pub effort_support: EffortSupport,
    /// Sendable reasoning effort strings from API metadata, if any.
    ///
    /// - `None` = absent/unknown (never fabricated from a bare thinking boolean).
    /// - `Some(vec![])` = explicitly unsupported or denied (`supports_thinking: false`
    ///   or `effort.supported: false`).
    /// - `Some(non_empty)` = provider-reported effort strings (adapter-encodable
    ///   filtering happens during capability resolution).
    pub supported_efforts: Option<Vec<String>>,
    /// Raw provider-reported effort evidence strings (preserved across all recognized
    /// top-level and nested sources even when a thinking/effort denial clears sendable
    /// `supported_efforts` to `Some(vec![])`).
    #[serde(default)]
    pub reported_effort_evidence: Option<Vec<String>>,
    /// Whether the API metadata explicitly advertises thinking/reasoning support.
    pub supports_thinking: Option<bool>,
    /// Whether the API metadata explicitly advertises image/file/multimodal input.
    pub supports_attachments: Option<bool>,
    /// Whether the API metadata explicitly advertises tool/function calling.
    pub supports_tools: Option<bool>,
}

impl ApiModelMetadata {
    /// True when the API response supplied at least one concrete capability
    /// field (not a thin `{ id }` listing where every field is `None`).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn has_any_field(&self) -> bool {
        self.context_window.is_some()
            || self.max_output_tokens.is_some()
            || self.effort_support != EffortSupport::Unknown
            || self.supported_efforts.is_some()
            || self.reported_effort_evidence.is_some()
            || self.supports_thinking.is_some()
            || self.supports_attachments.is_some()
            || self.supports_tools.is_some()
    }
}

/// Check all free-form values before publication. Effort evidence is already
/// ASCII-normalized, so compare normalized values for both IDs and evidence.
pub(crate) fn reflects_sensitive_value(
    row: &ApiModelMetadata,
    credential: Option<&str>,
    headers: &[(String, String)],
) -> bool {
    credential
        .into_iter()
        .chain(headers.iter().map(|(_, value)| value.as_str()))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .any(|value| {
            let normalized = value.to_ascii_lowercase();
            std::iter::once(&row.model_id)
                .chain(row.supported_efforts.iter().flatten())
                .chain(row.reported_effort_evidence.iter().flatten())
                .any(|field| field.to_ascii_lowercase().contains(&normalized))
        })
}

#[must_use]
pub(crate) fn is_public_listing(id: &str, url: &str) -> bool {
    is_public_discovery_endpoint(id) || is_public_discovery_url(url)
}

/// Secret-free outcome error for connection diagnostic probes and discovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MetadataProbeError {
    /// HTTP 401 or missing required credential.
    AuthFailed,
    /// HTTP 403 (forbidden scope, organization restriction, or entitlement block).
    Forbidden,
    /// HTTP 404 / 405 / 501 (provider does not support or disabled `/models` listing).
    UnsupportedDiscovery,
    /// HTTP 429 (rate limited, with optional `Retry-After` hint in seconds).
    RateLimited {
        retry_after_secs: Option<u64>,
    },
    Timeout,
    DnsOrProxy,
    TlsError,
    NotRunning,
    HttpStatus(u16),
    UnexpectedResponse,
    InvalidConfig,
    CredentialUnavailable,
    Cancelled,
}

impl From<TransportProbeError> for MetadataProbeError {
    fn from(err: TransportProbeError) -> Self {
        match err {
            TransportProbeError::Timeout => Self::Timeout,
            TransportProbeError::TlsError => Self::TlsError,
            TransportProbeError::NotRunning => Self::NotRunning,
            TransportProbeError::DnsOrProxy => Self::DnsOrProxy,
            TransportProbeError::Cancelled => Self::Cancelled,
        }
    }
}

/// Whether a `/models` discovery pass retrieved an authoritative complete list
/// or stopped early with only a partial subset of pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiscoveryCompleteness {
    /// All pages completed cleanly (including an authoritative empty list `[]`).
    Complete,
    /// Pagination stopped early due to a later-page failure, missing cursor, or page cap.
    Partial,
}

/// Structured result of one bounded, cancellable zero-token `/models` discovery pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveryFetchOutcome {
    pub items: Vec<ApiModelMetadata>,
    pub completeness: DiscoveryCompleteness,
    pub pages_fetched: usize,
    pub truncated_error: Option<MetadataProbeError>,
    /// True when the contacted `/models` endpoint is a known public catalog
    /// whose HTTP 200 does NOT validate account credentials.
    pub is_public_catalog: bool,
}

/// Built-in providers whose `/models` endpoints serve public unauthenticated
/// catalogs: an HTTP 200 proves catalog reachability only, never key validity.
#[must_use]
pub(crate) fn is_public_discovery_endpoint(connection_id: &str) -> bool {
    matches!(connection_id, "nvidia" | "openrouter" | "opencode_zen")
}

/// True when `raw_url` targets a known public unauthenticated catalog host.
#[must_use]
pub(crate) fn is_public_discovery_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "integrate.api.nvidia.com" | "openrouter.ai" | "opencode.ai"
    )
}

/// Normalize a validated endpoint URL into a canonical, secret-free destination
/// identifier (`scheme://host[:non_default_port]/path` with no userinfo, query,
/// fragment, or trailing slash). Returns `None` for invalid or userinfo-bearing URLs.
#[must_use]
pub(crate) fn normalize_discovery_destination(raw_url: &str) -> Option<String> {
    let parsed = Url::parse(raw_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let scheme = parsed.scheme().to_ascii_lowercase();
    let port_part = match parsed.port() {
        Some(port) => format!(":{port}"),
        None => String::new(),
    };
    let path = parsed.path().trim_end_matches('/');
    Some(format!("{scheme}://{host}{port_part}{path}"))
}

/// Derive an OpenAI-style `/models` URL from a `/chat/completions` or base URL.
#[must_use]
pub(crate) fn openai_models_url(chat_or_base_url: &str) -> String {
    let trimmed = chat_or_base_url.trim().trim_end_matches('/');
    if let Some(prefix) = trimmed.strip_suffix("/chat/completions") {
        format!("{prefix}/models")
    } else if trimmed.ends_with("/models") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/models")
    }
}

/// Resolve the canonical zero-token discovery URL for a remote provider
/// (without performing any HTTP). Returns `None` for unconfigured or unknown
/// providers (including `openai_compat` without a valid `compat_chat_url`).
#[must_use]
pub(crate) fn resolve_remote_discovery_url(
    connection_id: &str,
    compat_chat_url: Option<&str>,
) -> Option<String> {
    match connection_id {
        "anthropic" => Some("https://api.anthropic.com/v1/models".to_string()),
        "gemini" => Some("https://generativelanguage.googleapis.com/v1beta/models".to_string()),
        "openai" => Some("https://api.openai.com/v1/models".to_string()),
        "openai_compat" => compat_chat_url
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(openai_models_url),
        other => find_preset(other)
            .map(|preset| openai_models_url(preset.endpoint))
            .or_else(|| {
                super::personal::find_active_provider(other)
                    .and_then(|spec| spec.effective_models_url())
            }),
    }
}

/// Parsed single page from a provider `/models` response.
struct ParsedMetadataPage {
    items: Vec<ApiModelMetadata>,
    next_cursor: Option<String>,
    /// True when the response advertised more pages (`has_more: true`) without
    /// providing a usable cursor, forcing `DiscoveryCompleteness::Partial`.
    incomplete_without_cursor: bool,
}

type MetadataRequest<'a> = (
    String,
    Option<Credential<'a>>,
    &'static [(&'static str, &'static str)],
    &'a [(String, String)],
    PaginationParam,
    PageParser,
);

type PageParser = fn(&[u8]) -> Result<ParsedMetadataPage, ExecutorError>;

#[derive(Clone, Copy)]
enum PaginationParam {
    OpenAiAfter,
    AnthropicAfterId,
    GeminiPageToken,
}

impl PaginationParam {
    const fn query_key(self) -> &'static str {
        match self {
            Self::OpenAiAfter => "after",
            Self::AnthropicAfterId => "after_id",
            Self::GeminiPageToken => "pageToken",
        }
    }
}

fn append_cursor_same_origin(
    base_url: &str,
    param: PaginationParam,
    cursor: &str,
) -> Result<String, MetadataProbeError> {
    let mut parsed = Url::parse(base_url).map_err(|_| MetadataProbeError::InvalidConfig)?;
    parsed
        .query_pairs_mut()
        .append_pair(param.query_key(), cursor);
    Ok(parsed.into())
}

fn sleep_cancellable_slice(token: &CancellationToken, duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    while Instant::now() < deadline {
        if token.is_cancelled() {
            return false;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(remaining.min(CANCEL_SLEEP_SLICE));
    }
    !token.is_cancelled()
}

#[allow(clippy::too_many_arguments)]
fn fetch_single_page_bounded(
    client: &HttpClient,
    token: &CancellationToken,
    url: &str,
    credential: Option<Credential<'_>>,
    extra_headers: &[(&'static str, &'static str)],
    extra_headers_owned: &[(String, String)],
    deadline: Instant,
    parser: PageParser,
) -> Result<ParsedMetadataPage, MetadataProbeError> {
    let mut attempts = 0u32;
    loop {
        if token.is_cancelled() {
            return Err(MetadataProbeError::Cancelled);
        }
        let timeout = deadline.saturating_duration_since(Instant::now());
        if timeout.is_zero() {
            return Err(MetadataProbeError::Timeout);
        }
        let outcome = client.get_json_probe(
            token,
            url,
            credential,
            extra_headers,
            extra_headers_owned,
            timeout,
        )?;
        match outcome {
            PostOutcome::Success(bytes) => {
                return parser(&bytes).map_err(|_| MetadataProbeError::UnexpectedResponse);
            }
            PostOutcome::Failure(snapshot) => match snapshot.status {
                401 => return Err(MetadataProbeError::AuthFailed),
                403 => return Err(MetadataProbeError::Forbidden),
                404 | 405 | 501 => return Err(MetadataProbeError::UnsupportedDiscovery),
                429 => {
                    let retry_after = snapshot.retry_after_secs;
                    if attempts == 0
                        && retry_after.is_some_and(|secs| {
                            secs <= MAX_INBAND_429_RETRY_SECS
                                && Instant::now() + Duration::from_secs(secs) < deadline
                        })
                    {
                        attempts += 1;
                        let wait = Duration::from_secs(retry_after.unwrap_or(1));
                        if !sleep_cancellable_slice(token, wait) {
                            return Err(MetadataProbeError::Cancelled);
                        }
                        continue;
                    }
                    return Err(MetadataProbeError::RateLimited {
                        retry_after_secs: retry_after,
                    });
                }
                status => return Err(MetadataProbeError::HttpStatus(status)),
            },
        }
    }
}

/// Bounded, cancellable, redirect-free zero-token `/models` discovery with
/// same-origin pagination, partial-page detection, and public-catalog tagging.
#[allow(clippy::too_many_lines)]
pub(crate) fn discover_connection_metadata_cancellable(
    token: &CancellationToken,
    connection_id: &str,
    credential: Option<&str>,
    compat_chat_url: Option<&str>,
    compat_headers: &[(String, String)],
    timeout: Duration,
) -> Result<DiscoveryFetchOutcome, MetadataProbeError> {
    if token.is_cancelled() {
        return Err(MetadataProbeError::Cancelled);
    }

    let (base_endpoint, cred_placement, preset_headers, owned_headers, pagination, parser): MetadataRequest<'_> = match connection_id {
        "anthropic" => {
            let cred = credential
                .filter(|c| !c.is_empty())
                .ok_or(MetadataProbeError::AuthFailed)?;
            (
                "https://api.anthropic.com/v1/models".to_string(),
                Some(Credential::Header {
                    name: "x-api-key",
                    value: cred,
                }),
                &[("anthropic-version", "2023-06-01")],
                &[],
                PaginationParam::AnthropicAfterId,
                parse_anthropic_models_page,
            )
        }
        "gemini" => {
            let cred = credential
                .filter(|c| !c.is_empty())
                .ok_or(MetadataProbeError::AuthFailed)?;
            (
                "https://generativelanguage.googleapis.com/v1beta/models".to_string(),
                Some(Credential::Header {
                    name: "x-goog-api-key",
                    value: cred,
                }),
                &[],
                &[],
                PaginationParam::GeminiPageToken,
                parse_gemini_models_page,
            )
        }
        _ => {
            let is_personal = super::personal::is_personal_provider(connection_id);
            let (endpoint, preset_headers): (String, &[(&str, &str)]) = match connection_id {
                "openai" => ("https://api.openai.com/v1/models".to_string(), &[]),
                "openai_compat" => match compat_chat_url {
                    Some(url) if !url.trim().is_empty() => (openai_models_url(url), &[]),
                    _ => return Err(MetadataProbeError::InvalidConfig),
                },
                other if is_personal => match compat_chat_url {
                    Some(url) if !url.trim().is_empty() => (url.trim().to_string(), &[]),
                    _ => match super::personal::find_active_provider(other)
                        .and_then(|spec| spec.effective_models_url())
                    {
                        Some(url) => (url, &[]),
                        None => return Err(MetadataProbeError::UnsupportedDiscovery),
                    },
                },
                other => match find_preset(other) {
                    Some(preset) => (openai_models_url(preset.endpoint), preset.extra_headers),
                    None => return Err(MetadataProbeError::InvalidConfig),
                },
            };
            let bearer = credential.filter(|c| !c.is_empty()).map(Credential::Bearer);
            if connection_id != "openai_compat" && bearer.is_none() {
                return Err(MetadataProbeError::AuthFailed);
            }
            (
                endpoint,
                bearer,
                preset_headers,
                compat_headers,
                PaginationParam::OpenAiAfter,
                parse_openai_models_page,
            )
        }
    };

    // Validate destination URL before dispatching any HTTP request.
    if normalize_discovery_destination(&base_endpoint).is_none() {
        return Err(MetadataProbeError::InvalidConfig);
    }

    let is_personal_conn = super::personal::is_personal_provider(connection_id);
    let pinned_host = if is_personal_conn {
        let (_, pinned) = super::personal::validate_and_pin_personal_endpoint(&base_endpoint)
            .map_err(|_| MetadataProbeError::InvalidConfig)?;
        pinned
    } else {
        None
    };

    let is_public_catalog = is_public_listing(connection_id, &base_endpoint);

    // Public listings require no bearer token. An arbitrary compatible server
    // may ignore the Authorization header, so its list alone cannot verify a key.
    let cred_placement = if is_public_catalog {
        None
    } else {
        cred_placement
    };
    let is_public_catalog =
        is_public_catalog || connection_id == "openai_compat" || is_personal_conn;
    let client = if is_personal_conn {
        HttpClient::with_local_policy(METADATA_TIMEOUT, pinned_host)
    } else {
        HttpClient::new()
    };
    let mut collected: Vec<ApiModelMetadata> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_cursors: HashSet<String> = HashSet::new();
    let mut current_url = base_endpoint.clone();
    let mut pages_fetched = 0usize;
    let deadline = Instant::now() + timeout;

    loop {
        let page = match fetch_single_page_bounded(
            &client,
            token,
            &current_url,
            cred_placement,
            preset_headers,
            owned_headers,
            deadline,
            parser,
        ) {
            Ok(page) => page,
            Err(err) => {
                // Page 1 errors, cancellations, and auth rejections abort the whole pass.
                if pages_fetched == 0
                    || matches!(
                        err,
                        MetadataProbeError::Cancelled
                            | MetadataProbeError::AuthFailed
                            | MetadataProbeError::Forbidden
                    )
                {
                    return Err(err);
                }
                // Page 2+ transient/format failures preserve already-fetched models as Partial.
                return Ok(DiscoveryFetchOutcome {
                    items: collected,
                    completeness: DiscoveryCompleteness::Partial,
                    pages_fetched,
                    truncated_error: Some(err),
                    is_public_catalog,
                });
            }
        };

        pages_fetched += 1;
        for item in page.items {
            if !nexora_core::config::is_valid_custom_model_id(&item.model_id)
                || item.model_id == "__custom__"
                || reflects_sensitive_value(&item, credential, compat_headers)
                || seen_ids.len() >= 4096
            {
                return Ok(DiscoveryFetchOutcome {
                    items: collected,
                    completeness: DiscoveryCompleteness::Partial,
                    pages_fetched,
                    truncated_error: Some(MetadataProbeError::UnexpectedResponse),
                    is_public_catalog,
                });
            }
            if seen_ids.insert(item.model_id.clone()) {
                collected.push(item);
            }
        }

        if page.incomplete_without_cursor {
            return Ok(DiscoveryFetchOutcome {
                items: collected,
                completeness: DiscoveryCompleteness::Partial,
                pages_fetched,
                truncated_error: None,
                is_public_catalog,
            });
        }

        let Some(cursor) = page.next_cursor else {
            return Ok(DiscoveryFetchOutcome {
                items: collected,
                completeness: DiscoveryCompleteness::Complete,
                pages_fetched,
                truncated_error: None,
                is_public_catalog,
            });
        };

        if pages_fetched >= MAX_DISCOVERY_PAGES || !seen_cursors.insert(cursor.clone()) {
            return Ok(DiscoveryFetchOutcome {
                items: collected,
                completeness: DiscoveryCompleteness::Partial,
                pages_fetched,
                truncated_error: None,
                is_public_catalog,
            });
        }

        current_url = append_cursor_same_origin(&base_endpoint, pagination, &cursor)?;
    }
}

#[derive(Deserialize)]
struct OpenAiModelsRoot {
    data: Vec<OpenAiModelEntry>,
    #[serde(default)]
    has_more: Option<bool>,
    #[serde(default)]
    last_id: Option<String>,
    #[serde(default)]
    next_page: Option<String>,
}

#[derive(Deserialize)]
struct OpenAiTopProvider {
    #[serde(default)]
    context_length: Option<u32>,
    #[serde(default)]
    max_completion_tokens: Option<u32>,
}

#[derive(Deserialize)]
struct OpenAiModelLimit {
    #[serde(default)]
    context: Option<u32>,
    #[serde(default)]
    input: Option<u32>,
    #[serde(default)]
    output: Option<u32>,
}

#[derive(Deserialize)]
struct OpenAiCapabilityInput {
    #[serde(default)]
    image: Option<bool>,
    #[serde(default)]
    pdf: Option<bool>,
    #[serde(default)]
    audio: Option<bool>,
}

#[derive(Deserialize)]
struct OpenAiModelEntry {
    id: String,
    #[serde(default)]
    context_length: Option<u32>,
    #[serde(default)]
    context_window: Option<u32>,
    #[serde(default)]
    max_context_len: Option<u32>,
    #[serde(default)]
    max_context_length: Option<u32>,
    #[serde(default)]
    max_input_tokens: Option<u32>,
    #[serde(default)]
    input_token_limit: Option<u32>,
    #[serde(default)]
    max_output_tokens: Option<u32>,
    #[serde(default)]
    max_completion_tokens: Option<u32>,
    #[serde(default)]
    output_token_limit: Option<u32>,
    #[serde(default)]
    top_provider: Option<OpenAiTopProvider>,
    #[serde(default)]
    limit: Option<OpenAiModelLimit>,
    #[serde(default)]
    supported_parameters: Option<Vec<String>>,
    #[serde(default)]
    supported_efforts: Option<Vec<String>>,
    #[serde(default)]
    reasoning_efforts: Option<Vec<String>>,
    #[serde(default)]
    effort_levels: Option<Vec<String>>,
    #[serde(default)]
    supports_tools: Option<CapabilityFlag>,
    #[serde(default)]
    supports_function_calling: Option<CapabilityFlag>,
    #[serde(default)]
    supports_thinking: Option<CapabilityFlag>,
    #[serde(default)]
    supports_reasoning: Option<CapabilityFlag>,
    #[serde(default)]
    thinking: Option<CapabilityFlag>,
    #[serde(default)]
    reasoning: Option<CapabilityFlag>,
    #[serde(default)]
    supports_attachments: Option<CapabilityFlag>,
    #[serde(default)]
    supports_vision: Option<CapabilityFlag>,
    #[serde(default)]
    architecture: Option<OpenAiModelArchitecture>,
    #[serde(default)]
    capabilities: Option<OpenAiModelCapabilities>,
}

#[derive(Deserialize)]
struct OpenAiModelArchitecture {
    #[serde(default)]
    input_modalities: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct OpenAiModelCapabilities {
    #[serde(default)]
    thinking: Option<CapabilityFlag>,
    #[serde(default)]
    reasoning: Option<CapabilityFlag>,
    #[serde(default)]
    supports_thinking: Option<CapabilityFlag>,
    #[serde(default)]
    tools: Option<CapabilityFlag>,
    #[serde(default)]
    supports_tools: Option<CapabilityFlag>,
    #[serde(default)]
    function_calling: Option<CapabilityFlag>,
    #[serde(default)]
    toolcall: Option<CapabilityFlag>,
    #[serde(default)]
    vision: Option<CapabilityFlag>,
    #[serde(default)]
    attachments: Option<CapabilityFlag>,
    #[serde(default)]
    attachment: Option<CapabilityFlag>,
    #[serde(default)]
    supports_attachments: Option<CapabilityFlag>,
    #[serde(default)]
    input: Option<OpenAiCapabilityInput>,
    #[serde(default)]
    supported_efforts: Option<Vec<String>>,
    #[serde(default)]
    reasoning_efforts: Option<Vec<String>>,
    #[serde(default)]
    effort_levels: Option<Vec<String>>,
}

impl OpenAiModelCapabilities {
    fn input_supports_attachments(&self) -> Option<bool> {
        let inp = self.input.as_ref()?;
        let flags = [inp.image, inp.pdf, inp.audio];
        if flags.contains(&Some(true)) {
            Some(true)
        } else if flags.iter().any(Option::is_some) {
            Some(false)
        } else {
            None
        }
    }
}

/// Collect and deduplicate raw effort evidence across all present provider sources
/// in order, returning `None` only when no source supplied an effort list/breakdown.
pub(crate) fn collect_effort_lists(lists: &[Option<&[String]>]) -> Option<Vec<String>> {
    let mut saw_any = false;
    let mut combined = Vec::new();
    for list in lists.iter().flatten() {
        saw_any = true;
        for item in *list {
            let normalized = item.trim().to_ascii_lowercase();
            if !normalized.is_empty() && !combined.contains(&normalized) {
                combined.push(normalized);
            }
        }
    }
    saw_any.then_some(combined)
}

/// Normalize raw provider effort strings while preserving unknown strings as evidence.
///
/// Trims whitespace, lowercases ASCII, drops empty strings, and deduplicates
/// in original order without filtering through a closed enum.
pub(crate) fn sanitize_effort_evidence(raw: &[String]) -> Vec<String> {
    collect_effort_lists(&[Some(raw)]).unwrap_or_default()
}

/// Select the tightest positive token limit across multiple reported fields so a
/// larger model-card ceiling never overrides a tighter effective hosted limit.
fn min_positive(candidates: &[Option<u32>]) -> Option<u32> {
    candidates
        .iter()
        .flatten()
        .copied()
        .filter(|&v| v > 0)
        .min()
}

/// Reconcile separate input, combined context, and output token limits while
/// guarding against contradictory metadata (e.g. `max_output >= combined_context`
/// or `separate_input > combined_context`).
fn resolve_window_limits(
    separate_input: Option<u32>,
    combined_context: Option<u32>,
    raw_max_output: Option<u32>,
) -> (Option<u32>, Option<ContextWindowSemantics>, Option<u32>) {
    match (separate_input, combined_context) {
        (Some(inp), Some(comb)) => {
            if inp <= comb {
                match raw_max_output {
                    Some(out) if out >= comb => {
                        // Output cap contradicts combined ceiling; drop it and preserve `inp`.
                        (Some(inp), Some(ContextWindowSemantics::SeparateInput), None)
                    }
                    Some(out) if u64::from(inp) + u64::from(out) > u64::from(comb) => {
                        // Combined ceiling is tighter than `inp + out`; preserve the tighter
                        // effective input limit so `effective_input + output <= comb`.
                        (
                            Some(inp.min(comb.saturating_sub(out))),
                            Some(ContextWindowSemantics::SeparateInput),
                            Some(out),
                        )
                    }
                    other => (
                        Some(inp),
                        Some(ContextWindowSemantics::SeparateInput),
                        other,
                    ),
                }
            } else {
                // Contradictory: reported input limit exceeds total context window;
                // stay conservative at the smaller combined total.
                let out = raw_max_output.filter(|&o| o < comb);
                (Some(comb), Some(ContextWindowSemantics::Combined), out)
            }
        }
        (Some(inp), None) => (
            Some(inp),
            Some(ContextWindowSemantics::SeparateInput),
            raw_max_output,
        ),
        (None, Some(comb)) => {
            // Contradictory combined window: output cap cannot equal or exceed the
            // total combined window. Drop the contradictory output value rather than
            // poisoning the effective input budget to zero.
            let out = raw_max_output.filter(|&o| o < comb);
            (Some(comb), Some(ContextWindowSemantics::Combined), out)
        }
        (None, None) => (None, None, raw_max_output),
    }
}

fn flag_bool(flag: Option<&CapabilityFlag>) -> Option<bool> {
    flag.and_then(CapabilityFlag::as_bool)
}

fn extract_openai_limits(
    entry: &OpenAiModelEntry,
) -> (Option<u32>, Option<ContextWindowSemantics>, Option<u32>) {
    let separate_input = min_positive(&[
        entry.max_input_tokens,
        entry.input_token_limit,
        entry.limit.as_ref().and_then(|l| l.input),
    ]);
    let combined_context = min_positive(&[
        entry.context_length,
        entry.context_window,
        entry.max_context_len,
        entry.max_context_length,
        entry.limit.as_ref().and_then(|l| l.context),
        entry.top_provider.as_ref().and_then(|tp| tp.context_length),
    ]);
    let raw_max_output = min_positive(&[
        entry.max_output_tokens,
        entry.max_completion_tokens,
        entry.output_token_limit,
        entry
            .top_provider
            .as_ref()
            .and_then(|tp| tp.max_completion_tokens),
        entry.limit.as_ref().and_then(|l| l.output),
    ]);
    resolve_window_limits(separate_input, combined_context, raw_max_output)
}

#[allow(clippy::too_many_lines)]
fn map_openai_entry(entry: OpenAiModelEntry) -> ApiModelMetadata {
    let (context_window, context_window_semantics, max_output_tokens) =
        extract_openai_limits(&entry);

    let params_lower: Option<Vec<String>> = entry
        .supported_parameters
        .as_ref()
        .map(|params| params.iter().map(|p| p.to_ascii_lowercase()).collect());

    let caps = entry.capabilities.as_ref();
    let supports_tools = flag_bool(entry.supports_tools.as_ref())
        .or_else(|| flag_bool(entry.supports_function_calling.as_ref()))
        .or_else(|| {
            caps.and_then(|c| {
                flag_bool(c.supports_tools.as_ref())
                    .or_else(|| flag_bool(c.tools.as_ref()))
                    .or_else(|| flag_bool(c.function_calling.as_ref()))
                    .or_else(|| flag_bool(c.toolcall.as_ref()))
            })
        })
        .or_else(|| {
            params_lower
                .as_ref()
                .map(|params| params.iter().any(|p| p == "tools" || p == "functions"))
        });

    let supports_thinking = flag_bool(entry.supports_thinking.as_ref())
        .or_else(|| flag_bool(entry.supports_reasoning.as_ref()))
        .or_else(|| flag_bool(entry.thinking.as_ref()))
        .or_else(|| flag_bool(entry.reasoning.as_ref()))
        .or_else(|| {
            caps.and_then(|c| {
                flag_bool(c.supports_thinking.as_ref())
                    .or_else(|| flag_bool(c.thinking.as_ref()))
                    .or_else(|| flag_bool(c.reasoning.as_ref()))
            })
        })
        .or_else(|| {
            params_lower.as_ref().map(|params| {
                params.iter().any(|p| {
                    p == "reasoning" || p == "reasoning_effort" || p == "include_reasoning"
                })
            })
        });

    let supports_attachments = flag_bool(entry.supports_attachments.as_ref())
        .or_else(|| flag_bool(entry.supports_vision.as_ref()))
        .or_else(|| {
            caps.and_then(|c| {
                flag_bool(c.supports_attachments.as_ref())
                    .or_else(|| flag_bool(c.attachments.as_ref()))
                    .or_else(|| flag_bool(c.attachment.as_ref()))
                    .or_else(|| flag_bool(c.vision.as_ref()))
                    .or_else(|| c.input_supports_attachments())
            })
        })
        .or_else(|| {
            entry
                .architecture
                .as_ref()
                .and_then(|arch| arch.input_modalities.as_ref())
                .map(|modalities| {
                    modalities.iter().any(|m| {
                        matches!(
                            m.to_ascii_lowercase().as_str(),
                            "image" | "file" | "pdf" | "audio"
                        )
                    })
                })
        });

    // Explicit effort lists only (preserving unknown provider strings as evidence).
    // Never fabricate `["low", "medium", "high"]` from a bare thinking/reasoning boolean
    // or a generic `supported_parameters: ["reasoning_effort"]` entry.
    // Evidence collects all recognized top-level and nested lists losslessly;
    // authoritative `supported_efforts` selects the highest-priority field path
    // so an evidence union never becomes a union of permissions.
    let reported_effort_evidence = collect_effort_lists(&[
        entry.supported_efforts.as_deref(),
        entry.reasoning_efforts.as_deref(),
        entry.effort_levels.as_deref(),
        caps.and_then(|c| c.supported_efforts.as_deref()),
        caps.and_then(|c| c.reasoning_efforts.as_deref()),
        caps.and_then(|c| c.effort_levels.as_deref()),
    ]);
    let authoritative_efforts = entry
        .supported_efforts
        .as_deref()
        .or(entry.reasoning_efforts.as_deref())
        .or(entry.effort_levels.as_deref())
        .or_else(|| {
            caps.and_then(|c| {
                c.supported_efforts
                    .as_deref()
                    .or(c.reasoning_efforts.as_deref())
                    .or(c.effort_levels.as_deref())
            })
        })
        .map(sanitize_effort_evidence);

    let supported_efforts = if supports_thinking == Some(false) {
        Some(Vec::new())
    } else {
        authoritative_efforts
    };

    ApiModelMetadata {
        model_id: entry.id,
        context_window,
        context_window_semantics,
        max_output_tokens,
        effort_support: EffortSupport::Unknown,
        supported_efforts,
        reported_effort_evidence,
        supports_thinking,
        supports_attachments,
        supports_tools,
    }
}

fn parse_openai_models_page(bytes: &[u8]) -> Result<ParsedMetadataPage, ExecutorError> {
    let parsed: OpenAiModelsRoot =
        serde_json::from_slice(bytes).map_err(|_| ExecutorError::UnexpectedResponse)?;
    if parsed.data.iter().any(|entry| entry.id.trim().is_empty()) {
        return Err(ExecutorError::UnexpectedResponse);
    }
    let items: Vec<ApiModelMetadata> = parsed
        .data
        .into_iter()
        .filter(|e| !e.id.trim().is_empty())
        .map(map_openai_entry)
        .collect();
    let explicit_cursor = parsed
        .last_id
        .as_deref()
        .or(parsed.next_page.as_deref())
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(ToOwned::to_owned);
    let has_more = parsed.has_more == Some(true) || parsed.next_page.is_some();
    let next_cursor = if has_more {
        explicit_cursor.or_else(|| items.last().map(|i| i.model_id.clone()))
    } else {
        None
    };
    let incomplete_without_cursor = has_more && next_cursor.is_none();
    Ok(ParsedMetadataPage {
        items,
        next_cursor,
        incomplete_without_cursor,
    })
}

/// Parse `OpenAI` / `OpenRouter` / `Mistral` / `OpenCode Zen` / vLLM / compat `/v1/models` JSON payloads.
pub(crate) fn parse_openai_models_metadata(
    bytes: &[u8],
) -> Result<Vec<ApiModelMetadata>, ExecutorError> {
    let page = parse_openai_models_page(bytes)?;
    if page.incomplete_without_cursor || page.next_cursor.is_some() {
        // Single-page local adapters cannot treat an incomplete page as a replacement.
        return Err(ExecutorError::UnexpectedResponse);
    }
    Ok(page.items)
}

#[derive(Deserialize)]
#[serde(untagged)]
enum CapabilityFlag {
    Bool(bool),
    Object {
        #[serde(default)]
        supported: Option<bool>,
    },
    /// Ignore unexpected JSON shapes (e.g. strings/arrays/numbers) so one
    /// non-boolean provider extension never fails the whole `/models` payload.
    #[allow(dead_code)]
    Other(serde_json::Value),
}

impl CapabilityFlag {
    fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(v) => Some(*v),
            Self::Object { supported } => *supported,
            Self::Other(_) => None,
        }
    }
}

#[derive(Deserialize)]
struct AnthropicEffortCapabilities {
    #[serde(default)]
    supported: Option<bool>,
    #[serde(default)]
    low: Option<CapabilityFlag>,
    #[serde(default)]
    medium: Option<CapabilityFlag>,
    #[serde(default)]
    high: Option<CapabilityFlag>,
    #[serde(default)]
    xhigh: Option<CapabilityFlag>,
    #[serde(default)]
    max: Option<CapabilityFlag>,
    /// Capture any additional provider-specific effort level keys as raw evidence.
    #[serde(flatten)]
    extra: BTreeMap<String, CapabilityFlag>,
}

impl AnthropicEffortCapabilities {
    /// Extract all enabled effort level names reported by Anthropic as raw
    /// provider evidence, regardless of `self.supported`.
    fn reported_levels(&self) -> Option<Vec<String>> {
        let mut efforts = Vec::new();
        let mut saw_any_level_flag = false;
        for (name, flag) in [
            ("low", self.low.as_ref()),
            ("medium", self.medium.as_ref()),
            ("high", self.high.as_ref()),
            ("xhigh", self.xhigh.as_ref()),
            ("max", self.max.as_ref()),
        ] {
            if let Some(enabled) = flag.and_then(CapabilityFlag::as_bool) {
                saw_any_level_flag = true;
                if enabled {
                    efforts.push(name.to_string());
                }
            }
        }
        for (name, flag) in &self.extra {
            if let Some(enabled) = flag.as_bool() {
                saw_any_level_flag = true;
                if enabled {
                    let normalized = name.trim().to_ascii_lowercase();
                    if !normalized.is_empty() && !efforts.contains(&normalized) {
                        efforts.push(normalized);
                    }
                }
            }
        }
        if !efforts.is_empty() || saw_any_level_flag {
            Some(efforts)
        } else {
            // Bare `effort: { "supported": true }` with no level breakdown does NOT
            // fabricate `["low", "medium", "high"]`.
            None
        }
    }

    fn to_efforts(&self) -> Option<Vec<String>> {
        if self.supported == Some(false) {
            return Some(Vec::new());
        }
        self.reported_levels()
    }
}

#[derive(Deserialize)]
struct AnthropicCapabilities {
    #[serde(default)]
    thinking: Option<CapabilityFlag>,
    #[serde(default)]
    supports_tools: Option<CapabilityFlag>,
    #[serde(default)]
    tools: Option<CapabilityFlag>,
    #[serde(default)]
    tool_use: Option<CapabilityFlag>,
    #[serde(default)]
    supports_attachments: Option<CapabilityFlag>,
    #[serde(default)]
    attachments: Option<CapabilityFlag>,
    #[serde(default)]
    vision: Option<CapabilityFlag>,
    #[serde(default)]
    image_input: Option<CapabilityFlag>,
    #[serde(default)]
    pdf_input: Option<CapabilityFlag>,
    #[serde(default)]
    supported_efforts: Option<Vec<String>>,
    #[serde(default)]
    effort: Option<AnthropicEffortCapabilities>,
}

/// Parse Anthropic `/v1/models` JSON payloads (single page with pagination cursor).
#[allow(clippy::too_many_lines)]
fn parse_anthropic_models_page(bytes: &[u8]) -> Result<ParsedMetadataPage, ExecutorError> {
    #[derive(Deserialize)]
    struct Root {
        data: Vec<Entry>,
        #[serde(default)]
        has_more: Option<bool>,
        #[serde(default)]
        last_id: Option<String>,
    }
    #[derive(Deserialize)]
    struct Entry {
        id: String,
        #[serde(default)]
        max_input_tokens: Option<u32>,
        #[serde(default)]
        context_window: Option<u32>,
        #[serde(default)]
        max_tokens: Option<u32>,
        #[serde(default)]
        max_output_tokens: Option<u32>,
        #[serde(default)]
        supported_efforts: Option<Vec<String>>,
        #[serde(default)]
        supports_thinking: Option<CapabilityFlag>,
        #[serde(default)]
        supports_tools: Option<CapabilityFlag>,
        #[serde(default)]
        supports_attachments: Option<CapabilityFlag>,
        #[serde(default)]
        capabilities: Option<AnthropicCapabilities>,
    }

    let parsed: Root =
        serde_json::from_slice(bytes).map_err(|_| ExecutorError::UnexpectedResponse)?;
    if parsed.data.iter().any(|entry| entry.id.trim().is_empty()) {
        return Err(ExecutorError::UnexpectedResponse);
    }
    let items: Vec<ApiModelMetadata> = parsed
        .data
        .into_iter()
        .filter(|e| !e.id.trim().is_empty())
        .map(|entry| {
            let caps = entry.capabilities.as_ref();
            let supports_thinking = flag_bool(entry.supports_thinking.as_ref())
                .or_else(|| caps.and_then(|c| flag_bool(c.thinking.as_ref())));
            let supports_tools = flag_bool(entry.supports_tools.as_ref()).or_else(|| {
                caps.and_then(|c| {
                    flag_bool(c.supports_tools.as_ref())
                        .or_else(|| flag_bool(c.tools.as_ref()))
                        .or_else(|| flag_bool(c.tool_use.as_ref()))
                })
            });
            let supports_attachments =
                flag_bool(entry.supports_attachments.as_ref()).or_else(|| {
                    caps.and_then(|c| {
                        let explicit = flag_bool(c.supports_attachments.as_ref())
                            .or_else(|| flag_bool(c.attachments.as_ref()))
                            .or_else(|| flag_bool(c.vision.as_ref()));
                        if explicit.is_some() {
                            return explicit;
                        }
                        let img = flag_bool(c.image_input.as_ref());
                        let pdf = flag_bool(c.pdf_input.as_ref());
                        match (img, pdf) {
                            (Some(true), _) | (_, Some(true)) => Some(true),
                            (Some(false), _) | (_, Some(false)) => Some(false),
                            (None, None) => None,
                        }
                    })
                });
            let effort_support = match caps
                .and_then(|c| c.effort.as_ref())
                .and_then(|e| e.supported)
            {
                Some(false) => EffortSupport::Denied,
                Some(true) => EffortSupport::Supported,
                None => EffortSupport::Unknown,
            };
            let nested_reported_levels = caps.and_then(|c| {
                c.effort
                    .as_ref()
                    .and_then(AnthropicEffortCapabilities::reported_levels)
            });
            let raw_effort_evidence = collect_effort_lists(&[
                entry.supported_efforts.as_deref(),
                caps.and_then(|c| c.supported_efforts.as_deref()),
                nested_reported_levels.as_deref(),
            ]);
            let authoritative_efforts = entry
                .supported_efforts
                .as_deref()
                .or_else(|| caps.and_then(|c| c.supported_efforts.as_deref()))
                .map(sanitize_effort_evidence)
                .or_else(|| {
                    caps.and_then(|c| {
                        c.effort
                            .as_ref()
                            .and_then(AnthropicEffortCapabilities::to_efforts)
                    })
                });
            let supported_efforts =
                if supports_thinking == Some(false) || effort_support == EffortSupport::Denied {
                    Some(Vec::new())
                } else {
                    authoritative_efforts
                };
            let separate_input = min_positive(&[entry.max_input_tokens]);
            let combined_context = min_positive(&[entry.context_window]);
            let raw_max_output = min_positive(&[entry.max_tokens, entry.max_output_tokens]);
            let (context_window, context_window_semantics, max_output_tokens) =
                resolve_window_limits(separate_input, combined_context, raw_max_output);
            ApiModelMetadata {
                model_id: entry.id,
                context_window,
                context_window_semantics,
                max_output_tokens,
                effort_support,
                supported_efforts,
                reported_effort_evidence: raw_effort_evidence,
                supports_thinking,
                supports_attachments,
                supports_tools,
            }
        })
        .collect();
    let has_more = parsed.has_more == Some(true);
    let next_cursor = if has_more {
        parsed
            .last_id
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| items.last().map(|i| i.model_id.clone()))
    } else {
        None
    };
    let incomplete_without_cursor = has_more && next_cursor.is_none();
    Ok(ParsedMetadataPage {
        items,
        next_cursor,
        incomplete_without_cursor,
    })
}

/// Parse Anthropic `/v1/models` JSON payloads.
#[cfg(test)]
pub(crate) fn parse_anthropic_models_metadata(
    bytes: &[u8],
) -> Result<Vec<ApiModelMetadata>, ExecutorError> {
    parse_anthropic_models_page(bytes).map(|page| page.items)
}

/// Parse Gemini `/v1beta/models` JSON payloads (single page with `nextPageToken`).
fn parse_gemini_models_page(bytes: &[u8]) -> Result<ParsedMetadataPage, ExecutorError> {
    #[derive(Deserialize)]
    struct Root {
        models: Vec<Entry>,
        #[serde(rename = "nextPageToken", default)]
        next_page_token: Option<String>,
    }
    #[derive(Deserialize)]
    struct Entry {
        name: String,
        #[serde(rename = "inputTokenLimit", default)]
        input_token_limit: Option<u32>,
        #[serde(rename = "outputTokenLimit", default)]
        output_token_limit: Option<u32>,
        #[serde(default)]
        thinking: Option<bool>,
        #[serde(rename = "supportedGenerationMethods", default)]
        supported_generation_methods: Option<Vec<String>>,
    }

    let parsed: Root =
        serde_json::from_slice(bytes).map_err(|_| ExecutorError::UnexpectedResponse)?;
    if parsed
        .models
        .iter()
        .any(|entry| entry.name.trim_start_matches("models/").trim().is_empty())
    {
        return Err(ExecutorError::UnexpectedResponse);
    }
    let items = parsed
        .models
        .into_iter()
        .filter_map(|entry| {
            let model_id = entry
                .name
                .strip_prefix("models/")
                .unwrap_or(&entry.name)
                .trim()
                .to_string();
            if model_id.is_empty() {
                return None;
            }
            let supports_generate = entry
                .supported_generation_methods
                .as_ref()
                .map(|methods| methods.iter().any(|m| m == "generateContent"));
            // Bare `thinking: true` indicates thinking support without naming
            // graded effort levels; explicit `thinking: false` marks efforts empty.
            let supported_efforts = if entry.thinking == Some(false) {
                Some(Vec::new())
            } else {
                None
            };
            let context_window = min_positive(&[entry.input_token_limit]);
            let context_window_semantics =
                context_window.map(|_| ContextWindowSemantics::SeparateInput);
            let max_output_tokens = min_positive(&[entry.output_token_limit]);
            // `supportedGenerationMethods: ["generateContent"]` confirms text generation
            // only — it does NOT confirm tool calling or multimodal attachments.
            // Only an explicit absence of `generateContent` denies those capabilities.
            let non_generative_denial = supports_generate.filter(|&v| !v);
            Some(ApiModelMetadata {
                model_id,
                context_window,
                context_window_semantics,
                max_output_tokens,
                effort_support: EffortSupport::Unknown,
                supported_efforts,
                reported_effort_evidence: None,
                supports_thinking: entry.thinking,
                supports_attachments: non_generative_denial,
                supports_tools: non_generative_denial,
            })
        })
        .collect();
    let next_cursor = parsed
        .next_page_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(ToOwned::to_owned);
    Ok(ParsedMetadataPage {
        items,
        next_cursor,
        incomplete_without_cursor: false,
    })
}

/// Parse Gemini `/v1beta/models` JSON payloads.
#[cfg(test)]
pub(crate) fn parse_gemini_models_metadata(
    bytes: &[u8],
) -> Result<Vec<ApiModelMetadata>, ExecutorError> {
    parse_gemini_models_page(bytes).map(|page| page.items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_never_treats_invalid_payloads_or_incomplete_pages_as_empty_inventories() {
        for raw in [
            b"{}".as_slice(),
            br#"{"error":"no list"}"#,
            br#"{"data":[{"id":" "}]} "#,
        ] {
            assert!(parse_openai_models_page(raw).is_err());
        }
        assert!(parse_anthropic_models_page(b"{}").is_err());
        assert!(parse_gemini_models_page(b"{}").is_err());
        assert!(parse_openai_models_metadata(br#"{"data":[],"has_more":true}"#).is_err());
        assert!(parse_openai_models_metadata(br#"{"data":[]}"#)
            .unwrap()
            .is_empty());
        let partial = parse_openai_models_page(br#"{"data":[],"has_more":true}"#).unwrap();
        assert!(partial.incomplete_without_cursor);
        assert!(normalize_discovery_destination("https://example.org/v1?token=ignored").is_none());
        assert!(normalize_discovery_destination("https://userinfo@example.org/v1").is_none());
    }

    #[test]
    fn parses_openai_openrouter_models_metadata_zero_token() {
        let raw = br#"{
            "data": [
                {
                    "id": "gpt-5.6-terra",
                    "context_length": 400000,
                    "supported_parameters": ["tools", "reasoning_effort"],
                    "architecture": { "input_modalities": ["text", "image"] }
                },
                {
                    "id": "legacy-text",
                    "context_window": 16384,
                    "capabilities": { "thinking": false, "tools": false, "vision": false }
                }
            ]
        }"#;
        let items = parse_openai_models_metadata(raw).expect("parse openai metadata");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].model_id, "gpt-5.6-terra");
        assert_eq!(items[0].context_window, Some(400_000));
        assert_eq!(
            items[0].context_window_semantics,
            Some(ContextWindowSemantics::Combined)
        );
        assert_eq!(items[0].supports_thinking, Some(true));
        assert_eq!(items[0].supports_attachments, Some(true));
        assert_eq!(items[0].supports_tools, Some(true));
        // Bare `reasoning_effort` in `supported_parameters` does NOT fabricate `[low, medium, high]`.
        assert_eq!(items[0].supported_efforts, None);

        assert_eq!(items[1].model_id, "legacy-text");
        assert_eq!(items[1].context_window, Some(16_384));
        assert_eq!(items[1].supports_thinking, Some(false));
        assert_eq!(items[1].supports_tools, Some(false));
        assert_eq!(items[1].supports_attachments, Some(false));
        assert_eq!(items[1].supported_efforts.as_deref(), Some(&[][..]));
    }

    #[test]
    fn parses_openrouter_mistral_opencode_zen_and_thin_openai_metadata() {
        let raw = br#"{
            "data": [
                {
                    "id": "openrouter/model-a",
                    "context_length": 200000,
                    "top_provider": { "context_length": 200000, "max_completion_tokens": 64000 },
                    "supported_parameters": ["tools", "reasoning"],
                    "architecture": { "input_modalities": ["text", "image"] }
                },
                {
                    "id": "mistral-large-latest",
                    "max_context_length": 131072,
                    "max_output_tokens": 16384,
                    "capabilities": { "function_calling": true, "vision": false }
                },
                {
                    "id": "opencode/zen-pro",
                    "limit": { "context": 262144, "output": 32768 },
                    "capabilities": {
                        "reasoning": true,
                        "toolcall": true,
                        "attachment": true,
                        "input": { "image": true, "pdf": true }
                    }
                },
                {
                    "id": "gpt-4o"
                }
            ]
        }"#;
        let items = parse_openai_models_metadata(raw).expect("parse extended openai metadata");
        assert_eq!(items.len(), 4);

        // OpenRouter top_provider.max_completion_tokens
        assert_eq!(items[0].model_id, "openrouter/model-a");
        assert_eq!(items[0].context_window, Some(200_000));
        assert_eq!(items[0].max_output_tokens, Some(64_000));
        assert_eq!(items[0].supports_tools, Some(true));
        assert_eq!(items[0].supports_thinking, Some(true));
        assert_eq!(items[0].supports_attachments, Some(true));

        // Mistral max_context_length & capabilities.function_calling
        assert_eq!(items[1].model_id, "mistral-large-latest");
        assert_eq!(items[1].context_window, Some(131_072));
        assert_eq!(items[1].max_output_tokens, Some(16_384));
        assert_eq!(items[1].supports_tools, Some(true));
        assert_eq!(items[1].supports_attachments, Some(false));

        // OpenCode Zen limit.context / limit.output / capabilities
        assert_eq!(items[2].model_id, "opencode/zen-pro");
        assert_eq!(items[2].context_window, Some(262_144));
        assert_eq!(items[2].max_output_tokens, Some(32_768));
        assert_eq!(items[2].supports_thinking, Some(true));
        assert_eq!(items[2].supports_tools, Some(true));
        assert_eq!(items[2].supports_attachments, Some(true));

        // Thin /v1/models entry supplies no capability fields.
        assert_eq!(items[3].model_id, "gpt-4o");
        assert!(!items[3].has_any_field());
    }

    #[test]
    fn parses_anthropic_and_gemini_models_metadata_zero_token() {
        let anthropic_raw = br#"{
            "data": [
                {
                    "id": "claude-sonnet-4-20250514",
                    "max_input_tokens": 200000,
                    "max_tokens": 64000,
                    "capabilities": {
                        "thinking": { "supported": true },
                        "tool_use": { "supported": true },
                        "image_input": { "supported": true },
                        "effort": {
                            "supported": true,
                            "low": { "supported": true },
                            "medium": { "supported": true },
                            "high": { "supported": true },
                            "max": { "supported": true }
                        }
                    }
                },
                {
                    "id": "claude-legacy-text",
                    "max_input_tokens": 100000,
                    "max_tokens": 8192,
                    "capabilities": {
                        "thinking": false,
                        "supports_tools": false,
                        "supports_attachments": false
                    }
                }
            ]
        }"#;
        let a_items = parse_anthropic_models_metadata(anthropic_raw).expect("parse anthropic");
        assert_eq!(a_items.len(), 2);
        assert_eq!(a_items[0].model_id, "claude-sonnet-4-20250514");
        assert_eq!(a_items[0].context_window, Some(200_000));
        assert_eq!(
            a_items[0].context_window_semantics,
            Some(ContextWindowSemantics::SeparateInput)
        );
        assert_eq!(a_items[0].max_output_tokens, Some(64_000));
        assert_eq!(a_items[0].supports_thinking, Some(true));
        assert_eq!(a_items[0].supports_tools, Some(true));
        assert_eq!(a_items[0].supports_attachments, Some(true));
        assert_eq!(
            a_items[0].supported_efforts.as_deref(),
            Some(
                [
                    "low".to_string(),
                    "medium".to_string(),
                    "high".to_string(),
                    "max".to_string()
                ]
                .as_slice()
            )
        );
        assert_eq!(a_items[1].model_id, "claude-legacy-text");
        assert_eq!(a_items[1].max_output_tokens, Some(8_192));
        assert_eq!(a_items[1].supports_thinking, Some(false));
        assert_eq!(a_items[1].supports_tools, Some(false));
        assert_eq!(a_items[1].supports_attachments, Some(false));
        assert_eq!(a_items[1].supported_efforts.as_deref(), Some(&[][..]));

        let gemini_raw = br#"{
            "models": [
                {
                    "name": "models/gemini-2.5-pro",
                    "inputTokenLimit": 1048576,
                    "outputTokenLimit": 65536,
                    "thinking": true,
                    "supportedGenerationMethods": ["generateContent"]
                },
                {
                    "name": "models/gemini-2.5-flash-lite",
                    "inputTokenLimit": 1048576,
                    "outputTokenLimit": 65536,
                    "thinking": false,
                    "supportedGenerationMethods": ["generateContent"]
                }
            ]
        }"#;
        let g_items = parse_gemini_models_metadata(gemini_raw).expect("parse gemini");
        assert_eq!(g_items.len(), 2);
        assert_eq!(g_items[0].model_id, "gemini-2.5-pro");
        assert_eq!(g_items[0].context_window, Some(1_048_576));
        assert_eq!(
            g_items[0].context_window_semantics,
            Some(ContextWindowSemantics::SeparateInput)
        );
        assert_eq!(g_items[0].max_output_tokens, Some(65_536));
        assert_eq!(g_items[0].supports_thinking, Some(true));
        assert_eq!(g_items[0].supported_efforts, None);
        assert_eq!(g_items[1].model_id, "gemini-2.5-flash-lite");
        assert_eq!(g_items[1].max_output_tokens, Some(65_536));
        assert_eq!(g_items[1].supports_thinking, Some(false));
        assert_eq!(g_items[1].supported_efforts.as_deref(), Some(&[][..]));
    }

    #[test]
    fn pr03_p1_sparse_nvidia_rich_kimi_contradictory_limits_explicit_false_and_unknown_efforts() {
        let raw = br#"{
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
                    "id": "moonshot/kimi-direct-efforts",
                    "context_length": 262144,
                    "max_output_tokens": 32768,
                    "supports_tools": true,
                    "supports_thinking": true,
                    "supported_efforts": ["low", "high", "max", "vendor_turbo"]
                },
                {
                    "id": "hosted-tighter-than-model-card",
                    "context_length": 1000000,
                    "top_provider": { "context_length": 131072, "max_completion_tokens": 16384 },
                    "max_output_tokens": 65536
                },
                {
                    "id": "contradictory-output-gt-context",
                    "context_window": 8192,
                    "max_output_tokens": 32768
                },
                {
                    "id": "explicit-false-and-empty-lists",
                    "context_window": 0,
                    "max_output_tokens": 0,
                    "supports_tools": false,
                    "supports_thinking": true,
                    "supported_efforts": [],
                    "supported_parameters": [],
                    "architecture": { "input_modalities": [] }
                },
                {
                    "id": "absent-nested-modalities",
                    "architecture": {}
                }
            ]
        }"#;

        let items = parse_openai_models_metadata(raw).expect("parse p1 fixture");
        assert_eq!(items.len(), 7);

        // 1. Sparse NVIDIA Ultra row: all fields absent/unknown, no guessed effort.
        let ultra = &items[0];
        assert_eq!(ultra.model_id, "nvidia/nemotron-3-ultra-550b-a55b");
        assert!(!ultra.has_any_field());
        assert_eq!(ultra.context_window, None);
        assert_eq!(ultra.max_output_tokens, None);
        assert_eq!(ultra.supported_efforts, None);
        assert_eq!(ultra.supports_thinking, None);
        assert_eq!(ultra.supports_tools, None);
        assert_eq!(ultra.supports_attachments, None);

        // 2. Rich Kimi row: top-level supports_tools + supports_thinking preserved,
        //    no fabricated [low, medium, high] effort list.
        let kimi = &items[1];
        assert_eq!(kimi.model_id, "moonshotai/kimi-k3.1-pro");
        assert_eq!(kimi.context_window, Some(1_048_576));
        assert_eq!(
            kimi.context_window_semantics,
            Some(ContextWindowSemantics::Combined)
        );
        assert_eq!(kimi.supports_tools, Some(true));
        assert_eq!(kimi.supports_thinking, Some(true));
        assert_eq!(kimi.supported_efforts, None);
        assert_eq!(kimi.max_output_tokens, None);
        assert_eq!(kimi.supports_attachments, None);

        // 3. Explicit effort list preserves `max` and unknown `vendor_turbo` as evidence.
        let kimi_direct = &items[2];
        assert_eq!(
            kimi_direct.supported_efforts.as_deref(),
            Some(
                [
                    "low".to_string(),
                    "high".to_string(),
                    "max".to_string(),
                    "vendor_turbo".to_string()
                ]
                .as_slice()
            )
        );

        // 4. Tighter hosted limit beats larger model-card ceiling for both context and output.
        let hosted = &items[3];
        assert_eq!(hosted.context_window, Some(131_072));
        assert_eq!(hosted.max_output_tokens, Some(16_384));

        // 5. Contradictory combined window (`max_output >= context_window`) drops bad output cap.
        let contra = &items[4];
        assert_eq!(contra.context_window, Some(8_192));
        assert_eq!(contra.max_output_tokens, None);

        // 6. Explicit false, zero token limits (ignored -> None), explicit empty lists.
        let explicit = &items[5];
        assert_eq!(explicit.context_window, None);
        assert_eq!(explicit.max_output_tokens, None);
        assert_eq!(explicit.supports_tools, Some(false));
        assert_eq!(explicit.supports_thinking, Some(true));
        assert_eq!(explicit.supported_efforts.as_deref(), Some(&[][..]));
        assert_eq!(explicit.supports_attachments, Some(false));

        // 7. Absent nested `input_modalities` stays unknown (`None`), distinct from `[]`.
        let absent = &items[6];
        assert_eq!(absent.supports_attachments, None);
        assert!(!absent.has_any_field());
    }

    #[test]
    fn openai_models_url_maps_all_preset_endpoints() {
        for preset in super::super::catalog::openai::OPENAI_COMPAT_PRESETS {
            assert!(
                preset.endpoint.starts_with("https://"),
                "preset {} endpoint must use https",
                preset.name
            );
            let models_url = openai_models_url(preset.endpoint);
            assert!(
                models_url.starts_with("https://") && models_url.ends_with("/models"),
                "preset {} models url invalid: {models_url}",
                preset.name
            );
        }
    }

    #[test]
    fn pr03_r2_resolve_window_limits_clamps_separate_input_against_combined_ceiling() {
        // inp 90k + out 20k = 110k > comb 100k -> effective input clamped to 80k.
        assert_eq!(
            resolve_window_limits(Some(90_000), Some(100_000), Some(20_000)),
            (
                Some(80_000),
                Some(ContextWindowSemantics::SeparateInput),
                Some(20_000)
            )
        );
        // inp 90k + out 5k = 95k <= comb 100k -> keeps 90k unmodified.
        assert_eq!(
            resolve_window_limits(Some(90_000), Some(100_000), Some(5_000)),
            (
                Some(90_000),
                Some(ContextWindowSemantics::SeparateInput),
                Some(5_000)
            )
        );
        // out 120k >= comb 100k -> drops contradictory output cap.
        assert_eq!(
            resolve_window_limits(Some(90_000), Some(100_000), Some(120_000)),
            (
                Some(90_000),
                Some(ContextWindowSemantics::SeparateInput),
                None
            )
        );
    }

    #[test]
    fn pr03_r2_anthropic_parser_handles_top_level_flags_bare_effort_and_extra_keys() {
        let raw = br#"{
            "data": [
                {
                    "id": "claude-top-level",
                    "supports_tools": true,
                    "supports_thinking": true,
                    "capabilities": {
                        "effort": { "supported": true }
                    }
                },
                {
                    "id": "claude-extra-effort",
                    "capabilities": {
                        "thinking": { "supported": true },
                        "effort": {
                            "supported": true,
                            "low": { "supported": true },
                            "high": { "supported": true },
                            "max": true,
                            "Vendor_Ultra": true,
                            "disabled_custom": false
                        }
                    }
                }
            ]
        }"#;

        let items = parse_anthropic_models_metadata(raw).expect("parse anthropic metadata");
        assert_eq!(items.len(), 2);

        let top = &items[0];
        assert_eq!(top.supports_tools, Some(true));
        assert_eq!(top.supports_thinking, Some(true));
        assert_eq!(top.supported_efforts, None);

        let extra = &items[1];
        assert_eq!(extra.supports_thinking, Some(true));
        assert_eq!(
            extra.supported_efforts.as_deref(),
            Some(
                [
                    "low".to_string(),
                    "high".to_string(),
                    "max".to_string(),
                    "vendor_ultra".to_string(),
                ]
                .as_slice()
            )
        );
    }

    #[test]
    fn pr03_r3_contradictory_thinking_and_effort_denials_outrank_explicit_lists() {
        let openai_raw = br#"{
            "data": [
                {
                    "id": "gpt-contradictory",
                    "supports_thinking": false,
                    "supported_efforts": ["low", "high", "max"]
                }
            ]
        }"#;
        let openai_items = parse_openai_models_metadata(openai_raw).expect("parse openai");
        assert_eq!(openai_items.len(), 1);
        assert_eq!(openai_items[0].supports_thinking, Some(false));
        assert_eq!(openai_items[0].supported_efforts, Some(Vec::new()));
        assert_eq!(
            openai_items[0].reported_effort_evidence.as_deref(),
            Some(&["low".to_string(), "high".to_string(), "max".to_string()][..])
        );

        let anthropic_raw = br#"{
            "data": [
                {
                    "id": "claude-effort-denied",
                    "supported_efforts": ["low", "high", "max"],
                    "capabilities": {
                        "thinking": { "supported": true },
                        "effort": { "supported": false, "high": true }
                    }
                },
                {
                    "id": "claude-thinking-denied",
                    "supported_efforts": ["high"],
                    "capabilities": {
                        "thinking": { "supported": false },
                        "effort": { "supported": true, "high": true }
                    }
                }
            ]
        }"#;
        let anthropic_items =
            parse_anthropic_models_metadata(anthropic_raw).expect("parse anthropic");
        assert_eq!(anthropic_items.len(), 2);
        assert_eq!(anthropic_items[0].effort_support, EffortSupport::Denied);
        assert_eq!(anthropic_items[0].supported_efforts, Some(Vec::new()));
        assert_eq!(
            anthropic_items[0].reported_effort_evidence.as_deref(),
            Some(&["low".to_string(), "high".to_string(), "max".to_string()][..])
        );
        assert_eq!(anthropic_items[1].supports_thinking, Some(false));
        assert_eq!(anthropic_items[1].effort_support, EffortSupport::Supported);
        assert_eq!(anthropic_items[1].supported_efforts, Some(Vec::new()));
        assert_eq!(
            anthropic_items[1].reported_effort_evidence.as_deref(),
            Some(&["high".to_string()][..])
        );
    }

    #[test]
    fn pr03_r5_effort_evidence_collects_competing_sources_without_promoting_support() {
        let anthropic_raw = br#"{
            "data": [{
                "id": "claude-mixed-sources",
                "supported_efforts": ["low", "max"],
                "capabilities": {
                    "thinking": { "supported": true },
                    "effort": { "supported": false, "high": true, "vendor_ultra": true }
                }
            }]
        }"#;
        let anthropic_items =
            parse_anthropic_models_metadata(anthropic_raw).expect("parse anthropic");
        assert_eq!(anthropic_items[0].effort_support, EffortSupport::Denied);
        assert_eq!(anthropic_items[0].supported_efforts, Some(Vec::new()));
        assert_eq!(
            anthropic_items[0].reported_effort_evidence.as_deref(),
            Some(
                &[
                    "low".to_string(),
                    "max".to_string(),
                    "high".to_string(),
                    "vendor_ultra".to_string(),
                ][..]
            )
        );

        let openai_raw = br#"{
            "data": [{
                "id": "compat-mixed-sources",
                "supports_thinking": true,
                "supported_efforts": ["low"],
                "capabilities": {
                    "reasoning_efforts": ["high", "vendor_turbo"]
                }
            }]
        }"#;
        let openai_items = parse_openai_models_metadata(openai_raw).expect("parse openai");
        assert_eq!(
            openai_items[0].supported_efforts.as_deref(),
            Some(&["low".to_string()][..]),
            "evidence union must not become a union of permissions"
        );
        assert_eq!(
            openai_items[0].reported_effort_evidence.as_deref(),
            Some(
                &[
                    "low".to_string(),
                    "high".to_string(),
                    "vendor_turbo".to_string(),
                ][..]
            )
        );
    }

    #[test]
    fn pr03_r3_gemini_generate_content_alone_does_not_fabricate_tools_or_attachments() {
        let raw = br#"{
            "models": [
                {
                    "name": "models/gemini-sparse",
                    "inputTokenLimit": 1048576,
                    "outputTokenLimit": 65536,
                    "supportedGenerationMethods": ["generateContent"]
                },
                {
                    "name": "models/text-embedding-004",
                    "inputTokenLimit": 2048,
                    "supportedGenerationMethods": ["embedContent"]
                }
            ]
        }"#;
        let items = parse_gemini_models_metadata(raw).expect("parse gemini");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].supports_tools, None);
        assert_eq!(items[0].supports_attachments, None);
        assert_eq!(items[1].supports_tools, Some(false));
        assert_eq!(items[1].supports_attachments, Some(false));
    }

    #[test]
    fn pr03_r3_resolve_window_limits_u32_max_overflow_and_zero_boundaries() {
        // Exact u32::MAX overflow boundary: inp=4294967294, comb=4294967295, out=2
        // inp + out = 4294967296 > comb -> must clamp inp to comb - out = 4294967293.
        let (cw, sem, out) = resolve_window_limits(Some(u32::MAX - 1), Some(u32::MAX), Some(2));
        assert_eq!(cw, Some(u32::MAX - 2));
        assert_eq!(sem, Some(ContextWindowSemantics::SeparateInput));
        assert_eq!(out, Some(2));

        // Known-zero values are filtered out by min_positive rather than creating 0-token windows.
        assert_eq!(min_positive(&[Some(0), None]), None);
        assert_eq!(min_positive(&[Some(0), Some(u32::MAX)]), Some(u32::MAX));
    }
}
