//! LM Studio native model discovery (`GET /api/v1/models`, fallback `GET /v1/models`).

#![allow(clippy::doc_markdown)]

use nexora_core::provider::CancellationToken;
use serde::Deserialize;

use crate::infrastructure::providers::metadata::{
    parse_openai_models_metadata, ApiModelMetadata, ContextWindowSemantics, EffortSupport,
};
use crate::infrastructure::providers::transport::{Credential, HttpClient, PostOutcome};

use super::{
    is_valid_local_model_id, root_base_url, DiscoveredLocalModel, LocalDiscoveryError,
    ValidatedLocalEndpoint, LOCAL_DISCOVERY_CONNECT_TIMEOUT,
};

#[derive(Debug, Deserialize)]
struct LmStudioModelsRoot {
    models: Vec<LmStudioModelEntry>,
}

#[derive(Debug, Deserialize)]
struct LmStudioModelEntry {
    #[serde(rename = "type")]
    model_type: String,
    #[serde(default)]
    key: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    max_context_length: Option<u32>,
    #[serde(default)]
    loaded_instances: Vec<LmStudioLoadedInstance>,
    #[serde(default)]
    capabilities: Option<LmStudioCapabilities>,
}

#[derive(Debug, Deserialize)]
struct LmStudioLoadedInstance {
    #[serde(default)]
    config: Option<LmStudioInstanceConfig>,
}

