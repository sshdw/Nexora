//! `llama.cpp` server native discovery (`GET /v1/models` + `GET /props`).

#![allow(clippy::doc_markdown)]

use std::sync::Arc;

use nexora_core::provider::CancellationToken;
use serde::Deserialize;

use crate::infrastructure::providers::async_spawner::AsyncSpawner;
use crate::infrastructure::providers::metadata::parse_openai_models_metadata;
use crate::infrastructure::providers::transport::{Credential, HttpClient, PostOutcome};

use super::{
    is_valid_local_model_id, root_base_url, DiscoveredLocalModel, LocalDiscoveryError,
    ValidatedLocalEndpoint, LOCAL_DISCOVERY_CONNECT_TIMEOUT, LOCAL_DISCOVERY_TIMEOUT,
};

#[derive(Debug, Deserialize)]
struct LlamaCppProps {
    #[serde(default)]
    default_generation_settings: Option<LlamaCppGenerationSettings>,
}

#[derive(Debug, Deserialize)]
struct LlamaCppGenerationSettings {
    #[serde(default)]
    n_ctx: Option<u32>,
}

/// Extract active slot context size `default_generation_settings.n_ctx` from
/// `llama.cpp` `GET /props` JSON payload.
#[must_use]
pub(crate) fn parse_llamacpp_props(bytes: &[u8]) -> Option<u32> {
    let parsed: LlamaCppProps = serde_json::from_slice(bytes).ok()?;
    parsed
        .default_generation_settings
        .and_then(|settings| settings.n_ctx)
        .filter(|&n| n > 0)
}

/// Discover `llama.cpp` server models via `GET /v1/models` and enrich active
/// context window from `GET /props` (`default_generation_settings.n_ctx`).
pub(crate) fn discover_llamacpp_models(
    endpoint: &ValidatedLocalEndpoint,
    credential: Option<&str>,
    spawner: Arc<dyn AsyncSpawner>,
) -> Result<Vec<DiscoveredLocalModel>, LocalDiscoveryError> {
    let root = root_base_url(&endpoint.base_url);
    let models_url = format!("{root}/v1/models");
    let props_url = format!("{root}/props");
    let client = HttpClient::with_local_policy(
        LOCAL_DISCOVERY_CONNECT_TIMEOUT,
        endpoint.pinned_host.clone(),
        spawner,
    );
    let token = CancellationToken::new();
    let cred = credential.filter(|c| !c.is_empty()).map(Credential::Bearer);

    let outcome = client
        .get_json_probe_with_timeouts(
            &token,
            &models_url,
            cred,
            &[],
            &[],
            LOCAL_DISCOVERY_CONNECT_TIMEOUT,
            LOCAL_DISCOVERY_TIMEOUT,
        )
        .map_err(LocalDiscoveryError::Transport)?;

    let models_bytes = match outcome {
        PostOutcome::Success(bytes) => bytes,
        PostOutcome::Failure(snapshot) => {
            return Err(match snapshot.status {
                401 | 403 => LocalDiscoveryError::AuthFailed,
                status => LocalDiscoveryError::HttpStatus(status),
            });
        }
    };

    let items = parse_openai_models_metadata(&models_bytes)
        .map_err(|_| LocalDiscoveryError::UnexpectedResponse)?;

    let props_n_ctx = client
        .get_json_probe_with_timeouts(
            &token,
            &props_url,
            cred,
            &[],
            &[],
            LOCAL_DISCOVERY_CONNECT_TIMEOUT,
            LOCAL_DISCOVERY_TIMEOUT,
        )
        .ok()
        .and_then(|res| match res {
            PostOutcome::Success(bytes) => parse_llamacpp_props(&bytes),
            PostOutcome::Failure(_) => None,
        });

    Ok(items
        .into_iter()
        .filter(|m| is_valid_local_model_id(&m.model_id))
        .map(|mut metadata| {
            if let Some(n_ctx) = props_n_ctx {
                metadata.context_window = Some(n_ctx);
            }
            DiscoveredLocalModel {
                model_id: metadata.model_id.clone(),
                display_name: None,
                digest: None,
                metadata,
            }
        })
        .collect())
}
