//! Conversation context stats: read-only per-conversation token/cost
//! breakdown (stats + diff render only; no agent behavior change).
//!
//! Per-turn token usage is persisted on `agent_steps` (`input_tokens` /
//! `output_tokens`, v14, NEX-AGENT-005) from the provider-reported
//! `response.usage`; turns whose provider omitted usage read back NULL and
//! are excluded from the sums with `has_token_data` set only when at least
//! one turn reported. Cost is computed through the existing
//! `agent::pricing` policy so the math stays in one place.
//!
//! Context windows resolve through [`context_limit_for`], whose per-model
//! arm is derived from the provider `SUPPORTED_MODELS` lists (NEX-AGENT-010)
//! rather than a restated ID table, so the two cannot drift.

use serde::Serialize;

use crate::application::agent::{compaction, pricing, prompts};
use crate::application::capabilities::{self, CapabilityProvenance};
use crate::application::conversations::{ConversationError, Result};
use crate::application::{project_dir, settings};
use crate::infrastructure::database::Database;
use crate::infrastructure::providers::metadata::ContextWindowSemantics;
use crate::infrastructure::providers::{anthropic, gemini, openai};
use crate::infrastructure::repository::agent_runs::AgentRunRepository;
use crate::infrastructure::repository::attachments::AttachmentRepository;
use crate::infrastructure::repository::conversations::ConversationRepository;
use crate::infrastructure::repository::messages::MessageRepository;
use crate::infrastructure::repository::providers::ProviderRepository;

/// Context window for OpenAI-hosted models (conservative documented default).
pub(crate) const OPENAI_CONTEXT_LIMIT: u64 = 128_000;
/// Context window for Anthropic-hosted models (conservative documented default).
pub(crate) const ANTHROPIC_CONTEXT_LIMIT: u64 = 200_000;
/// Context window for Gemini-hosted models (conservative documented default).
pub(crate) const GEMINI_CONTEXT_LIMIT: u64 = 1_048_576;
/// Conservative baseline for unverified gemini-lite windows until
/// live-verified; architecture effective = min(requested, capability).
///
/// Live-verified 2026-10-03 via the zero-token `GET
/// /v1beta/models/{modelId}` metadata endpoint (header auth, key from the
/// OS keyring through `CredentialStore`, never logged): all four lite IDs
/// below report `inputTokenLimit = 1048576`, so the clamp is raised to the
/// verified 1M window. Kept as a separate arm (rather than folding into
/// [`GEMINI_CONTEXT_LIMIT`]) so a future re-verification that splits the
/// data touches one place.
pub(crate) const GEMINI_LITE_CONTEXT_LIMIT: u64 = 1_048_576;
/// Fallback when the provider/model is unknown or has no committed window.
pub(crate) const DEFAULT_CONTEXT_LIMIT: u64 = 128_000;

/// Resolve the documented context limit for `provider`/`model`.
///
/// Provider names are the internal `providers.name` values (`openai`,
/// `anthropic`, `gemini`, ...); compat providers ride the OpenAI-compatible
/// path and fall back to the default. Known model IDs resolve first via
/// [`model_context_limit`] (currently pinned to their provider's
/// conservative window — see below); anything unlisted falls through to the
/// provider fallback, then the `gemini`-substring rule, then the default.
///
/// Code is the source of truth for windows: `docs/Nexora-AI-Model-Catalog-*`
/// is research-only and claims larger per-model windows (e.g. ~1.05M) that
/// diverge from these conservative defaults, so no per-model bump is applied
/// without live verification. A smaller (earlier-compacting) window is the
/// safe direction for the proactive trigger.
#[must_use]
pub(crate) fn context_limit_for(provider: Option<&str>, model: Option<&str>) -> u64 {
    if let Some(limit) = model.and_then(model_context_limit) {
        return limit;
    }
    match provider {
        Some("anthropic") => ANTHROPIC_CONTEXT_LIMIT,
        Some("gemini") => GEMINI_CONTEXT_LIMIT,
        Some("openai") => OPENAI_CONTEXT_LIMIT,
        _ => {
            if model.is_some_and(|m| m.contains("gemini")) {
                GEMINI_CONTEXT_LIMIT
            } else {
                DEFAULT_CONTEXT_LIMIT
            }
        }
    }
}

/// Per-model window derived from the provider `SUPPORTED_MODELS` lists
/// (`infrastructure::providers::{openai,anthropic,gemini}`), so the window
/// table cannot drift from the supported-model surface (NEX-AGENT-010).
///
/// Each listed ID maps to its provider's conservative window constant above —
/// pinning the value per provider (so a future verified bump touches one
/// arm) without inventing numbers from the research-only catalog. The
/// OpenAI-compatible shortlists (`xkiro`, `openrouter`, `nvidia`,
/// `opencode_zen`) ride the shared OpenAI-compatible executor, so they
/// resolve to the conservative `OpenAI` window; the user-configured
/// `openai_compat` endpoint carries no shortlist and falls through to the
/// provider fallback below. Returns `None` for unlisted IDs (honest
/// unknown — never a guessed window) so [`context_limit_for`] falls through
/// to the provider fallback.
#[must_use]
fn model_context_limit(model: &str) -> Option<u64> {
    if openai::SUPPORTED_MODELS.contains(&model) {
        Some(OPENAI_CONTEXT_LIMIT)
    } else if let Some(limit) =
        crate::infrastructure::providers::catalog::openai::preset_model_context_limit(model)
    {
        Some(limit)
    } else if anthropic::SUPPORTED_MODELS.contains(&model) {
        Some(ANTHROPIC_CONTEXT_LIMIT)
    } else if gemini::SUPPORTED_MODELS.contains(&model) {
        // Live-verified 2026-10-03 (metadata endpoint, zero-token):
        // every lite ID reports `inputTokenLimit = 1048576`, so the lite
        // subset resolves to the verified [`GEMINI_LITE_CONTEXT_LIMIT`].
        if gemini::GEMINI_LITE_MODELS.contains(&model) {
            Some(GEMINI_LITE_CONTEXT_LIMIT)
        } else {
            Some(GEMINI_CONTEXT_LIMIT)
        }
    } else {
        None
    }
}

/// Per-category token breakdown surfaced to `ContextRing` (`M16` / P24, P30).
#[allow(clippy::struct_field_names)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct ContextCategoryBreakdown {
    /// Tokens attributed to system prompt, workspace instructions, and active skills.
    pub system_skills_tokens: u64,
    /// Tokens attributed to active conversation messages and compaction summary.
    pub messages_tokens: u64,
    /// Tokens attributed to attached files and `@` context references.
    pub attachments_tokens: u64,
    /// Tokens attributed to tool call arguments and tool outputs.
    pub tool_output_tokens: u64,
    /// Sum of all accounted categories.
    pub total_accounted_tokens: u64,
}

