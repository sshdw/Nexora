//! Iteration budget and spend-limit guard (split from `runner`).

use std::sync::mpsc::Sender;
use std::time::Duration;

use crate::application::agent::control::{AgentRunEvent, RunControl};
use crate::application::execution::{
    AiAttachment, AiAttachmentPayload, AiMessage, TokenUsage, ToolCall,
};

use super::assembly;
use super::compaction;
use super::dispatch::emit;
use super::errors::AgentError;
use super::governance::{audit, AuditEvent, AuditLog, RunBudget};
use super::lifecycle::{observe_transition, RunState};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Default upper bound on consecutive model turns executed by one run.
///
/// A repeatedly tool-calling model cannot loop forever: after this many
/// iterations the run terminates deterministically with
/// [`AgentError::BudgetExhausted`] (AC-9). This is the fixed base bound;
/// adaptive budgets extend it via [`RunControl::extend_steps`] (Task 3.2).
pub(crate) const DEFAULT_MAX_ITERATIONS: usize = 10;

/// Default wall-clock timeout bound applied to each blocking provider
/// request emitted by the runner (Task 3.2).
///
/// The blocking `reqwest` client cannot be interrupted mid-flight, so the
/// honest bound for "terminate running LLM HTTP requests" is a per-request
/// timeout. The provider-independent [`AiRequest`] carries
/// `request_timeout: Option<Duration>`; the runner always sets it to this
/// default unless overridden via [`AgentRunner::with_request_timeout`].
pub(crate) const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::new(120, 0);

/// Honour the step budget at this boundary.
///
/// With a control attached, exhaustion parks the loop on
/// `wait_for_allowance` until `extend_steps` continues it or `cancel`
/// aborts it (`resume` alone grants no steps). Without a control, the
/// Task 3.1 deterministic behaviour is preserved: exhaustion returns
/// `AgentError::BudgetExhausted` immediately.
///
/// The caps come from the [`RunBudget`] resolved out of the lifecycle
/// [`super::lifecycle::BudgetHandles`] contract; every state change is
/// appended to the optional run-scoped [`AuditLog`] (secret-free, in-memory,
/// best-effort — a missing log changes nothing).
pub(crate) fn honor_allowance(
    control: Option<&RunControl>,
    budget: &RunBudget,
    taken: usize,
    sender: Option<&Sender<AgentRunEvent>>,
    audit_log: Option<&AuditLog>,
) -> Result<(), AgentError> {
    let base = budget.max_steps();
    let Some(c) = control else {
        if budget.steps_exhausted(taken) {
            observe_transition(RunState::Running, RunState::BudgetExhausted);
            audit(
                audit_log,
                RunState::Running,
                RunState::BudgetExhausted,
                AuditEvent::BudgetExhausted { allowance: base },
            );
            return Err(AgentError::BudgetExhausted(base));
        }
        return Ok(());
    };
    let allowance = c.allowance(base);
    if taken < allowance {
        return Ok(());
    }
    observe_transition(RunState::Running, RunState::AwaitingBudget);
    audit(
        audit_log,
        RunState::Running,
        RunState::AwaitingBudget,
        AuditEvent::BudgetParked { allowance },
    );
    emit(
        sender,
        AgentRunEvent::BudgetExhausted {
            max_steps: allowance,
        },
    );
    if c.wait_for_allowance(base, taken) {
        observe_transition(RunState::AwaitingBudget, RunState::Running);
        audit(
            audit_log,
            RunState::AwaitingBudget,
            RunState::Running,
            AuditEvent::BudgetResumed,
        );
        Ok(())
    } else {
        observe_transition(RunState::AwaitingBudget, RunState::Cancelled);
        audit(
            audit_log,
            RunState::AwaitingBudget,
            RunState::Cancelled,
            AuditEvent::BudgetCancelled,
        );
        emit(sender, AgentRunEvent::Cancelled);
        Err(AgentError::Cancelled)
    }
}

/// Conservative per-binary-attachment token overhead (images / PDFs) shared by
/// opening admission and missing-usage fallback billing.
pub(crate) const BINARY_ATTACHMENT_OVERHEAD_TOKENS: u64 = 1_024;

/// Estimate token overhead of binary attachments only (inline text attachments
/// are already counted inside `AiMessage::composed_content`).
#[must_use]
pub(crate) fn estimate_binary_attachments_tokens(attachments: &[AiAttachment]) -> u64 {
    attachments.iter().fold(0_u64, |acc, att| {
        if matches!(att.payload, AiAttachmentPayload::Base64(_)) {
            acc.saturating_add(BINARY_ATTACHMENT_OVERHEAD_TOKENS)
        } else {
            acc
        }
    })
}

/// Sum binary-attachment token overhead across a full in-run message slice.
#[must_use]
pub(crate) fn estimate_messages_binary_attachments_tokens(messages: &[AiMessage]) -> u64 {
    messages.iter().fold(0_u64, |acc, msg| {
        acc.saturating_add(estimate_binary_attachments_tokens(&msg.attachments))
    })
}

