//! Concrete provider-executor wiring (NEX-ARCH-002 / AC-101).
//!
//! This is the only place in the crate that names the concrete provider
//! executors: it builds the process-wide [`ProviderExecutorResolver`] the
//! composition root (`src-tauri/src/lib.rs` setup) installs into the
//! application execution service. The application layer resolves executors
//! exclusively through the `nexora_core::provider` seam and never imports
//! this module, so the application ↔ infrastructure provider cycle stays
//! broken in both directions.
//!
//! The registry holds no credentials and never touches the keyring: it maps
//! internal provider names to executors. Credential acquisition and
//! validation remain the responsibility of the application service. An
//! unregistered name resolves to nothing — there is deliberately no fallback
//! to an arbitrary available provider.

use std::collections::BTreeMap;
use std::sync::Arc;

use nexora_core::provider::{
    CompatEndpoint, CredentialSource, ExecutorRegistry, ProviderExecutorResolver, SharedExecutor,
};

use super::anthropic::{AnthropicExecutor, PROVIDER_NAME as ANTHROPIC_PROVIDER_NAME};
use super::catalog::local::LOCAL_PROVIDERS;
use super::catalog::openai::OPENAI_COMPAT_PRESETS;
use super::chatgpt_plan::{ChatGptPlanExecutor, PROVIDER_NAME as CHATGPT_PLAN_PROVIDER};
use super::credentials::CredentialStore;
use super::gemini::{GeminiExecutor, PROVIDER_NAME as GEMINI_PROVIDER_NAME};
use super::local::chat_completions_url;
use super::openai::{CompatConfig, OpenAiExecutor, COMPAT_NAME, PROVIDER_NAME};

/// The concrete resolver installed by the composition root: the built-in
/// provider registry plus the user-configured-endpoint executor builder.
pub(crate) struct NexoraProviderExecutors {
    registry: ExecutorRegistry,
}

impl NexoraProviderExecutors {
    /// Build a resolver with every supported concrete provider registered.
    ///
    /// Native (`openai`, `anthropic`, `gemini`) and all curated presets in
    /// [`OPENAI_COMPAT_PRESETS`] are registered here under their internal
    /// provider names.
    pub(crate) fn new() -> Self {
        let mut registry = ExecutorRegistry::new()
            .with_executor(PROVIDER_NAME, Arc::new(OpenAiExecutor::new()))
            .with_executor(CHATGPT_PLAN_PROVIDER, Arc::new(ChatGptPlanExecutor::new()))
            .with_executor(ANTHROPIC_PROVIDER_NAME, Arc::new(AnthropicExecutor::new()))
            .with_executor(GEMINI_PROVIDER_NAME, Arc::new(GeminiExecutor::new()));
        for preset in OPENAI_COMPAT_PRESETS {
            let executor = if preset.extra_headers.is_empty() {
                OpenAiExecutor::compatible(preset.name, preset.endpoint.to_string())
            } else {
                OpenAiExecutor::compatible_with_headers(
                    preset.name,
                    preset.endpoint.to_string(),
                    preset.extra_headers,
                )
            };
            registry = registry.with_executor(preset.name, Arc::new(executor));
        }
        for local_provider in LOCAL_PROVIDERS {
            if let Some(default_base_url) = local_provider.default_base_url {
                let executor = OpenAiExecutor::local(
                    local_provider.name,
                    chat_completions_url(default_base_url),
                    None,
                    true,
                );
                registry = registry.with_executor(local_provider.name, Arc::new(executor));
            }
        }
        Self { registry }
    }
}

impl Default for NexoraProviderExecutors {
    fn default() -> Self {
        Self::new()
    }
}

impl ProviderExecutorResolver for NexoraProviderExecutors {
    fn resolve(&self, name: &str) -> Option<SharedExecutor> {
        self.registry.resolve(name)
    }

    fn compat_executor(&self, config: &CompatEndpoint) -> SharedExecutor {
        build_compat_executor(config, BTreeMap::new(), BTreeMap::new())
    }
}

