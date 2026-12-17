//! Process-local proof that the current local runtime configuration passed
//! an explicit native probe. The URL itself and credential values are not
//! retained here. A newer probe or an app-managed mutation supersedes late
//! results; no network calls are made when reading this status.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use sha2::{Digest, Sha256};

use crate::infrastructure::providers::catalog::local::find_local_provider;

type EndpointDigest = [u8; 32];

#[derive(Default)]
struct ProviderEvidence {
    configuration_generation: u64,
    serial: u64,
    mutations: usize,
    verified: Option<EndpointDigest>,
}

impl ProviderEvidence {
    fn begin_probe(&mut self, configuration_generation: u64) -> Option<u64> {
        if self.mutations != 0 || self.configuration_generation != configuration_generation {
            return None;
        }
        self.serial = self.serial.wrapping_add(1);
        self.verified = None;
        Some(self.serial)
    }

    fn begin_mutation(&mut self) {
        self.mutations += 1;
        self.configuration_generation = self.configuration_generation.wrapping_add(1);
        self.serial = self.serial.wrapping_add(1);
        self.verified = None;
    }

    fn end_mutation(&mut self) {
        self.mutations -= 1;
    }

    fn record(&mut self, serial: u64, endpoint: EndpointDigest) {
        if self.mutations == 0 && self.serial == serial {
            self.verified = Some(endpoint);
        }
    }

    fn verified_serial(&self, endpoint: EndpointDigest) -> Option<u64> {
        (self.mutations == 0 && self.verified == Some(endpoint)).then_some(self.serial)
    }
}

fn state() -> MutexGuard<'static, HashMap<&'static str, ProviderEvidence>> {
    static STATE: OnceLock<Mutex<HashMap<&'static str, ProviderEvidence>>> = OnceLock::new();
    STATE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) struct Probe {
    provider: &'static str,
    serial: u64,
}

pub(crate) fn current_generation(provider: &str) -> Option<u64> {
    let provider = find_local_provider(provider)?.name;
    let mut state = state();
    let evidence = state.entry(provider).or_default();
    (evidence.mutations == 0).then_some(evidence.configuration_generation)
}

pub(crate) fn begin_probe(provider: &str, configuration_generation: u64) -> Option<Probe> {
    let provider = find_local_provider(provider)?.name;
    let serial = state()
        .entry(provider)
        .or_default()
        .begin_probe(configuration_generation)?;
    Some(Probe { provider, serial })
}

pub(crate) struct Mutation(&'static str);

impl Drop for Mutation {
    fn drop(&mut self) {
        state().entry(self.0).or_default().end_mutation();
    }
}

/// Invalidate proof before and throughout this application-managed write.
pub(crate) fn begin_mutation(provider: &str) -> Option<Mutation> {
    let provider = find_local_provider(provider)?.name;
    state().entry(provider).or_default().begin_mutation();
    Some(Mutation(provider))
}

pub(crate) fn begin_endpoint_setting_mutation(key: &str) -> Option<Mutation> {
    begin_mutation(key.strip_prefix("local.")?.strip_suffix(".base_url")?)
}

fn digest(endpoint: &str) -> EndpointDigest {
    Sha256::digest(endpoint.trim().trim_end_matches('/').as_bytes()).into()
}

pub(crate) fn same_endpoint(first: &str, second: &str) -> bool {
    digest(first) == digest(second)
}

/// Accept only a successful probe of the saved (not merely proposed) endpoint.
pub(crate) fn record_success(probe: &Probe, endpoint: &str, saved_endpoint: &str) {
    let endpoint = digest(endpoint);
    if endpoint == digest(saved_endpoint) {
        state()
            .entry(probe.provider)
            .or_default()
            .record(probe.serial, endpoint);
    }
}

/// Use the trusted presence check without exposing any secret to this status.
/// Recheck the proof after the presence call, which may take time.
pub(crate) fn verified_with_key(
    provider: &str,
    endpoint: &str,
    has_credential: impl FnOnce() -> bool,
) -> bool {
    let endpoint = digest(endpoint);
    let verified_serial = || state().get(provider)?.verified_serial(endpoint);
    let Some(serial) = verified_serial() else {
        return false;
    };
    has_credential() && verified_serial() == Some(serial)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_probes_cannot_revive_proof_after_overlapping_mutations_or_a_newer_probe() {
        let a = digest("https://old.example/v1");
        let b = digest("https://new.example/v1");
        let mut evidence = ProviderEvidence::default();
        let original_generation = evidence.configuration_generation;
        let old = evidence
            .begin_probe(original_generation)
            .expect("stable configuration");
        evidence.record(old, a);
        assert!(evidence.verified_serial(a).is_some());
        assert!(evidence.verified_serial(b).is_none());

        // An endpoint edit and key rotation overlap, then restore the old value.
        evidence.begin_mutation();
        evidence.begin_mutation();
        assert!(evidence.begin_probe(original_generation).is_none());
        evidence.end_mutation();
        evidence.record(old, a);
        assert!(evidence.verified_serial(a).is_none());
        assert!(evidence.begin_probe(original_generation).is_none());
        evidence.end_mutation();
        evidence.record(old, a);
        assert!(evidence.verified_serial(a).is_none());

        assert!(evidence.begin_probe(original_generation).is_none());
        let current_generation = evidence.configuration_generation;
        // Both probes read the same saved endpoint generation before either
        // was admitted. Both receive tokens, but only the latest may record.
        let first = evidence
            .begin_probe(current_generation)
            .expect("first test");
        let latest = evidence
            .begin_probe(current_generation)
            .expect("newer test");
        evidence.record(latest, b);
        evidence.record(first, a);
        assert!(evidence.verified_serial(a).is_none());
        assert!(evidence.verified_serial(b).is_some());

        // A new unsuccessful probe has no receipt, even with the same config.
        let _failed = evidence
            .begin_probe(current_generation)
            .expect("same configured endpoint");
        evidence.record(latest, b);
        assert!(evidence.verified_serial(b).is_none());
    }
}
