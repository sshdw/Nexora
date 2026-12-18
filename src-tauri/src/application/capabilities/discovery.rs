//! Fixed routes share two transport slots and at most one pending ticket per
//! route. Pending tickets own no credentials. Mutations invalidate tickets
//! before touching the native keyring.
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;

use nexora_core::provider::CancellationToken;

pub(super) use crate::infrastructure::providers::metadata::fixed_catalog_route as fixed;
use crate::infrastructure::providers::metadata::{
    ApiModelMetadata, CatalogPage, MetadataProbeError,
};

use crate::infrastructure::providers::transport::MAX_CATALOG_COOLDOWN_SECS;

use super::{cache_api_metadata, metadata_cache};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CatalogFreshness {
    Complete,
    Partial,
    Stale,
    Invalidated,
}

/// Secret-free observation of discovery only, not proof of inference access.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CatalogObservation {
    pub freshness: CatalogFreshness,
    pub observed_at: Option<u64>,
    pub current_models: BTreeSet<String>,
}

pub(crate) fn observations() -> BTreeMap<String, CatalogObservation> {
    scheduler()
        .lanes
        .iter()
        .filter_map(|(connection, lane)| Some((connection.clone(), lane.observation.clone()?)))
        .collect()
}

/// Apply a field-level reader under the same discovery lock that publishes
/// listings and revokes account evidence. Never hold this across provider I/O.
pub(crate) fn with_current_model<T>(
    connection: &str,
    model: &str,
    read: impl FnOnce(bool) -> T,
) -> T {
    let state = scheduler();
    let current = state
        .lanes
        .get(connection)
        .and_then(|lane| lane.observation.as_ref())
        .is_some_and(|observation| observation.current_models.contains(model));
    read(current)
}

fn invalidated() -> CatalogObservation {
    CatalogObservation {
        freshness: CatalogFreshness::Invalidated,
        observed_at: None,
        current_models: BTreeSet::new(),
    }
}

fn mark_stale(lane: &mut Lane) {
    if let Some(last) = &mut lane.observation {
        if matches!(
            last.freshness,
            CatalogFreshness::Complete | CatalogFreshness::Partial
        ) {
            last.freshness = CatalogFreshness::Stale;
            last.current_models.clear();
        }
    }
}

fn observed(page: &CatalogPage) -> CatalogObservation {
    CatalogObservation {
        freshness: if page.complete {
            CatalogFreshness::Complete
        } else {
            CatalogFreshness::Partial
        },
        observed_at: SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok()
            .map(|elapsed| elapsed.as_secs()),
        current_models: page.rows.iter().map(|row| row.model_id.clone()).collect(),
    }
}

#[derive(Default)]
struct Lane {
    writes: usize,
    active: Option<CancellationToken>,
    pending: Option<CancellationToken>,
    retry_at: Option<Instant>,
    observation: Option<CatalogObservation>,
}

#[derive(Default)]
struct Scheduler {
    lanes: HashMap<String, Lane>,
    pending: VecDeque<String>,
    active_count: usize,
}

const MAX_ACTIVE: usize = 2;

fn scheduler() -> MutexGuard<'static, Scheduler> {
    static SCHEDULER: OnceLock<Mutex<Scheduler>> = OnceLock::new();
    SCHEDULER
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

static CHANGED: Condvar = Condvar::new();

pub(crate) struct Mutation<'a>(&'a str);
impl Drop for Mutation<'_> {
    fn drop(&mut self) {
        scheduler()
            .lanes
            .get_mut(self.0)
            .expect("fixed discovery lane")
            .writes -= 1;
    }
}

pub(crate) fn begin_mutation(id: &str) -> Option<Mutation<'_>> {
    if !fixed(id) {
        return None;
    }
    let mut state = scheduler();
    let lane = state.lanes.entry(id.to_owned()).or_default();
    lane.writes += 1;
    lane.observation = Some(invalidated());
    if let Some(token) = &lane.active {
        // Count the transport until its driver has actually returned.
        token.cancel();
    }
    if let Some(token) = lane.pending.take() {
        token.cancel();
        state.pending.retain(|queued| queued != id);
    }
    // Rate limits may be host-wide: changing a key must not bypass one.
    cache_api_metadata(id, &[]);
    CHANGED.notify_all();
    Some(Mutation(id))
}