#[derive(Debug, Deserialize)]
struct LmStudioInstanceConfig {
    #[serde(default)]
    context_length: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct LmStudioCapabilities {
    #[serde(default)]
    vision: Option<bool>,
    #[serde(default)]
    trained_for_tool_use: Option<bool>,
    #[serde(default)]
    reasoning: Option<bool>,
}

/// Parse LM Studio `GET /api/v1/models` JSON payload.
///
/// Filters to `type == "llm"` (skipping `"embedding"` / `"decision"`), prefers
/// `loaded_instances[0].config.context_length` over `max_context_length`, and
/// maps `trained_for_tool_use`, `reasoning`, and `vision`.
pub(crate) fn parse_lmstudio_v1_models(
    bytes: &[u8],
) -> Result<Vec<DiscoveredLocalModel>, LocalDiscoveryError> {
    let root: LmStudioModelsRoot =
        serde_json::from_slice(bytes).map_err(|_| LocalDiscoveryError::UnexpectedResponse)?;

    let mut out = Vec::new();
    for entry in root.models {
        if entry.model_type.trim().is_empty() {
            return Err(LocalDiscoveryError::UnexpectedResponse);
        }
        if !entry.model_type.eq_ignore_ascii_case("llm") {
            continue;
        }
        let model_id = entry.key.trim().to_string();
        if !is_valid_local_model_id(&model_id) {
            return Err(LocalDiscoveryError::UnexpectedResponse);
        }
        let loaded_ctx = entry
            .loaded_instances
            .first()
            .and_then(|inst| inst.config.as_ref())
            .and_then(|cfg| cfg.context_length)
            .filter(|&v| v > 0);
        let max_ctx = entry.max_context_length.filter(|&v| v > 0);
        let context_window = loaded_ctx.or(max_ctx);

        let supports_tools = entry
            .capabilities
            .as_ref()
            .and_then(|c| c.trained_for_tool_use);
        let supports_thinking = entry.capabilities.as_ref().and_then(|c| c.reasoning);
        let supports_attachments = entry.capabilities.as_ref().and_then(|c| c.vision);
        // LM Studio exposes a boolean reasoning flag, not graded effort levels.
        let supported_efforts = if supports_thinking == Some(false) {
            Some(Vec::new())
        } else {
            None
        };

        let metadata = ApiModelMetadata {
            model_id: model_id.clone(),
            context_window,
            context_window_semantics: context_window.map(|_| ContextWindowSemantics::Combined),
            max_output_tokens: None,
            effort_support: EffortSupport::Unknown,
            supported_efforts,
            reported_effort_evidence: None,
            supports_thinking,
            supports_attachments,
            supports_tools,
        };
        out.push(DiscoveredLocalModel {
            model_id,
            display_name: entry.display_name,
            digest: None,
            metadata,
        });
    }
    Ok(out)
}

/// Discover LM Studio models via `GET /api/v1/models`, falling back to
/// `GET /v1/models` when the native v1 endpoint is unavailable.
pub(crate) fn discover_lmstudio_models(
    endpoint: &ValidatedLocalEndpoint,
    credential: Option<&str>,
    token: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<Vec<DiscoveredLocalModel>, LocalDiscoveryError> {
    let root = root_base_url(&endpoint.base_url);
    let native_url = format!("{root}/api/v1/models");
    let fallback_url = format!("{root}/v1/models");
    let client = HttpClient::with_local_policy(
        LOCAL_DISCOVERY_CONNECT_TIMEOUT,
        endpoint.pinned_host.clone(),
    );

    let cred = credential.filter(|c| !c.is_empty()).map(Credential::Bearer);

    let outcome = client
        .get_json_probe_with_timeouts(
            token,
            &native_url,
            cred,
            &[],
            &[],
            LOCAL_DISCOVERY_CONNECT_TIMEOUT,
            super::remaining(deadline)?,
        )
        .map_err(LocalDiscoveryError::Transport)?;

    match outcome {
        PostOutcome::Success(bytes) => {
            return parse_lmstudio_v1_models(&bytes);
        }
        PostOutcome::Failure(snapshot) if matches!(snapshot.status, 401 | 403) => {
            return Err(LocalDiscoveryError::HttpStatus(snapshot.status));
        }
        PostOutcome::Failure(snapshot) if matches!(snapshot.status, 404 | 405) => {
            // Fall through to OpenAI-compatible /v1/models.
        }
        PostOutcome::Failure(snapshot) => {
            return Err(LocalDiscoveryError::HttpStatus(snapshot.status));
        }
    }

    let fallback_outcome = client
        .get_json_probe_with_timeouts(
            token,
            &fallback_url,
            cred,
            &[],
            &[],
            LOCAL_DISCOVERY_CONNECT_TIMEOUT,
            super::remaining(deadline)?,
        )
        .map_err(LocalDiscoveryError::Transport)?;

    match fallback_outcome {
        PostOutcome::Success(bytes) => {
            let items = parse_openai_models_metadata(&bytes)
                .map_err(|_| LocalDiscoveryError::UnexpectedResponse)?;
            if items.iter().any(|m| !is_valid_local_model_id(&m.model_id)) {
                return Err(LocalDiscoveryError::UnexpectedResponse);
            }
            Ok(items
                .into_iter()
                .map(|metadata| DiscoveredLocalModel {
                    model_id: metadata.model_id.clone(),
                    display_name: None,
                    digest: None,
                    metadata,
                })
                .collect())
        }
        PostOutcome::Failure(snapshot) => Err(match snapshot.status {
            401 => LocalDiscoveryError::AuthFailed,
            status => LocalDiscoveryError::HttpStatus(status),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr03_r2_lmstudio_bare_reasoning_flag_does_not_fabricate_efforts() {
        let raw = br#"{
            "models": [
                {
                    "type": "llm",
                    "key": "thinker-1",
                    "capabilities": { "reasoning": true, "trained_for_tool_use": true }
                },
                {
                    "type": "llm",
                    "key": "plain-1",
                    "capabilities": { "reasoning": false, "vision": true }
                }
            ]
        }"#;
        let models = parse_lmstudio_v1_models(raw).expect("parse lmstudio models");
        assert_eq!(models.len(), 2);

        assert_eq!(models[0].metadata.supports_thinking, Some(true));
        assert_eq!(models[0].metadata.supports_tools, Some(true));
        assert_eq!(models[0].metadata.supported_efforts, None);

        assert_eq!(models[1].metadata.supports_thinking, Some(false));
        assert_eq!(models[1].metadata.supports_attachments, Some(true));
        assert_eq!(
            models[1].metadata.supported_efforts.as_deref(),
            Some(&[][..])
        );
    }
}