/// Summary metadata of the most recent durable compaction checkpoint (`M16`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct CompactionSummaryMeta {
    pub id: i64,
    pub reason: String,
    pub goal: String,
    pub active_plan: String,
    pub key_decisions: String,
    pub touched_files: Vec<String>,
    pub before_tokens: u64,
    pub after_tokens: u64,
    pub summarized_messages: u64,
    pub retained_messages: u64,
    pub created_at: i64,
}

/// Read-only per-conversation context stats (`snake_case` over IPC).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct ConversationContextStats {
    /// Owning conversation id.
    pub conversation_id: i64,
    /// Conversation title (`sessions` label in the UI).
    pub title: String,
    /// Internal provider name of the newest attributed assistant message.
    pub provider: Option<String>,
    /// Display label of that provider row.
    pub provider_display: Option<String>,
    /// Model of the newest attributed assistant message.
    pub model: Option<String>,
    /// Documented context window for the resolved provider/model (legacy non-null fallback).
    pub context_limit: u64,
    /// Authoritative context window from `(connection_id, model_id)` capabilities;
    /// `None` when unknown (never fabricated).
    pub context_window: Option<u64>,
    /// Per-field provenance of `context_window` (`manual_override | api_metadata | built_in_catalog | unknown`).
    pub context_window_provenance: CapabilityProvenance,
    /// Documented accounting semantics of `context_window` (`combined` vs `separate_input`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window_semantics: Option<ContextWindowSemantics>,
    /// Safe effective input token capacity computed from documented window semantics
    /// (`None` when `context_window` is unknown; separate input limits do not lose output twice).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe_input_capacity: Option<u64>,
    /// Output tokens reserved out of a combined context window (`0` for separate input or unknown).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reserved_output_tokens: Option<u64>,
    /// Per-category token breakdown (`System/Skills`, `Messages`, `Attachments/@Context`, `Tool Output`).
    pub category_breakdown: ContextCategoryBreakdown,
    /// Number of recorded compactions in this conversation.
    pub compaction_count: u64,
    /// Timestamp of the latest compaction checkpoint (Unix seconds).
    pub last_compacted_at: Option<i64>,
    /// Latest compaction checkpoint summary metadata, if compacted.
    pub last_compaction: Option<CompactionSummaryMeta>,
    /// Total persisted usage tokens (`input + output`) across the
    /// conversation's runs (`0` when no turn reported usage).
    pub total_tokens: u64,
    /// Persisted input tokens across the conversation's runs.
    pub input_tokens: u64,
    /// Persisted output tokens across the conversation's runs.
    pub output_tokens: u64,
    /// Reasoning tokens (always `0`; no persisted source).
    pub reasoning_tokens: u64,
    /// Cache-read tokens (always `0`; no persisted source).
    pub cache_read_tokens: u64,
    /// Cache-write tokens (always `0`; no persisted source).
    pub cache_write_tokens: u64,
    /// Whether any persisted step carries provider-reported usage
    /// (`false` — "n/a" in the UI — when no turn reported any).
    pub has_token_data: bool,
    /// Billed cost in micro-USD via `pricing` for the summed usage.
    pub total_cost_micro_usd: u64,
    /// `total_tokens / context_limit * 100.0` (`0.0` while usage is absent).
    pub usage_percent: f64,
    /// Total persisted messages.
    pub message_count: u64,
    /// Persisted `role = 'user'` messages.
    pub user_message_count: u64,
    /// Persisted `role = 'assistant'` messages.
    pub assistant_message_count: u64,
    /// Persisted `agent_steps` with `kind = 'tool_call'` across the
    /// conversation's runs (drives the "tool calls" breakdown slice).
    pub tool_call_count: u64,
    /// Persisted non-tool agent steps across the conversation's runs
    /// (drives the "other" breakdown slice).
    pub other_step_count: u64,
    /// Conversation creation timestamp (Unix seconds).
    pub created_at: i64,
    /// Conversation last-activity timestamp (Unix seconds).
    pub updated_at: i64,
}

fn estimate_attachment_tokens(
    file_name: &str,
    file_size_bytes: Option<i64>,
    mime_type: Option<&str>,
) -> u64 {
    let Some(bytes) = file_size_bytes.and_then(|b| u64::try_from(b).ok()) else {
        return compaction::estimate_tokens(file_name);
    };
    let mime = mime_type.unwrap_or("");
    if mime.starts_with("image/") {
        return 258;
    }
    if mime == "application/pdf" || file_name.to_ascii_lowercase().ends_with(".pdf") {
        return bytes.div_ceil(16).clamp(256, 32_768);
    }
    let base = bytes.div_ceil(compaction::ESTIMATE_CHARS_PER_TOKEN);
    (base.saturating_mul(compaction::ESTIMATE_SAFETY_NUMERATOR)
        / compaction::ESTIMATE_SAFETY_DENOMINATOR)
        .max(1)
}

/// Compute read-only context stats for `conversation_id`, optionally resolving
/// capabilities for an active `(connection_id, model_id)` selection.
///
/// # Errors
///
/// Returns [`ConversationError::NotFound`] when the conversation does not
/// exist, or [`ConversationError::Database`] when any query fails.
pub(crate) fn conversation_context_stats(
    db: &Database,
    conversation_id: i64,
) -> Result<ConversationContextStats> {
    conversation_context_stats_for_selection(db, conversation_id, None, None)
}