/// Whole-request input token estimate shared by opening admission and
/// missing-usage fallback billing: composed messages (which already include
/// inline text attachments, live prompt context when attached, and Plan
/// instructions) + binary attachment overhead + wire-eligible tool schemas.
#[must_use]
pub(crate) fn estimate_whole_request_input_tokens(
    messages: &[AiMessage],
    eligible_tools_tokens: u64,
) -> u64 {
    assembly::messages_size_tokens(messages)
        .saturating_add(estimate_messages_binary_attachments_tokens(messages))
        .saturating_add(eligible_tools_tokens)
}

/// Conservative whole-request fallback billing for one turn when the provider
/// omits `usage` (NEX-AGENT-002 / PR 03 #4).
#[must_use]
pub(crate) fn estimate_whole_request_usage(
    messages: &[AiMessage],
    eligible_tools_tokens: u64,
    response_content: &str,
    response_tool_calls: &[ToolCall],
) -> TokenUsage {
    let mut output = compaction::estimate_tokens(response_content);
    for call in response_tool_calls {
        output = output
            .saturating_add(compaction::estimate_tokens(&call.name))
            .saturating_add(compaction::estimate_tokens(&call.arguments));
    }
    TokenUsage {
        input_tokens: estimate_whole_request_input_tokens(messages, eligible_tools_tokens).max(1),
        output_tokens: output.max(1),
        cached_tokens: 0,
    }
}

/// Conservative fallback billing for one message-only turn when the provider
/// omits `usage` (NEX-AGENT-002).
#[must_use]
pub(crate) fn estimate_usage(messages: &[AiMessage], response_content: &str) -> TokenUsage {
    estimate_whole_request_usage(messages, 0, response_content, &[])
}

