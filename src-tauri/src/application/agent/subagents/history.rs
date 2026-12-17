//! Bounded, display-only history. The single writer owns no execution state.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crate::infrastructure::database::Database;
use crate::infrastructure::repository::agent_runs::{AgentRunRepository, RunIncarnation};

use super::{SubagentSnapshot, SubagentStepRecord};

pub(super) const SNAPSHOT_BYTES: usize = 64 * 1024;
// More child slots than can fit as structural records in the durable column.
const MAX_PENDING_CHILDREN: usize = 256;

#[derive(Default)]
pub(super) struct Steps {
    records: VecDeque<SubagentStepRecord>,
    bytes: usize,
}

impl Steps {
    /// Accumulate only the bounded, already-projected step, not its live form.
    /// This caps both cloning cost at a terminal transition and disk payload.
    pub(super) fn push(&mut self, record: SubagentStepRecord) {
        let Ok(encoded) = serde_json::to_vec(&record) else {
            return;
        };
        self.bytes += encoded.len() + 1;
        self.records.push_back(record);
        for step in &mut self.records {
            if self.bytes <= SNAPSHOT_BYTES {
                break;
            }
            if let Some(preview) = step.observation.take() {
                if let Ok(encoded) = serde_json::to_vec(&preview) {
                    self.bytes = self.bytes + 4 - encoded.len();
                }
            }
        }
        while self.bytes > SNAPSHOT_BYTES {
            let Some(step) = self.records.pop_front() else {
                break;
            };
            if let Ok(encoded) = serde_json::to_vec(&step) {
                self.bytes -= encoded.len() + 1;
            }
        }
    }

    pub(super) fn copy_records(&self) -> Vec<SubagentStepRecord> {
        self.records.iter().cloned().collect()
    }
}

/// Keep names and result summaries ahead of the oldest safe model previews.
/// Measure escaped UTF-8 JSON, not input characters.
pub(super) fn encode(snapshots: &mut Vec<SubagentSnapshot>) -> serde_json::Result<String> {
    let first = serde_json::to_string(&*snapshots)?;
    let mut bytes = first.len();
    if bytes <= SNAPSHOT_BYTES {
        return Ok(first);
    }
    let mut preview_order: Vec<_> = snapshots
        .iter()
        .enumerate()
        .flat_map(|(child, item)| {
            item.steps
                .iter()
                .enumerate()
                .filter(|(_, step)| step.observation.is_some())
                .map(move |(index, step)| (step.captured_at, child, index))
        })
        .collect();
    preview_order.sort_unstable();
    for (_, child, index) in preview_order {
        if bytes <= SNAPSHOT_BYTES {
            break;
        }
        let removed = snapshots[child].steps[index].observation.take();
        bytes = bytes + 4 - serde_json::to_vec(&removed)?.len(); // null replaces the text.
    }
    // Structural data alone can still exceed the budget.
    for snapshot in &mut *snapshots {
        if bytes <= SNAPSHOT_BYTES {
            break;
        }
        let mut remove = 0;
        for step in &snapshot.steps {
            remove += 1;
            bytes -= serde_json::to_vec(step)?.len();
            if bytes <= SNAPSHOT_BYTES {
                break;
            }
        }
        snapshot.steps.drain(..remove);
    }
    let mut bytes = serde_json::to_vec(&*snapshots)?.len();
    let mut remove = 0;
    for snapshot in &*snapshots {
        if bytes <= SNAPSHOT_BYTES {
            break;
        }
        bytes -= serde_json::to_vec(snapshot)?.len();
        remove += 1;
    }
    snapshots.drain(..remove);
    serde_json::to_string(&*snapshots)
}

#[derive(Default)]
struct Queue {
    next: BTreeMap<usize, SubagentSnapshot>,
    closed: bool,
}

/// Coalesced, bounded child deltas. No manager, mailbox, or cancellation
/// lock is held while this worker encodes or waits for `SQLite`.
pub(super) struct Writer {
    mailbox: Arc<(Mutex<Queue>, Condvar)>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl Writer {
    pub(super) fn start(db: Database, origin: RunIncarnation) -> Option<Self> {
        let mailbox = Arc::new((Mutex::new(Queue::default()), Condvar::new()));
        let inbox = Arc::clone(&mailbox);
        let thread = thread::Builder::new()
            .name("subagent-history".into())
            .spawn(move || Self::drain(&inbox, &db, origin))
            .ok()?;
        Some(Self {
            mailbox,
            thread: Mutex::new(Some(thread)),
        })
    }

    fn drain(inbox: &(Mutex<Queue>, Condvar), db: &Database, origin: RunIncarnation) {
        let (queue, changed) = inbox;
        let repo = AgentRunRepository::new(db);
        let mut saved = BTreeMap::new();
        loop {
            let changed_children = {
                let guard = queue.lock().unwrap_or_else(PoisonError::into_inner);
                let mut guard = changed
                    .wait_while(guard, |q| q.next.is_empty() && !q.closed)
                    .unwrap_or_else(PoisonError::into_inner);
                if guard.next.is_empty() {
                    return;
                }
                std::mem::take(&mut guard.next)
            };
            saved.extend(changed_children);
            let mut snapshots: Vec<_> = std::mem::take(&mut saved).into_values().collect();
            if !encode(&mut snapshots)
                .is_ok_and(|json| repo.store_subagent_snapshots(origin, &json).is_ok())
            {
                log::warn!("Could not save subagent Inspector history");
            }
            // Retain just the compacted owned state, not the unbounded inputs.
            saved.extend(
                snapshots
                    .into_iter()
                    .map(|snapshot| (snapshot.ordinal, snapshot)),
            );
        }
    }

    pub(super) fn submit(&self, snapshot: SubagentSnapshot) {
        let (queue, changed) = &*self.mailbox;
        let mut guard = queue.lock().unwrap_or_else(PoisonError::into_inner);
        if !guard.closed {
            guard.next.insert(snapshot.ordinal, snapshot);
            if guard.next.len() > MAX_PENDING_CHILDREN {
                guard.next.pop_first();
            }
            changed.notify_one();
        }
    }

    pub(super) fn finish(&self, should_wait: impl Fn() -> bool) {
        let (queue, changed) = &*self.mailbox;
        queue.lock().unwrap_or_else(PoisonError::into_inner).closed = true;
        changed.notify_one();
        let handle = self
            .thread
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(worker) = handle {
            // Normal finalization orders history before the terminal event;
            // app shutdown can overtake it without waiting for the writer.
            while should_wait() && !worker.is_finished() {
                thread::sleep(Duration::from_millis(10));
            }
            if worker.is_finished() {
                let _ = worker.join();
            }
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.finish(|| false);
    }
}
