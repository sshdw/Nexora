//! The provider catalog: hardcoded provider identities, supported model
//! lists, and rate tables (AC-302).
//!
//! Pure data, extracted verbatim from the protocol executor modules so the
//! catalog has one home (AGENTS.md names the `SUPPORTED_MODELS` consts as the
//! sync point with the model-catalog doc). Each provider slice is re-exported
//! by its executor module (`gemini.rs`, `openai.rs`), so every existing
//! consumer path - the `supported_providers` aggregation in `mod.rs`,
//! `registry`, `context_stats`, `privacy`, and the commands - compiles
//! unchanged. Anthropic keeps its consts inline in `anthropic.rs` (AC-302
//! names only the OpenAI and Gemini executors).

// The module docs deliberately reference product/brand names (OpenAI, Gemini,
// xKiro, OpenRouter, NVIDIA, OpenCode Zen), which the `doc_markdown` pedantic
// lint flags as needing backticks. Allow it locally, matching the executors.
#![allow(clippy::doc_markdown)]

/// Per-model baseline capability specification for curated providers & presets.
///
/// Anchors context windows, max output tokens, reasoning efforts, thinking,
/// attachment, and tool support until overridden by live `/models` metadata
/// or an explicit user override (`ManualOverride > ApiMetadata >
/// BuiltInCatalog / FamilyRules > Unknown`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BaselineModelSpec {
    pub model: &'static str,
    pub context_window: u32,
    pub max_output_tokens: u32,
    pub supported_efforts: &'static [&'static str],
    pub supports_thinking: bool,
    pub supports_attachments: bool,
    pub supports_tools: bool,
}

/// Anthropic baseline specs (model list and rate table remain in `anthropic.rs`).
pub(crate) mod anthropic {
    use super::BaselineModelSpec;

    pub(crate) const ANTHROPIC_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "claude-sonnet-4-20250514",
            context_window: 200_000,
            max_output_tokens: 64_000,
            supported_efforts: &["low", "medium", "high", "max"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "claude-haiku-4-5-20251001",
            context_window: 200_000,
            max_output_tokens: 64_000,
            // Anthropic Messages `output_config.effort` is not supported on Haiku 4.5,
            // while extended thinking remains supported.
            supported_efforts: &[],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "claude-opus-4-20250514",
            context_window: 200_000,
            max_output_tokens: 32_000,
            supported_efforts: &["low", "medium", "high", "max"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
    ];
}

/// Gemini catalog slice: provider identity, supported models, the
/// live-verified lite-window subset, baseline specs, and the rate table.
/// Re-exported by the `gemini` executor module.
pub(crate) mod gemini {
    use super::BaselineModelSpec;

    /// Internal provider name (DATABASE.md §7.5); the keyring namespace key.
    pub(crate) const PROVIDER_NAME: &str = "gemini";

    /// User-facing provider label.
    pub(crate) const PROVIDER_DISPLAY_NAME: &str = "Gemini";

    /// Gemini models currently supported by the provider (DATABASE.md §7.5:
    /// model lists are hardcoded in the MVP and managed by the application layer).
    ///
    /// The selected model is passed through unchanged and is never validated
    /// against this list at runtime (never silently substituted, never rejected):
    /// this set documents the currently supported models and anchors the
    /// model-selection tests.
    ///
    /// Pricing is governed by the application-layer pricing policy table
    /// (DATABASE.md §7.8); the first entry is the provider default consumed as
    /// `models[0]` by the selection surface.
    pub(crate) const SUPPORTED_MODELS: &[&str] = &[
        // Default: fast general-purpose model with thinking & tools.
        "gemini-2.5-flash",
        // Flagship reasoning/coding model.
        "gemini-2.5-pro",
        // Lightweight non-thinking tier.
        "gemini-2.5-flash-lite",
        // Rolling lite alias.
        "gemini-flash-lite-latest",
        // Rolling pro alias.
        "gemini-pro-latest",
    ];

    /// The [`SUPPORTED_MODELS`] subset on the live-verified lite window.
    ///
    /// Kept as an explicit strict subset of [`SUPPORTED_MODELS`] by construction
    /// (see the `gemini_lite_subset_of_supported` test).
    pub(crate) const GEMINI_LITE_MODELS: &[&str] =
        &["gemini-2.5-flash-lite", "gemini-flash-lite-latest"];

    /// Baseline capability specifications for native Gemini models.
    pub(crate) const GEMINI_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "gemini-2.5-flash",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gemini-2.5-pro",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gemini-2.5-flash-lite",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            // Optional thinking is supported, with no named baseline effort levels.
            supported_efforts: &[],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gemini-flash-lite-latest",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gemini-pro-latest",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        // Direct-only explicit baselines (not promoted to `SUPPORTED_MODELS` or
        // `MODEL_RATES`; gives explicitly configured native Gemini IDs an exact
        // catalog row rather than relying on heuristic family rules).
        BaselineModelSpec {
            model: "gemini-3.5-flash-lite",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gemini-3.8-flash",
            context_window: 1_048_576,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
    ];