/// Accumulate one turn's billed cost and trip the spend guard (Task 4.3).
///
/// Every reported (or estimated, see [`estimate_usage`]) usage is
/// accumulated into `spent_micro_usd`, whether or not a run record is
/// attached (NEX-AGENT-015: unrecorded runs are guarded, not just recorded
/// ones) and whether or not a limit is set (the counter feeds the persisted
/// `spent_micro_usd` column when a recorder is attached). The limit trip
/// itself fires only when a cap is configured. Known-free model IDs
/// bill $0 regardless of usage. The cap and the cost source come from the
/// [`RunBudget`] (opaque cost hook when attached, policy rate otherwise);
/// the trip is appended to the optional run-scoped [`AuditLog`] best-effort.
pub(crate) fn check_spend_guard(
    budget: &RunBudget,
    model: &str,
    usage: Option<TokenUsage>,
    spent_micro_usd: &mut u64,
    sender: Option<&Sender<AgentRunEvent>>,
    audit_log: Option<&AuditLog>,
) -> Result<(), AgentError> {
    let Some(usage) = usage else {
        return Ok(());
    };
    let cost = budget.cost_for(model, usage);
    *spent_micro_usd = spent_micro_usd.saturating_add(cost);
    if let Some(limit) = budget.spend_limit_micro_usd() {
        if *spent_micro_usd > limit {
            observe_transition(RunState::Running, RunState::SpendLimitExceeded);
            audit(
                audit_log,
                RunState::Running,
                RunState::SpendLimitExceeded,
                AuditEvent::SpendTripped {
                    spent_micro: *spent_micro_usd,
                    limit_micro: limit,
                },
            );
            emit(
                sender,
                AgentRunEvent::SpendLimitExceeded {
                    spent_micro: *spent_micro_usd,
                    limit_micro: limit,
                },
            );
            return Err(AgentError::SpendLimitExceeded {
                spent_micro: *spent_micro_usd,
                limit_micro: limit,
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::agent::persistence::RunRecorder;
    use crate::application::agent::runner::test_support::*;
    use crate::application::agent::runner::AgentRunner;
    use crate::application::execution::AiResponse;
    use crate::infrastructure::database::in_memory_database;
    use crate::infrastructure::repository::agent_runs::AgentRunRepository;
    use std::fs;
    use std::sync::atomic::Ordering;
    use std::sync::mpsc::channel;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn iteration_budget_exhaustion_terminates_deterministically() {
        let ws = temp_workspace();
        // Always demands another tool call: would loop forever unbounded.
        let step = || {
            Ok(AiResponse {
                content: String::new(),
                model: "test-model".to_string(),
                tool_calls: vec![call_tool("loop", "list_directory", serde_json::json!({}))],
                usage: None,
            })
        };
        let fake = FakeExecutor::new(vec![step(), step(), step()]);
        let runner = AgentRunner::new(&fake, &ws).with_max_iterations(3);

        let err = runner
            .run("openai", "m", "cred", "loop")
            .expect_err("must exhaust");
        match err {
            AgentError::BudgetExhausted(3) => {}
            other => panic!("expected BudgetExhausted(3), got: {other:?}"),
        }
        assert_eq!(fake.requests.borrow().len(), 3);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn zero_iteration_budget_terminates_before_any_model_turn() {
        let ws = temp_workspace();
        let fake = FakeExecutor::new(vec![Ok(text_response("never reached"))]);
        let runner = AgentRunner::new(&fake, &ws).with_max_iterations(0);

        assert!(matches!(
            runner
                .run("openai", "m", "cred", "q")
                .expect_err("exhausted"),
            AgentError::BudgetExhausted(0)
        ));
        assert!(fake.requests.borrow().is_empty());
        let _ = fs::remove_dir_all(&ws);
    }

    // -----------------------------------------------------------------------
    // Step governor & cancellation (Task 3.2)
    // -----------------------------------------------------------------------

    #[test]
    fn control_activity_is_seen_by_attached_run_control() {
        // The handle is cheaply cloneable and every clone governs the same
        // underlying state.
        let control = RunControl::new();
        let other = control.clone();
        other.extend_steps(4);
        assert_eq!(control.extra_steps(), 4);
        assert_eq!(control.allowance(10), 14);
        assert!(!control.is_cancelled());
        other.cancel();
        assert!(control.is_cancelled());
    }

    #[test]
    fn fixed_budget_without_control_still_hard_stops_deterministically() {
        let ws = temp_workspace();
        let fake = FakeExecutor::new(vec![
            Ok(tool_step("a")),
            Ok(tool_step("b")),
            Ok(text_response("later")),
        ]);
        let runner = AgentRunner::new(&fake, &ws).with_max_iterations(2);
        let err = runner
            .run("openai", "m", "cred", "q")
            .expect_err("must exhaust");
        assert!(matches!(err, AgentError::BudgetExhausted(2)));
        // Exactly the fixed allowance ran; no silent continuation.
        assert_eq!(fake.requests.borrow().len(), 2);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn exhausted_budget_extend_continues_then_completes() {
        let ws = temp_workspace();
        let control = RunControl::new();
        let (tx, rx) = channel();
        let fake = FakeExecutor::new(vec![
            Ok(tool_step("a")),
            Ok(tool_step("b")),
            Ok(text_response("done")),
        ]);
        let runner = AgentRunner::new(&fake, &ws)
            .with_max_iterations(2)
            .with_control(control.clone())
            .with_event_sender(tx);

        let driver = thread::spawn(move || {
            let first = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            control.extend_steps(1);
            let done = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            (first, done)
        });

        let answer = runner.run("openai", "m", "cred", "go").expect("completes");
        let (first, done) = driver.join().expect("driver joins");
        assert_eq!(
            first,
            AgentRunEvent::BudgetExhausted { max_steps: 2 },
            "first governance event must be the exhaustion"
        );
        assert_eq!(done, AgentRunEvent::Completed { steps: 3 });
        assert_eq!(answer, "done");
        assert_eq!(fake.requests.borrow().len(), 3);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn exhausted_budget_cancel_aborts_with_cancelled() {
        let ws = temp_workspace();
        let control = RunControl::new();
        let (tx, rx) = channel();
        let fake = FakeExecutor::new(vec![Ok(tool_step("a"))]);
        let runner = AgentRunner::new(&fake, &ws)
            .with_max_iterations(1)
            .with_control(control.clone())
            .with_event_sender(tx);

        let driver = thread::spawn(move || {
            let first = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            control.cancel();
            let second = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            (first, second)
        });

        let err = runner
            .run("openai", "m", "cred", "q")
            .expect_err("must cancel");
        let (first, second) = driver.join().expect("driver joins");
        assert_eq!(first, AgentRunEvent::BudgetExhausted { max_steps: 1 });
        assert_eq!(second, AgentRunEvent::Cancelled);
        assert!(matches!(err, AgentError::Cancelled));
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn resume_does_not_end_an_exhausted_budget_wait() {
        let ws = temp_workspace();
        let control = RunControl::new();
        let fake = FakeExecutor::new(vec![Ok(tool_step("a")), Ok(text_response("step"))]);
        let (tx, rx) = channel();
        let runner = AgentRunner::new(&fake, &ws)
            .with_max_iterations(1)
            .with_control(control.clone())
            .with_event_sender(tx);

        let driver = thread::spawn(move || {
            let first = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            // resume() alone must NOT grant any steps while parked over budget.
            control.resume();
            // Still parked: no further event (=> no Completed) unless extended.
            let stale = rx.recv_timeout(Duration::from_millis(300));
            assert!(
                stale.is_err(),
                "resume() must not unpark an exhausted-budget wait: got {stale:?}"
            );
            control.extend_steps(1);
            let done = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            (first, done)
        });

        let answer = runner
            .run("openai", "m", "cred", "q")
            .expect("completes after extension");
        let (first, done) = driver.join().expect("driver joins");
        assert_eq!(first, AgentRunEvent::BudgetExhausted { max_steps: 1 });
        assert_eq!(done, AgentRunEvent::Completed { steps: 2 });
        assert_eq!(answer, "step");
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn pause_then_resume_mid_run_emits_events_and_continues() {
        let ws = temp_workspace();
        let control = RunControl::new();
        // Pause before the run starts: it will park at the very first step
        // boundary.
        control.pause();
        let (tx, rx) = channel();
        let fake = FakeExecutor::new(vec![
            Ok(tool_step("a")),
            Ok(tool_step("b")),
            Ok(text_response("ok")),
        ]);
        let runner = AgentRunner::new(&fake, &ws)
            .with_max_iterations(3)
            .with_control(control.clone())
            .with_event_sender(tx);

        let driver = thread::spawn(move || {
            let paused = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            control.resume();
            let resumed = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            let completed = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            (paused, resumed, completed)
        });

        let answer = runner.run("openai", "m", "cred", "q").expect("completes");
        let (paused, resumed, completed) = driver.join().expect("driver joins");
        assert_eq!(paused, AgentRunEvent::Paused);
        assert_eq!(resumed, AgentRunEvent::Resumed);
        assert_eq!(completed, AgentRunEvent::Completed { steps: 3 });
        assert_eq!(answer, "ok");
        assert_eq!(fake.requests.borrow().len(), 3);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn cancelling_while_paused_wakes_the_loop_without_deadlock() {
        let ws = temp_workspace();
        let control = RunControl::new();
        control.pause();
        let (tx, rx) = channel();
        let fake = FakeExecutor::new(vec![Ok(text_response("never"))]);
        let runner = AgentRunner::new(&fake, &ws)
            .with_control(control.clone())
            .with_event_sender(tx);

        let driver = thread::spawn(move || {
            let paused = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            control.cancel();
            let cancelled = rx.recv_timeout(Duration::from_secs(5)).expect("event");
            (paused, cancelled)
        });

        let err = runner
            .run("openai", "m", "cred", "q")
            .expect_err("must cancel");
        let (paused, cancelled) = driver.join().expect("driver joins");
        assert_eq!(paused, AgentRunEvent::Paused);
        assert_eq!(cancelled, AgentRunEvent::Cancelled);
        assert!(matches!(err, AgentError::Cancelled));
        // Zero model turns: nothing ran after the parked pause.
        assert!(fake.requests.borrow().is_empty());
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn cancellation_between_provider_calls_stops_further_work() {
        let ws = temp_workspace();
        let control = RunControl::new();
        let (tx, rx) = channel();
        let (gated, entered, release) = GatedExecutor::new(
            vec![
                // Turn 1: dispatch one real workspace write.
                Ok(AiResponse {
                    content: String::new(),
                    model: "m".to_string(),
                    tool_calls: vec![call_tool(
                        "w1",
                        "write_file",
                        serde_json::json!({ "path": "a.txt", "content": "1" }),
                    )],
                    usage: None,
                }),
                // Turn 2 (block_at = 1): parks until the test cancels, then
                // yields a fresh tool call that must never run.
                Ok(AiResponse {
                    content: String::new(),
                    model: "m".to_string(),
                    tool_calls: vec![call_tool(
                        "w2",
                        "write_file",
                        serde_json::json!({ "path": "b.txt", "content": "2" }),
                    )],
                    usage: None,
                }),
                Ok(text_response("never")),
            ],
            1,
        );
        let gate = crate::application::agent::approval::ApprovalGate::new(
            crate::application::agent::approval::AutonomyMode::FullAutonomous,
        );
        let driver_gate = gate.clone();
        let runner = AgentRunner::new(&gated, &ws)
            .with_approval_gate(gate)
            .with_max_iterations(3)
            .with_control(control.clone())
            .with_event_sender(tx);

        let driver = thread::spawn(move || {
            let requested = rx
                .recv_timeout(Duration::from_secs(5))
                .expect("write consent");
            assert!(matches!(requested, AgentRunEvent::ApprovalRequested { .. }));
            assert!(driver_gate.respond_for_test(
                "w1",
                crate::application::agent::approval::ApprovalDecision::Approved
            ));
            assert!(matches!(
                rx.recv_timeout(Duration::from_secs(5)).expect("resolved"),
                AgentRunEvent::ApprovalResolved { approved: true, .. }
            ));
            // Wait until the second provider call is actually mid-flight.
            wait_flag(&entered);
            control.cancel();
            // Release the blocked second call so the runner can observe cancel.
            release.store(true, Ordering::SeqCst);
            // The runner aborts with the Cancelled event.
            rx.recv_timeout(Duration::from_secs(5)).expect("event")
        });

        let err = runner
            .run("openai", "m", "cred", "q")
            .expect_err("must cancel");
        // Cancellation surfaces after the in-flight call returns; the pending
        // tool call of turn 2 must never be dispatched.
        let cancelled = driver.join().expect("driver joins");
        assert_eq!(cancelled, AgentRunEvent::Cancelled);
        assert!(matches!(err, AgentError::Cancelled));
        assert_eq!(gated.requests.borrow().len(), 2, "only two LLM turns ran");
        assert!(
            fs::read_to_string(ws.join("a.txt")).is_ok(),
            "turn-1 tool ran"
        );
        assert!(
            fs::read_to_string(ws.join("b.txt")).is_err(),
            "turn-2 tool must not run after cancellation"
        );
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn runner_requests_carry_default_request_timeout_and_override_flows_through() {
        let ws = temp_workspace();
        let default_fake = FakeExecutor::new(vec![Ok(text_response("ok"))]);
        let default_runner = AgentRunner::new(&default_fake, &ws);
        default_runner
            .run("openai", "m", "cred", "q")
            .expect("finish");
        let captured = &default_fake.requests.borrow()[0];
        assert_eq!(
            captured.request_timeout,
            Some(DEFAULT_REQUEST_TIMEOUT),
            "runner applies its configurable default timeout to every request"
        );
        let _ = fs::remove_dir_all(&ws);

        // A custom timeout overrides it.
        let custom_fake = FakeExecutor::new(vec![Ok(text_response("ok"))]);
        let custom = Duration::from_secs(7);
        let custom_runner = AgentRunner::new(&custom_fake, &ws).with_request_timeout(custom);
        custom_runner
            .run("openai", "m", "cred", "q")
            .expect("finish");
        assert_eq!(
            custom_fake.requests.borrow()[0].request_timeout,
            Some(custom)
        );
        let _ = fs::remove_dir_all(&ws);
    }

    // -----------------------------------------------------------------------
    // Spend guard (Task 4.3)
    // -----------------------------------------------------------------------

    #[test]
    fn spend_guard_trips_exactly_on_exceed() {
        let ws = temp_workspace();
        // Each turn costs 1_000_000 micro (200_000 input tokens * 5_000_000 / 1M)
        let cheap = |id| usage_tool_response(id, 200_000, 0);
        let fake = FakeExecutor::new(vec![
            Ok(cheap("a")),
            Ok(cheap("b")),
            Ok(usage_response("final", 200_000, 0)),
        ]);
        let limit = 2_500_000u64; // 2.5M, so 2*1M=2M under, 3*1M=3M over
        let (tx, rx) = channel();
        let runner = AgentRunner::new(&fake, &ws)
            .with_spend_limit(limit)
            .with_event_sender(tx);
        let err = runner
            .run("openai", "m", "cred", "q")
            .expect_err("must trip");
        match err {
            AgentError::SpendLimitExceeded {
                spent_micro,
                limit_micro,
            } => {
                assert_eq!(spent_micro, 3_000_000);
                assert_eq!(limit_micro, limit);
            }
            other => panic!("expected SpendLimitExceeded, got {other:?}"),
        }
        // Event payload correct
        let ev = rx.recv_timeout(Duration::from_secs(2)).expect("event");
        assert_eq!(
            ev,
            AgentRunEvent::SpendLimitExceeded {
                spent_micro: 3_000_000,
                limit_micro: limit
            }
        );
        // Two tool calls ran (first two turns), third was final but tripped before return
        assert_eq!(fake.requests.borrow().len(), 3);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_no_limit_behaves_identical() {
        let ws = temp_workspace();
        // Same script as above, but no limit вЂ” must complete normally
        let fake = FakeExecutor::new(vec![
            Ok(AiResponse {
                content: String::new(),
                model: "m".to_string(),
                tool_calls: vec![call_tool("a", "list_directory", serde_json::json!({}))],
                usage: Some(TokenUsage {
                    input_tokens: 200_000,
                    output_tokens: 0,
                    cached_tokens: 0,
                }),
            }),
            Ok(text_response("done")),
        ]);
        let runner = AgentRunner::new(&fake, &ws);
        let ans = runner.run("openai", "m", "cred", "q").expect("completes");
        assert_eq!(ans, "done");
        assert_eq!(fake.requests.borrow().len(), 2);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_usage_none_bills_conservative_estimate_and_trips() {
        let ws = temp_workspace();
        // NEX-AGENT-002: a provider omitting `usage` must not accumulate $0.
        // The guard falls back to the message-size estimate, so even this
        // unrecorded run (NEX-AGENT-015: no recorder attached) trips a tiny
        // limit on the very first turn.
        let fake = FakeExecutor::new(vec![Ok(AiResponse {
            content: "done".to_string(),
            model: "m".to_string(),
            tool_calls: Vec::new(),
            usage: None,
        })]);
        let runner = AgentRunner::new(&fake, &ws).with_spend_limit(1);
        let err = runner
            .run("openai", "m", "cred", "q")
            .expect_err("estimate must trip a tiny limit");
        match err {
            AgentError::SpendLimitExceeded {
                spent_micro,
                limit_micro,
            } => {
                assert!(spent_micro > 0, "estimate must bill nonzero");
                assert_eq!(limit_micro, 1);
            }
            other => panic!("expected SpendLimitExceeded, got {other:?}"),
        }
        // The trip fires before any further turn runs.
        assert_eq!(fake.requests.borrow().len(), 1);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_estimate_accumulates_across_none_usage_turns() {
        use crate::application::agent::governance::RunBudget;

        // Direct guard-level decoupling check (NEX-AGENT-015): accumulation
        // no longer depends on a record being present.
        let budget = RunBudget::new(10, None);
        let mut spent = 0u64;
        let estimate = TokenUsage {
            input_tokens: 1_000,
            output_tokens: 500,
            cached_tokens: 0,
        };
        super::check_spend_guard(&budget, "m", Some(estimate), &mut spent, None, None)
            .expect("no limit, no trip");
        assert!(spent > 0, "estimated usage must accumulate, got {spent}");
        // Absent usage with no estimate to bill stays a no-op.
        super::check_spend_guard(&budget, "m", None, &mut spent, None, None)
            .expect("none stays a no-op");
    }

    #[test]
    fn estimate_usage_covers_history_and_content() {
        use crate::application::execution::{AiMessage, AiRole};

        let messages = vec![AiMessage {
            role: AiRole::User,
            content: "hello, please summarize this workspace".to_string(),
            attachments: Vec::new(),
            tool_calls: Vec::new(),
            tool_result: None,
        }];
        let estimate = super::estimate_usage(&messages, "a reasonably long model answer");
        assert!(estimate.input_tokens > 0, "history must bill input");
        assert!(estimate.output_tokens > 0, "content must bill output");
        // Empty history and empty content still bill the 1-token floor each.
        let floored = super::estimate_usage(&[], "");
        assert_eq!(floored.input_tokens, 1);
        assert_eq!(floored.output_tokens, 1);
    }

    #[test]
    fn spend_guard_event_and_error_payload_correct() {
        let ws = temp_workspace();
        let fake = FakeExecutor::new(vec![Ok(usage_response("hi", 400_000, 0))]);
        // 400k *5M/1M =2_000_000
        let limit = 1_000_000u64;
        let (tx, rx) = channel();
        let runner = AgentRunner::new(&fake, &ws)
            .with_spend_limit(limit)
            .with_event_sender(tx);
        let err = runner.run("openai", "m", "cred", "q").expect_err("trips");
        match &err {
            AgentError::SpendLimitExceeded {
                spent_micro,
                limit_micro,
            } => {
                assert_eq!(*spent_micro, 2_000_000);
                assert_eq!(*limit_micro, limit);
                // Display contains integers, no secrets
                let s = format!("{err}");
                assert!(s.contains("2000000"));
                assert!(s.contains("1000000"));
            }
            _ => panic!("wrong error"),
        }
        let ev = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        match ev {
            AgentRunEvent::SpendLimitExceeded {
                spent_micro,
                limit_micro,
            } => {
                assert_eq!(spent_micro, 2_000_000);
                assert_eq!(limit_micro, limit);
            }
            _ => panic!("wrong event"),
        }
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_recorder_persists_status_and_spend() {
        let db = in_memory_database();
        let ws = temp_workspace();
        let fake = FakeExecutor::new(vec![Ok(usage_response("hi", 400_000, 0))]);
        let runner = AgentRunner::new(&fake, &ws)
            .with_spend_limit(1_000_000)
            .with_run_recorder(RunRecorder::new(&db));
        let err = runner.run("openai", "m", "cred", "q").expect_err("trips");
        assert!(matches!(err, AgentError::SpendLimitExceeded { .. }));
        let runs = AgentRunRepository::new(&db);
        let run = runs.list_runs_by_started_at_desc().expect("list")[0].clone();
        assert_eq!(run.status, "spend_limit_exceeded");
        assert_eq!(run.spent_micro_usd, Some(2_000_000));
        assert_eq!(run.limit_micro_usd, Some(1_000_000));
        assert_eq!(run.error, None);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_non_recorded_still_emits_event() {
        let ws = temp_workspace();
        let fake = FakeExecutor::new(vec![Ok(usage_response("hi", 400_000, 0))]);
        let (tx, rx) = channel();
        let runner = AgentRunner::new(&fake, &ws)
            .with_spend_limit(1_000_000)
            .with_event_sender(tx);
        let err = runner.run("openai", "m", "cred", "q").expect_err("trips");
        assert!(matches!(err, AgentError::SpendLimitExceeded { .. }));
        let ev = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(ev, AgentRunEvent::SpendLimitExceeded { .. }));
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_step_governor_untouched() {
        let ws = temp_workspace();
        // BudgetExhausted should still happen when max_iterations hit, even with a spend limit that is not tripped
        let fake = FakeExecutor::new(vec![
            Ok(usage_tool_response("a", 10, 0)), // cost tiny 50 micro
            Ok(usage_tool_response("b", 10, 0)),
            Ok(text_response("later")),
        ]);
        let runner = AgentRunner::new(&fake, &ws)
            .with_max_iterations(2)
            .with_spend_limit(10_000_000); // high, not tripped
        let err = runner.run("openai", "m", "cred", "q").expect_err("budget");
        assert!(matches!(err, AgentError::BudgetExhausted(2)));
        assert_eq!(fake.requests.borrow().len(), 2);
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn spend_guard_exactly_at_limit_does_not_trip() {
        let ws = temp_workspace();
        // Cost 1M per turn, limit 2M, two turns exactly at limit -> should complete
        let fake = FakeExecutor::new(vec![
            Ok(usage_tool_response("a", 200_000, 0)),
            Ok(usage_response("done", 200_000, 0)),
        ]);
        let runner = AgentRunner::new(&fake, &ws).with_spend_limit(2_000_000);
        let ans = runner
            .run("openai", "m", "cred", "q")
            .expect("at limit completes");
        assert_eq!(ans, "done");
        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn compat_usage_fallback_counts_prepared_wire_overhead_once() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::{
            atomic::{AtomicBool, Ordering as AtomicOrdering},
            Arc, Mutex,
        };

        use crate::application::agent::prompts;
        use crate::application::agent::tools::ToolRegistry;
        use crate::application::capabilities::{
            prepare_run_execution_policy, set_manual_override, EffortSelection,
            ModelCapabilityOverride,
        };
        use crate::application::compat::CompatEndpointService;
        use crate::application::execution::{
            AiAttachment, AiAttachmentPayload, ExecutionSources, RequestExecutionService,
        };
        use crate::infrastructure::providers::openai::CompatConfig;
        use crate::infrastructure::providers::registry::provider_executors;
        use nexora_core::provider::{
            CredentialError, CredentialSource, ToolDefinition, OPENAI_COMPAT_NAME,
        };

        struct StubCompatCreds;
        impl CredentialSource for StubCompatCreds {
            fn exists(&self, _provider: &str) -> Result<bool, CredentialError> {
                Ok(true)
            }
            fn read(&self, _provider: &str) -> Result<Option<String>, CredentialError> {
                Ok(Some("compat-billing-key".to_string()))
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        listener.set_nonblocking(true).expect("nonblocking");
        let addr = listener.local_addr().expect("addr");
        let scripted_usage: Arc<Mutex<Option<(u64, u64)>>> = Arc::new(Mutex::new(None));
        let scripted_usage_srv = Arc::clone(&scripted_usage);
        let captured: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_srv = Arc::clone(&captured);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop);

        let server = thread::spawn(move || {
            while !stop_srv.load(AtomicOrdering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = Vec::new();
                        let mut hdr_end = None;
                        let mut tmp = [0_u8; 4096];
                        while hdr_end.is_none() {
                            match stream.read(&mut tmp) {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    buf.extend_from_slice(&tmp[..n]);
                                    hdr_end = buf
                                        .windows(4)
                                        .position(|w| w == b"\r\n\r\n")
                                        .map(|p| p + 4);
                                }
                            }
                        }
                        let Some(body_start) = hdr_end else {
                            continue;
                        };
                        let headers = String::from_utf8_lossy(&buf[..body_start]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.trim()
                                    .eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        while buf.len() < body_start + content_len {
                            match stream.read(&mut tmp) {
                                Ok(0) | Err(_) => break,
                                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                            }
                        }
                        let body_slice = &buf[body_start..buf.len().min(body_start + content_len)];
                        let json: serde_json::Value =
                            serde_json::from_slice(body_slice).unwrap_or(serde_json::Value::Null);
                        captured_srv.lock().expect("lock").push(json);

                        let usage_opt = *scripted_usage_srv.lock().expect("lock");
                        let sse = if let Some((inp, out)) = usage_opt {
                            format!(
                                "data: {{\"id\":\"1\",\"model\":\"m\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"ok\"}}}}],\"usage\":{{\"prompt_tokens\":{inp},\"completion_tokens\":{out}}}}}\n\ndata: [DONE]\n\n"
                            )
                        } else {
                            "data: {\"id\":\"1\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n".to_string()
                        };
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            sse.len(),
                            sse
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let ws = temp_workspace();
        let endpoint_url = format!("http://{addr}/v1/chat/completions");
        let built_in_defs = ToolRegistry::definitions();
        let eligible_schema_tokens: u64 = built_in_defs
            .iter()
            .filter(|t: &&ToolDefinition| t.is_wire_eligible())
            .fold(0_u64, |acc, tool| {
                acc.saturating_add(compaction::estimate_tokens(&tool.name))
                    .saturating_add(compaction::estimate_tokens(&tool.description))
                    .saturating_add(compaction::estimate_tokens(&tool.parameters.to_string()))
            });

        let text_att = AiAttachment {
            file_name: "context.txt".to_string(),
            mime_type: Some("text/plain".to_string()),
            file_size_bytes: Some(64),
            payload: AiAttachmentPayload::Text("inline attachment payload".to_string()),
        };
        let bin_att = AiAttachment {
            file_name: "diagram.png".to_string(),
            mime_type: Some("image/png".to_string()),
            file_size_bytes: Some(16),
            payload: AiAttachmentPayload::Base64("aGVsbG8=".to_string()),
        };
        let live_ctx = "selected focus region".to_string();
        let user_prompt = "explain this module";

        let budget_calc = RunBudget::new(10, None);
        let mut idx = 0_usize;

        for report_usage in [None, Some((900_u64, 25_u64))] {
            for tools_enabled in [true, false] {
                for with_binary in [false, true] {
                    idx += 1;
                    let model_id = format!("pr03-r5-billing-m-{idx}");
                    let db = in_memory_database();

                    // Align both endpoint toggle and per-model manual override so #8
                    // cannot mask #4 in either direction.
                    CompatEndpointService::new(&db)
                        .write_config(&CompatConfig {
                            base_url: endpoint_url.clone(),
                            model: model_id.clone(),
                            organization: None,
                            headers: Vec::new(),
                            supports_tools: tools_enabled,
                        })
                        .expect("save compat");
                    set_manual_override(
                        &db,
                        OPENAI_COMPAT_NAME,
                        &model_id,
                        Some(ModelCapabilityOverride {
                            supports_tools: Some(tools_enabled),
                            supports_attachments: Some(true),
                            ..ModelCapabilityOverride::default()
                        }),
                    )
                    .expect("save override");

                    let executor = RequestExecutionService::with_sources(
                        &db,
                        ExecutionSources::with_test_sources(
                            provider_executors(),
                            Arc::new(StubCompatCreds),
                        ),
                    )
                    .resolve_executor_for(OPENAI_COMPAT_NAME)
                    .expect("resolve compat executor");
                    let policy = prepare_run_execution_policy(
                        Some(&db),
                        Some(&ws),
                        OPENAI_COMPAT_NAME,
                        &model_id,
                        EffortSelection::Explicit(None),
                        None,
                    );

                    let mut turn_attachments = vec![text_att.clone()];
                    if with_binary {
                        turn_attachments.push(bin_att.clone());
                    }

                    // Compute exact expected fallback message estimate once (including
                    // live prompt context and inline text attachment via composed_content,
                    // never double-charged).
                    let mut opening_request = user_prompt.to_string();
                    crate::application::prompt_context::add_to_user_message(
                        &mut opening_request,
                        &live_ctx,
                    );
                    let mut expected_msgs = prompts::build_initial_messages_with_instructions(
                        &[],
                        None,
                        None,
                        &opening_request,
                    );
                    expected_msgs
                        .last_mut()
                        .expect("user message")
                        .attachments
                        .clone_from(&turn_attachments);
                    let msg_only_input = assembly::messages_size_tokens(&expected_msgs);
                    let expected_fallback_input = msg_only_input
                        + if with_binary {
                            BINARY_ATTACHMENT_OVERHEAD_TOKENS
                        } else {
                            0
                        }
                        + if tools_enabled {
                            eligible_schema_tokens
                        } else {
                            0
                        };

                    *scripted_usage.lock().expect("lock") = report_usage;
                    captured.lock().expect("lock").clear();

                    let ans = AgentRunner::new(executor.as_ref(), &ws)
                        .with_prepared_run_policy(&policy, &model_id)
                        .with_prompt_context(Some(live_ctx.clone()))
                        .with_attachments(turn_attachments.clone())
                        .with_run_recorder(RunRecorder::new(&db))
                        .run(
                            OPENAI_COMPAT_NAME,
                            &model_id,
                            "compat-billing-key",
                            user_prompt,
                        )
                        .expect("compat run completes");
                    assert_eq!(ans, "ok");

                    // Verify actual captured wire request matches the policy.
                    {
                        let reqs = captured.lock().expect("lock");
                        assert_eq!(reqs.len(), 1);
                        let has_wire_tools = reqs[0].get("tools").is_some();
                        assert_eq!(has_wire_tools, tools_enabled);
                    }

                    let runs_repo = AgentRunRepository::new(&db);
                    let persisted_run =
                        runs_repo.list_runs_by_started_at_desc().expect("runs")[0].clone();
                    let steps = runs_repo.list_steps(persisted_run.id).expect("steps");
                    assert_eq!(steps.len(), 1);

                    if let Some((rep_in, rep_out)) = report_usage {
                        // Reported provider usage is already whole-request evidence:
                        // never add tool-schema or binary overhead on top of it!
                        let expected_cost = budget_calc.cost_for(
                            &model_id,
                            TokenUsage {
                                input_tokens: rep_in,
                                output_tokens: rep_out,
                                cached_tokens: 0,
                            },
                        );
                        assert_eq!(
                            persisted_run.spent_micro_usd,
                            Some(expected_cost),
                            "reported usage must bill exact provider totals without extra overhead"
                        );
                        assert_eq!(steps[0].input_tokens, Some(rep_in));
                        assert_eq!(steps[0].output_tokens, Some(rep_out));
                    } else {
                        // Usage absent: bills whole-request fallback ledger once while
                        // keeping persisted provider usage columns honestly NULL.
                        let expected_cost = budget_calc.cost_for(
                            &model_id,
                            TokenUsage {
                                input_tokens: expected_fallback_input,
                                output_tokens: compaction::estimate_tokens("ok").max(1),
                                cached_tokens: 0,
                            },
                        );
                        assert_eq!(
                            persisted_run.spent_micro_usd,
                            Some(expected_cost),
                            "fallback usage must count messages + wire schemas + binary overhead once (tools={tools_enabled}, binary={with_binary})"
                        );
                        assert_eq!(
                            steps[0].input_tokens, None,
                            "estimated billing must never be written into persisted provider input_tokens"
                        );
                        assert_eq!(
                            steps[0].output_tokens, None,
                            "estimated billing must never be written into persisted provider output_tokens"
                        );

                        // When wire overhead (tools or binary) is present, a spend limit
                        // above message-only cost and below whole-request cost MUST trip!
                        if tools_enabled || with_binary {
                            let msg_only_cost = budget_calc.cost_for(
                                &model_id,
                                TokenUsage {
                                    input_tokens: msg_only_input,
                                    output_tokens: compaction::estimate_tokens("ok").max(1),
                                    cached_tokens: 0,
                                },
                            );
                            assert!(expected_cost > msg_only_cost);
                            let mid_limit = msg_only_cost + (expected_cost - msg_only_cost) / 2;
                            let trip_err = AgentRunner::new(executor.as_ref(), &ws)
                                .with_prepared_run_policy(&policy, &model_id)
                                .with_prompt_context(Some(live_ctx.clone()))
                                .with_attachments(turn_attachments)
                                .with_spend_limit(mid_limit)
                                .run(
                                    OPENAI_COMPAT_NAME,
                                    &model_id,
                                    "compat-billing-key",
                                    user_prompt,
                                )
                                .expect_err(
                                    "whole-request fallback overhead must trip mid spend limit",
                                );
                            assert!(matches!(
                                trip_err,
                                AgentError::SpendLimitExceeded { spent_micro, .. }
                                if spent_micro == expected_cost
                            ));
                        }
                    }
                }
            }
        }

        stop.store(true, AtomicOrdering::SeqCst);
        let _ = server.join();
        let _ = fs::remove_dir_all(&ws);
    }
}
