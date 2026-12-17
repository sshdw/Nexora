//! One read-only discovery flight per fixed, compiled-in route. A flight owns
//! no credentials. Mutations cancel it before touching the native keyring.
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use nexora_core::provider::CancellationToken;

pub(super) use crate::infrastructure::providers::metadata::fixed_catalog_route as fixed;
use crate::infrastructure::providers::metadata::{
    ApiModelMetadata, CatalogPage, MetadataProbeError,
};

use super::{cache_api_metadata, metadata_cache};

#[derive(Default)]
struct Lane {
    writes: usize,
    active: Option<CancellationToken>,
    retry_at: Option<Instant>,
}

fn lanes() -> MutexGuard<'static, HashMap<String, Lane>> {
    static LANES: OnceLock<Mutex<HashMap<String, Lane>>> = OnceLock::new();
    LANES
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) struct Mutation<'a>(&'a str);
impl Drop for Mutation<'_> {
    fn drop(&mut self) {
        lanes()
            .get_mut(self.0)
            .expect("fixed discovery lane")
            .writes -= 1;
    }
}

pub(crate) fn begin_mutation(id: &str) -> Option<Mutation<'_>> {
    if !fixed(id) {
        return None;
    }
    let mut lanes = lanes();
    let lane = lanes.entry(id.to_owned()).or_default();
    lane.writes += 1;
    if let Some(token) = lane.active.take() {
        token.cancel();
    }
    // Rate limits may be host-wide: changing a key must not bypass one.
    cache_api_metadata(id, &[]);
    Some(Mutation(id))
}

pub(super) fn run(
    id: &str,
    fetch: impl FnOnce(&CancellationToken) -> Result<CatalogPage, MetadataProbeError>,
) -> Result<Vec<ApiModelMetadata>, MetadataProbeError> {
    if !fixed(id) {
        return Err(MetadataProbeError::InvalidConfig);
    }
    let token = {
        let mut lanes = lanes();
        if lanes.values().filter(|lane| lane.active.is_some()).count() >= 2 {
            return Err(MetadataProbeError::Superseded);
        }
        let lane = lanes.entry(id.to_owned()).or_default();
        if lane.writes != 0 || lane.active.is_some() {
            return Err(MetadataProbeError::Superseded);
        }
        if let Some(wait) = lane
            .retry_at
            .and_then(|t| t.checked_duration_since(Instant::now()))
        {
            return Err(MetadataProbeError::RateLimited(Some(
                wait.as_secs().saturating_add(1),
            )));
        }
        let token = CancellationToken::new();
        lane.active = Some(token.clone());
        token
    };
    let result = fetch(&token);
    let mut lanes = lanes();
    if token.is_cancelled() {
        return Err(MetadataProbeError::Superseded);
    }
    let lane = lanes.get_mut(id).expect("fixed discovery lane");
    lane.active = None;
    match &result {
        Ok(page) if page.complete => cache_api_metadata(id, &page.rows),
        Ok(page) => {
            let rows = &page.rows;
            // One bounded page is not authoritative evidence of absence.
            let mut cache = metadata_cache()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut count = cache.keys().filter(|(conn, _)| conn == id).count();
            for row in rows {
                let key = (id.to_owned(), row.model_id.clone());
                if !cache.contains_key(&key) {
                    if count >= 4096 {
                        return Err(MetadataProbeError::UnexpectedResponse);
                    }
                    count += 1;
                }
            }
            for row in rows {
                cache.insert((id.to_owned(), row.model_id.clone()), row.clone());
            }
        }
        Err(MetadataProbeError::AuthFailed | MetadataProbeError::HttpStatus(403)) => {
            cache_api_metadata(id, &[]);
        }
        Err(MetadataProbeError::RateLimited(seconds)) => {
            lane.retry_at =
                Some(Instant::now() + Duration::from_secs(seconds.unwrap_or(60).clamp(1, 86_400)));
        }
        _ => {}
    }
    result.map(|page| page.rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::capabilities::{cached_api_supports_tools, TEST_CACHE_MUTEX};

    fn row(id: &str, tools: bool) -> ApiModelMetadata {
        ApiModelMetadata {
            model_id: id.into(),
            supports_tools: Some(tools),
            context_window: None,
            supported_efforts: None,
            max_output_tokens: None,
            supports_thinking: None,
            supports_attachments: None,
        }
    }

    fn partial(rows: Vec<ApiModelMetadata>) -> CatalogPage {
        CatalogPage {
            rows,
            complete: false,
        }
    }

    #[test]
    fn late_discovery_ignored_after_rotate_disconnect() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id = "anthropic";
        for _ in 0..2 {
            let stale = run(id, |token| {
                let write = begin_mutation(id);
                assert!(token.is_cancelled());
                assert_eq!(
                    run(id, |_| panic!("no lookup while writing")),
                    Err(MetadataProbeError::Superseded)
                );
                drop(write);
                run(id, |_| Ok(partial(vec![row("shared", false)])))?;
                Ok(partial(vec![row("shared", true)]))
            });
            assert_eq!(stale, Err(MetadataProbeError::Superseded));
            assert_eq!(cached_api_supports_tools(id, "shared"), Some(false));
            drop(begin_mutation(id));
            assert_eq!(cached_api_supports_tools(id, "shared"), None);
        }
    }

    #[test]
    fn partial_page_does_not_retire_saved_model() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id = "openai";
        run(id, |_| Ok(partial(vec![row("saved", true)]))).unwrap();
        run(id, |_| {
            Ok(partial(vec![row("other", false), row("other", false)]))
        })
        .unwrap();
        run("anthropic", |_| Ok(partial(vec![row("saved", false)]))).unwrap();
        assert_eq!(cached_api_supports_tools(id, "saved"), Some(true));
        assert_eq!(cached_api_supports_tools("anthropic", "saved"), Some(false));
        let _ = run(id, |_| Err(MetadataProbeError::AuthFailed));
        assert_eq!(cached_api_supports_tools(id, "saved"), None);
        assert_eq!(cached_api_supports_tools("anthropic", "saved"), Some(false));
        run("anthropic", |_| {
            Ok(CatalogPage {
                rows: vec![],
                complete: true,
            })
        })
        .unwrap();
        assert_eq!(cached_api_supports_tools("anthropic", "saved"), None);
    }

    #[test]
    fn cooldown_and_non_fixed_routes_never_start_transport() {
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for id in ["openai_compat", "chatgpt_subscription", "ollama", "unknown"] {
            assert_eq!(
                run(id, |_| panic!("not fixed")),
                Err(MetadataProbeError::InvalidConfig)
            );
        }
        let id = "gemini";
        let _ = run(id, |_| Err(MetadataProbeError::RateLimited(Some(120))));
        drop(begin_mutation(id));
        assert!(matches!(
            run(id, |_| panic!("cooldown")),
            Err(MetadataProbeError::RateLimited(_))
        ));
        lanes().remove(id);
    }
}