    /// Estimated cost rates per 1M tokens, micro-USD (`(model, input, output)`).
    ///
    /// Hardcoded estimates in abstract micro-USD units (1 USD = `1_000_000`
    /// micro-USD), matching `RunBudget`.
    /// These are planning estimates — not live provider pricing, never fetched
    /// over the network — and only cover the native [`SUPPORTED_MODELS`] IDs.
    /// Unknown IDs yield `None` from [`crate::infrastructure::providers::gemini::rate_for_model`]: callers fall back to
    /// the policy default, never a guessed rate.
    pub(crate) const MODEL_RATES: &[(&str, u64, u64)] = &[
        ("gemini-2.5-flash", 300_000, 2_500_000),
        ("gemini-2.5-pro", 1_250_000, 10_000_000),
        ("gemini-2.5-flash-lite", 100_000, 400_000),
        ("gemini-flash-lite-latest", 100_000, 400_000),
        ("gemini-pro-latest", 1_250_000, 10_000_000),
    ];
}

/// OpenAI-family catalog slice: provider identity, supported models, the
/// rate table, and the OpenAI-compatible preset identities plus the
/// user-configured endpoint identity. Re-exported by the `openai` executor module.
pub(crate) mod openai {
    pub(crate) use super::BaselineModelSpec;

    /// Internal provider name (DATABASE.md §7.5); the keyring namespace key.
    pub(crate) const PROVIDER_NAME: &str = "openai";
    /// User-facing provider label.
    pub(crate) const PROVIDER_DISPLAY_NAME: &str = "OpenAI";

    /// OpenAI models currently supported by the provider (DATABASE.md §7.5: model
    /// lists are hardcoded in the MVP and managed by the application layer).
    ///
    /// The selected model is passed through unchanged and is never validated
    /// against this list at runtime (never silently substituted, never rejected):
    /// this set documents the currently supported models and anchors the
    /// model-selection surface so the UI can present only supported choices.
    ///
    /// Pricing is governed by the application-layer pricing policy table
    /// (DATABASE.md §7.8); the first entry is the provider default consumed as
    /// `models[0]` by the selection surface.
    pub(crate) const SUPPORTED_MODELS: &[&str] = &[
        // Default: flagship reasoning & coding tier.
        "gpt-5",   // Multimodal general-purpose tier.
        "gpt-4o",  // Deep reasoning tier.
        "o3",      // Fast reasoning tier.
        "o4-mini", // Long-context coding tier.
        "gpt-4.1",
    ];

    /// Estimated cost rates per 1M tokens, micro-USD (`(model, input, output)`).
    ///
    /// Hardcoded estimates in abstract micro-USD units (1 USD = `1_000_000`
    /// micro-USD), matching `RunBudget`.
    /// These are planning estimates — not live provider pricing, never fetched
    /// over the network — and only cover the native [`SUPPORTED_MODELS`] IDs.
    /// Unknown IDs (including every OpenAI-compatible shortlist below) yield
    /// `None` from [`crate::infrastructure::providers::openai::rate_for_model`]: callers fall back to the policy default,
    /// never a guessed rate.
    pub(crate) const MODEL_RATES: &[(&str, u64, u64)] = &[
        ("gpt-5", 1_250_000, 10_000_000),
        ("gpt-4o", 2_500_000, 10_000_000),
        ("o3", 2_000_000, 8_000_000),
        ("o4-mini", 1_100_000, 4_400_000),
        ("gpt-4.1", 2_000_000, 8_000_000),
    ];

    /// Baseline capability specifications for native OpenAI models.
    pub(crate) const OPENAI_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "gpt-5",
            context_window: 400_000,
            max_output_tokens: 128_000,
            supported_efforts: &["low", "medium", "high", "xhigh"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gpt-4o",
            context_window: 128_000,
            max_output_tokens: 16_384,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "o3",
            context_window: 200_000,
            max_output_tokens: 100_000,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "o4-mini",
            context_window: 200_000,
            max_output_tokens: 100_000,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "gpt-4.1",
            context_window: 1_047_576,
            max_output_tokens: 32_768,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
    ];

    /// Data-driven descriptor for an OpenAI-compatible provider preset.
    #[derive(Debug, Clone, Copy)]
    pub(crate) struct OpenAiPresetDescriptor {
        pub name: &'static str,
        pub display_name: &'static str,
        pub endpoint: &'static str,
        pub host: &'static str,
        pub extra_headers: &'static [(&'static str, &'static str)],
        pub models: &'static [&'static str],
        pub baseline_specs: &'static [BaselineModelSpec],
        /// Hidden from the UI / `supported_providers()` when deprecated, while
        /// keeping executor/keyring compatibility for existing users.
        pub deprecated: bool,
    }