fn reserve(id: &str, now: &impl Fn() -> Instant) -> Result<CancellationToken, MetadataProbeError> {
    if !fixed(id) {
        return Err(MetadataProbeError::InvalidConfig);
    }
    let mut state = scheduler();
    let lane = state.lanes.entry(id.to_owned()).or_default();
    if lane.writes != 0
        || lane.pending.is_some()
        || lane
            .active
            .as_ref()
            .is_some_and(|token| !token.is_cancelled())
    {
        return Err(MetadataProbeError::Superseded);
    }
    if let Some(wait) = lane
        .retry_at
        .and_then(|t| t.checked_duration_since(now()))
        .filter(|wait| !wait.is_zero())
    {
        return Err(MetadataProbeError::RateLimited(Some(
            wait.as_secs() + u64::from(wait.subsec_nanos() != 0),
        )));
    }
    let token = CancellationToken::new();
    lane.pending = Some(token.clone());
    // Only compiled-in routes can reach here, with one pending ticket per route.
    state.pending.push_back(id.to_owned());
    CHANGED.notify_all();
    loop {
        if token.is_cancelled() {
            return Err(MetadataProbeError::Superseded);
        }
        let lane = &state.lanes[id];
        if state.pending.front().is_some_and(|head| head == id)
            && state.active_count < MAX_ACTIVE
            && lane.active.is_none()
        {
            state.pending.pop_front();
            state.active_count += 1;
            let lane = state.lanes.get_mut(id).expect("fixed discovery lane");
            lane.pending = None;
            lane.active = Some(token.clone());
            CHANGED.notify_all();
            return Ok(token);
        }
        state = CHANGED
            .wait(state)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
    }
}

/// Release the slot even if the transport unwinds. Hold the lane until the
/// result is committed, so a replacement cannot observe or publish halfway.
struct Flight<'a>(&'a str);

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        let mut state = scheduler();
        state
            .lanes
            .get_mut(self.0)
            .expect("fixed discovery lane")
            .active = None;
        state.active_count -= 1;
        CHANGED.notify_all();
    }
}

pub(super) fn run(
    id: &str,
    fetch: impl FnOnce(&CancellationToken) -> Result<CatalogPage, MetadataProbeError>,
) -> Result<Vec<ApiModelMetadata>, MetadataProbeError> {
    run_with_clock(id, fetch, Instant::now)
}