/// The concrete provider-executor resolver as a trait object (production
/// registry). Used by seams that only need name resolution (e.g. the e2e
/// smoke path); the composition root uses [`execution_sources`] to install
/// the full pair.
pub(crate) fn provider_executors() -> Arc<dyn ProviderExecutorResolver> {
    Arc::new(NexoraProviderExecutors::new())
}

/// Construct a remote executor (`openai`, `chatgpt_subscription`, `anthropic`,
/// `gemini`, or any preset in [`OPENAI_COMPAT_PRESETS`]) with DB-resolved
/// manual `supported_efforts` overrides attached.
#[must_use]
pub(crate) fn build_remote_executor(
    name: &str,
    manual_effort_overrides: BTreeMap<String, Vec<String>>,
    manual_tools_overrides: BTreeMap<String, bool>,
) -> Option<SharedExecutor> {
    if name == PROVIDER_NAME {
        return Some(Arc::new(
            OpenAiExecutor::new()
                .with_manual_effort_overrides(manual_effort_overrides)
                .with_manual_tools_overrides(manual_tools_overrides),
        ));
    }
    if name == CHATGPT_PLAN_PROVIDER {
        return Some(Arc::new(
            ChatGptPlanExecutor::new()
                .with_manual_effort_overrides(manual_effort_overrides)
                .with_manual_tools_overrides(manual_tools_overrides),
        ));
    }
    if name == ANTHROPIC_PROVIDER_NAME {
        return Some(Arc::new(
            AnthropicExecutor::new()
                .with_manual_effort_overrides(manual_effort_overrides)
                .with_manual_tools_overrides(manual_tools_overrides),
        ));
    }
    if name == GEMINI_PROVIDER_NAME {
        return Some(Arc::new(
            GeminiExecutor::new()
                .with_manual_effort_overrides(manual_effort_overrides)
                .with_manual_tools_overrides(manual_tools_overrides),
        ));
    }
    let preset = OPENAI_COMPAT_PRESETS.iter().find(|p| p.name == name)?;
    let executor = if preset.extra_headers.is_empty() {
        OpenAiExecutor::compatible(preset.name, preset.endpoint.to_string())
    } else {
        OpenAiExecutor::compatible_with_headers(
            preset.name,
            preset.endpoint.to_string(),
            preset.extra_headers,
        )
    }
    .with_manual_effort_overrides(manual_effort_overrides)
    .with_manual_tools_overrides(manual_tools_overrides);
    Some(Arc::new(executor))
}

/// Construct the user-configured `openai_compat` executor with DB-resolved
/// manual `supported_efforts` and `supports_tools` overrides attached.
#[must_use]
pub(crate) fn build_compat_executor(
    config: &CompatEndpoint,
    manual_effort_overrides: BTreeMap<String, Vec<String>>,
    manual_tools_overrides: BTreeMap<String, bool>,
) -> SharedExecutor {
    let shim = CompatConfig {
        base_url: config.endpoint.clone(),
        model: String::new(),
        organization: config.organization.clone(),
        headers: config.headers.clone(),
        supports_tools: config.supports_tools,
    };
    Arc::new(
        OpenAiExecutor::compatible_with_config(COMPAT_NAME, &shim)
            .with_manual_effort_overrides(manual_effort_overrides)
            .with_manual_tools_overrides(manual_tools_overrides),
    )
}

