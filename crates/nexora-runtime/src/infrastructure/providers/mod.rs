//! AI provider integration: credential storage and provider executors
//! (ROADMAP.md Phase 3 — AI Providers; ARCHITECTURE.md §5, §7).
//!
//! The infrastructure layer is responsible for AI providers and operating
//! system integration. It exposes the OS secure keyring credential store
//! ([`credentials`], FR-014) and the concrete provider executors
//! ([`openai`], [`anthropic`], [`gemini`]) behind the provider-independent
//! `nexora_core::provider::ProviderExecutor` boundary (ARCHITECTURE.md §7;
//! NEX-ARCH-002). The supported provider definitions and hardcoded model
//! lists are aggregated here for the UI via [`supported_providers`]
//! (DATABASE.md §7.5), and [`registry`] wires the concrete executors into the
//! process-wide resolver installed by the composition root.

pub mod anthropic;
pub mod catalog;
#[cfg(feature = "desktop-subscription")]
pub mod chatgpt_oauth;
#[cfg(feature = "desktop-subscription")]
pub mod chatgpt_plan;
pub mod credentials;
pub mod gemini;
pub mod local;
pub mod metadata;
pub mod openai;
pub mod registry;
pub mod transport;

pub(crate) const CHATGPT_SUBSCRIPTION_PROVIDER: &str = "chatgpt_subscription";

pub fn is_retired_cli_provider(provider: &str) -> bool {
    matches!(provider.trim(), "cli_codex" | "cli_claude")
}

/// The shared metadata type used by the shell commands.
pub use nexora_core::catalog::SupportedProvider;

/// Return the supported providers configured for this build.
pub fn supported_providers() -> Vec<SupportedProvider> {
    let providers = nexora_core::catalog::supported_providers();
    #[cfg(feature = "desktop-subscription")]
    let providers = {
        let mut providers = providers;
        // S11-11: Desktop-only ChatGPT subscription provider. It carries no
        // hardcoded model shortlist (models come from the account/plan), and is
        // shown after the native providers, before the OpenAI-compatible presets.
        providers.insert(
            3,
            SupportedProvider {
                name: chatgpt_plan::PROVIDER_NAME.to_string(),
                display_name: chatgpt_plan::PROVIDER_DISPLAY_NAME.to_string(),
                models: Vec::new(),
            },
        );
        providers
    };
    providers
}

/// Look up the estimated cost rate for (`provider`, `model`): input/output
/// micro-USD per 1M tokens from the provider's hardcoded `MODEL_RATES`
/// table (abstract units matching `RunBudget`; estimates, never live pricing).
///
/// The OpenAI-compatible providers (all presets in
/// [`catalog::openai::OPENAI_COMPAT_PRESETS`] plus `openai_compat`) ride the
/// shared OpenAI-compatible path, so they resolve through the native `OpenAI`
/// table. Unknown providers and unknown model IDs yield `None` — never a
/// guessed rate; callers fall back to their own policy default (the
/// application pricing policy).
#[must_use]
pub(crate) fn rate_for_model(provider: &str, model: &str) -> Option<(u64, u64)> {
    nexora_core::catalog::rate_for_model(provider, model)
}

/// Look up the estimated cost rate by model ID alone, searching every native
/// rate table in registration order.
///
/// The native model IDs are provider-unique, so one ID resolves to at most
/// one entry. Unknown IDs yield `None` — never a guessed rate. This is the
/// provider-agnostic path for billing call sites that carry only the model
/// string (e.g. `RunBudget::cost_for`).
#[must_use]
pub(crate) fn rate_for_model_id(model: &str) -> Option<(u64, u64)> {
    nexora_core::catalog::rate_for_model_id(model)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_providers_list() {
        let providers = supported_providers();
        let names: Vec<&str> = providers.iter().map(|p| p.name.as_str()).collect();
        assert!(
            !names.contains(&"xkiro"),
            "deprecated xkiro must stay hidden from supported_providers()"
        );
        let mut expected_names = vec![
            "openai",
            "anthropic",
            "gemini",
            "openrouter",
            "nvidia",
            "opencode_zen",
            "deepseek",
            "qwen",
            "zai",
            "minimax",
            "moonshot",
            "groq",
            "xai",
            "mistral",
            "openai_compat",
            "ollama",
            "lmstudio",
            "llama_cpp",
            "local_openai_compatible",
        ];
        if cfg!(feature = "desktop-subscription") {
            expected_names.insert(3, CHATGPT_SUBSCRIPTION_PROVIDER);
        }
        assert_eq!(names, expected_names);
        for provider in &providers {
            let expected = match provider.name.as_str() {
                "openrouter" => 8,
                "openai" | "gemini" | "nvidia" | "opencode_zen" | "groq" => 5,
                "qwen" | "moonshot" | "mistral" => 4,
                "deepseek" | "minimax" => 2,
                "openai_compat"
                | "chatgpt_subscription"
                | "ollama"
                | "lmstudio"
                | "llama_cpp"
                | "local_openai_compatible" => 0,
                _ => 3,
            };
            assert_eq!(
                provider.models.len(),
                expected,
                "provider '{}' must list {expected} models, got {}",
                provider.name,
                provider.models.len()
            );
            if expected == 0 {
                continue;
            }
            assert!(
                !provider.models[0].is_empty(),
                "provider '{}' default model must be non-empty",
                provider.name
            );
        }
    }

    #[test]
    fn rate_lookup_known_value_unknown_none() {
        // Known native IDs resolve to their hardcoded estimates.
        assert_eq!(
            rate_for_model("openai", "gpt-5"),
            Some((1_250_000, 10_000_000))
        );
        assert_eq!(
            rate_for_model("anthropic", "claude-haiku-4-5-20251001"),
            Some((1_000_000, 5_000_000))
        );
        assert_eq!(
            rate_for_model("gemini", "gemini-2.5-flash"),
            Some((300_000, 2_500_000))
        );
        // The OpenAI-compatible providers ride the shared path: native
        // OpenAI IDs resolve through them too.
        assert_eq!(
            rate_for_model("openrouter", "o4-mini"),
            Some((1_100_000, 4_400_000))
        );
        // Unknown models and providers yield None — never a guessed rate.
        assert_eq!(rate_for_model("openai", "mystery-model-9"), None);
        assert_eq!(rate_for_model("openai", "big-pickle"), None);
        assert_eq!(rate_for_model("openai", ""), None);
        assert_eq!(rate_for_model("nope", "gpt-5"), None);
        assert_eq!(rate_for_model("", ""), None);

        // The provider-agnostic path agrees for native IDs and stays None
        // for everything else.
        assert_eq!(
            rate_for_model_id("claude-opus-4-20250514"),
            Some((15_000_000, 75_000_000))
        );
        assert_eq!(
            rate_for_model_id("gemini-2.5-flash-lite"),
            Some((100_000, 400_000))
        );
        assert_eq!(rate_for_model_id("test-model"), None);
        assert_eq!(rate_for_model_id("big-pickle"), None);
        assert_eq!(rate_for_model_id(""), None);
    }
}
