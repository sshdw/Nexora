//! Ollama native model discovery (`GET /api/tags` + digest-keyed `POST /api/show`).

#![allow(clippy::doc_markdown)]

use std::collections::HashMap;

use nexora_core::provider::CancellationToken;
use serde::{Deserialize, Serialize};

use crate::infrastructure::providers::metadata::{
    ApiModelMetadata, ContextWindowSemantics, EffortSupport,
};
use crate::infrastructure::providers::transport::{Credential, HttpClient, PostOutcome};

use super::{
    is_valid_local_model_id, root_base_url, DiscoveredLocalModel, LocalDiscoveryError,
    ValidatedLocalEndpoint, LOCAL_DISCOVERY_CONNECT_TIMEOUT, LOCAL_SHOW_TIMEOUT,
};

#[derive(Debug, Deserialize)]
struct OllamaTagsRoot {
    models: Vec<OllamaTagEntry>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct OllamaTagEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub digest: String,
}

#[derive(Debug, Serialize)]
struct OllamaShowRequest<'a> {
    model: &'a str,
}

#[derive(Debug, Deserialize)]
struct OllamaThinkingSpec {
    #[serde(default)]
    values: Vec<bool>,
}

#[derive(Debug, Deserialize)]
struct OllamaShowResponse {
    #[serde(default)]
    parameters: Option<String>,
    #[serde(default)]
    model_info: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    capabilities: Option<Vec<String>>,
    #[serde(default)]
    thinking: Option<OllamaThinkingSpec>,
}

/// Parse Ollama `GET /api/tags` JSON payload.
pub(crate) fn parse_ollama_tags(bytes: &[u8]) -> Result<Vec<OllamaTagEntry>, LocalDiscoveryError> {
    let root: OllamaTagsRoot =
        serde_json::from_slice(bytes).map_err(|_| LocalDiscoveryError::UnexpectedResponse)?;
    Ok(root.models)
}

/// Parse `num_ctx <u32>` from Ollama's newline-delimited `parameters` string.
#[must_use]
pub(crate) fn parse_num_ctx_from_parameters(parameters: &str) -> Option<u32> {
    for line in parameters.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        if key.eq_ignore_ascii_case("num_ctx") {
            if let Some(val_str) = parts.next() {
                if let Ok(val) = val_str.parse::<u32>() {
                    if val > 0 {
                        return Some(val);
                    }
                }
            }
        }
    }
    None
}

/// Extract any `*.context_length` value from Ollama's `model_info` map.
#[must_use]
pub(crate) fn extract_model_info_context_length(
    model_info: &serde_json::Map<String, serde_json::Value>,
) -> Option<u32> {
    for (key, value) in model_info {
        if key.ends_with(".context_length") {
            if let Some(raw) = value.as_u64() {
                if let Ok(ctx) = u32::try_from(raw) {
                    if ctx > 0 {
                        return Some(ctx);
                    }
                }
            }
        }
    }
    None
}

/// Parse Ollama `POST /api/show` JSON payload into [`ApiModelMetadata`].
///
/// Prefers active `num_ctx` from `parameters` clamped against `model_info`
/// `*.context_length` (falling back to `*.context_length` when `num_ctx` is
/// absent). Maps `capabilities` (`tools`, `thinking`, `vision`) and
/// `thinking.values` without inventing `true` when unknown.
pub(crate) fn parse_ollama_show(
    model_id: &str,
    bytes: &[u8],
) -> Result<ApiModelMetadata, LocalDiscoveryError> {
    let parsed: OllamaShowResponse =
        serde_json::from_slice(bytes).map_err(|_| LocalDiscoveryError::UnexpectedResponse)?;

    let served_num_ctx = parsed
        .parameters
        .as_deref()
        .and_then(parse_num_ctx_from_parameters);
    let trained_ctx = parsed
        .model_info
        .as_ref()
        .and_then(extract_model_info_context_length);

    let context_window = match (served_num_ctx, trained_ctx) {
        (Some(served), Some(trained)) => Some(served.min(trained)),
        (Some(served), None) => Some(served),
        (None, Some(trained)) => Some(trained),
        (None, None) => None,
    };

    let thinking_from_spec = parsed
        .thinking
        .as_ref()
        .map(|spec| spec.values.contains(&true));

    let (supports_tools, supports_attachments, supports_thinking) =
        if let Some(caps) = parsed.capabilities.as_ref() {
            let has_tools = caps.iter().any(|c| c.eq_ignore_ascii_case("tools"));
            let has_vision = caps.iter().any(|c| c.eq_ignore_ascii_case("vision"));
            let has_thinking = caps.iter().any(|c| c.eq_ignore_ascii_case("thinking"))
                || thinking_from_spec == Some(true);
            (Some(has_tools), Some(has_vision), Some(has_thinking))
        } else {
            (None, None, thinking_from_spec)
        };

    // Ollama advertises boolean thinking capability, not graded effort levels.
    let supported_efforts = if supports_thinking == Some(false) {
        Some(Vec::new())
    } else {
        None
    };

    Ok(ApiModelMetadata {
        model_id: model_id.to_string(),
        context_window,
        context_window_semantics: context_window.map(|_| ContextWindowSemantics::Combined),
        max_output_tokens: None,
        effort_support: EffortSupport::Unknown,
        supported_efforts,
        reported_effort_evidence: None,
        supports_thinking,
        supports_attachments,
        supports_tools,
    })
}