    /// OpenAI-compatible provider identities sharing [`crate::infrastructure::providers::openai::OpenAiExecutor`].
    ///
    /// Curated hardcoded model shortlists (DATABASE.md §7.5); `MODELS[0]` is the
    /// provider default consumed by the selection surface. Pricing inherits the
    /// shared policy rate.
    ///
    /// Keep rule (smoke-gated, 2026-09-12): an ID stays listed iff a live POST to
    /// the provider's `chat/completions` endpoint returns chat 2xx for it; an ID
    /// is agent-usable iff the tools leg returns 2xx. IDs that return 429 on both
    /// legs stay listed (rate-limited, not dead) only when explicitly noted;
    /// anything failing the chat leg is dropped, never re-added from the catalog.
    ///
    /// 1.2.3 (2026-09-13): OpenRouter list re-gated — dropped `minimax-m3:free`,
    /// `minimax-m2.7:free`, `glm-5.2:free` (chat 404) and `ultra-550b-a55b:free`
    /// (no HTTP response twice); added four live-proven chat+tools 200 IDs.
    /// xKiro list untouched (all 8 chat 404, no live replacements proven).
    pub(crate) const XKIRO_NAME: &str = "xkiro";
    pub(crate) const XKIRO_DISPLAY_NAME: &str = "xKiro";
    pub(crate) const XKIRO_ENDPOINT: &str = "https://api.xkiro.com/v1/chat/completions";
    pub(crate) const XKIRO_MODELS: &[&str] = &[
        "deepseek/deepseek-v4-flash",
        "qwen/qwen3.5-omni-plus:free",
        "minimax/minimax-m3:free",
        "minimax/minimax-m2.7:free",
        "qwen/qwen3.5-plus:free",
        "qwen/qwen3.6-plus:free",
        "qwen/qwen3.7-plus:free",
        "deepseek/deepseek-v4-pro",
    ];
    pub(crate) const OPENROUTER_NAME: &str = "openrouter";
    pub(crate) const OPENROUTER_DISPLAY_NAME: &str = "OpenRouter";
    pub(crate) const OPENROUTER_ENDPOINT: &str = "https://openrouter.ai/api/v1/chat/completions";
    pub(crate) const OPENROUTER_HEADERS: &[(&str, &str)] = &[
        ("HTTP-Referer", "https://github.com/sshdw/Nexora"),
        ("X-Title", "Nexora"),
    ];
    pub(crate) const OPENROUTER_MODELS: &[&str] = &[
        "inclusionai/ling-3.0-flash-fin:free",
        "nvidia/nemotron-3.5-lightning:free",
        "nvidia/nemotron-3-super-120b-a12b:free",
        "cohere/north-mini-code:free",
        "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
        "inclusionai/ling-3.0-flash-sante:free",
        "inclusionai/ling-3.0-flash-vl:free",
        "liquid/lfm-2.5-2.6b:free",
    ];
    pub(crate) const NVIDIA_NAME: &str = "nvidia";
    pub(crate) const NVIDIA_DISPLAY_NAME: &str = "NVIDIA NIM";
    pub(crate) const NVIDIA_ENDPOINT: &str = "https://integrate.api.nvidia.com/v1/chat/completions";
    pub(crate) const NVIDIA_MODELS: &[&str] = &[
        "nvidia/nemotron-3-super-120b-a12b",
        "nvidia/nemotron-3-ultra-550b-a55b",
        "meta/llama-3.2-11b-vision-instruct",
        "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
        "openai/gpt-oss-20b",
    ];
    const NVIDIA_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "nvidia/nemotron-3-super-120b-a12b",
            context_window: 131_072,
            max_output_tokens: 16_384,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "nvidia/nemotron-3-ultra-550b-a55b",
            context_window: 131_072,
            max_output_tokens: 16_384,
            // Hosted NIM exposes `medium`/`high` (no `low`; `none` is not an encodable effort enum here).
            supported_efforts: &["medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "meta/llama-3.2-11b-vision-instruct",
            context_window: 131_072,
            max_output_tokens: 8_192,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
            context_window: 131_072,
            max_output_tokens: 16_384,
            // Hosted NIM uses `reasoning_budget`, not named `low`/`medium`/`high` efforts.
            supported_efforts: &[],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "openai/gpt-oss-20b",
            context_window: 131_072,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
    ];
    pub(crate) const OPENCODE_ZEN_NAME: &str = "opencode_zen";
    pub(crate) const OPENCODE_ZEN_DISPLAY_NAME: &str = "OpenCode Zen";
    pub(crate) const OPENCODE_ZEN_ENDPOINT: &str = "https://opencode.ai/zen/v1/chat/completions";
    pub(crate) const OPENCODE_ZEN_MODELS: &[&str] = &[
        "ling-3.0-flash-fin-free",
        "nemotron-3-ultra-free",
        "nemotron-3.5-lightning-free",
        "big-pickle",
        "mimo-v2.5-free",
    ];