/// Build the process-wide execution sources for the composition root: the
/// concrete provider-executor resolver and the OS keyring credential source.
///
/// Returned as trait objects so the caller (`lib.rs` setup) installs them
/// into the application layer without the application ever naming a concrete
/// provider or the keyring store.
pub(crate) fn execution_sources() -> (Arc<dyn ProviderExecutorResolver>, Arc<dyn CredentialSource>)
{
    (provider_executors(), Arc::new(CredentialStore))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Arc<dyn ProviderExecutorResolver> {
        Arc::new(NexoraProviderExecutors::new())
    }

    #[test]
    fn registry_resolves_openai() {
        // The OpenAI executor is registered under the internal `openai` name.
        assert!(registry().resolve(PROVIDER_NAME).is_some());
    }

    #[test]
    fn registry_resolves_anthropic() {
        // The Anthropic executor is registered under the internal `anthropic`
        // name, independently of the OpenAI registration.
        assert!(registry().resolve(ANTHROPIC_PROVIDER_NAME).is_some());
    }

    #[test]
    fn registry_resolves_gemini() {
        // The Gemini executor is registered under the internal `gemini` name,
        // independently of the OpenAI and Anthropic registrations.
        assert!(registry().resolve(GEMINI_PROVIDER_NAME).is_some());
    }

    #[test]
    fn registry_resolves_xkiro() {
        assert!(registry().resolve("xkiro").is_some());
    }

    #[test]
    fn registry_resolves_openrouter() {
        assert!(registry().resolve("openrouter").is_some());
    }

    #[test]
    fn registry_resolves_nvidia() {
        assert!(registry().resolve("nvidia").is_some());
    }

    #[test]
    fn registry_resolves_opencode_zen() {
        assert!(registry().resolve("opencode_zen").is_some());
    }

    #[test]
    fn registry_compatible_providers_do_not_shadow_openai() {
        let executors = registry();
        assert!(executors.resolve("openai").is_some());
        assert!(executors.resolve("xkiro").is_some());
        assert!(executors.resolve("openrouter").is_some());
        assert!(executors.resolve("nvidia").is_some());
        assert!(executors.resolve("opencode_zen").is_some());
        assert!(executors.resolve("not-a-provider").is_none());
    }

    #[test]
    fn registry_does_not_resolve_unknown_provider() {
        // No executor is registered for an unregistered name; there is no
        // fallback to an arbitrary available provider.
        assert!(registry().resolve("not-a-provider").is_none());
    }

    #[test]
    fn unknown_provider_never_falls_back_to_another_provider() {
        // No-fallback pin: an unknown name resolves to `None` — it never
        // silently tries another provider's executor (the catalog-side half
        // of this pin lives in the application model-catalog module).
        assert!(registry().resolve("ghost-provider").is_none());
    }

    #[test]
    fn registry_resolves_all_eight_new_presets() {
        let r = registry();
        for name in [
            "deepseek", "qwen", "zai", "minimax", "moonshot", "groq", "xai", "mistral",
        ] {
            assert!(r.resolve(name).is_some(), "preset '{name}' must resolve");
        }
        for preset in OPENAI_COMPAT_PRESETS {
            assert!(
                r.resolve(preset.name).is_some(),
                "catalog preset '{}' must be registered",
                preset.name
            );
        }
    }

    #[test]
    fn registry_keeps_external_cli_adapters_unavailable() {
        let r = registry();
        assert!(r.resolve("cli_codex").is_none());
        assert!(r.resolve("cli_claude").is_none());
    }

    #[test]
    fn registry_resolves_default_local_providers() {
        let r = registry();
        assert!(r.resolve("ollama").is_some());
        assert!(r.resolve("lmstudio").is_some());
        assert!(r.resolve("llama_cpp").is_some());
        // `local_openai_compatible` has no default URL and is constructed per request from settings.
        assert!(r.resolve("local_openai_compatible").is_none());
    }

    #[test]
    fn pr03_r2_build_remote_and_compat_executors_cover_all_remote_providers() {
        for name in [
            "openai",
            "chatgpt_subscription",
            "anthropic",
            "gemini",
            "moonshot",
            "xai",
            "deepseek",
            "nvidia",
            "openrouter",
        ] {
            let mut overrides = BTreeMap::new();
            overrides.insert("custom-model".to_string(), vec!["low".to_string()]);
            assert!(
                build_remote_executor(name, overrides, BTreeMap::new()).is_some(),
                "remote executor must build for {name}"
            );
        }
        assert!(
            build_remote_executor("unknown-provider", BTreeMap::new(), BTreeMap::new()).is_none()
        );
        let cfg = CompatEndpoint {
            endpoint: "https://example.com/v1/chat/completions".to_string(),
            organization: None,
            headers: Vec::new(),
            supports_tools: true,
        };
        let mut overrides = BTreeMap::new();
        overrides.insert("custom-model".to_string(), vec!["high".to_string()]);
        let _compat = build_compat_executor(&cfg, overrides, BTreeMap::new());
    }
}