/// Discover Ollama models via `GET /api/tags` and enrich each model via
/// digest-keyed `POST /api/show` cache.
#[allow(clippy::too_many_lines)]
pub(crate) fn discover_ollama_models(
    endpoint: &ValidatedLocalEndpoint,
    credential: Option<&str>,
    token: &CancellationToken,
    deadline: std::time::Instant,
    show_cache: &mut HashMap<String, ApiModelMetadata>,
) -> Result<Vec<DiscoveredLocalModel>, LocalDiscoveryError> {
    let root = root_base_url(&endpoint.base_url);
    let tags_url = format!("{root}/api/tags");
    let show_url = format!("{root}/api/show");
    let client = HttpClient::with_local_policy(
        LOCAL_DISCOVERY_CONNECT_TIMEOUT,
        endpoint.pinned_host.clone(),
    );

    let cred = credential.filter(|c| !c.is_empty()).map(Credential::Bearer);

    let outcome = client
        .get_json_probe_with_timeouts(
            token,
            &tags_url,
            cred,
            &[],
            &[],
            LOCAL_DISCOVERY_CONNECT_TIMEOUT,
            super::remaining(deadline)?,
        )
        .map_err(LocalDiscoveryError::Transport)?;

    let tags_bytes = match outcome {
        PostOutcome::Success(bytes) => bytes,
        PostOutcome::Failure(snapshot) => {
            return Err(match snapshot.status {
                401 => LocalDiscoveryError::AuthFailed,
                status => LocalDiscoveryError::HttpStatus(status),
            });
        }
    };

    let entries = parse_ollama_tags(&tags_bytes)?;
    let mut discovered = Vec::with_capacity(entries.len());

    for entry in entries {
        if token.is_cancelled() {
            return Err(LocalDiscoveryError::Transport(
                super::super::transport::TransportProbeError::Cancelled,
            ));
        }
        super::remaining(deadline)?;
        let model_id = if entry.name.trim().is_empty() {
            entry.model.trim().to_string()
        } else {
            entry.name.trim().to_string()
        };
        if !is_valid_local_model_id(&model_id) {
            return Err(LocalDiscoveryError::UnexpectedResponse);
        }
        let digest = entry.digest.trim().to_string();
        if crate::infrastructure::providers::metadata::reflects_sensitive_value(
            &ApiModelMetadata {
                model_id: model_id.clone(),
                ..ApiModelMetadata::default()
            },
            credential,
            &[],
        ) || credential.is_some_and(|key| {
            !key.is_empty()
                && digest
                    .to_ascii_lowercase()
                    .contains(&key.to_ascii_lowercase())
        }) {
            return Err(LocalDiscoveryError::UnexpectedResponse);
        }
        let digest_opt = (!digest.is_empty()).then_some(digest.clone());

        let metadata = if let Some(cached) = digest_opt
            .as_deref()
            .and_then(|key| show_cache.get(key))
            .cloned()
        {
            ApiModelMetadata {
                model_id: model_id.clone(),
                ..cached
            }
        } else {
            let body =
                serde_json::to_vec(&OllamaShowRequest { model: &model_id }).unwrap_or_default();
            let enriched = client
                .post_json_probe_with_timeouts(
                    token,
                    &show_url,
                    cred,
                    &[],
                    &[],
                    &body,
                    LOCAL_DISCOVERY_CONNECT_TIMEOUT,
                    LOCAL_SHOW_TIMEOUT.min(super::remaining(deadline)?),
                )
                .ok()
                .and_then(|res| match res {
                    PostOutcome::Success(bytes) => parse_ollama_show(&model_id, &bytes).ok(),
                    PostOutcome::Failure(_) => None,
                });

            if let Some(meta) = enriched {
                if let Some(key) = digest_opt.as_ref() {
                    show_cache.insert(key.clone(), meta.clone());
                }
                meta
            } else {
                ApiModelMetadata {
                    model_id: model_id.clone(),
                    ..ApiModelMetadata::default()
                }
            }
        };

        discovered.push(DiscoveredLocalModel {
            model_id,
            display_name: None,
            digest: digest_opt,
            metadata,
        });
    }

    Ok(discovered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr03_r2_ollama_show_bare_thinking_does_not_fabricate_efforts() {
        let thinking = parse_ollama_show(
            "qwen3:8b",
            br#"{"capabilities":["thinking","tools"],"thinking":{"values":[false,true]}}"#,
        )
        .expect("parse thinking ollama show");
        assert_eq!(thinking.supports_thinking, Some(true));
        assert_eq!(thinking.supports_tools, Some(true));
        assert_eq!(thinking.supported_efforts, None);

        let no_thinking = parse_ollama_show(
            "llama3:8b",
            br#"{"capabilities":["completion"],"thinking":{"values":[false]}}"#,
        )
        .expect("parse non-thinking ollama show");
        assert_eq!(no_thinking.supports_thinking, Some(false));
        assert_eq!(no_thinking.supported_efforts.as_deref(), Some(&[][..]));
    }
}