    pub(crate) const DEEPSEEK_NAME: &str = "deepseek";
    pub(crate) const DEEPSEEK_DISPLAY_NAME: &str = "DeepSeek";
    pub(crate) const DEEPSEEK_ENDPOINT: &str = "https://api.deepseek.com/v1/chat/completions";
    pub(crate) const DEEPSEEK_MODELS: &[&str] = &["deepseek-flash", "deepseek-v4-pro"];
    const DEEPSEEK_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "deepseek-flash",
            context_window: 128_000,
            max_output_tokens: 8_192,
            // Vendor supports thinking; explicit effort object and shared-budget/continuation parity defer to PR 03.
            supported_efforts: &[],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "deepseek-v4-pro",
            context_window: 128_000,
            max_output_tokens: 64_000,
            // Expose `low`/`high` only (`medium` is vendor-normalized to `high`; `max` effort defers to PR 03).
            supported_efforts: &["low", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
    ];

    pub(crate) const QWEN_NAME: &str = "qwen";
    pub(crate) const QWEN_DISPLAY_NAME: &str = "Alibaba / Qwen";
    pub(crate) const QWEN_ENDPOINT: &str =
        "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
    pub(crate) const QWEN_MODELS: &[&str] = &["qwen-max", "qwen-plus", "qwq-plus", "qwen-vl-max"];
    const QWEN_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "qwen-max",
            context_window: 128_000,
            max_output_tokens: 8_192,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "qwen-plus",
            context_window: 131_072,
            max_output_tokens: 16_384,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "qwq-plus",
            context_window: 131_072,
            max_output_tokens: 16_384,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "qwen-vl-max",
            context_window: 128_000,
            max_output_tokens: 8_192,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
    ];

    pub(crate) const ZAI_NAME: &str = "zai";
    pub(crate) const ZAI_DISPLAY_NAME: &str = "ZAI";
    pub(crate) const ZAI_ENDPOINT: &str = "https://api.z.ai/api/paas/v4/chat/completions";
    pub(crate) const ZAI_MODELS: &[&str] = &["glm-4.5", "glm-4.5-air", "glm-4-plus"];
    const ZAI_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "glm-4.5",
            context_window: 128_000,
            max_output_tokens: 96_000,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "glm-4.5-air",
            context_window: 128_000,
            max_output_tokens: 16_384,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "glm-4-plus",
            context_window: 128_000,
            max_output_tokens: 4_096,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
    ];

    pub(crate) const MINIMAX_NAME: &str = "minimax";
    pub(crate) const MINIMAX_DISPLAY_NAME: &str = "MiniMax";
    pub(crate) const MINIMAX_ENDPOINT: &str = "https://api.minimax.io/v1/chat/completions";
    pub(crate) const MINIMAX_MODELS: &[&str] = &["MiniMax-M1", "MiniMax-Text-01"];
    const MINIMAX_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "MiniMax-M1",
            context_window: 1_000_000,
            max_output_tokens: 40_000,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "MiniMax-Text-01",
            context_window: 1_000_000,
            max_output_tokens: 40_000,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
    ];

    pub(crate) const MOONSHOT_NAME: &str = "moonshot";
    pub(crate) const MOONSHOT_DISPLAY_NAME: &str = "Moonshot / Kimi";
    pub(crate) const MOONSHOT_ENDPOINT: &str = "https://api.moonshot.ai/v1/chat/completions";
    pub(crate) const MOONSHOT_MODELS: &[&str] = &[
        "kimi-k2-0711-preview",
        "kimi-thinking-preview",
        "moonshot-v1-128k",
        "moonshot-v1-128k-vision-preview",
    ];
    const MOONSHOT_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "kimi-k2-0711-preview",
            context_window: 128_000,
            max_output_tokens: 16_384,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "kimi-thinking-preview",
            context_window: 128_000,
            max_output_tokens: 16_384,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "moonshot-v1-128k",
            context_window: 128_000,
            max_output_tokens: 8_192,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "moonshot-v1-128k-vision-preview",
            context_window: 128_000,
            max_output_tokens: 8_192,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
    ];

    pub(crate) const GROQ_NAME: &str = "groq";
    pub(crate) const GROQ_DISPLAY_NAME: &str = "Groq";
    pub(crate) const GROQ_ENDPOINT: &str = "https://api.groq.com/openai/v1/chat/completions";
    pub(crate) const GROQ_MODELS: &[&str] = &[
        "llama-3.3-70b-versatile",
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
        "qwen/qwen3-32b",
        "llama-3.1-8b-instant",
    ];
    const GROQ_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "llama-3.3-70b-versatile",
            context_window: 131_072,
            max_output_tokens: 32_768,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "openai/gpt-oss-120b",
            context_window: 131_072,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "openai/gpt-oss-20b",
            context_window: 131_072,
            max_output_tokens: 65_536,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "qwen/qwen3-32b",
            context_window: 131_072,
            max_output_tokens: 40_960,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "llama-3.1-8b-instant",
            context_window: 131_072,
            max_output_tokens: 8_192,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
    ];

    pub(crate) const XAI_NAME: &str = "xai";
    pub(crate) const XAI_DISPLAY_NAME: &str = "xAI";
    pub(crate) const XAI_ENDPOINT: &str = "https://api.x.ai/v1/chat/completions";
    pub(crate) const XAI_MODELS: &[&str] = &["grok-3", "grok-3-mini", "grok-4.7"];
    const XAI_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "grok-3",
            context_window: 131_072,
            max_output_tokens: 32_768,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "grok-3-mini",
            context_window: 131_072,
            max_output_tokens: 32_768,
            supported_efforts: &["low", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "grok-4.7",
            context_window: 256_000,
            max_output_tokens: 65_536,
            // xAI model card confirms `xhigh`, forwarded unmodified via Chat Completions `reasoning_effort`.
            supported_efforts: &["low", "medium", "high", "xhigh"],
            supports_thinking: true,
            supports_attachments: true,
            supports_tools: true,
        },
    ];

    pub(crate) const MISTRAL_NAME: &str = "mistral";
    pub(crate) const MISTRAL_DISPLAY_NAME: &str = "Mistral";
    pub(crate) const MISTRAL_ENDPOINT: &str = "https://api.mistral.ai/v1/chat/completions";
    pub(crate) const MISTRAL_MODELS: &[&str] = &[
        "mistral-large-latest",
        "magistral-medium-latest",
        "codestral-latest",
        "pixtral-large-latest",
    ];
    const MISTRAL_SPECS: &[BaselineModelSpec] = &[
        BaselineModelSpec {
            model: "mistral-large-latest",
            context_window: 131_072,
            max_output_tokens: 16_384,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "magistral-medium-latest",
            context_window: 128_000,
            max_output_tokens: 40_960,
            supported_efforts: &["low", "medium", "high"],
            supports_thinking: true,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "codestral-latest",
            context_window: 256_000,
            max_output_tokens: 32_768,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: false,
            supports_tools: true,
        },
        BaselineModelSpec {
            model: "pixtral-large-latest",
            context_window: 131_072,
            max_output_tokens: 16_384,
            supported_efforts: &[],
            supports_thinking: false,
            supports_attachments: true,
            supports_tools: true,
        },
    ];

    /// Single data-driven descriptor table for all curated OpenAI-compatible presets.
    pub(crate) const OPENAI_COMPAT_PRESETS: &[OpenAiPresetDescriptor] = &[
        OpenAiPresetDescriptor {
            name: XKIRO_NAME,
            display_name: XKIRO_DISPLAY_NAME,
            endpoint: XKIRO_ENDPOINT,
            host: "api.xkiro.com",
            extra_headers: &[],
            models: XKIRO_MODELS,
            baseline_specs: &[],
            deprecated: true,
        },
        OpenAiPresetDescriptor {
            name: OPENROUTER_NAME,
            display_name: OPENROUTER_DISPLAY_NAME,
            endpoint: OPENROUTER_ENDPOINT,
            host: "openrouter.ai",
            extra_headers: OPENROUTER_HEADERS,
            models: OPENROUTER_MODELS,
            baseline_specs: &[],
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: NVIDIA_NAME,
            display_name: NVIDIA_DISPLAY_NAME,
            endpoint: NVIDIA_ENDPOINT,
            host: "integrate.api.nvidia.com",
            extra_headers: &[],
            models: NVIDIA_MODELS,
            baseline_specs: NVIDIA_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: OPENCODE_ZEN_NAME,
            display_name: OPENCODE_ZEN_DISPLAY_NAME,
            endpoint: OPENCODE_ZEN_ENDPOINT,
            host: "opencode.ai",
            extra_headers: &[],
            models: OPENCODE_ZEN_MODELS,
            baseline_specs: &[],
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: DEEPSEEK_NAME,
            display_name: DEEPSEEK_DISPLAY_NAME,
            endpoint: DEEPSEEK_ENDPOINT,
            host: "api.deepseek.com",
            extra_headers: &[],
            models: DEEPSEEK_MODELS,
            baseline_specs: DEEPSEEK_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: QWEN_NAME,
            display_name: QWEN_DISPLAY_NAME,
            endpoint: QWEN_ENDPOINT,
            host: "dashscope.aliyuncs.com",
            extra_headers: &[],
            models: QWEN_MODELS,
            baseline_specs: QWEN_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: ZAI_NAME,
            display_name: ZAI_DISPLAY_NAME,
            endpoint: ZAI_ENDPOINT,
            host: "api.z.ai",
            extra_headers: &[],
            models: ZAI_MODELS,
            baseline_specs: ZAI_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: MINIMAX_NAME,
            display_name: MINIMAX_DISPLAY_NAME,
            endpoint: MINIMAX_ENDPOINT,
            host: "api.minimax.io",
            extra_headers: &[],
            models: MINIMAX_MODELS,
            baseline_specs: MINIMAX_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: MOONSHOT_NAME,
            display_name: MOONSHOT_DISPLAY_NAME,
            endpoint: MOONSHOT_ENDPOINT,
            host: "api.moonshot.ai",
            extra_headers: &[],
            models: MOONSHOT_MODELS,
            baseline_specs: MOONSHOT_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: GROQ_NAME,
            display_name: GROQ_DISPLAY_NAME,
            endpoint: GROQ_ENDPOINT,
            host: "api.groq.com",
            extra_headers: &[],
            models: GROQ_MODELS,
            baseline_specs: GROQ_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: XAI_NAME,
            display_name: XAI_DISPLAY_NAME,
            endpoint: XAI_ENDPOINT,
            host: "api.x.ai",
            extra_headers: &[],
            models: XAI_MODELS,
            baseline_specs: XAI_SPECS,
            deprecated: false,
        },
        OpenAiPresetDescriptor {
            name: MISTRAL_NAME,
            display_name: MISTRAL_DISPLAY_NAME,
            endpoint: MISTRAL_ENDPOINT,
            host: "api.mistral.ai",
            extra_headers: &[],
            models: MISTRAL_MODELS,
            baseline_specs: MISTRAL_SPECS,
            deprecated: false,
        },
    ];

    /// Look up a curated OpenAI-compatible preset descriptor by internal name.
    #[must_use]
    pub(crate) fn find_preset(name: &str) -> Option<&'static OpenAiPresetDescriptor> {
        OPENAI_COMPAT_PRESETS
            .iter()
            .find(|preset| preset.name == name)
    }

    /// Look up a baseline capability spec for `(connection_id, model_id)`.
    #[must_use]
    pub(crate) fn find_preset_model_spec(
        connection_id: &str,
        model_id: &str,
    ) -> Option<&'static BaselineModelSpec> {
        find_preset(connection_id)?
            .baseline_specs
            .iter()
            .find(|spec| spec.model == model_id)
    }

    /// Look up a baseline capability spec across native (`openai`, `anthropic`,
    /// `gemini`) and curated OpenAI-compatible preset catalogs.
    #[must_use]
    pub(crate) fn find_builtin_model_spec(
        connection_id: &str,
        model_id: &str,
    ) -> Option<&'static BaselineModelSpec> {
        match connection_id {
            PROVIDER_NAME => OPENAI_SPECS.iter().find(|spec| spec.model == model_id),
            "anthropic" => super::anthropic::ANTHROPIC_SPECS
                .iter()
                .find(|spec| spec.model == model_id),
            super::gemini::PROVIDER_NAME => super::gemini::GEMINI_SPECS
                .iter()
                .find(|spec| spec.model == model_id),
            other => find_preset_model_spec(other, model_id),
        }
    }

    /// Look up a baseline context window by model ID across all presets.
    #[must_use]
    pub(crate) fn preset_model_context_limit(model_id: &str) -> Option<u64> {
        for preset in OPENAI_COMPAT_PRESETS {
            if let Some(spec) = preset.baseline_specs.iter().find(|s| s.model == model_id) {
                return Some(u64::from(spec.context_window));
            }
            if preset.models.contains(&model_id) {
                return Some(128_000);
            }
        }
        None
    }

    /// User-configured OpenAI-compatible endpoint identity (DATABASE.md §7.5).
    ///
    /// Unlike the curated providers above, this entry carries no hardcoded model
    /// shortlist: the base URL, model, organization, and extra headers come from
    /// the user's own configuration (persisted as plain settings), while the API
    /// key lives only in the OS keyring under this name (ARCHITECTURE.md §12).
    /// The endpoint speaks the OpenAI Chat Completions wire shape through the
    /// shared [`crate::infrastructure::providers::openai::OpenAiExecutor`].
    pub(crate) const COMPAT_NAME: &str = "openai_compat";
    /// User-facing label for the configurable endpoint.
    pub(crate) const COMPAT_DISPLAY_NAME: &str = "OpenAI Compatible";
}