fn run_with_clock(
    id: &str,
    fetch: impl FnOnce(&CancellationToken) -> Result<CatalogPage, MetadataProbeError>,
    now: impl Fn() -> Instant,
) -> Result<Vec<ApiModelMetadata>, MetadataProbeError> {
    let token = reserve(id, &now)?;
    let _flight = Flight(id);
    if token.is_cancelled() {
        return Err(MetadataProbeError::Superseded);
    }
    let result = fetch(&token);
    let mut state = scheduler();
    if token.is_cancelled() {
        return Err(MetadataProbeError::Superseded);
    }
    let lane = state.lanes.get_mut(id).expect("fixed discovery lane");
    match &result {
        Ok(page) if page.complete => {
            cache_api_metadata(id, &page.rows);
            lane.observation = Some(observed(page));
        }
        Ok(page) => {
            // A bounded page is not authoritative evidence of absence. Check
            // the union before any write, and deduplicate repeated page IDs.
            let mut cache = metadata_cache()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut ids: BTreeSet<&str> = cache
                .keys()
                .filter(|(connection, _)| connection == id)
                .map(|(_, model)| model.as_str())
                .collect();
            ids.extend(page.rows.iter().map(|row| row.model_id.as_str()));
            if ids.len() > 4096 {
                mark_stale(lane);
                return Err(MetadataProbeError::UnexpectedResponse);
            }
            for row in &page.rows {
                cache.insert((id.to_owned(), row.model_id.clone()), row.clone());
            }
            lane.observation = Some(observed(page));
        }
        Err(MetadataProbeError::AuthFailed | MetadataProbeError::HttpStatus(403)) => {
            cache_api_metadata(id, &[]);
            lane.observation = Some(invalidated());
        }
        Err(MetadataProbeError::RateLimited(seconds)) => {
            mark_stale(lane);
            lane.retry_at = Some(
                now()
                    + Duration::from_secs(
                        seconds.unwrap_or(60).clamp(1, MAX_CATALOG_COOLDOWN_SECS),
                    ),
            );
        }
        Err(_) => mark_stale(lane),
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
    fn d02_observations_distinguish_stale_partial_complete_and_revoked_authority() {
        use crate::infrastructure::providers::metadata::fixed_catalog_page_fixture;
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id = "anthropic";
        let peer = "mistral";
        drop(begin_mutation(id));
        drop(begin_mutation(peer));
        run(id, |_| {
            Ok(CatalogPage {
                rows: vec![row("same", true)],
                complete: true,
            })
        })
        .unwrap();
        run(peer, |_| {
            Ok(CatalogPage {
                rows: vec![row("same", false)],
                complete: true,
            })
        })
        .unwrap();
        let exact = &observations()[id];
        assert_eq!(exact.freshness, CatalogFreshness::Complete);
        assert!(exact.observed_at.is_some());
        assert_eq!(exact.current_models, BTreeSet::from(["same".into()]));
        assert!(with_current_model(id, "same", |current| current));

        run(id, |_| Ok(partial(vec![row("new", true)]))).unwrap();
        assert_eq!(observations()[id].freshness, CatalogFreshness::Partial);
        assert!(!with_current_model(id, "same", |current| current));
        assert_eq!(cached_api_supports_tools(id, "same"), Some(true));
        assert_eq!(cached_api_supports_tools(peer, "same"), Some(false));

        let malformed = br#"{"data":[{"id":" "}],"has_more":false}"#;
        assert!(matches!(
            run(id, |_| fixed_catalog_page_fixture(id, malformed)),
            Err(MetadataProbeError::UnexpectedResponse)
        ));
        let stale = &observations()[id];
        assert_eq!(stale.freshness, CatalogFreshness::Stale);
        assert!(stale.observed_at.is_some());
        assert!(stale.current_models.is_empty());
        assert_eq!(cached_api_supports_tools(id, "new"), Some(true));

        run(id, |_| {
            Ok(CatalogPage {
                rows: vec![],
                complete: true,
            })
        })
        .unwrap();
        assert_eq!(observations()[id].freshness, CatalogFreshness::Complete);
        assert!(observations()[id].current_models.is_empty());
        assert_eq!(cached_api_supports_tools(id, "same"), None);
        assert_eq!(cached_api_supports_tools(id, "new"), None);
        assert!(with_current_model(peer, "same", |current| current));

        let prior_user = run(peer, |token| {
            let rotate = begin_mutation(peer);
            assert!(token.is_cancelled());
            assert_eq!(observations()[peer], invalidated());
            drop(rotate);
            Ok(partial(vec![row("same", true)]))
        });
        assert_eq!(prior_user, Err(MetadataProbeError::Superseded));
        assert_eq!(observations()[peer], invalidated());
        assert_eq!(cached_api_supports_tools(peer, "same"), None);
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
                Ok(partial(vec![row("shared", true)]))
            });
            assert_eq!(stale, Err(MetadataProbeError::Superseded));
            assert_eq!(cached_api_supports_tools(id, "shared"), None);
            run(id, |_| Ok(partial(vec![row("shared", false)]))).unwrap();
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
    fn malformed_finals_cannot_replace_otherwise_valid_cached_rows() {
        use crate::infrastructure::providers::metadata::fixed_catalog_page_fixture;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (id, malformed, empty) in [
            (
                "anthropic",
                br#"{"data":[{"id":" "}],"has_more":false}"#.as_slice(),
                br#"{"data":[],"has_more":false}"#.as_slice(),
            ),
            (
                "gemini",
                br#"{"models":[{"name":"models/"}]}"#.as_slice(),
                br#"{"models":[]}"#.as_slice(),
            ),
        ] {
            run(id, |_| Ok(partial(vec![row("good", true)]))).unwrap();
            assert!(matches!(
                run(id, |_| fixed_catalog_page_fixture(id, malformed)),
                Err(MetadataProbeError::UnexpectedResponse)
            ));
            assert_eq!(cached_api_supports_tools(id, "good"), Some(true));
            run(id, |_| fixed_catalog_page_fixture(id, empty)).unwrap();
            assert_eq!(cached_api_supports_tools(id, "good"), None);
        }
    }

    fn occupy_slots<'scope>(
        scope: &'scope std::thread::Scope<'scope, '_>,
    ) -> Vec<std::sync::mpsc::Sender<()>> {
        use std::sync::mpsc;
        let (started, active) = mpsc::channel();
        let mut release = Vec::new();
        for id in ["openai", "anthropic"] {
            let (tx, rx) = mpsc::channel();
            release.push(tx);
            let started = started.clone();
            scope.spawn(move || {
                run(id, |_| {
                    started.send(id).unwrap();
                    let _ = rx.recv();
                    Ok(partial(vec![]))
                })
                .unwrap();
            });
        }
        for _ in 0..2 {
            active.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        release
    }

    #[test]
    fn third_fixed_route_waits_and_runs_once_when_capacity_reopens() {
        use std::sync::mpsc;
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        std::thread::scope(|scope| {
            let release = occupy_slots(scope);
            let (result, receipt) = mpsc::channel();
            let (submitted, entering) = mpsc::channel();
            scope.spawn(move || {
                submitted.send(()).unwrap();
                result
                    .send(run("gemini", |_| Ok(partial(vec![row("waited", true)]))))
                    .unwrap();
            });
            entering.recv_timeout(Duration::from_secs(2)).unwrap();
            let too_early = receipt.recv_timeout(Duration::from_millis(150));
            for tx in release {
                tx.send(()).unwrap();
            }
            assert!(
                matches!(too_early, Err(mpsc::RecvTimeoutError::Timeout)),
                "third lane returned before a slot opened: {too_early:?}"
            );
            assert_eq!(
                receipt.recv_timeout(Duration::from_secs(2)).unwrap(),
                Ok(vec![row("waited", true)])
            );
            drop(begin_mutation("gemini"));
        });
    }

    #[test]
    fn disconnect_cancels_waiter_without_lookup_and_duplicate_does_not_queue() {
        use std::sync::mpsc;
        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        std::thread::scope(|scope| {
            let release = occupy_slots(scope);
            let id = "gemini";
            let (result, receipt) = mpsc::channel();
            scope.spawn(move || {
                result
                    .send(run(id, |_| {
                        panic!("a disconnected waiter cannot use transport")
                    }))
                    .unwrap();
            });
            let (state, _) = CHANGED
                .wait_timeout_while(scheduler(), Duration::from_secs(2), |state| {
                    !state.pending.iter().any(|entry| entry == id)
                })
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            assert!(state.pending.iter().any(|entry| entry == id));
            drop(state);
            for _ in 0..10 {
                assert_eq!(
                    run(id, |_| panic!("duplicate must not reach transport")),
                    Err(MetadataProbeError::Superseded)
                );
            }
            drop(begin_mutation(id));
            assert_eq!(
                receipt.recv_timeout(Duration::from_secs(2)).unwrap(),
                Err(MetadataProbeError::Superseded)
            );
            assert!(scheduler().pending.is_empty());
            drop(release);
        });
    }

    #[test]
    fn catalog_http_retry_after_survives_rotation_until_exact_expiry() {
        use crate::infrastructure::providers::metadata::probe_connection_metadata;
        use std::cell::Cell;
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            assert_eq!(line, "GET /v1/models HTTP/1.1\r\n");
            // The numeric header takes precedence over even a usable body hint.
            let body = r#"{"retry_after":2}"#;
            write!(stream, "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            stream.flush().unwrap();
        });
        let id = "gemini";
        let start = Instant::now();
        let clock = Cell::new(start);
        // Synthetic loopback sends no auth. The real metadata GET/429 decoder
        // feeds the same fixed-route scheduler used for built-in discoveries.
        let got = run_with_clock(
            id,
            |token| probe_connection_metadata(token, "openai_compat", None, Some(&endpoint), &[]),
            || clock.get(),
        );
        assert_eq!(got, Err(MetadataProbeError::RateLimited(Some(120))));
        server.join().unwrap();

        clock.set(start + Duration::from_secs(31));
        drop(begin_mutation(id));
        assert_eq!(
            run_with_clock(
                id,
                |_| panic!("cooldown must block before credential lookup"),
                || clock.get()
            ),
            Err(MetadataProbeError::RateLimited(Some(89)))
        );
        clock.set(start + Duration::from_millis(119_500));
        assert_eq!(
            run_with_clock(
                id,
                |_| panic!("fractional cooldown must still block"),
                || clock.get()
            ),
            Err(MetadataProbeError::RateLimited(Some(1)))
        );
        clock.set(start + Duration::from_mins(2));
        assert_eq!(
            run_with_clock(id, |_| Ok(partial(vec![])), || clock.get()),
            Ok(vec![])
        );
        scheduler().lanes.remove(id);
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
        scheduler().lanes.remove(id);
    }
}