/// Compute read-only context stats for `conversation_id` using an optional
/// `(connection_id, model_id)` override for capability window resolution.
///
/// # Errors
///
/// Returns [`ConversationError::NotFound`] when the conversation does not
/// exist, or [`ConversationError::Database`] when any query fails.
#[allow(clippy::too_many_lines)]
pub(crate) fn conversation_context_stats_for_selection(
    db: &Database,
    conversation_id: i64,
    selected_connection_id: Option<&str>,
    selected_model_id: Option<&str>,
) -> Result<ConversationContextStats> {
    let conversations = ConversationRepository::new(db);
    let conversation = conversations
        .read(conversation_id)?
        .ok_or(ConversationError::NotFound {
            id: conversation_id,
        })?;

    let messages = MessageRepository::new(db).list_by_conversation(conversation_id)?;
    let mut user_count: u64 = 0;
    let mut assistant_count: u64 = 0;
    for message in &messages {
        if message.role == "user" {
            user_count = user_count.saturating_add(1);
        } else if message.role == "assistant" {
            assistant_count = assistant_count.saturating_add(1);
        }
    }

    // Newest attributed assistant message decides provider/model display.
    let mut provider: Option<String> = None;
    let mut provider_display: Option<String> = None;
    let mut model: Option<String> = None;
    let providers = ProviderRepository::new(db);
    for message in messages.iter().rev() {
        if message.role != "assistant" {
            continue;
        }
        let candidate_model = message.model_name.clone();
        let candidate_provider = match message.provider_id {
            Some(id) => providers.read(id)?.map(|p| (p.name, p.display_name)),
            None => None,
        };
        if candidate_model.is_some() || candidate_provider.is_some() {
            model = candidate_model;
            if let Some((name, display)) = candidate_provider {
                provider = Some(name);
                provider_display = Some(display);
            }
            break;
        }
    }

    let runs = AgentRunRepository::new(db).list_runs_by_conversation(conversation_id)?;
    let steps_repo = AgentRunRepository::new(db);
    let latest_compaction = steps_repo.latest_compaction(conversation_id)?;
    let compaction_count = steps_repo.compaction_count(conversation_id)?;

    // Resolve authoritative context window from `(connection_id, model_id)` capabilities.
    let effective_conn = selected_connection_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(provider.as_deref());
    let effective_model = selected_model_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(model.as_deref())
        .or_else(|| runs.first().map(|r| r.model.as_str()));

    let prepared = match (effective_conn, effective_model) {
        (Some(conn), Some(mod_id)) => Some(capabilities::prepare_run_execution_policy(
            Some(db),
            None,
            conn,
            mod_id,
            capabilities::EffortSelection::Explicit(None),
            None,
        )),
        _ => None,
    };
    let (context_window, context_window_provenance, context_window_semantics, input_budget) =
        match &prepared {
            Some(policy) => (
                policy.model_policy.context_window,
                policy.capabilities.field_provenance.context_window,
                policy.input_budget.semantics,
                Some(policy.input_budget),
            ),
            None => (None, CapabilityProvenance::Unknown, None, None),
        };
    let safe_input_capacity = input_budget.and_then(|b| b.safe_input_capacity);
    let reserved_output_tokens =
        input_budget.and_then(|b| b.safe_input_capacity.map(|_| b.reserved_output_tokens));

    let has_explicit_selection = selected_connection_id
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
        || selected_model_id
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
    let context_limit = if let Some(cw) = context_window {
        cw
    } else if has_explicit_selection {
        // Explicit selection of an unknown model must stay unknown (`0`) rather
        // than inheriting a historical provider's fallback window.
        0
    } else {
        context_limit_for(provider.as_deref(), model.as_deref())
    };

    let mut tool_call_count: u64 = 0;
    let mut other_step_count: u64 = 0;
    // Per-turn usage summed across the conversation's runs. A step counts
    // only when the provider reported usage for that turn (both columns
    // non-NULL — they are always written together); usage-less turns are
    // skipped honestly rather than counted as zero-usage evidence.
    let mut input_tokens: u64 = 0;
    let mut output_tokens: u64 = 0;
    let mut has_token_data = false;
    let mut tool_output_tokens: u64 = 0;
    let compaction_run_floor = latest_compaction.as_ref().and_then(|c| c.run_id);
    let compaction_time_floor = latest_compaction.as_ref().map(|c| c.created_at);

    for run in &runs {
        let step_after_compaction = match (compaction_run_floor, compaction_time_floor) {
            (Some(c_run), _) => run.id > c_run,
            (None, Some(c_ts)) => run.status == "running" || run.started_at > c_ts,
            (None, None) => true,
        };
        for step in steps_repo.list_steps(run.id)? {
            if step.kind == "tool_call" {
                tool_call_count = tool_call_count.saturating_add(1);
                if step_after_compaction {
                    if let Some(args) = step.arguments.as_deref() {
                        tool_output_tokens =
                            tool_output_tokens.saturating_add(compaction::estimate_tokens(args));
                    }
                    if let Some(obs) = step.observation.as_deref() {
                        tool_output_tokens =
                            tool_output_tokens.saturating_add(compaction::estimate_tokens(obs));
                    }
                }
            } else {
                other_step_count = other_step_count.saturating_add(1);
            }
            if let (Some(input), Some(output)) = (step.input_tokens, step.output_tokens) {
                has_token_data = true;
                input_tokens = input_tokens.saturating_add(input);
                output_tokens = output_tokens.saturating_add(output);
            }
        }
    }

    // Category accounting (M16): System/Skills, Messages, Attachments/@Context, Tool Output.
    let mut system_skills_tokens = compaction::estimate_tokens(prompts::AGENT_SYSTEM_PROMPT);
    if let Some(ws) = settings::configured_workspace_root(db) {
        if let Ok(instructions) = project_dir::discover_instructions(&ws, None) {
            if !instructions.combined.trim().is_empty() {
                system_skills_tokens = system_skills_tokens
                    .saturating_add(compaction::estimate_tokens(&instructions.combined));
            }
        }
    }

    let watermark_id = latest_compaction.as_ref().map_or(0, |c| c.after_message_id);
    let mut messages_tokens: u64 = 0;
    if let Some(compaction) = &latest_compaction {
        messages_tokens = messages_tokens
            .saturating_add(compaction::estimate_tokens(compaction::SUMMARY_PREFIX))
            .saturating_add(compaction::estimate_tokens(&compaction.summary));
    }

    let attachment_repo = AttachmentRepository::new(db);
    let mut attachments_tokens: u64 = 0;
    for draft_att in attachment_repo.list_by_conversation(conversation_id)? {
        attachments_tokens = attachments_tokens.saturating_add(estimate_attachment_tokens(
            &draft_att.file_name,
            draft_att.file_size_bytes,
            draft_att.mime_type.as_deref(),
        ));
    }

    for message in &messages {
        if message.id <= watermark_id {
            continue;
        }
        messages_tokens =
            messages_tokens.saturating_add(compaction::estimate_tokens(&message.content));
        for linked_att in attachment_repo.list_by_message(message.id)? {
            attachments_tokens = attachments_tokens.saturating_add(estimate_attachment_tokens(
                &linked_att.file_name,
                linked_att.file_size_bytes,
                linked_att.mime_type.as_deref(),
            ));
        }
    }

    let total_accounted_tokens = system_skills_tokens
        .saturating_add(messages_tokens)
        .saturating_add(attachments_tokens)
        .saturating_add(tool_output_tokens);

    let category_breakdown = ContextCategoryBreakdown {
        system_skills_tokens,
        messages_tokens,
        attachments_tokens,
        tool_output_tokens,
        total_accounted_tokens,
    };

    let last_compacted_at = latest_compaction.as_ref().map(|c| c.created_at);
    let last_compaction = latest_compaction.map(|c| CompactionSummaryMeta {
        id: c.id,
        reason: c.reason,
        goal: c.goal,
        active_plan: c.active_plan,
        key_decisions: c.key_decisions,
        touched_files: c.touched_files,
        before_tokens: c.before_tokens,
        after_tokens: c.after_tokens,
        summarized_messages: c.summarized_messages,
        retained_messages: c.retained_messages,
        created_at: c.created_at,
    });

    let total_tokens = input_tokens.saturating_add(output_tokens);
    let total_cost_micro_usd =
        pricing::cost_micro_for_model(model.as_deref().unwrap_or(""), input_tokens, output_tokens);
    let effective_denominator = safe_input_capacity.unwrap_or(context_limit);
    let usage_percent = if effective_denominator == 0 {
        0.0
    } else {
        // `u32 -> f64` is exact, so this avoids any precision-lossy cast;
        // limits and totals saturate at `u32::MAX` far above real windows.
        let total_f = f64::from(u32::try_from(total_tokens).unwrap_or(u32::MAX));
        let limit_f = f64::from(u32::try_from(effective_denominator).unwrap_or(u32::MAX));
        (total_f / limit_f) * 100.0
    };

    Ok(ConversationContextStats {
        conversation_id,
        title: conversation.title,
        provider,
        provider_display,
        model,
        context_limit,
        context_window,
        context_window_provenance,
        context_window_semantics,
        safe_input_capacity,
        reserved_output_tokens,
        category_breakdown,
        compaction_count,
        last_compacted_at,
        last_compaction,
        total_tokens,
        input_tokens,
        output_tokens,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        has_token_data,
        total_cost_micro_usd,
        usage_percent,
        message_count: user_count.saturating_add(assistant_count),
        user_message_count: user_count,
        assistant_message_count: assistant_count,
        tool_call_count,
        other_step_count,
        created_at: conversation.created_at,
        updated_at: conversation.updated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::agent::pricing::{
        cost_micro_for_model, POLICY_DEFAULT_INPUT_MICRO_PER_1M,
    };
    use crate::infrastructure::database::in_memory_database;
    use crate::infrastructure::repository::agent_runs::AgentRunRepository;
    use crate::infrastructure::repository::conversations::ConversationRepository;
    use crate::infrastructure::repository::messages::MessageRepository;
    use crate::infrastructure::repository::providers::ProviderRepository;

    fn seed_conversation(db: &Database, title: &str) -> i64 {
        ConversationRepository::new(db)
            .create(title, "active")
            .expect("create conversation")
    }

    #[test]
    fn empty_conversation_reports_zero_counts_and_na_tokens() {
        let db = in_memory_database();
        let id = seed_conversation(&db, "Empty");

        let stats = conversation_context_stats(&db, id).expect("stats");

        assert_eq!(stats.conversation_id, id);
        assert_eq!(stats.title, "Empty");
        assert_eq!(stats.message_count, 0);
        assert_eq!(stats.user_message_count, 0);
        assert_eq!(stats.assistant_message_count, 0);
        assert_eq!(stats.total_tokens, 0);
        assert_eq!(stats.input_tokens, 0);
        assert_eq!(stats.output_tokens, 0);
        assert_eq!(stats.reasoning_tokens, 0);
        assert_eq!(stats.cache_read_tokens, 0);
        assert_eq!(stats.cache_write_tokens, 0);
        assert!(!stats.has_token_data, "absent usage must be flagged n/a");
        assert_eq!(stats.total_cost_micro_usd, 0);
        assert!(
            stats.usage_percent.abs() < f64::EPSILON,
            "usage must be ~0 with no persisted tokens, got {}",
            stats.usage_percent
        );
        assert_eq!(stats.provider, None);
        assert_eq!(stats.model, None);
        assert_eq!(stats.context_limit, DEFAULT_CONTEXT_LIMIT);
        assert_eq!(stats.tool_call_count, 0);
        assert_eq!(stats.other_step_count, 0);
        assert!(stats.created_at > 0);
        assert!(stats.updated_at >= stats.created_at);
    }

    #[test]
    fn counts_provider_model_limit_and_cost_are_exact() {
        let db = in_memory_database();
        let provider_id = ProviderRepository::new(&db)
            .create("openai", "OpenAI")
            .expect("create provider");
        let id = seed_conversation(&db, "Review session");
        let messages = MessageRepository::new(&db);
        messages
            .create(id, "user", "hello", None, None)
            .expect("user message");
        messages
            .create(
                id,
                "assistant",
                "hi there",
                Some(provider_id),
                Some("gpt-4o"),
            )
            .expect("assistant message");
        messages
            .create(id, "user", "again", None, None)
            .expect("second user message");

        let stats = conversation_context_stats(&db, id).expect("stats");

        assert_eq!(stats.message_count, 3);
        assert_eq!(stats.user_message_count, 2);
        assert_eq!(stats.assistant_message_count, 1);
        assert_eq!(stats.provider.as_deref(), Some("openai"));
        assert_eq!(stats.provider_display.as_deref(), Some("OpenAI"));
        assert_eq!(stats.model.as_deref(), Some("gpt-4o"));
        assert_eq!(stats.context_limit, OPENAI_CONTEXT_LIMIT);
        // No persisted usage: zeros + n/a flag, never a silent estimate.
        assert!(!stats.has_token_data);
        assert_eq!(stats.total_tokens, 0);
        assert_eq!(
            stats.total_cost_micro_usd,
            cost_micro_for_model("gpt-4o", 0, 0)
        );
        assert_eq!(stats.total_cost_micro_usd, 0);
        assert!(
            stats.usage_percent.abs() < f64::EPSILON,
            "usage must be ~0 with no persisted tokens, got {}",
            stats.usage_percent
        );
        // Sanity: the pricing path used here matches the policy rate helper for unlisted IDs.
        assert_eq!(
            cost_micro_for_model("unlisted-policy-model", 1_000_000, 0),
            POLICY_DEFAULT_INPUT_MICRO_PER_1M
        );
    }

    #[test]
    fn tool_and_other_step_counts_aggregate_across_runs() {
        let db = in_memory_database();
        let id = seed_conversation(&db, "Agent session");
        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(id), "m", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "model_turn",
            None,
            None,
            Some("thinking"),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect("model step");
        runs.append_step(
            run_id,
            2,
            "tool_call",
            Some("write_file"),
            Some("{\"path\":\"a.txt\"}"),
            Some("--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+x\n"),
            Some("succeeded"),
            Some(5),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("tool step");
        runs.append_step(
            run_id,
            3,
            "approval",
            Some("write_file"),
            None,
            Some("approved"),
            Some("succeeded"),
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect("approval step");

        let stats = conversation_context_stats(&db, id).expect("stats");

        assert_eq!(stats.tool_call_count, 1);
        assert_eq!(stats.other_step_count, 2);
        assert!(!stats.has_token_data);
    }

    #[test]
    fn unknown_conversation_is_not_found() {
        let db = in_memory_database();
        let err = conversation_context_stats(&db, 9999).expect_err("missing conversation");
        assert!(matches!(err, ConversationError::NotFound { id: 9999 }));
    }

    #[test]
    fn context_limits_resolve_per_provider_and_model() {
        assert_eq!(
            context_limit_for(Some("openai"), Some("gpt-5.6-terra")),
            OPENAI_CONTEXT_LIMIT
        );
        assert_eq!(
            context_limit_for(Some("anthropic"), Some("claude-sonnet-5")),
            ANTHROPIC_CONTEXT_LIMIT
        );
        assert_eq!(
            context_limit_for(Some("gemini"), Some("gemini-3.6-flash")),
            GEMINI_CONTEXT_LIMIT
        );
        assert_eq!(
            context_limit_for(Some("opencode_zen"), Some("gemini-3.6-flash")),
            GEMINI_CONTEXT_LIMIT
        );
        assert_eq!(context_limit_for(None, None), DEFAULT_CONTEXT_LIMIT);
        assert_eq!(
            context_limit_for(Some("xkiro"), Some("qwen/qwen3.5-plus:free")),
            DEFAULT_CONTEXT_LIMIT
        );
    }

    /// Exact-membership pins for every model list the window test below
    /// iterates (NEX-AGENT-010 follow-up, #179): each assertion restates its
    /// const in full, so a silent unintended addition fails here even though
    /// the per-model window loops would pass trivially. Split out so the
    /// window test stays under the `too_many_lines` lint.
    fn assert_supported_model_lists_pinned() {
        assert_eq!(
            openai::SUPPORTED_MODELS,
            &["gpt-5", "gpt-4o", "o3", "o4-mini", "gpt-4.1"]
        );
        assert_eq!(
            anthropic::SUPPORTED_MODELS,
            &[
                "claude-sonnet-4-20250514",
                "claude-haiku-4-5-20251001",
                "claude-opus-4-20250514",
            ]
        );
        assert_eq!(
            gemini::SUPPORTED_MODELS,
            &[
                "gemini-2.5-flash",
                "gemini-2.5-pro",
                "gemini-2.5-flash-lite",
                "gemini-flash-lite-latest",
                "gemini-pro-latest",
            ]
        );
        assert_eq!(
            gemini::GEMINI_LITE_MODELS,
            &["gemini-2.5-flash-lite", "gemini-flash-lite-latest"]
        );
        assert_eq!(
            openai::XKIRO_MODELS,
            &[
                "deepseek/deepseek-v4-flash",
                "qwen/qwen3.5-omni-plus:free",
                "minimax/minimax-m3:free",
                "minimax/minimax-m2.7:free",
                "qwen/qwen3.5-plus:free",
                "qwen/qwen3.6-plus:free",
                "qwen/qwen3.7-plus:free",
                "deepseek/deepseek-v4-pro",
            ]
        );
        assert_eq!(
            openai::OPENROUTER_MODELS,
            &[
                "inclusionai/ling-3.0-flash-fin:free",
                "nvidia/nemotron-3.5-lightning:free",
                "nvidia/nemotron-3-super-120b-a12b:free",
                "cohere/north-mini-code:free",
                "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
                "inclusionai/ling-3.0-flash-sante:free",
                "inclusionai/ling-3.0-flash-vl:free",
                "liquid/lfm-2.5-2.6b:free",
            ]
        );
        assert_eq!(
            openai::NVIDIA_MODELS,
            &[
                "nvidia/nemotron-3-super-120b-a12b",
                "nvidia/nemotron-3-ultra-550b-a55b",
                "meta/llama-3.2-11b-vision-instruct",
                "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
                "openai/gpt-oss-20b",
            ]
        );
        assert_eq!(
            openai::OPENCODE_ZEN_MODELS,
            &[
                "ling-3.0-flash-fin-free",
                "nemotron-3-ultra-free",
                "nemotron-3.5-lightning-free",
                "big-pickle",
                "mimo-v2.5-free",
            ]
        );
    }

    #[test]
    fn supported_model_ids_pin_to_provider_windows() {
        // NEX-AGENT-010: every ID in the provider `SUPPORTED_MODELS` lists
        // (+ the OpenAI-compatible shortlists, which ride the shared
        // executor) resolves to its provider's conservative window — read
        // from the lists themselves, so the window table cannot drift from
        // the supported-model surface by construction. The model arm owns
        // the value even when the provider is unknown/missing.
        //
        // #179: exact-membership pins — a silent unintended addition to any
        // list below fails in `assert_supported_model_lists_pinned` (not just
        // in the window loops, which would pass trivially). A deliberate
        // addition updates both the const and its pin together.
        assert_supported_model_lists_pinned();
        for model in openai::SUPPORTED_MODELS {
            assert_eq!(
                context_limit_for(Some("openai"), Some(model)),
                OPENAI_CONTEXT_LIMIT,
                "openai model {model}"
            );
            assert_eq!(
                context_limit_for(None, Some(model)),
                OPENAI_CONTEXT_LIMIT,
                "openai model {model} without provider"
            );
            assert_eq!(model_context_limit(model), Some(OPENAI_CONTEXT_LIMIT));
        }
        for model in anthropic::SUPPORTED_MODELS {
            assert_eq!(
                context_limit_for(Some("anthropic"), Some(model)),
                ANTHROPIC_CONTEXT_LIMIT,
                "anthropic model {model}"
            );
            assert_eq!(
                context_limit_for(None, Some(model)),
                ANTHROPIC_CONTEXT_LIMIT,
                "anthropic model {model} without provider"
            );
            assert_eq!(model_context_limit(model), Some(ANTHROPIC_CONTEXT_LIMIT));
        }
        for model in gemini::SUPPORTED_MODELS {
            let expected = if gemini::GEMINI_LITE_MODELS.contains(model) {
                GEMINI_LITE_CONTEXT_LIMIT
            } else {
                GEMINI_CONTEXT_LIMIT
            };
            assert_eq!(
                context_limit_for(Some("gemini"), Some(model)),
                expected,
                "gemini model {model}"
            );
            assert_eq!(
                context_limit_for(None, Some(model)),
                expected,
                "gemini model {model} without provider"
            );
            assert_eq!(model_context_limit(model), Some(expected));
        }
        for model in openai::XKIRO_MODELS
            .iter()
            .chain(openai::OPENROUTER_MODELS)
            .chain(openai::OPENCODE_ZEN_MODELS)
        {
            assert_eq!(
                model_context_limit(model),
                Some(OPENAI_CONTEXT_LIMIT),
                "compat model {model} rides the OpenAI-compatible path"
            );
        }
        for model in openai::NVIDIA_MODELS {
            assert_eq!(
                model_context_limit(model),
                Some(131_072),
                "nvidia model {model} resolves to its BaselineModelSpec window"
            );
        }
        // Unlisted IDs keep the old behavior: honest unknown from the model
        // arm, then the provider fallback, the `gemini`-substring rule, and
        // the default.
        assert_eq!(model_context_limit("gpt-5.6-future"), None);
        assert_eq!(model_context_limit("something-else"), None);
        assert_eq!(
            context_limit_for(Some("openai"), Some("gpt-5.6-future")),
            OPENAI_CONTEXT_LIMIT
        );
        assert_eq!(
            context_limit_for(Some("unknown"), Some("gemini-next-1")),
            GEMINI_CONTEXT_LIMIT
        );
        assert_eq!(
            context_limit_for(Some("unknown"), Some("something-else")),
            DEFAULT_CONTEXT_LIMIT
        );
    }

    #[test]
    fn persisted_usage_drives_totals_percent_and_cost() {
        // NEX-AGENT-005 acceptance: persist a run with per-turn usage and
        // the meter reports real totals, a positive usage percent, and the
        // policy-table cost for the resolved model.
        let db = in_memory_database();
        let provider_id = ProviderRepository::new(&db)
            .create("openai", "OpenAI")
            .expect("create provider");
        let id = seed_conversation(&db, "Metered session");
        MessageRepository::new(&db)
            .create(
                id,
                "assistant",
                "working on it",
                Some(provider_id),
                Some("gpt-5.6-terra"),
            )
            .expect("assistant message");
        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(id), "gpt-5.6-terra", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "model_turn",
            None,
            None,
            Some("thinking"),
            None,
            None,
            None,
            None,
            None,
            Some(1_000),
            Some(500),
        )
        .expect("usage step");
        runs.append_step(
            run_id,
            2,
            "tool_call",
            Some("read_file"),
            Some("{}"),
            Some("body"),
            Some("succeeded"),
            Some(5),
            None,
            None,
            None,
            Some(2_000),
            Some(250),
        )
        .expect("second usage step");

        let stats = conversation_context_stats(&db, id).expect("stats");

        assert!(stats.has_token_data, "reported usage must be flagged");
        assert_eq!(stats.input_tokens, 3_000);
        assert_eq!(stats.output_tokens, 750);
        assert_eq!(stats.total_tokens, 3_750);
        assert!(
            stats.usage_percent > 0.0,
            "usage percent must be positive, got {}",
            stats.usage_percent
        );
        assert_eq!(
            stats.total_cost_micro_usd,
            cost_micro_for_model("gpt-5.6-terra", 3_000, 750),
            "per-conversation cost falls out of the persisted usage"
        );
        assert!(stats.total_cost_micro_usd > 0);
    }

    #[test]
    fn usage_less_turns_stay_honest_unknown() {
        // Turns whose provider omitted usage contribute nothing: the sums
        // cover only reported turns, and a conversation with no reported
        // turn at all keeps the n/a flag with zero totals.
        let db = in_memory_database();
        let id = seed_conversation(&db, "Mixed session");
        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(id), "m", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "model_turn",
            None,
            None,
            Some("reported"),
            None,
            None,
            None,
            None,
            None,
            Some(100),
            Some(50),
        )
        .expect("usage step");
        runs.append_step(
            run_id,
            2,
            "model_turn",
            None,
            None,
            Some("unreported"),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect("usage-less step");

        let stats = conversation_context_stats(&db, id).expect("stats");
        assert!(stats.has_token_data);
        assert_eq!(stats.input_tokens, 100);
        assert_eq!(stats.output_tokens, 50);
        assert_eq!(stats.total_tokens, 150);

        let bare = seed_conversation(&db, "Bare session");
        let bare_run = runs
            .create_run(Some(bare), "m", "supervised")
            .expect("create run");
        runs.append_step(
            bare_run,
            1,
            "model_turn",
            None,
            None,
            Some("unreported"),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect("usage-less step");
        let bare_stats = conversation_context_stats(&db, bare).expect("stats");
        assert!(
            !bare_stats.has_token_data,
            "no reported turn must stay n/a, never a fabricated zero"
        );
        assert_eq!(bare_stats.total_tokens, 0);
        assert_eq!(bare_stats.total_cost_micro_usd, 0);
        assert!(bare_stats.usage_percent.abs() < f64::EPSILON);
    }

    #[test]
    fn unknown_model_is_honest_unknown() {
        // NEX-AGENT-010: a model in no `SUPPORTED_MODELS` list resolves to
        // no per-model window (the provider fallback / default owns the
        // limit), and usage attribution still works off whatever is
        // persisted.
        assert_eq!(model_context_limit("not-a-real-model"), None);
        assert_eq!(
            context_limit_for(Some("unknown-provider"), Some("not-a-real-model")),
            DEFAULT_CONTEXT_LIMIT
        );

        let db = in_memory_database();
        let id = seed_conversation(&db, "Unknown model session");
        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(id), "not-a-real-model", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "model_turn",
            None,
            None,
            Some("thinking"),
            None,
            None,
            None,
            None,
            None,
            Some(128),
            Some(64),
        )
        .expect("usage step");

        let stats = conversation_context_stats(&db, id).expect("stats");
        assert_eq!(stats.context_limit, DEFAULT_CONTEXT_LIMIT);
        assert!(stats.has_token_data);
        assert_eq!(stats.total_tokens, 192);
        assert!(stats.usage_percent > 0.0);
    }

    #[test]
    fn gemini_lite_clamp_matches_live_verified_window() {
        // Live-verified 2026-10-03 via the zero-token `GET
        // /v1beta/models/{modelId}` metadata endpoint (header auth, key from
        // the OS keyring, never logged): every Gemini `SUPPORTED_MODELS` ID
        // reported `inputTokenLimit = 1048576` / `outputTokenLimit = 65536`.
        // Pin the encoded values (no network in tests — the live JSON is
        // observed evidence, the consts are the commitment).
        assert_eq!(GEMINI_LITE_CONTEXT_LIMIT, 1_048_576);
        assert_eq!(GEMINI_LITE_CONTEXT_LIMIT, GEMINI_CONTEXT_LIMIT);
        for model in [
            "gemini-3.1-flash-lite",
            "gemini-flash-lite-latest",
            "gemini-3.5-flash",
            "gemini-3.5-flash-lite",
        ] {
            assert_eq!(
                context_limit_for(Some("gemini"), Some(model)),
                1_048_576,
                "live-verified lite model {model}"
            );
        }
    }

    #[test]
    fn mismatched_provider_model_resolves_via_model_map_first() {
        // The model arm owns the value even when the provider disagrees:
        // cross-wired combos still resolve to the model's own window.
        assert_eq!(
            context_limit_for(Some("openai"), Some("claude-sonnet-4-20250514")),
            ANTHROPIC_CONTEXT_LIMIT,
            "claude id under the openai provider"
        );
        assert_eq!(
            context_limit_for(Some("anthropic"), Some("gpt-5")),
            OPENAI_CONTEXT_LIMIT,
            "gpt id under the anthropic provider"
        );
        assert_eq!(
            context_limit_for(Some("openai"), Some("gemini-2.5-flash")),
            GEMINI_CONTEXT_LIMIT,
            "gemini id under the openai provider"
        );
        assert_eq!(
            context_limit_for(Some("unknown-provider"), Some("gemini-2.5-flash")),
            GEMINI_CONTEXT_LIMIT,
            "known model id wins over an unknown provider"
        );
        // Unknown on both axes falls back to the default (no gemini
        // substring, no provider fallback).
        assert_eq!(
            context_limit_for(Some("unknown-provider"), Some("unknown-model")),
            DEFAULT_CONTEXT_LIMIT
        );
        assert_eq!(
            context_limit_for(None, Some("unknown-model")),
            DEFAULT_CONTEXT_LIMIT
        );
    }

    #[test]
    fn category_breakdown_and_honest_unknown_window_from_capabilities() {
        use crate::infrastructure::repository::attachments::AttachmentRepository;

        let db = in_memory_database();
        let id = seed_conversation(&db, "Accounting session");
        let msg_id = MessageRepository::new(&db)
            .create(id, "user", "Explain ContextRing accounting", None, None)
            .expect("user message");
        AttachmentRepository::new(&db)
            .create(
                id,
                "notes.md",
                "/tmp/notes.md",
                Some(800),
                Some("text/markdown"),
            )
            .expect("draft attachment");
        let att_linked = AttachmentRepository::new(&db)
            .create(
                id,
                "diagram.png",
                "/tmp/diagram.png",
                Some(2048),
                Some("image/png"),
            )
            .expect("linked attachment");
        AttachmentRepository::new(&db)
            .update_message_id(att_linked, Some(msg_id))
            .expect("link");

        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(id), "gpt-5.6-terra", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "tool_call",
            Some("read_file"),
            Some(r#"{"path":"src/App.tsx"}"#),
            Some(&"line\n".repeat(40)),
            Some("succeeded"),
            Some(10),
            None,
            None,
            None,
            Some(400),
            Some(100),
        )
        .expect("tool step");

        // Known model resolves authoritative window from capabilities catalog.
        let known =
            conversation_context_stats_for_selection(&db, id, Some("openai"), Some("gpt-4o"))
                .expect("known stats");
        assert_eq!(known.context_window, Some(OPENAI_CONTEXT_LIMIT));
        assert_eq!(
            known.context_window_provenance,
            CapabilityProvenance::BuiltInCatalog
        );
        assert!(known.category_breakdown.system_skills_tokens > 0);
        assert!(known.category_breakdown.messages_tokens > 0);
        assert!(known.category_breakdown.attachments_tokens > 258);
        assert!(known.category_breakdown.tool_output_tokens > 0);
        assert_eq!(
            known.category_breakdown.total_accounted_tokens,
            known.category_breakdown.system_skills_tokens
                + known.category_breakdown.messages_tokens
                + known.category_breakdown.attachments_tokens
                + known.category_breakdown.tool_output_tokens
        );

        // Unknown model returns `context_window: None` (honest Unknown, never fabricated).
        let unknown = conversation_context_stats_for_selection(
            &db,
            id,
            Some("openai_compat"),
            Some("my-custom-local-model"),
        )
        .expect("unknown stats");
        assert_eq!(unknown.context_window, None);
        assert_eq!(
            unknown.context_window_provenance,
            CapabilityProvenance::Unknown
        );
        assert_eq!(unknown.safe_input_capacity, None);
        assert_eq!(unknown.context_window_semantics, None);
    }

    #[test]
    fn pr03_context_stats_uses_per_field_provenance_and_window_semantics() {
        use crate::application::capabilities::{
            cache_api_metadata, clear_api_metadata_cache, TEST_CACHE_MUTEX,
        };
        use crate::infrastructure::providers::metadata::ApiModelMetadata;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();

        let db = in_memory_database();
        let id = seed_conversation(&db, "PR03 Ring Semantics");

        // Partial API metadata sets `supports_tools: true` ONLY (no `context_window`).
        // `context_window_provenance` must stay `Unknown` (never falsely `ApiMetadata`).
        cache_api_metadata(
            "nvidia",
            &[ApiModelMetadata {
                model_id: "nvidia/partial-no-window".to_string(),
                supports_thinking: Some(true),
                supports_tools: Some(true),
                ..ApiModelMetadata::default()
            }],
        );
        let partial = conversation_context_stats_for_selection(
            &db,
            id,
            Some("nvidia"),
            Some("nvidia/partial-no-window"),
        )
        .expect("partial stats");
        assert_eq!(partial.context_window, None);
        assert_eq!(
            partial.context_window_provenance,
            CapabilityProvenance::Unknown
        );
        assert_eq!(partial.safe_input_capacity, None);

        // Combined context (OpenAI gpt-5: 400k window, 128k output -> 272k safe input).
        let combined =
            conversation_context_stats_for_selection(&db, id, Some("openai"), Some("gpt-5"))
                .expect("combined stats");
        assert_eq!(combined.context_window, Some(400_000));
        assert_eq!(
            combined.context_window_semantics,
            Some(ContextWindowSemantics::Combined)
        );
        assert_eq!(combined.reserved_output_tokens, Some(128_000));
        assert_eq!(combined.safe_input_capacity, Some(272_000));

        // Separate input limit (Gemini 2.5 Pro: 1_048_576 input -> 0 reserved output, no double subtraction).
        let separate = conversation_context_stats_for_selection(
            &db,
            id,
            Some("gemini"),
            Some("gemini-2.5-pro"),
        )
        .expect("separate stats");
        assert_eq!(separate.context_window, Some(1_048_576));
        assert_eq!(
            separate.context_window_semantics,
            Some(ContextWindowSemantics::SeparateInput)
        );
        assert_eq!(separate.reserved_output_tokens, Some(0));
        assert_eq!(separate.safe_input_capacity, Some(1_048_576));

        clear_api_metadata_cache();
    }

    #[test]
    fn pr03_r3_context_stats_uses_safe_input_capacity_for_gpt5_and_stays_unknown_for_unlisted_selection(
    ) {
        use crate::application::capabilities::clear_api_metadata_cache;
        use crate::infrastructure::repository::agent_runs::AgentRunRepository;
        use crate::infrastructure::repository::messages::MessageRepository;
        use crate::infrastructure::repository::providers::ProviderRepository;

        let _guard = crate::application::capabilities::TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = in_memory_database();
        let conv_id = ConversationRepository::new(&db)
            .create("ring parity", "active")
            .expect("create conv");
        let provider_id = ProviderRepository::new(&db)
            .create("openai", "OpenAI")
            .expect("create openai");
        MessageRepository::new(&db)
            .create(conv_id, "assistant", "hi", Some(provider_id), Some("gpt-5"))
            .expect("assistant msg");
        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(conv_id), "gpt-5", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "model_turn",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some(136_000),
            Some(0),
        )
        .expect("append step");

        // GPT-5 has 400k total window and 272k safe_input_capacity -> 136k / 272k == 50.0%
        // (NOT 136k / 400k == 34.0%).
        let gpt5 =
            conversation_context_stats_for_selection(&db, conv_id, Some("openai"), Some("gpt-5"))
                .expect("gpt5 stats");
        assert_eq!(gpt5.safe_input_capacity, Some(272_000));
        assert!(
            (gpt5.usage_percent - 50.0).abs() < 0.01,
            "expected usage_percent ~50.0 against 272k safe_input_capacity, got {}",
            gpt5.usage_percent
        );

        // Selecting an unknown model must NOT inherit historical OpenAI fallback (128k).
        let unknown = conversation_context_stats_for_selection(
            &db,
            conv_id,
            Some("nvidia"),
            Some("nvidia/unlisted-unknown-model"),
        )
        .expect("unknown stats");
        assert_eq!(unknown.context_window, None);
        assert_eq!(unknown.safe_input_capacity, None);
        assert_eq!(unknown.context_limit, 0);
        assert!(unknown.usage_percent.abs() < f64::EPSILON);

        clear_api_metadata_cache();
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn pr03_r4_known_zero_safe_input_capacity_stays_honest_instead_of_raw_window() {
        use crate::application::capabilities::{
            cache_api_metadata, clear_api_metadata_cache, TEST_CACHE_MUTEX,
        };
        use crate::infrastructure::providers::metadata::{
            ApiModelMetadata, ContextWindowSemantics,
        };

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();

        let db = in_memory_database();
        let conv_id = seed_conversation(&db, "Known zero safe capacity");
        let runs = AgentRunRepository::new(&db);
        let run_id = runs
            .create_run(Some(conv_id), "claude-tiny", "supervised")
            .expect("create run");
        runs.append_step(
            run_id,
            1,
            "model_turn",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some(512),
            Some(0),
        )
        .expect("append step");

        // Combined window 1024 on Anthropic where DEFAULT_MAX_TOKENS is 1024 ->
        // safe_input_capacity == Some(0). Stats MUST NOT fall back to raw 1024
        // (which would falsely report 50.0% usage).
        cache_api_metadata(
            "anthropic",
            &[ApiModelMetadata {
                model_id: "claude-tiny".to_string(),
                context_window: Some(1_024),
                context_window_semantics: Some(ContextWindowSemantics::Combined),
                ..ApiModelMetadata::default()
            }],
        );
        let stats = conversation_context_stats_for_selection(
            &db,
            conv_id,
            Some("anthropic"),
            Some("claude-tiny"),
        )
        .expect("known zero stats");
        assert_eq!(stats.context_window, Some(1_024));
        assert_eq!(stats.safe_input_capacity, Some(0));
        assert!(
            stats.usage_percent.abs() < f64::EPSILON,
            "known-zero safe_input_capacity must not divide by raw context_limit, got {}",
            stats.usage_percent
        );

        // Continuity across 20_000 -> 20_001 and 80_000 reserve cap transitions propagates to stats DTO.
        cache_api_metadata(
            "openai",
            &[
                ApiModelMetadata {
                    model_id: "win-20000".to_string(),
                    context_window: Some(20_000),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "win-20001".to_string(),
                    context_window: Some(20_001),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
                ApiModelMetadata {
                    model_id: "win-80000".to_string(),
                    context_window: Some(80_000),
                    context_window_semantics: Some(ContextWindowSemantics::Combined),
                    ..ApiModelMetadata::default()
                },
            ],
        );
        let s20000 = conversation_context_stats_for_selection(
            &db,
            conv_id,
            Some("openai"),
            Some("win-20000"),
        )
        .expect("20000 stats");
        let s20001 = conversation_context_stats_for_selection(
            &db,
            conv_id,
            Some("openai"),
            Some("win-20001"),
        )
        .expect("20001 stats");
        let s80000 = conversation_context_stats_for_selection(
            &db,
            conv_id,
            Some("openai"),
            Some("win-80000"),
        )
        .expect("80000 stats");
        assert_eq!(s20000.safe_input_capacity, Some(15_000));
        assert_eq!(s20000.reserved_output_tokens, Some(5_000));
        assert_eq!(s20001.safe_input_capacity, Some(15_001));
        assert_eq!(s20001.reserved_output_tokens, Some(5_000));
        assert_eq!(s80000.safe_input_capacity, Some(60_000));
        assert_eq!(s80000.reserved_output_tokens, Some(20_000));

        clear_api_metadata_cache();
    }
}