/// Endpoint-specific partial capability facts for ChatGPT subscription
/// (`chatgpt_subscription` Responses API).
///
/// Anchors verified namespace tool-calling support for supported ordinary
/// subscription slugs without inventing numeric context windows, output caps,
/// or graded effort levels from the OpenAI API catalog.
pub(crate) mod chatgpt_plan {
    pub(crate) const VERIFIED_TOOL_MODELS: &[&str] =
        &["gpt-5", "gpt-4o", "o3", "o4-mini", "gpt-4.1"];

    #[must_use]
    pub(crate) fn find_plan_tool_baseline(model_id: &str) -> Option<bool> {
        VERIFIED_TOOL_MODELS.contains(&model_id).then_some(true)
    }
}

/// Dedicated local model runtime identities (Stage 12).
///
/// Each local runtime carries its own internal provider name, display label,
/// default loopback base URL (when applicable), and `is_local = true` flag.
/// Models are discovered dynamically at runtime in the application layer —
/// never hardcoded here and never placed in `crates/nexora-core`.
pub(crate) mod local {
    pub(crate) const OLLAMA_NAME: &str = "ollama";
    pub(crate) const OLLAMA_DISPLAY_NAME: &str = "Ollama";
    pub(crate) const OLLAMA_DEFAULT_BASE_URL: &str = "http://127.0.0.1:11434";

