//! Generic local OpenAI-compatible runtime discovery (`GET /v1/models`).

#![allow(clippy::doc_markdown)]

use std::sync::Arc;

use nexora_core::provider::CancellationToken;

use crate::infrastructure::providers::async_spawner::AsyncSpawner;
use crate::infrastructure::providers::metadata::{openai_models_url, parse_openai_models_metadata};
use crate::infrastructure::providers::transport::{Credential, HttpClient, PostOutcome};

use super::{
    is_valid_local_model_id, DiscoveredLocalModel, LocalDiscoveryError, ValidatedLocalEndpoint,
    LOCAL_DISCOVERY_CONNECT_TIMEOUT, LOCAL_DISCOVERY_TIMEOUT,
};

/// Derive `/v1/models` (or preserve an explicit `/v1` or `/models` path) from
/// a generic local OpenAI-compatible base URL.
#[must_use]
pub(crate) fn generic_models_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions")
        || trimmed.ends_with("/models")
        || trimmed.ends_with("/v1")
    {
        openai_models_url(trimmed)
    } else {
        format!("{trimmed}/v1/models")
    }
}

/// Discover models from a generic local OpenAI-compatible server via `/v1/models`.
pub(crate) fn discover_generic_local_models(
    endpoint: &ValidatedLocalEndpoint,
    credential: Option<&str>,
    spawner: Arc<dyn AsyncSpawner>,
) -> Result<Vec<DiscoveredLocalModel>, LocalDiscoveryError> {
    let models_url = generic_models_url(&endpoint.base_url);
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

    match outcome {
        PostOutcome::Success(bytes) => {
            let items = parse_openai_models_metadata(&bytes)
                .map_err(|_| LocalDiscoveryError::UnexpectedResponse)?;
            Ok(items
                .into_iter()
                .filter(|m| is_valid_local_model_id(&m.model_id))
                .map(|metadata| DiscoveredLocalModel {
                    model_id: metadata.model_id.clone(),
                    display_name: None,
                    digest: None,
                    metadata,
                })
                .collect())
        }
        PostOutcome::Failure(snapshot) => Err(match snapshot.status {
            401 | 403 => LocalDiscoveryError::AuthFailed,
            status => LocalDiscoveryError::HttpStatus(status),
        }),
    }
}