    pub(crate) const LMSTUDIO_NAME: &str = "lmstudio";
    pub(crate) const LMSTUDIO_DISPLAY_NAME: &str = "LM Studio";
    pub(crate) const LMSTUDIO_DEFAULT_BASE_URL: &str = "http://127.0.0.1:1234";

    pub(crate) const LLAMACPP_NAME: &str = "llama_cpp";
    pub(crate) const LLAMACPP_DISPLAY_NAME: &str = "llama.cpp";
    pub(crate) const LLAMACPP_DEFAULT_BASE_URL: &str = "http://127.0.0.1:8080";

    pub(crate) const LOCAL_OPENAI_COMPAT_NAME: &str = "local_openai_compatible";
    pub(crate) const LOCAL_OPENAI_COMPAT_DISPLAY_NAME: &str = "Local OpenAI Compatible";

    /// Static descriptor for a dedicated local model runtime identity.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) struct LocalProviderDescriptor {
        pub name: &'static str,
        pub display_name: &'static str,
        pub default_base_url: Option<&'static str>,
        pub default_port: Option<u16>,
        pub is_local: bool,
    }

    /// All dedicated local model runtime identities supported by Nexora.
    pub(crate) const LOCAL_PROVIDERS: &[LocalProviderDescriptor] = &[
        LocalProviderDescriptor {
            name: OLLAMA_NAME,
            display_name: OLLAMA_DISPLAY_NAME,
            default_base_url: Some(OLLAMA_DEFAULT_BASE_URL),
            default_port: Some(11434),
            is_local: true,
        },
        LocalProviderDescriptor {
            name: LMSTUDIO_NAME,
            display_name: LMSTUDIO_DISPLAY_NAME,
            default_base_url: Some(LMSTUDIO_DEFAULT_BASE_URL),
            default_port: Some(1234),
            is_local: true,
        },
        LocalProviderDescriptor {
            name: LLAMACPP_NAME,
            display_name: LLAMACPP_DISPLAY_NAME,
            default_base_url: Some(LLAMACPP_DEFAULT_BASE_URL),
            default_port: Some(8080),
            is_local: true,
        },
        LocalProviderDescriptor {
            name: LOCAL_OPENAI_COMPAT_NAME,
            display_name: LOCAL_OPENAI_COMPAT_DISPLAY_NAME,
            default_base_url: None,
            default_port: None,
            is_local: true,
        },
    ];

    /// Look up a dedicated local provider descriptor by internal name.
    #[must_use]
    pub(crate) fn find_local_provider(name: &str) -> Option<&'static LocalProviderDescriptor> {
        LOCAL_PROVIDERS
            .iter()
            .find(|descriptor| descriptor.name == name)
    }

    /// True when `name` is one of the dedicated local provider identities.
    #[must_use]
    pub(crate) fn is_local_provider(name: &str) -> bool {
        find_local_provider(name).is_some_and(|descriptor| descriptor.is_local)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use nexora_core::provider::ReasoningEffort;

    use super::*;

    #[test]
    fn reviewed_pr01_effort_and_thinking_corrections_are_pinned() {
        let haiku = openai::find_builtin_model_spec("anthropic", "claude-haiku-4-5-20251001")
            .expect("anthropic haiku spec");
        assert!(haiku.supports_thinking);
        assert!(haiku.supported_efforts.is_empty());
        assert_eq!(haiku.context_window, 200_000);
        assert_eq!(haiku.max_output_tokens, 64_000);

        let gemini_lite = openai::find_builtin_model_spec("gemini", "gemini-2.5-flash-lite")
            .expect("gemini 2.5 flash-lite spec");
        assert!(gemini_lite.supports_thinking);
        assert!(gemini_lite.supported_efforts.is_empty());
        assert_eq!(gemini_lite.context_window, 1_048_576);
        assert_eq!(gemini_lite.max_output_tokens, 65_536);

        let nim_ultra =
            openai::find_builtin_model_spec("nvidia", "nvidia/nemotron-3-ultra-550b-a55b")
                .expect("nvidia ultra spec");
        assert!(nim_ultra.supports_thinking);
        assert_eq!(nim_ultra.supported_efforts, &["medium", "high"]);
        assert_eq!(nim_ultra.context_window, 131_072);
        assert_eq!(nim_ultra.max_output_tokens, 16_384);
        assert!(!nim_ultra.supports_attachments);

        let nim_nano = openai::find_builtin_model_spec(
            "nvidia",
            "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
        )
        .expect("nvidia nano omni spec");
        assert!(nim_nano.supports_thinking);
        assert!(nim_nano.supported_efforts.is_empty());
        assert_eq!(nim_nano.context_window, 131_072);
        assert_eq!(nim_nano.max_output_tokens, 16_384);
        assert!(nim_nano.supports_attachments);

        let ds_flash = openai::find_builtin_model_spec("deepseek", "deepseek-flash")
            .expect("deepseek flash spec");
        assert!(ds_flash.supports_thinking);
        assert!(ds_flash.supported_efforts.is_empty());
        assert_eq!(ds_flash.context_window, 128_000);
        assert_eq!(ds_flash.max_output_tokens, 8_192);
        assert!(!ds_flash.supports_attachments);

        let ds_pro = openai::find_builtin_model_spec("deepseek", "deepseek-v4-pro")
            .expect("deepseek v4 pro spec");
        assert!(ds_pro.supports_thinking);
        assert_eq!(ds_pro.supported_efforts, &["low", "high"]);
        assert_eq!(ds_pro.context_window, 128_000);
        assert_eq!(ds_pro.max_output_tokens, 64_000);
        assert!(!ds_pro.supports_attachments);

        let grok47 = openai::find_builtin_model_spec("xai", "grok-4.7").expect("grok-4.7 spec");
        assert!(grok47.supports_thinking);
        assert_eq!(
            grok47.supported_efforts,
            &["low", "medium", "high", "xhigh"]
        );
        assert_eq!(grok47.context_window, 256_000);
        assert_eq!(grok47.max_output_tokens, 65_536);
        assert!(grok47.supports_attachments);
    }

    #[test]
    fn direct_only_gemini_baselines_resolve_without_shortlist_or_rate_promotion() {
        for model in ["gemini-3.5-flash-lite", "gemini-3.8-flash"] {
            let spec = openai::find_builtin_model_spec("gemini", model)
                .unwrap_or_else(|| panic!("expected direct-only Gemini spec for {model}"));
            assert_eq!(spec.context_window, 1_048_576);
            assert_eq!(spec.max_output_tokens, 65_536);
            assert_eq!(spec.supported_efforts, &["low", "medium", "high"]);
            assert!(spec.supports_thinking);
            assert!(spec.supports_attachments);
            assert!(spec.supports_tools);
            assert!(
                !gemini::SUPPORTED_MODELS.contains(&model),
                "{model} must not be promoted into Gemini SUPPORTED_MODELS"
            );
            assert!(
                !gemini::GEMINI_LITE_MODELS.contains(&model),
                "{model} must not be added to GEMINI_LITE_MODELS"
            );
            assert!(
                !gemini::MODEL_RATES.iter().any(|(id, _, _)| *id == model),
                "{model} must not invent a model-only rate"
            );
        }
    }

    #[test]
    fn all_baseline_specs_have_unique_keys_and_encodable_efforts() {
        let mut all_groups: Vec<(&str, &[BaselineModelSpec])> = vec![
            (openai::PROVIDER_NAME, openai::OPENAI_SPECS),
            ("anthropic", anthropic::ANTHROPIC_SPECS),
            (gemini::PROVIDER_NAME, gemini::GEMINI_SPECS),
        ];
        for preset in openai::OPENAI_COMPAT_PRESETS {
            all_groups.push((preset.name, preset.baseline_specs));
        }

        let mut seen: BTreeSet<(&str, &str)> = BTreeSet::new();
        for (provider, specs) in all_groups {
            for spec in specs {
                assert!(
                    seen.insert((provider, spec.model)),
                    "duplicate BaselineModelSpec for ({provider}, {})",
                    spec.model
                );
                assert!(
                    spec.context_window > 0,
                    "{provider}/{} context_window",
                    spec.model
                );
                assert!(
                    spec.max_output_tokens > 0,
                    "{provider}/{} max_output_tokens",
                    spec.model
                );
                for effort in spec.supported_efforts {
                    assert!(
                        ReasoningEffort::parse(effort).is_some(),
                        "unencodable effort '{effort}' on {provider}/{}",
                        spec.model
                    );
                }
            }
        }
    }

    #[test]
    fn xkiro_stays_deprecated_and_local_providers_carry_no_static_models() {
        let xkiro = openai::find_preset("xkiro").expect("xkiro preset retained for compatibility");
        assert!(xkiro.deprecated);

        let local_names: Vec<&str> = local::LOCAL_PROVIDERS.iter().map(|d| d.name).collect();
        assert_eq!(
            local_names,
            vec!["ollama", "lmstudio", "llama_cpp", "local_openai_compatible"]
        );
        for desc in local::LOCAL_PROVIDERS {
            assert!(desc.is_local);
            if desc.name == "local_openai_compatible" {
                assert_eq!(desc.default_base_url, None);
                assert_eq!(desc.default_port, None);
            } else {
                assert!(desc.default_base_url.is_some());
                assert!(desc.default_port.is_some());
            }
        }

        for slug in ["gpt-5", "gpt-4o", "o3", "o4-mini", "gpt-4.1"] {
            assert_eq!(chatgpt_plan::find_plan_tool_baseline(slug), Some(true));
        }
        assert_eq!(
            chatgpt_plan::find_plan_tool_baseline("custom-unlisted-plan-slug"),
            None
        );
    }
}
