//! Google Gemini provider integration: a concrete [`ProviderExecutor`]
//! (ROADMAP.md Phase 3 вЂ” AI Providers; ARCHITECTURE.md В§7).
//!
//! Translates the provider-independent [`AiRequest`] into a non-streaming
//! Google AI Studio `generateContent` request (`models.generateContent`,
//! `https://generativelanguage.googleapis.com/v1beta`), sends it over HTTPS
//! using the crate's HTTP facility (`reqwest`), and normalizes the response
//! into the provider-independent [`AiResponse`].
//!
//! Isolation: every Gemini-specific wire type lives in this module. Nothing
//! Gemini-specific crosses the boundary; the caller only ever sees
//! [`AiRequest`]/[`AiResponse`]/[`ExecutorError`] (the contract lives in
//! `nexora_core::provider`, NEX-ARCH-002).
//!
//! # Gemini-specific contract notes
//!
//! - **Authentication:** Gemini accepts the API key in the `x-goog-api-key`
//!   header (Google AI Studio API key). The credential is placed only in that
//!   header via `reqwest`, never in the body or URL.
//! - **Endpoint shape:** `generateContent` embeds the model in the path
//!   (`{base}/models/{model}:generateContent`), so the caller-supplied model
//!   (FR-004 model selection) is never a body field вЂ” it selects both the
//!   endpoint and the model used for the request.
//! - **Roles:** Gemini contents use the roles `user` and `model` (not
//!   `assistant`). Instructions are routed through the top-level
//!   `systemInstruction` parameter rather than a `system` content entry, so
//!   [`AiRole::System`] is mapped to that field and never emitted as a
//!   `user`/`model` message. The response model is reported from the
//!   `modelVersion` field when present, falling back to the requested model.
//!
//! # Security (ARCHITECTURE.md В§9, В§11, В§12)
//!
//! - The credential is supplied by the caller for the duration of the call
//!   only; it is never persisted, logged, or returned.
//! - The credential is sent only in the `x-goog-api-key` header via `reqwest`,
//!   never in the body or URL.
//! - Failed responses are read and classified by HTTP status **plus the
//!   `Retry-After` header and common JSON body shapes**; only the failure
//!   *category* ever reaches an error or log — never the credential, the
//!   request payload, or raw body text.
//! - All failures collapse to the single provider-independent
//!   [`ExecutorError::Failure`]; the internal [`GeminiError`] classification
//!   (authentication, invalid request, provider/network, unexpected response) is
//!   recorded in the logs by category only.

// The module docs reference product/brand names (Gemini, Google AI Studio,
// generateContent) that the `doc_markdown` pedantic lint flags as needing
// backticks. Allow it locally.
#![allow(clippy::doc_markdown)]

use nexora_core::provider::{
    AiAttachmentPayload, AiMessage, AiRequest, AiResponse, AiRole, CancellationToken,
    ExecutorError, ProviderExecutor, StreamEvent, TokenUsage, ToolCall,
};
// `AiAttachment`, `ToolDefinition`, and `AiToolResult` are referenced only by
// this module's unit tests.
#[cfg(test)]
use nexora_core::provider::{AiAttachment, AiToolResult, ModelConfig, ToolDefinition};

use super::transport::{
    Credential, HttpClient, PostOutcome, PostRequest, StreamOutcome, StreamPostError,
};

use serde::{Deserialize, Serialize};

/// Google AI Studio (Gemini API) base URL root, without the per-model
/// `generateContent` path (the model is appended per request).
const ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta";

// AC-302: the Gemini catalog consts (provider name and display label,
// supported model list, lite-window subset, rate table) moved verbatim to
// `catalog.rs`. The paths here are re-exports so every existing consumer
// path (`gemini::SUPPORTED_MODELS`, ...) keeps compiling unchanged.
pub(crate) use super::catalog::gemini::{
    GEMINI_LITE_MODELS, MODEL_RATES, PROVIDER_DISPLAY_NAME, PROVIDER_NAME, SUPPORTED_MODELS,
};

/// Look up the estimated rate for a native Gemini model ID.
///
/// Returns `None` for unknown IDs — never a guessed rate.
#[must_use]
pub(crate) fn rate_for_model(model: &str) -> Option<(u64, u64)> {
    MODEL_RATES
        .iter()
        .find(|(name, _, _)| *name == model)
        .map(|(_, input, output)| (*input, *output))
}

/// Concrete [`ProviderExecutor`] for Google Gemini.
///
/// Stateless over the shared cancellable transport client so connections
/// are pooled across requests; the per-request credential and request payload
/// are passed into each [`ProviderExecutor::execute`] call and dropped on
/// return.
pub(crate) struct GeminiExecutor {
    client: HttpClient,
    endpoint: String,
}

impl GeminiExecutor {
    /// Create an executor targeting the Google AI Studio production endpoint.
    pub(crate) fn new() -> Self {
        Self::with_endpoint(ENDPOINT.to_string())
    }

    /// Create an executor targeting an explicit `endpoint` base (used by tests
    /// to exercise the full request/response path without a live Google
    /// service; the per-model `generateContent` path is appended by `send`).
    fn with_endpoint(endpoint: String) -> Self {
        Self {
            client: HttpClient::new(),
            endpoint,
        }
    }

    /// Translate, send, and normalize one request.
    ///
    /// Returns a provider-independent [`AiResponse`] on success, or a
    /// classified [`GeminiError`] describing the failure category.
    fn run(
        &self,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
    ) -> Result<AiResponse, GeminiError> {
        let body = generate_content_request(request)?;
        let wire = serde_json::to_vec(&body).map_err(|_| GeminiError::UnexpectedResponse)?;
        let outcome = self
            .client
            .post(
                token,
                &PostRequest {
                    url: generate_content_url(&self.endpoint, &request.model),
                    credential: Credential::Header {
                        name: "x-goog-api-key",
                        value: credential,
                    },
                    extra_headers: &[],
                    extra_headers_owned: &[],
                    body: &wire,
                    timeout: request.request_timeout,
                },
            )
            .map_err(|err| {
                if matches!(err, ExecutorError::Cancelled) {
                    GeminiError::Cancelled
                } else {
                    GeminiError::Network
                }
            })?;
        match outcome {
            PostOutcome::Success(bytes) => {
                let response: GenerateContentResponse =
                    serde_json::from_slice(&bytes).map_err(|_| GeminiError::UnexpectedResponse)?;
                to_ai_response(response, &request.model)
            }
            PostOutcome::Failure(snapshot) => {
                if snapshot.is_context_length_exceeded {
                    Err(GeminiError::ContextLengthExceeded)
                } else {
                    Err(classify_status(snapshot.status, snapshot.retry_after_secs))
                }
            }
        }
    }

    fn run_stream(
        &self,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
        on_event: &dyn Fn(StreamEvent),
    ) -> Result<AiResponse, GeminiError> {
        let body = generate_content_request(request)?;
        let wire = serde_json::to_vec(&body).map_err(|_| GeminiError::UnexpectedResponse)?;
        let mut acc = GeminiStreamAccumulator::new(&request.model);
        let outcome = self.client.post_stream(
            token,
            &PostRequest {
                url: stream_generate_content_url(&self.endpoint, &request.model),
                credential: Credential::Header {
                    name: "x-goog-api-key",
                    value: credential,
                },
                extra_headers: &[],
                extra_headers_owned: &[],
                body: &wire,
                timeout: request.request_timeout,
            },
            &mut |frame| {
                let data = frame.data.trim();
                if data.is_empty() || data == "[DONE]" {
                    return Ok(());
                }
                let chunk: GenerateContentResponse =
                    serde_json::from_str(data).map_err(|_| GeminiError::UnexpectedResponse)?;
                acc.apply_chunk(chunk, on_event)
            },
        );
        match outcome {
            Ok(StreamOutcome::Completed) => acc.finish(),
            Ok(StreamOutcome::Failure(snapshot)) => {
                if snapshot.is_context_length_exceeded {
                    Err(GeminiError::ContextLengthExceeded)
                } else {
                    Err(classify_status(snapshot.status, snapshot.retry_after_secs))
                }
            }
            Err(StreamPostError::Transport(ExecutorError::Cancelled)) => {
                Err(GeminiError::Cancelled)
            }
            Err(StreamPostError::Transport(_)) => Err(GeminiError::Network),
            Err(StreamPostError::Handler(err)) => Err(err),
        }
    }

    fn map_error(error: GeminiError) -> ExecutorError {
        // Record only the classification category; never the credential
        // or request payload (ARCHITECTURE.md §9, §11).
        log::warn!("gemini request failed: {error}");
        match error {
            GeminiError::InvalidRequest => ExecutorError::InvalidRequest,
            GeminiError::ContextLengthExceeded => ExecutorError::ContextLengthExceeded,
            GeminiError::Authentication => ExecutorError::Authentication,
            GeminiError::PaymentRequired => ExecutorError::PaymentRequired,
            GeminiError::Network => ExecutorError::Network,
            GeminiError::RateLimited { retry_after_secs } => {
                ExecutorError::RateLimited { retry_after_secs }
            }
            GeminiError::ProviderUnavailable => ExecutorError::ProviderUnavailable,
            GeminiError::UnexpectedResponse => ExecutorError::UnexpectedResponse,
            GeminiError::Provider => ExecutorError::Failure,
            GeminiError::Cancelled => ExecutorError::Cancelled,
        }
    }
}

impl ProviderExecutor for GeminiExecutor {
    fn execute(
        &self,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
    ) -> Result<AiResponse, ExecutorError> {
        self.run(request, credential, token)
            .map_err(Self::map_error)
    }

    fn execute_stream_events(
        &self,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
        on_event: &dyn Fn(StreamEvent),
    ) -> Result<AiResponse, ExecutorError> {
        self.run_stream(request, credential, token, on_event)
            .map_err(Self::map_error)
    }
}

/// Gemini `generateContent` request body, mapped from the provider-independent
/// [`AiRequest`].
///
/// `systemInstruction` is a top-level Gemini-specific parameter and is omitted
/// (via `skip_serializing_if`) when no system message is present, so the wire
/// shape matches Gemini's contract in both cases.
///
/// `tools` carries Gemini-native function declarations only when
/// `AiRequest.tools` is non-empty; an empty list is omitted entirely to keep
/// the wire payload byte-compatible with plain chat.
///
/// Crate-visible alongside [`generate_content_request`] so the shared tool
/// definitions can pin their wire reduction from the application side
/// (NEX-ARCH-002).
#[derive(Debug, Serialize)]
pub(crate) struct GenerateContentRequest {
    contents: Vec<GeminiContent>,
    #[serde(rename = "systemInstruction", skip_serializing_if = "Option::is_none")]
    system_instruction: Option<SystemInstruction>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    tools: Vec<GeminiTool>,
    #[serde(
        rename = "generationConfig",
        skip_serializing_if = "Option::is_none",
        default
    )]
    generation_config: Option<GeminiGenerationConfig>,
}

#[derive(Debug, Serialize)]
struct GeminiGenerationConfig {
    #[serde(rename = "maxOutputTokens", skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<u32>,
    #[serde(
        rename = "thinkingConfig",
        skip_serializing_if = "Option::is_none",
        default
    )]
    thinking_config: Option<GeminiThinkingConfig>,
}

#[derive(Debug, Serialize)]
struct GeminiThinkingConfig {
    #[serde(rename = "thinkingLevel")]
    thinking_level: &'static str,
}

/// Gemini-native tool container (`tools` array element).
///
/// The `generateContent` REST contract nests function declarations under
/// `tools[].functionDeclarations[]`; this struct models that single-element
/// container. All `AiRequest.tools` are emitted as one `functionDeclarations`
/// array to preserve declaration order without inventing multiple tool entries.
#[derive(Debug, Serialize)]
struct GeminiTool {
    #[serde(rename = "functionDeclarations")]
    function_declarations: Vec<GeminiFunctionDeclaration>,
}

/// Gemini-native function declaration.
///
/// Mirrors the `generateContent` declaration contract:
/// `{ "name", "description", "parameters": <JSON Schema> }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct GeminiFunctionDeclaration {
    name: String,
    description: String,
    parameters: serde_json::Value,
}

/// One Gemini `contents` entry. Only `user` and `model` roles are valid inside
/// `contents`; instructions are routed to the top-level `systemInstruction`
/// field instead.
#[derive(Debug, Serialize)]
struct GeminiContent {
    role: String,
    parts: Vec<GeminiPart>,
}

/// One Gemini content part: a text segment, an inline base64 data part
/// (images / PDFs, FR-008), a `functionCall` part, or a `functionResponse`
/// part. Chat parts set only `text`/`inline_data`; native tool round-trips
/// set `function_call`/`thought_signature` (assistant) or `function_response`
/// (tool result). Exactly one field is set per part.
#[derive(Debug, Serialize)]
struct GeminiPart {
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    /// Inline base64 payload (serialized as `inlineData`), mirroring the
    /// generateContent REST contract.
    #[serde(rename = "inlineData", skip_serializing_if = "Option::is_none")]
    inline_data: Option<GeminiInlineData>,
    /// A model tool invocation (`{functionCall: {name, args}}`).
    #[serde(rename = "functionCall", skip_serializing_if = "Option::is_none")]
    function_call: Option<GeminiRequestFunctionCall>,
    /// Provider-opaque reasoning signature returned verbatim on the model's
    /// first `functionCall` part of a turn (Gemini 3 thought signatures).
    #[serde(rename = "thoughtSignature", skip_serializing_if = "Option::is_none")]
    thought_signature: Option<String>,
    /// The result of one tool call (`{functionResponse: {name, response}}`).
    #[serde(rename = "functionResponse", skip_serializing_if = "Option::is_none")]
    function_response: Option<GeminiRequestFunctionResponse>,
}

/// Gemini-native request `functionCall` part payload.
#[derive(Debug, Serialize)]
struct GeminiRequestFunctionCall {
    name: String,
    args: serde_json::Value,
}

/// Gemini-native request `functionResponse` part payload.
#[derive(Debug, Serialize)]
struct GeminiRequestFunctionResponse {
    name: String,
    response: serde_json::Value,
}

/// Inline base64 data of one Gemini part (FR-008).
#[derive(Debug, Serialize)]
struct GeminiInlineData {
    #[serde(rename = "mimeType")]
    mime_type: String,
    data: String,
}

/// Top-level Gemini system instruction (mapped from [`AiRole::System`]).
#[derive(Debug, Serialize)]
struct SystemInstruction {
    parts: Vec<GeminiPart>,
}

/// Translate a provider-independent request into a Gemini `generateContent`
/// request.
///
/// The selected model is passed through unchanged вЂ” it is never silently
/// substituted (FR-004) вЂ” and is embedded in the endpoint path by `send`.
/// [`AiRole::System`] messages are aggregated into the top-level
/// `systemInstruction` parameter; `user` and `assistant` messages map to the
/// corresponding Gemini `contents.role` (`user`/`model`) and remain in
/// chronological order.
///
/// Crate-visible so the shared tool definitions can pin their Gemini wire
/// reduction from the application side (`agent::tools`), where the
/// definitions live.
pub(crate) fn generate_content_request(
    request: &AiRequest,
) -> Result<GenerateContentRequest, GeminiError> {
    let system = collect_system(&request.messages);
    let contents: Vec<GeminiContent> = request
        .messages
        .iter()
        .filter(|message| message.role != AiRole::System)
        .map(|message| GeminiContent {
            role: match message.role {
                // User turns and tool results are both user-role on the wire;
                // a tool result additionally carries a functionResponse part
                // (Gemini contract).
                AiRole::User | AiRole::Tool => "user",
                // System is filtered out above and mapped to the top-level
                // `systemInstruction` field by `collect_system`; this arm is
                // unreachable in practice but keeps the match exhaustive.
                AiRole::Assistant => "model",
                AiRole::System => "system",
            }
            .to_string(),
            // Chat turns render attachments per the Gemini contract; assistant
            // tool-call turns and tool results render provider-native parts.
            parts: request_parts(message),
        })
        .collect();
    let tools = if request.tools.is_empty() {
        Vec::new()
    } else {
        vec![GeminiTool {
            function_declarations: request
                .tools
                .iter()
                .map(|tool| GeminiFunctionDeclaration {
                    name: tool.name.clone(),
                    description: tool.description.clone(),
                    // Reduce the full JSON Schema to the OpenAPI subset Gemini
                    // accepts; the verbatim schema stays the shared source of
                    // truth for the other providers.
                    parameters: to_gemini_schema(&tool.parameters),
                })
                .collect(),
        }]
    };
    // An explicit output cap is independent of thinking. The provider's
    // defaults still apply when no positive cap or effort was requested.
    let config = request.model_config.as_ref();
    let max_output_tokens = config.and_then(|cfg| cfg.max_tokens).filter(|n| *n > 0);
    let thinking_config = match config.and_then(|cfg| cfg.effort.as_deref()) {
        None => None,
        Some(raw) => {
            let thinking_level = match raw {
                "low" => "LOW",
                "medium" => "MEDIUM",
                "high" => "HIGH",
                _ => return Err(GeminiError::InvalidRequest),
            };
            Some(GeminiThinkingConfig { thinking_level })
        }
    };
    let generation_config = (max_output_tokens.is_some() || thinking_config.is_some()).then_some(
        GeminiGenerationConfig {
            max_output_tokens,
            thinking_config,
        },
    );
    Ok(GenerateContentRequest {
        contents,
        system_instruction: system.map(|text| SystemInstruction {
            parts: vec![GeminiPart {
                text: Some(text),
                inline_data: None,
                function_call: None,
                thought_signature: None,
                function_response: None,
            }],
        }),
        tools,
        generation_config,
    })
}

/// Format a secret-free trace line for a thought signature.
///
/// Reports only presence (`present=true/false`) and byte length (`len=N`)
/// per tool call so signature flow leaves a trace in logs; the opaque value
/// itself is never formatted, logged, or returned.
fn thought_signature_trace(context: &str, index: usize, signature: Option<&String>) -> String {
    let (present, len) = match signature {
        Some(value) if !value.is_empty() => (true, value.len()),
        _ => (false, 0),
    };
    format!("gemini thought_signature {context} call={index} present={present} len={len}")
}

/// Build the Gemini parts for one request message.
///
/// Assistant agent turns with structured tool calls produce an optional text
/// part (only when narration is non-empty) followed by one `functionCall`
/// part per call, each echoing its `thought_signature` verbatim; tool-result
/// turns produce a single `functionResponse` part. All other turns fall back
/// to [`gemini_parts`] (chat path unchanged).
fn request_parts(message: &AiMessage) -> Vec<GeminiPart> {
    if message.role == AiRole::Assistant && !message.tool_calls.is_empty() {
        let mut parts = Vec::new();
        if !message.content.trim().is_empty() {
            parts.push(GeminiPart {
                text: Some(message.composed_content()),
                inline_data: None,
                function_call: None,
                thought_signature: None,
                function_response: None,
            });
        }
        for (index, call) in message.tool_calls.iter().enumerate() {
            let args = serde_json::from_str::<serde_json::Value>(&call.arguments)
                .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::default()));
            // Trace-level flow marker: presence + length only, never the value.
            log::trace!(
                "{}",
                thought_signature_trace("request", index, call.thought_signature.as_ref())
            );
            parts.push(GeminiPart {
                text: None,
                inline_data: None,
                function_call: Some(GeminiRequestFunctionCall {
                    name: call.name.clone(),
                    args,
                }),
                // Verbatim echo of the provider-opaque signature; Gemini
                // attaches it only to the first functionCall part of parallel
                // calls, so echoing each call's own value preserves that.
                thought_signature: call.thought_signature.clone(),
                function_response: None,
            });
        }
        return parts;
    }
    if message.role == AiRole::Tool {
        let result = message.tool_result.as_ref().expect("tool result present");
        return vec![GeminiPart {
            text: None,
            inline_data: None,
            function_call: None,
            thought_signature: None,
            function_response: Some(GeminiRequestFunctionResponse {
                name: result.name.clone(),
                // `{ "output": <observation> }` is the canonical response
                // object for this integration.
                response: serde_json::json!({ "output": result.content }),
            }),
        }];
    }
    gemini_parts(message)
}

/// Reduce a provider-independent JSON Schema to the subset of OpenAPI 3.0 that
/// Gemini's `functionDeclarations[].parameters` accepts.
/// Unknown keys are DROPPED, never renamed and never rejected: the wire type is
/// parsed as proto3 JSON, where any unknown field name fails the whole request.
fn to_gemini_schema(schema: &serde_json::Value) -> serde_json::Value {
    /// Keys Gemini's function-declaration `Schema` accepts (OpenAPI 3.0
    /// subset); everything else is dropped before it can reach the wire.
    const ALLOWED: [&str; 11] = [
        "type",
        "format",
        "description",
        "nullable",
        "enum",
        "properties",
        "items",
        "anyOf",
        "maxItems",
        "required",
        "propertyOrdering",
    ];

    // A non-object (null / array / scalar) is never a valid Schema object;
    // an empty Schema always is.
    let Some(object) = schema.as_object() else {
        return serde_json::json!({});
    };

    let mut reduced = serde_json::Map::new();
    for (key, value) in object {
        match key.as_str() {
            // `properties` is a map of name -> Schema; reduce every value.
            "properties" => {
                if let Some(properties) = value.as_object() {
                    let mapped: serde_json::Map<String, serde_json::Value> = properties
                        .iter()
                        .map(|(name, property)| (name.clone(), to_gemini_schema(property)))
                        .collect();
                    reduced.insert("properties".to_string(), serde_json::Value::Object(mapped));
                }
            }
            // `items` is a single Schema; a non-object form is dropped.
            "items" => {
                if value.is_object() {
                    reduced.insert("items".to_string(), to_gemini_schema(value));
                }
            }
            // `anyOf` is an array of Schemas; a non-array form is dropped.
            "anyOf" => {
                if let Some(alternatives) = value.as_array() {
                    reduced.insert(
                        "anyOf".to_string(),
                        serde_json::Value::Array(
                            alternatives.iter().map(to_gemini_schema).collect(),
                        ),
                    );
                }
            }
            // `required` survives only as a non-empty array of strings.
            "required" => {
                if let Some(required) = value.as_array() {
                    let all_strings = required.iter().all(serde_json::Value::is_string);
                    if !required.is_empty() && all_strings {
                        reduced.insert("required".to_string(), value.clone());
                    }
                }
            }
            // Plain allow-listed keys pass through verbatim.
            key if ALLOWED.contains(&key) => {
                reduced.insert(key.to_string(), value.clone());
            }
            // Unknown keys (additionalProperties, minimum, maximum, const,
            // propertyNames, $schema, $defs, ...) are dropped silently.
            _ => {}
        }
    }
    serde_json::Value::Object(reduced)
}

/// Build the Gemini parts for one message (FR-008).
///
/// One text part carries the turn content with inline text-file contents;
/// each base64 attachment additionally becomes an `inlineData` part.
fn gemini_parts(message: &AiMessage) -> Vec<GeminiPart> {
    let mut parts = vec![GeminiPart {
        text: Some(message.composed_content()),
        inline_data: None,
        function_call: None,
        thought_signature: None,
        function_response: None,
    }];
    for attachment in &message.attachments {
        let AiAttachmentPayload::Base64(data) = &attachment.payload else {
            continue;
        };
        parts.push(GeminiPart {
            text: None,
            inline_data: Some(GeminiInlineData {
                mime_type: attachment
                    .mime_type
                    .as_deref()
                    .unwrap_or("application/octet-stream")
                    .to_string(),
                data: data.clone(),
            }),
            function_call: None,
            thought_signature: None,
            function_response: None,
        });
    }
    parts
}

/// Aggregate every [`AiRole::System`] message into the Gemini top-level
/// `systemInstruction` parameter.
///
/// Gemini expects a single `systemInstruction` value; when the
/// provider-independent request carries multiple system turns they are joined
/// with a blank line. Returns [`None`] (and the parameter is omitted from the
/// wire payload) when there are no system messages.
fn collect_system(messages: &[AiMessage]) -> Option<String> {
    let combined: Vec<&str> = messages
        .iter()
        .filter(|message| message.role == AiRole::System)
        .map(|message| message.content.as_str())
        .collect();
    if combined.is_empty() {
        None
    } else {
        Some(combined.join("\n\n"))
    }
}

/// A normalized Gemini `generateContent` response.
///
/// `modelVersion` is optional: it reports the model that produced the response
/// when the service includes it, and falls back to the requested model
/// otherwise (see [`to_ai_response`]).
#[derive(Debug, Deserialize)]
struct GenerateContentResponse {
    #[serde(rename = "modelVersion")]
    model_version: Option<String>,
    #[serde(default)]
    candidates: Vec<Candidate>,
    #[serde(rename = "usageMetadata", default)]
    usage_metadata: Option<GeminiUsage>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(clippy::struct_field_names)]
struct GeminiUsage {
    #[serde(rename = "promptTokenCount", default)]
    prompt_token_count: u64,
    #[serde(rename = "candidatesTokenCount", default)]
    candidates_token_count: u64,
    #[serde(rename = "cachedContentTokenCount", default)]
    cached_content_token_count: u64,
}

/// One generation candidate from a Gemini response.
#[derive(Debug, Deserialize)]
struct Candidate {
    #[serde(default)]
    content: CandidateContent,
}

/// The `content` of a Gemini response candidate.
#[derive(Debug, Default, Deserialize)]
struct CandidateContent {
    #[serde(default)]
    parts: Vec<ResponsePart>,
}

/// One response part. Text completions produce `text` parts; non-text parts
/// (for example `inlineData`) carry no text and are skipped. Tool invocations
/// produce `functionCall` parts (`{functionCall:{name, args}}`) that may also
/// carry a provider-opaque `thoughtSignature`.
#[derive(Debug, Deserialize)]
struct ResponsePart {
    text: Option<String>,
    #[serde(default)]
    thought: Option<bool>,
    #[serde(rename = "functionCall")]
    function_call: Option<GeminiFunctionCall>,
    #[serde(rename = "thoughtSignature", default)]
    thought_signature: Option<String>,
}

/// Gemini-native function call inside a response part.
#[derive(Debug, Deserialize)]
struct GeminiFunctionCall {
    name: String,
    #[serde(default)]
    args: Option<serde_json::Value>,
}

/// Normalize a successful Gemini response into the provider-independent
/// [`AiResponse`].
///
/// Text parts are concatenated in wire order to produce `AiResponse.content`;
/// `functionCall` parts map in order to `AiResponse.tool_calls` with
/// `arguments` as a JSON string of `args`. Gemini does not assign a per-call
/// id, so this uses a deterministic index-based id `call_{n}` (`n` = zero-based
/// position among function calls in the response). A tool-only response yields
/// `content == ""`; a text-only response yields an empty `tool_calls` vector.
/// If the response contains neither extractable text nor a `functionCall`
/// (no candidates, no `parts`, no `text`/`functionCall`), this returns
/// [`GeminiError::UnexpectedResponse`] rather than inventing a partial response
/// shape.
///
/// The model reported in the response is the service's `modelVersion` when
/// present; `requested_model` (the model selected for the request, FR-004) is
/// used when the service omits it.
///
/// # Errors
///
/// Returns [`GeminiError::UnexpectedResponse`] when no assistant text nor
/// tool call can be extracted from the response.
fn to_ai_response(
    response: GenerateContentResponse,
    requested_model: &str,
) -> Result<AiResponse, GeminiError> {
    let candidate = response
        .candidates
        .into_iter()
        .next()
        .ok_or(GeminiError::UnexpectedResponse)?;
    let mut text_parts: Vec<String> = Vec::new();
    let mut tool_calls: Vec<ToolCall> = Vec::new();
    for part in candidate.content.parts {
        if let Some(text) = part.text {
            if part.thought != Some(true) {
                text_parts.push(text);
            }
        }
        if let Some(call) = part.function_call {
            let index = tool_calls.len();
            let id = format!("call_{index}");
            let args_value = call
                .args
                .unwrap_or(serde_json::Value::Object(serde_json::Map::default()));
            let arguments =
                serde_json::to_string(&args_value).map_err(|_| GeminiError::UnexpectedResponse)?;
            tool_calls.push(ToolCall {
                id,
                name: call.name,
                arguments,
                // The thought signature travels only with the part that carries
                // the function call; pure text/thought parts never set it.
                thought_signature: part.thought_signature,
            });
            // Trace-level flow marker: presence + length only, never the value.
            log::trace!(
                "{}",
                thought_signature_trace(
                    "response",
                    index,
                    tool_calls[index].thought_signature.as_ref()
                )
            );
        }
    }
    if text_parts.is_empty() && tool_calls.is_empty() {
        return Err(GeminiError::UnexpectedResponse);
    }
    let content = if text_parts.is_empty() {
        String::new()
    } else {
        text_parts.join("")
    };
    let usage = response.usage_metadata.and_then(|u| {
        if u.prompt_token_count == 0 && u.candidates_token_count == 0 {
            None
        } else {
            Some(TokenUsage {
                input_tokens: u.prompt_token_count,
                output_tokens: u.candidates_token_count,
                cached_tokens: u.cached_content_token_count,
            })
        }
    });
    Ok(AiResponse {
        content,
        model: response
            .model_version
            .unwrap_or_else(|| requested_model.to_string()),
        tool_calls,
        usage,
    })
}

/// Build the `generateContent` endpoint URL for `model` under `endpoint`.
///
/// The Gemini API embeds the model in the path:
/// `{base}/models/{model}:generateContent`.
fn generate_content_url(endpoint: &str, model: &str) -> String {
    format!("{endpoint}/models/{model}:generateContent")
}

/// Build the streaming SSE `streamGenerateContent` endpoint URL for `model`.
fn stream_generate_content_url(endpoint: &str, model: &str) -> String {
    format!("{endpoint}/models/{model}:streamGenerateContent?alt=sse")
}

struct GeminiStreamAccumulator {
    model: String,
    text: String,
    saw_text_or_tool: bool,
    tool_calls: Vec<ToolCall>,
    usage: Option<TokenUsage>,
}

impl GeminiStreamAccumulator {
    fn new(requested_model: &str) -> Self {
        Self {
            model: requested_model.to_string(),
            text: String::new(),
            saw_text_or_tool: false,
            tool_calls: Vec::new(),
            usage: None,
        }
    }

    fn apply_chunk(
        &mut self,
        chunk: GenerateContentResponse,
        on_event: &dyn Fn(StreamEvent),
    ) -> Result<(), GeminiError> {
        if let Some(model_version) = chunk.model_version.filter(|m| !m.is_empty()) {
            self.model = model_version;
        }
        if let Some(u) = chunk.usage_metadata {
            if u.prompt_token_count > 0 || u.candidates_token_count > 0 {
                self.usage = Some(TokenUsage {
                    input_tokens: u.prompt_token_count,
                    output_tokens: u.candidates_token_count,
                    cached_tokens: u.cached_content_token_count,
                });
            }
        }
        for candidate in chunk.candidates {
            for part in candidate.content.parts {
                if let Some(text) = part.text {
                    if !text.is_empty() {
                        if part.thought == Some(true) {
                            on_event(StreamEvent::ThinkingDelta(text));
                        } else {
                            self.saw_text_or_tool = true;
                            self.text.push_str(&text);
                            on_event(StreamEvent::TextDelta(text));
                        }
                    }
                }
                if let Some(call) = part.function_call {
                    self.saw_text_or_tool = true;
                    let index = self.tool_calls.len();
                    let id = format!("call_{index}");
                    let args_value = call
                        .args
                        .unwrap_or(serde_json::Value::Object(serde_json::Map::default()));
                    let arguments = serde_json::to_string(&args_value)
                        .map_err(|_| GeminiError::UnexpectedResponse)?;
                    on_event(StreamEvent::ToolCallDelta {
                        index,
                        id: Some(id.clone()),
                        name: Some(call.name.clone()),
                        arguments_delta: Some(arguments.clone()),
                    });
                    self.tool_calls.push(ToolCall {
                        id,
                        name: call.name,
                        arguments,
                        thought_signature: part.thought_signature,
                    });
                }
            }
        }
        Ok(())
    }

    fn finish(self) -> Result<AiResponse, GeminiError> {
        if !self.saw_text_or_tool && self.tool_calls.is_empty() && self.text.is_empty() {
            return Err(GeminiError::UnexpectedResponse);
        }
        Ok(AiResponse {
            content: self.text,
            model: self.model,
            tool_calls: self.tool_calls,
            usage: self.usage,
        })
    }
}

/// Classify a non-success HTTP status into a secret-free failure category.
///
/// Mirrors the unified [`super::transport::map_http_error`] table so every
/// provider maps a status to the same category.
///
/// Google reports credential problems as **401 UNAUTHENTICATED** (missing or
/// malformed key) and **403 PERMISSION_DENIED** (the key lacks access: wrong
/// key, restricted/unrestricted-key policy rejection, or the API is disabled
/// for its project), so both map to [`GeminiError::Authentication`]. Note that
/// Google also returns **400 INVALID_ARGUMENT for an invalid API key**
/// (`reason: "API_KEY_INVALID"`); a 400 therefore cannot be distinguished from
/// a genuinely malformed request without reading the error body, which this
/// integration deliberately avoids (secret hygiene), so it stays classified as
/// [`GeminiError::InvalidRequest`] with a message that names both likely causes.
///
/// `retry_after_secs` is the provider's `Retry-After` header parsed as integer
/// seconds (absent or HTTP-date values are `None`) and is carried only by the
/// 429 [`GeminiError::RateLimited`] category.
fn classify_status(status: u16, retry_after_secs: Option<u64>) -> GeminiError {
    // Single-table delegation: the unified transport mapping owns the
    // status→category table (the snapshot context flag is handled by the
    // caller, so `false` here still covers a bare 413 via the shared table).
    match super::transport::map_http_error(status, retry_after_secs, false) {
        ExecutorError::Authentication => GeminiError::Authentication,
        ExecutorError::PaymentRequired => GeminiError::PaymentRequired,
        ExecutorError::ContextLengthExceeded => GeminiError::ContextLengthExceeded,
        ExecutorError::InvalidRequest => GeminiError::InvalidRequest,
        ExecutorError::RateLimited { retry_after_secs } => {
            GeminiError::RateLimited { retry_after_secs }
        }
        ExecutorError::ProviderUnavailable => GeminiError::ProviderUnavailable,
        _ => GeminiError::Provider,
    }
}

/// Classified Gemini failure categories (secret-free).
///
/// These identify only the failure *category*; no credential, authorization
/// header, or request payload is ever stored. The provider-independent boundary
/// exposes only [`ExecutorError::Failure`] вЂ” this richer classification exists
/// so diagnostics can distinguish failure classes in the logs.
#[derive(Debug, Clone, Copy)]
pub(crate) enum GeminiError {
    /// The Gemini endpoint rejected the request as malformed (HTTP 400) or
    /// addressed an unknown model/route (HTTP 404).
    InvalidRequest,
    /// The prompt exceeds the model context window: a client-error status
    /// whose body names the context window or token limit. Never retried;
    /// the agent loop treats it as a compaction trigger.
    ContextLengthExceeded,
    /// The credential was rejected (HTTP 401).
    Authentication,
    /// The provider reported insufficient credits/quota (HTTP 402): the
    /// credential is valid but the account cannot pay for this call.
    PaymentRequired,
    /// A network/transport failure (connection refused, DNS, timeout, ...).
    Network,
    /// The provider rate limited the request (HTTP 429), carrying the
    /// provider's `Retry-After` hint when it was a valid integer.
    RateLimited { retry_after_secs: Option<u64> },
    /// The provider is unavailable or overloaded (HTTP 5xx).
    ProviderUnavailable,
    /// A provider-side error (HTTP 4xx other than 400/401, 5xx, 429, ...).
    Provider,
    /// The response was not a recognizable generation (e.g. missing text
    /// content or malformed JSON).
    UnexpectedResponse,
    /// The run was cancelled before the request completed: the in-flight
    /// attempt was aborted and no response was consumed.
    Cancelled,
}

impl std::fmt::Display for GeminiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidRequest => write!(
                f,
                "the Gemini request was rejected as invalid (400); check the selected \
                 model and that the stored Gemini API key is valid and not restricted \
                 (Google reports invalid keys as 400)"
            ),
            Self::ContextLengthExceeded => {
                write!(f, "the Gemini prompt exceeds the model context window")
            }
            Self::Authentication => write!(
                f,
                "Gemini rejected the stored credential or its access (401/403)"
            ),
            Self::PaymentRequired => write!(
                f,
                "provider reported insufficient credits/quota (HTTP 402); \
                 top up or switch to a free-tier ID"
            ),
            Self::Network => write!(f, "Gemini network or transport failure"),
            Self::RateLimited { .. } => write!(f, "Gemini rate limit (429)"),
            Self::ProviderUnavailable => write!(f, "Gemini unavailable (5xx)"),
            Self::Provider => write!(f, "Gemini provider failure"),
            Self::UnexpectedResponse => write!(f, "Gemini returned an unexpected response"),
            Self::Cancelled => write!(f, "Gemini request cancelled before completion"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_request() -> AiRequest {
        AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gemini-2.5-flash".to_string(),
            messages: std::sync::Arc::new(vec![
                AiMessage {
                    role: AiRole::System,
                    content: "You are a helpful assistant.".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
                AiMessage {
                    role: AiRole::User,
                    content: "Hello".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
                AiMessage {
                    role: AiRole::Assistant,
                    content: "Hi there".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
            ]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        }
    }

    #[test]
    fn supported_models_include_sample_model() {
        assert_eq!(SUPPORTED_MODELS[0], "gemini-2.5-flash");
        assert_eq!(SUPPORTED_MODELS.len(), 5);
        assert_eq!(
            SUPPORTED_MODELS,
            &[
                "gemini-2.5-flash",
                "gemini-2.5-pro",
                "gemini-2.5-flash-lite",
                "gemini-flash-lite-latest",
                "gemini-pro-latest",
            ]
        );
        let request = sample_request();
        assert!(SUPPORTED_MODELS.contains(&request.model.as_str()));
    }

    #[test]
    fn tools_smoke_agent_usable_ids_are_supported() {
        for model in [
            "gemini-2.5-flash",
            "gemini-2.5-pro",
            "gemini-2.5-flash-lite",
            "gemini-flash-lite-latest",
            "gemini-pro-latest",
        ] {
            assert!(
                SUPPORTED_MODELS.contains(&model),
                "tools 200 ID {model} must stay listed"
            );
        }
    }

    #[test]
    fn gemini_lite_subset_of_supported() {
        for model in GEMINI_LITE_MODELS {
            assert!(
                SUPPORTED_MODELS.contains(model),
                "lite ID {model} must stay a subset of SUPPORTED_MODELS"
            );
        }
    }

    #[test]
    fn system_message_is_mapped_to_system_instruction() {
        let body = generate_content_request(&sample_request()).expect("valid request");
        // The system instruction is extracted into the top-level
        // `systemInstruction` parameter, not emitted as a content entry.
        let instruction = body
            .system_instruction
            .as_ref()
            .expect("a system instruction is present");
        assert_eq!(
            instruction.parts[0].text.as_deref(),
            Some("You are a helpful assistant.")
        );
        assert!(body.contents.iter().all(|c| c.role != "system"));
    }

    #[test]
    fn multiple_system_messages_are_joined() {
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gemini-3.6-flash".to_string(),
            messages: std::sync::Arc::new(vec![
                AiMessage {
                    role: AiRole::System,
                    content: "First rule.".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
                AiMessage {
                    role: AiRole::System,
                    content: "Second rule.".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
            ]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };
        let body = generate_content_request(&request).expect("valid request");
        assert_eq!(
            body.system_instruction.expect("system present").parts[0]
                .text
                .as_deref(),
            Some("First rule.\n\nSecond rule.")
        );
    }

    #[test]
    fn contents_hold_no_system_role_and_only_user_and_model() {
        let body = generate_content_request(&sample_request()).expect("valid request");
        let roles: Vec<&str> = body.contents.iter().map(|c| c.role.as_str()).collect();
        // User -> user, assistant -> model, chronological order preserved.
        assert_eq!(roles, vec!["user", "model"]);
        assert_eq!(body.contents[0].parts[0].text.as_deref(), Some("Hello"));
        assert_eq!(body.contents[1].parts[0].text.as_deref(), Some("Hi there"));
    }

    #[test]
    fn system_instruction_is_omitted_when_absent() {
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gemini-3.6-flash".to_string(),
            messages: std::sync::Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "Hello".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };
        let body = generate_content_request(&request).expect("valid request");
        let value: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&body).expect("serialize")).expect("parse");
        assert!(value.get("systemInstruction").is_none());
        assert!(body.system_instruction.is_none());
    }

    #[test]
    fn request_serialization_matches_gemini_contract() {
        let json = serde_json::to_string(
            &generate_content_request(&sample_request()).expect("valid request"),
        )
        .expect("serialize");
        let value: serde_json::Value = serde_json::from_str(&json).expect("parse");

        // System content is a top-level systemInstruction, not a content entry,
        // and contents carry user/model roles with text parts.
        assert_eq!(
            value["systemInstruction"]["parts"][0]["text"],
            "You are a helpful assistant."
        );
        let roles: Vec<&str> = value["contents"]
            .as_array()
            .expect("contents is an array")
            .iter()
            .map(|c| c["role"].as_str().expect("role is a string"))
            .collect();
        assert_eq!(roles, vec!["user", "model"]);
        assert_eq!(value["contents"][0]["parts"][0]["text"], "Hello");
        assert_eq!(value["contents"][1]["parts"][0]["text"], "Hi there");

        // The Gemini wire contract has no "assistant" or "system" content role.
        assert!(!json.contains("\"assistant\""));
        assert!(!json.contains("\"system\""));
    }

    #[test]
    fn endpoint_embeds_the_selected_model() {
        // The model selection (FR-004) drives the generateContent path.
        assert_eq!(
            generate_content_url("http://127.0.0.1:1", "gemini-3.6-flash"),
            "http://127.0.0.1:1/models/gemini-3.6-flash:generateContent"
        );
    }

    #[test]
    fn successful_response_is_normalized() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![ResponsePart {
                        text: Some("pong".to_string()),
                        thought: None,
                        function_call: None,
                        thought_signature: None,
                    }],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("valid response maps");
        assert_eq!(ai.content, "pong");
        assert_eq!(ai.model, "gemini-3.6-flash");
    }

    #[test]
    fn model_version_falls_back_to_requested_model() {
        let response = GenerateContentResponse {
            model_version: None,
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![ResponsePart {
                        text: Some("pong".to_string()),
                        thought: None,
                        function_call: None,
                        thought_signature: None,
                    }],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("valid response maps");
        assert_eq!(ai.content, "pong");
        assert_eq!(ai.model, "gemini-3.6-flash");
    }

    #[test]
    fn response_without_candidates_is_unexpected() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: Vec::new(),
            usage_metadata: None,
        };
        assert!(matches!(
            to_ai_response(response, "gemini-3.6-flash"),
            Err(GeminiError::UnexpectedResponse)
        ));
    }

    #[test]
    fn candidate_without_text_part_is_unexpected() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![ResponsePart {
                        text: None,
                        thought: None,
                        function_call: None,
                        thought_signature: None,
                    }],
                },
            }],
            usage_metadata: None,
        };
        assert!(matches!(
            to_ai_response(response, "gemini-3.6-flash"),
            Err(GeminiError::UnexpectedResponse)
        ));
    }

    #[test]
    fn statuses_classify_without_secrets() {
        assert!(matches!(
            classify_status(400, None),
            GeminiError::InvalidRequest
        ));
        // 404 (unknown model/route) is invalid like 400, matching OpenAI.
        assert!(matches!(
            classify_status(404, None),
            GeminiError::InvalidRequest
        ));
        // Credential problems: 401 UNAUTHENTICATED and 403 PERMISSION_DENIED.
        assert!(matches!(
            classify_status(401, None),
            GeminiError::Authentication
        ));
        assert!(matches!(
            classify_status(403, None),
            GeminiError::Authentication
        ));
        // 429 carries the Retry-After hint (None when absent/not parseable).
        assert!(matches!(
            classify_status(429, None),
            GeminiError::RateLimited {
                retry_after_secs: None
            }
        ));
        assert!(matches!(
            classify_status(500, None),
            GeminiError::ProviderUnavailable
        ));
        assert!(matches!(
            classify_status(503, None),
            GeminiError::ProviderUnavailable
        ));
        // Other 4xx remain the catch-all provider failure.
        assert!(matches!(classify_status(422, None), GeminiError::Provider));
    }

    #[test]
    fn run_classifies_permission_denied_failure() {
        // Google answers a key without access (wrong key, restricted-key policy,
        // disabled API) with 403 PERMISSION_DENIED; it must surface as an
        // authentication problem, not a generic provider failure.
        let (endpoint, _captured, server) = spawn_server(403, "");
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.run(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(GeminiError::Authentication)));
        server.join().expect("server thread joins");
    }

    #[test]
    fn executor_maps_failure_to_boundary_failure() {
        let executor = GeminiExecutor {
            client: HttpClient::new(),
            endpoint: "http://127.0.0.1:1".to_string(), // unreachable -> network failure
        };
        // The boundary surfaces the classified category (here: network), never a
        // Gemini-specific or secret-bearing type.
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(ExecutorError::Network)));
    }

    #[test]
    fn credential_never_appears_in_returned_error() {
        let executor = GeminiExecutor {
            client: HttpClient::new(),
            endpoint: "http://127.0.0.1:1".to_string(),
        };
        let credential = "sk-secret-example";
        let err = executor
            .execute(&sample_request(), credential, &CancellationToken::new())
            .expect_err("unreachable endpoint must fail");
        // The classified boundary error carries a fixed, secret-free message.
        assert_eq!(
            format!("{err}"),
            "the AI provider could not be reached (network or timeout)"
        );
        assert!(!format!("{err}").contains(credential));
    }

    #[test]
    fn run_classifies_network_failure() {
        let executor = GeminiExecutor::with_endpoint("http://127.0.0.1:1".to_string());
        let result = executor.run(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(GeminiError::Network)));
    }

    #[test]
    fn run_classifies_authentication_failure() {
        let (endpoint, _captured, server) = spawn_server(401, "");
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.run(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(GeminiError::Authentication)));
        server.join().expect("server thread joins");
    }

    #[test]
    fn run_classifies_invalid_request_failure() {
        let (endpoint, _captured, server) = spawn_server(400, "");
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.run(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(GeminiError::InvalidRequest)));
        server.join().expect("server thread joins");
    }

    #[test]
    fn status_429_maps_to_rate_limited_with_retry_after() {
        // Bounded retry answers all three attempts; `Retry-After: 0` keeps the
        // test fast while exercising the header-carry path.
        let (endpoint, _count, server) = spawn_sequence_server(vec![
            (429, String::new(), Some("0".to_string())),
            (429, String::new(), Some("0".to_string())),
            (429, String::new(), Some("0".to_string())),
        ]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(
            result,
            Err(ExecutorError::RateLimited {
                retry_after_secs: Some(0)
            })
        ));
        server.join().expect("server thread joins");

        // Case 2: 429 without the header -> None (all three attempts).
        let (endpoint, _count, server) = spawn_sequence_server(vec![
            (429, String::new(), None),
            (429, String::new(), None),
            (429, String::new(), None),
        ]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(
            result,
            Err(ExecutorError::RateLimited {
                retry_after_secs: None
            })
        ));
        server.join().expect("server thread joins");
    }

    #[test]
    fn status_5xx_maps_to_provider_unavailable() {
        for status in [500, 503] {
            // Bounded retry serves all three attempts with the same status.
            let (endpoint, _count, server) = spawn_sequence_server(vec![
                (status, String::new(), None),
                (status, String::new(), None),
                (status, String::new(), None),
            ]);
            let executor = GeminiExecutor::with_endpoint(endpoint);
            let result = executor.execute(
                &sample_request(),
                "sk-secret-example",
                &CancellationToken::new(),
            );
            assert!(
                matches!(result, Err(ExecutorError::ProviderUnavailable)),
                "status {status} should map to ProviderUnavailable, got {result:?}"
            );
            server.join().expect("server thread joins");
        }
    }

    #[test]
    fn other_client_errors_still_surface_as_failure() {
        let (endpoint, _captured, server) = spawn_server(422, "");
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(ExecutorError::Failure)));
        server.join().expect("server thread joins");
    }

    #[test]
    fn status_404_maps_to_invalid_request() {
        // Unknown model/route surfaces as invalid request, matching the
        // OpenAI-compatible path.
        let (endpoint, _captured, server) = spawn_server(404, "");
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        assert!(matches!(result, Err(ExecutorError::InvalidRequest)));
        server.join().expect("server thread joins");
    }

    #[test]
    fn credential_is_sent_in_header_not_body_or_url_and_model_is_selected() {
        let success_body = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"pong"}]}}]}"#;
        let (endpoint, captured, server) = spawn_server(200, success_body);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        executor
            .run(
                &sample_request(),
                "sk-secret-example",
                &CancellationToken::new(),
            )
            .expect("round trip succeeds");
        server.join().expect("server thread joins");

        let request_text = String::from_utf8(
            captured
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("server captured the request"),
        )
        .expect("utf8 request");

        // The credential is sent only as the x-goog-api-key header, never as a
        // bearer token or as a `key=` query parameter on the endpoint URL.
        assert!(
            request_text.contains("x-goog-api-key: sk-secret-example"),
            "x-goog-api-key header must carry the credential: {request_text}"
        );
        assert!(
            !request_text.contains("authorization: bearer"),
            "must not use bearer auth: {request_text}"
        );
        let request_line = request_text.lines().next().unwrap_or_default();
        assert!(
            !request_line.contains("key="),
            "the credential must not appear in the URL: {request_line}"
        );

        // The selected model is embedded in the generateContent endpoint path
        // (FR-004 model selection passes through unchanged).
        assert!(
            request_line.contains("POST /models/gemini-2.5-flash:generateContent"),
            "request line must embed the selected model: {request_line}"
        );

        // The wire body carries no credential value.
        let body_json = serde_json::to_string(
            &generate_content_request(&sample_request()).expect("valid request"),
        )
        .expect("serialize");
        assert!(
            !body_json.contains("sk-secret-example"),
            "the body must not contain the credential"
        );
    }

    #[test]
    fn native_gemini_effort_is_exact_or_absent_on_both_transports() {
        let json = r#"{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}"#;
        for streaming in [false, true] {
            for (effort, expected) in [
                (None, None),
                (Some("low"), Some("LOW")),
                (Some("medium"), Some("MEDIUM")),
                (Some("high"), Some("HIGH")),
            ] {
                let response = if streaming {
                    format!("data: {json}\n\n")
                } else {
                    json.to_owned()
                };
                let (url, captured, server) = spawn_server(200, &response);
                let executor = GeminiExecutor::with_endpoint(url);
                let mut req = sample_request();
                req.model = "gemini-3.8-flash".to_owned();
                req.model_config =
                    Some(ModelConfig::new(&req.model).with_effort(effort.map(str::to_owned)));
                let token = CancellationToken::new();
                if streaming {
                    executor.execute_stream_events(&req, "fixture-only", &token, &|_| {})
                } else {
                    executor.execute(&req, "fixture-only", &token)
                }
                .expect("synthetic Gemini response");
                server.join().unwrap();
                let raw = captured.recv().unwrap();
                let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                let wire: serde_json::Value = serde_json::from_slice(&raw[end..]).unwrap();
                assert_eq!(
                    wire.get("generationConfig").cloned(),
                    expected.map(|level| serde_json::json!({
                        "thinkingConfig":{"thinkingLevel":level}
                    }))
                );
            }
        }
        for raw in ["xhigh", "unsupported"] {
            let mut req = sample_request();
            req.model_config = Some(ModelConfig::new(&req.model).with_effort(Some(raw.into())));
            assert!(matches!(
                generate_content_request(&req),
                Err(GeminiError::InvalidRequest)
            ));
        }
    }

    #[test]
    fn native_gemini_only_sends_explicit_positive_output_caps_on_both_transports() {
        for streaming in [false, true] {
            let json = r#"{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}"#;
            let response = if streaming {
                format!("data: {json}\n\n")
            } else {
                json.to_owned()
            };
            for (model, cap, effort, expected) in [
                (
                    "gemini-3.8-flash",
                    Some(4_096),
                    None,
                    Some(serde_json::json!({
                        "maxOutputTokens": 4096
                    })),
                ),
                (
                    "gemini-3.5-flash-lite",
                    Some(8_192),
                    Some("high"),
                    Some(serde_json::json!({
                        "maxOutputTokens": 8192,
                        "thinkingConfig": {"thinkingLevel": "HIGH"}
                    })),
                ),
                ("gemini-3.8-flash", Some(0), None, None),
                ("gemini-3.5-flash-lite", None, None, None),
            ] {
                let (url, captured, server) = spawn_server(200, &response);
                let executor = GeminiExecutor::with_endpoint(url);
                let mut req = sample_request();
                req.model = model.to_owned();
                req.model_config = Some(
                    ModelConfig::new(model)
                        .with_effort(effort.map(str::to_owned))
                        .with_max_tokens(cap),
                );
                let token = CancellationToken::new();
                if streaming {
                    executor.execute_stream_events(&req, "fixture-only", &token, &|_| {})
                } else {
                    executor.execute(&req, "fixture-only", &token)
                }
                .expect("synthetic Gemini response");
                server.join().unwrap();
                let raw = captured.recv().unwrap();
                let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                let wire: serde_json::Value = serde_json::from_slice(&raw[end..]).unwrap();
                assert_eq!(
                    wire.get("generationConfig").cloned(),
                    expected,
                    "{model} streaming={streaming} explicit cap={cap:?}"
                );
            }
        }
    }

    #[test]
    fn native_gemini_retains_opaque_tool_signatures_on_both_transports() {
        let tool_turn = r#"{"candidates":[{"content":{"parts":[
            {"text":"Checking"},
            {"functionCall":{"name":"inspect_fixture","args":{"key":"one"}},"thoughtSignature":"synthetic-opaque-marker"}
        ]}}]}"#;
        let finished = r#"{"candidates":[{"content":{"parts":[{"text":"complete"}]}}]}"#;
        for model in ["gemini-3.5-flash-lite", "gemini-3.8-flash"] {
            for streaming in [false, true] {
                let call = |request: &AiRequest, response: &str| {
                    let payload = if streaming {
                        let json: serde_json::Value = serde_json::from_str(response).unwrap();
                        format!("data: {json}\n\n")
                    } else {
                        response.to_owned()
                    };
                    let (url, captured, server) = spawn_server(200, &payload);
                    let executor = GeminiExecutor::with_endpoint(url);
                    let token = CancellationToken::new();
                    let answer = if streaming {
                        executor.execute_stream_events(request, "fixture-only", &token, &|_| {})
                    } else {
                        executor.execute(request, "fixture-only", &token)
                    }
                    .expect("synthetic Gemini reply");
                    server.join().unwrap();
                    let raw = captured.recv().unwrap();
                    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                    let wire: serde_json::Value = serde_json::from_slice(&raw[end..]).unwrap();
                    (answer, wire)
                };
                let mut request = sample_request();
                request.model = model.to_owned();
                request.tools = std::sync::Arc::new(vec![ToolDefinition {
                    name: "inspect_fixture".to_owned(),
                    description: "Inspect a synthetic test item.".to_owned(),
                    parameters: serde_json::json!({
                        "type": "object", "properties": {"key": {"type": "string"}}
                    }),
                }]);
                let (answer, initial_wire) = call(&request, tool_turn);
                assert!(initial_wire.get("generationConfig").is_none());
                assert_eq!(answer.tool_calls.len(), 1);
                let tool = &answer.tool_calls[0];
                let messages = std::sync::Arc::get_mut(&mut request.messages).unwrap();
                messages.push(AiMessage {
                    role: AiRole::Assistant,
                    content: answer.content.clone(),
                    attachments: Vec::new(),
                    tool_calls: answer.tool_calls.clone(),
                    tool_result: None,
                });
                messages.push(AiMessage {
                    role: AiRole::Tool,
                    content: String::new(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: Some(AiToolResult {
                        call_id: tool.id.clone(),
                        name: tool.name.clone(),
                        content: "fixture observation".to_owned(),
                    }),
                });
                let (answer, wire) = call(&request, finished);
                assert_eq!(answer.content, "complete", "{model} stream={streaming}");
                assert_eq!(
                    wire["contents"][2]["parts"][1],
                    serde_json::json!({
                        "functionCall": {"name": "inspect_fixture", "args": {"key": "one"}},
                        "thoughtSignature": "synthetic-opaque-marker"
                    })
                );
                assert_eq!(
                    wire["contents"][3]["parts"][0],
                    serde_json::json!({
                        "functionResponse": {"name": "inspect_fixture", "response": {
                            "output": "fixture observation"
                        }}
                    })
                );
                assert_eq!(wire["contents"][2]["role"], "model");
                assert_eq!(wire["contents"][3]["role"], "user");
                assert!(wire.get("generationConfig").is_none());
            }
        }
    }

    #[test]
    fn executor_round_trips_through_local_server() {
        let success_body = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"pong"}]}}]}"#;
        let (endpoint, _captured, server) = spawn_server(200, success_body);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let ai = executor
            .execute(
                &sample_request(),
                "sk-secret-example",
                &CancellationToken::new(),
            )
            .expect("round trip succeeds");
        server.join().expect("server thread joins");

        assert_eq!(ai.content, "pong");
        assert_eq!(ai.model, "gemini-3.6-flash");
    }

    #[test]
    fn binary_attachments_serialize_as_gemini_inline_data_parts() {
        let mut request = sample_request();
        std::sync::Arc::get_mut(&mut request.messages)
            .expect("test builds the sole owner")
            .push(AiMessage {
                role: AiRole::User,
                content: "What is in these files?".to_string(),
                attachments: vec![
                    AiAttachment {
                        file_name: "chart.png".to_string(),
                        file_size_bytes: Some(4),
                        mime_type: Some("image/png".to_string()),
                        payload: AiAttachmentPayload::Base64("cG5nIQ==".to_string()),
                    },
                    AiAttachment {
                        file_name: "paper.pdf".to_string(),
                        file_size_bytes: Some(5),
                        mime_type: Some("application/pdf".to_string()),
                        payload: AiAttachmentPayload::Base64("JVBERi0=".to_string()),
                    },
                ],
                tool_calls: Vec::new(),
                tool_result: None,
            });
        let json =
            serde_json::to_string(&generate_content_request(&request).expect("valid request"))
                .expect("serialize");

        // A text part plus one `inlineData` part per binary attachment,
        // per the generateContent REST contract (camelCase field names).
        assert!(json.contains("\"inlineData\":{"));
        assert!(json.contains("\"mimeType\":\"image/png\""));
        assert!(json.contains("\"mimeType\":\"application/pdf\""));
        assert!(json.contains("cG5nIQ=="));
        // No filesystem path can appear: the boundary never carries one.
        assert!(!json.contains("/tmp/"));
    }

    #[test]
    fn text_attachments_are_inlined_into_the_turn_text() {
        let mut request = sample_request();
        std::sync::Arc::get_mut(&mut request.messages)
            .expect("test builds the sole owner")
            .push(AiMessage {
                role: AiRole::User,
                content: "Summarize".to_string(),
                attachments: vec![AiAttachment {
                    file_name: "notes.txt".to_string(),
                    file_size_bytes: Some(5),
                    mime_type: Some("text/plain".to_string()),
                    payload: AiAttachmentPayload::Text("revenue rose 12 percent".to_string()),
                }],
                tool_calls: Vec::new(),
                tool_result: None,
            });
        let body = generate_content_request(&request).expect("valid request");
        let user = body
            .contents
            .iter()
            .rev()
            .find(|c| c.role == "user")
            .expect("user contents");
        assert_eq!(user.parts.len(), 1);
        assert_eq!(
            user.parts[0].text.as_deref(),
            Some("Summarize\n\n[Attached file: notes.txt]\n--- begin attached file contents ---\nrevenue rose 12 percent\n--- end attached file contents ---")
        );
    }

    #[test]
    fn request_with_tools_serializes_with_native_shape() {
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gemini-3.6-flash".to_string(),
            messages: std::sync::Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "Use the tool".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: std::sync::Arc::new(vec![ToolDefinition {
                name: "get_weather".to_string(),
                description: "Get the weather for a location".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "location": {"type": "string"}
                    },
                    "required": ["location"]
                }),
            }]),
            model_config: None,
            request_timeout: None,
        };
        let json =
            serde_json::to_string(&generate_content_request(&request).expect("valid request"))
                .expect("serialize");
        let value: serde_json::Value = serde_json::from_str(&json).expect("parse");
        let tools = value
            .get("tools")
            .expect("tools present")
            .as_array()
            .expect("tools array");
        assert_eq!(tools.len(), 1);
        let decls = tools[0]
            .get("functionDeclarations")
            .expect("functionDeclarations present")
            .as_array()
            .expect("functionDeclarations array");
        assert_eq!(decls.len(), 1);
        assert_eq!(decls[0]["name"], "get_weather");
        assert_eq!(decls[0]["description"], "Get the weather for a location");
        assert!(decls[0]["parameters"]["properties"]["location"].is_object());
    }

    #[test]
    fn request_without_tools_omits_tools_key() {
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gemini-3.6-flash".to_string(),
            messages: std::sync::Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "Hello".to_string(),
                attachments: Vec::new(),
                tool_calls: Vec::new(),
                tool_result: None,
            }]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };
        let json =
            serde_json::to_string(&generate_content_request(&request).expect("valid request"))
                .expect("serialize");
        let value: serde_json::Value = serde_json::from_str(&json).expect("parse");
        assert!(
            value.get("tools").is_none(),
            "tools key must be absent when empty"
        );
        assert!(!json.contains("\"tools\""));
    }

    #[test]
    fn response_with_function_call_maps_to_ai_response() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![ResponsePart {
                        text: None,
                        thought: None,
                        function_call: Some(GeminiFunctionCall {
                            name: "get_weather".to_string(),
                            args: Some(serde_json::json!({"location":"Paris"})),
                        }),
                        thought_signature: None,
                    }],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("functionCall maps");
        assert_eq!(ai.content, "");
        assert_eq!(ai.model, "gemini-3.6-flash");
        assert_eq!(ai.tool_calls.len(), 1);
        // Deterministic index-based id (no random UUIDs).
        assert_eq!(ai.tool_calls[0].id, "call_0");
        assert_eq!(ai.tool_calls[0].name, "get_weather");
        assert_eq!(ai.tool_calls[0].arguments, "{\"location\":\"Paris\"}");
    }

    #[test]
    fn response_with_content_and_function_call_maps_both() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![
                        ResponsePart {
                            text: Some("I will call the tool ".to_string()),
                            thought: None,
                            function_call: None,
                            thought_signature: None,
                        },
                        ResponsePart {
                            text: None,
                            thought: None,
                            function_call: Some(GeminiFunctionCall {
                                name: "search".to_string(),
                                args: Some(serde_json::json!({"query":"test"})),
                            }),
                            thought_signature: None,
                        },
                    ],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("text + functionCall maps");
        assert_eq!(ai.content, "I will call the tool ");
        assert_eq!(ai.tool_calls.len(), 1);
        assert_eq!(ai.tool_calls[0].name, "search");
        assert_eq!(ai.tool_calls[0].arguments, "{\"query\":\"test\"}");
    }

    #[test]
    fn plain_text_response_without_tools_still_maps_correctly() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![ResponsePart {
                        text: Some("Hello to you too.".to_string()),
                        thought: None,
                        function_call: None,
                        thought_signature: None,
                    }],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("plain text maps");
        assert_eq!(ai.content, "Hello to you too.");
        assert_eq!(ai.model, "gemini-3.6-flash");
        assert!(ai.tool_calls.is_empty());
    }

    #[test]
    fn tool_only_response_yields_empty_content() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![
                        ResponsePart {
                            text: None,
                            thought: None,
                            function_call: Some(GeminiFunctionCall {
                                name: "get_weather".to_string(),
                                args: Some(serde_json::json!({"location":"Paris"})),
                            }),
                            thought_signature: None,
                        },
                        ResponsePart {
                            text: None,
                            thought: None,
                            function_call: Some(GeminiFunctionCall {
                                name: "get_time".to_string(),
                                args: Some(serde_json::json!({})),
                            }),
                            thought_signature: None,
                        },
                    ],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("tool-only maps");
        assert_eq!(ai.content, "");
        assert_eq!(ai.tool_calls.len(), 2);
        // Deterministic ids in wire order.
        assert_eq!(ai.tool_calls[0].id, "call_0");
        assert_eq!(ai.tool_calls[1].id, "call_1");
        assert_eq!(ai.tool_calls[0].name, "get_weather");
        assert_eq!(ai.tool_calls[1].name, "get_time");
    }

    #[test]
    fn multiple_text_parts_are_concatenated() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![
                        ResponsePart {
                            text: Some("Hello ".to_string()),
                            thought: None,
                            function_call: None,
                            thought_signature: None,
                        },
                        ResponsePart {
                            text: Some("world".to_string()),
                            thought: None,
                            function_call: None,
                            thought_signature: None,
                        },
                    ],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("concatenated text maps");
        assert_eq!(ai.content, "Hello world");
        assert!(ai.tool_calls.is_empty());
    }

    /// Timeouts are transport failures and therefore retried per the bounded
    /// attempt cap (not fired once): three 200 ms attempts with the computed
    /// backoff between them, then a classified `Network` failure. The server
    /// accepts exactly three connections and answers none, so the hit count
    /// proves the bound and the elapsed time proves the backoff.
    #[test]
    fn request_timeout_is_threaded_through_send() {
        use std::io::Read;
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let addr = listener.local_addr().expect("local address");
        let count = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&count);
        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                seen.fetch_add(1, Ordering::SeqCst);
                let mut raw = Vec::new();
                let mut buf = [0u8; 1024];
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            raw.extend_from_slice(&buf[..n]);
                            if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                // Answer nothing: every attempt must hit the per-request
                // timeout instead of completing.
            }
        });
        let executor = GeminiExecutor::with_endpoint(format!("http://{addr}"));
        let mut request = sample_request();
        request.request_timeout = Some(Duration::from_millis(200));
        let start = std::time::Instant::now();
        let result = executor.execute(&request, "sk-secret-example", &CancellationToken::new());
        let elapsed = start.elapsed();
        server.join().expect("server thread joins");
        assert!(
            matches!(result, Err(ExecutorError::Network)),
            "expected timeout to surface as ExecutorError::Network, got {result:?}"
        );
        assert_eq!(
            count.load(Ordering::SeqCst),
            3,
            "a 200 ms timeout must be retried per the 3-attempt bound"
        );
        // Two computed backoffs separate the three attempts: [1.5, 2.5] s +
        // [3, 5] s on top of the 3 × 200 ms timeouts.
        assert!(
            elapsed >= Duration::from_millis(4_500),
            "retried timeouts must wait the computed backoff, elapsed={elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(30),
            "retried timeouts must stay bounded, elapsed={elapsed:?}"
        );
    }

    #[test]
    fn function_call_without_args_maps_to_empty_object_string() {
        let response = GenerateContentResponse {
            model_version: Some("gemini-3.6-flash".to_string()),
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![ResponsePart {
                        text: None,
                        thought: None,
                        function_call: Some(GeminiFunctionCall {
                            name: "no_args_tool".to_string(),
                            args: None,
                        }),
                        thought_signature: None,
                    }],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("no-args maps");
        assert_eq!(ai.content, "");
        assert_eq!(ai.tool_calls[0].arguments, "{}");
    }
    /// A request carrying an assistant tool-call turn with a thought
    /// signature on the first (parallel) call followed by a tool-result turn
    /// serializes as native `functionCall` / `functionResponse` parts: the
    /// signature is echoed verbatim on its own call only, the second call
    /// carries none, and the observation rides `{functionResponse: {name,
    /// response: {output}}}` on a user-role turn.
    #[test]
    fn tool_round_trip_request_serializes_native_parts() {
        let request = AiRequest {
            provider: PROVIDER_NAME.to_string(),
            model: "gemini-3.6-flash".to_string(),
            messages: std::sync::Arc::new(vec![
                AiMessage {
                    role: AiRole::System,
                    content: "You are an agent.".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
                AiMessage {
                    role: AiRole::User,
                    content: "List files".to_string(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: None,
                },
                AiMessage {
                    role: AiRole::Assistant,
                    content: "Listing".to_string(),
                    attachments: Vec::new(),
                    tool_calls: vec![
                        ToolCall {
                            id: "call_0".to_string(),
                            name: "list_directory".to_string(),
                            arguments: r#"{"path":"."}"#.to_string(),
                            thought_signature: Some("sig-abc".to_string()),
                        },
                        ToolCall {
                            id: "call_1".to_string(),
                            name: "read_file".to_string(),
                            arguments: r#"{"path":"a.txt"}"#.to_string(),
                            thought_signature: None,
                        },
                    ],
                    tool_result: None,
                },
                AiMessage {
                    role: AiRole::Tool,
                    content: String::new(),
                    attachments: Vec::new(),
                    tool_calls: Vec::new(),
                    tool_result: Some(AiToolResult {
                        call_id: "call_0".to_string(),
                        name: "list_directory".to_string(),
                        content: "a.txt\nb.txt".to_string(),
                    }),
                },
            ]),
            tools: std::sync::Arc::new(Vec::new()),
            model_config: None,
            request_timeout: None,
        };
        let body = generate_content_request(&request).expect("valid request");
        let value: serde_json::Value =
            serde_json::to_value(&body).expect("request body serializes");

        assert_eq!(value["contents"][0]["role"], "user");
        assert_eq!(value["contents"][0]["parts"][0]["text"], "List files");

        // Assistant turn: all functionCall parts first (text part, then the
        // two calls in order), signature verbatim on the first call only.
        assert_eq!(
            value["contents"][1],
            serde_json::json!({
                "role": "model",
                "parts": [
                    { "text": "Listing" },
                    {
                        "functionCall": { "name": "list_directory", "args": { "path": "." } },
                        "thoughtSignature": "sig-abc"
                    },
                    { "functionCall": { "name": "read_file", "args": { "path": "a.txt" } } }
                ]
            })
        );

        // Tool result: user-role turn with a single functionResponse part and
        // the canonical `{ "output": <observation> }` response object.
        assert_eq!(
            value["contents"][2],
            serde_json::json!({
                "role": "user",
                "parts": [
                    {
                        "functionResponse": {
                            "name": "list_directory",
                            "response": { "output": "a.txt\nb.txt" }
                        }
                    }
                ]
            })
        );
    }

    /// A `thoughtSignature` on a response part is transferred to the
    /// `ToolCall` only when the part carries a `functionCall`; a signature on
    /// a pure text part is dropped.
    #[test]
    fn thought_signature_is_transferred_to_tool_calls() {
        let response = GenerateContentResponse {
            model_version: None,
            candidates: vec![Candidate {
                content: CandidateContent {
                    parts: vec![
                        ResponsePart {
                            text: Some("Working".to_string()),
                            thought: None,
                            function_call: None,
                            thought_signature: Some("sig-on-text".to_string()),
                        },
                        ResponsePart {
                            text: None,
                            thought: None,
                            function_call: Some(GeminiFunctionCall {
                                name: "list_directory".to_string(),
                                args: Some(serde_json::json!({ "path": "." })),
                            }),
                            thought_signature: Some("sig-abc".to_string()),
                        },
                    ],
                },
            }],
            usage_metadata: None,
        };
        let ai = to_ai_response(response, "gemini-3.6-flash").expect("parts map");
        assert_eq!(ai.content, "Working");
        assert_eq!(ai.tool_calls.len(), 1);
        assert_eq!(ai.tool_calls[0].name, "list_directory");
        assert_eq!(
            ai.tool_calls[0].thought_signature.as_deref(),
            Some("sig-abc"),
            "the signature of the functionCall part travels with the call"
        );
    }

    /// The trace helper reports presence + length per call and never the
    /// opaque value itself (secret hygiene).
    #[test]
    fn thought_signature_trace_reports_presence_never_value() {
        let secret = "sig-abc-secret".to_string();
        let secret_len = secret.len();
        let present = thought_signature_trace("response", 0, Some(&secret));
        assert!(
            present.contains("present=true"),
            "trace line reports presence: {present}"
        );
        assert!(
            present.contains(&format!("len={secret_len}")),
            "trace line reports length: {present}"
        );
        assert!(
            !present.contains(&secret),
            "trace line must never carry the value"
        );
        let absent = thought_signature_trace("response", 1, None);
        assert!(
            absent.contains("present=false"),
            "trace line reports absence: {absent}"
        );
        assert!(
            absent.contains("len=0"),
            "absent signature has zero length: {absent}"
        );
        let empty_inner = String::new();
        let empty = thought_signature_trace("request", 2, Some(&empty_inner));
        assert!(
            empty.contains("present=false"),
            "empty signature counts as absent: {empty}"
        );
    }

    /// Spawn a local HTTP server that reads the request headers, returns a
    /// response with the given `status`/`response_body`, and forwards the
    /// captured request bytes to the caller. Mirrors the OpenAI/Anthropic
    /// local-server test approach; no live provider is contacted.
    fn spawn_server(
        status: u16,
        response_body: &str,
    ) -> (
        String,
        std::sync::mpsc::Receiver<Vec<u8>>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let addr = listener.local_addr().expect("local address");
        let response_body = response_body.to_string();
        let (tx, rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept connection");
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            loop {
                let n = stream.read(&mut buf).expect("read request");
                assert!(n > 0, "incomplete fixture request");
                raw.extend_from_slice(&buf[..n]);
                if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let len = String::from_utf8_lossy(&raw[..end])
                        .lines()
                        .find_map(|line| {
                            let (key, value) = line.split_once(':')?;
                            key.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().unwrap())
                        })
                        .expect("known-length JSON body");
                    if raw.len() >= end + 4 + len {
                        break;
                    }
                }
            }
            let content_type = if response_body.starts_with("data:") {
                "text/event-stream"
            } else {
                "application/json"
            };
            let _ = tx.send(raw.clone());
            let response = format!(
                "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                reason(status),
                response_body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            stream.flush().expect("flush response");
        });
        (format!("http://{addr}"), rx, server)
    }

    /// Map an HTTP status code to a minimal reason phrase for the status line.
    fn reason(status: u16) -> &'static str {
        match status {
            400 => "Bad Request",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            429 => "Too Many Requests",
            500 => "Internal Server Error",
            502 => "Bad Gateway",
            503 => "Service Unavailable",
            504 => "Gateway Timeout",
            _ => "OK",
        }
    }
    #[test]
    fn usage_present_maps_to_token_usage() {
        let json = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":20}}"#;
        let parsed: GenerateContentResponse = serde_json::from_str(json).expect("parse");
        let usage = parsed.usage_metadata.clone().expect("usage present");
        assert_eq!(usage.prompt_token_count, 10);
        assert_eq!(usage.candidates_token_count, 20);
        let ai = to_ai_response(parsed, "gemini-3.6-flash").expect("to_ai");
        let u = ai.usage.expect("ai usage");
        assert_eq!(u.input_tokens, 10);
        assert_eq!(u.output_tokens, 20);
    }

    #[test]
    fn usage_absent_maps_to_none() {
        let json = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"hi"}]}}]}"#;
        let parsed: GenerateContentResponse = serde_json::from_str(json).expect("parse");
        assert!(parsed.usage_metadata.is_none());
        let ai = to_ai_response(parsed, "gemini-3.6-flash").expect("to_ai");
        assert!(ai.usage.is_none());
    }

    #[test]
    fn usage_zero_zero_maps_to_none() {
        let json = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":0,"candidatesTokenCount":0}}"#;
        let parsed: GenerateContentResponse = serde_json::from_str(json).expect("parse");
        let ai = to_ai_response(parsed, "gemini-3.6-flash").expect("to_ai");
        assert!(ai.usage.is_none());
    }

    #[test]
    fn usage_partial_zero_maps_to_some() {
        let json = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":0,"candidatesTokenCount":5}}"#;
        let parsed: GenerateContentResponse = serde_json::from_str(json).expect("parse");
        let ai = to_ai_response(parsed, "gemini-3.6-flash").expect("to_ai");
        let u = ai.usage.expect("some");
        assert_eq!(u.input_tokens, 0);
        assert_eq!(u.output_tokens, 5);
    }

    /// Test (c): a plain chat request (empty tools) serializes without a
    /// `tools` key at all — no empty array may reach the wire.
    #[test]
    fn chat_requests_still_omit_the_tools_field() {
        let json = serde_json::to_string(
            &generate_content_request(&sample_request()).expect("valid request"),
        )
        .expect("serialize");
        let value: serde_json::Value = serde_json::from_str(&json).expect("parse");
        assert!(
            value.get("tools").is_none(),
            "chat body must not contain a 'tools' key: {value}"
        );
    }

    /// Spawn a local HTTP server that serves the scripted `responses` in order,
    /// one per accepted connection, and counts accepted connections.
    fn spawn_sequence_server(
        responses: Vec<(u16, String, Option<String>)>,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let addr = listener.local_addr().expect("local address");
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count_clone = std::sync::Arc::clone(&count);
        let server = std::thread::spawn(move || {
            for (status, body, retry_after) in responses {
                let (mut stream, _) = listener.accept().expect("accept connection");
                count_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut raw = Vec::new();
                let mut buf = [0u8; 1024];
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            raw.extend_from_slice(&buf[..n]);
                            if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let retry_header = retry_after
                    .map(|value| format!("Retry-After: {value}\r\n"))
                    .unwrap_or_default();
                let response = format!(
                    "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\n{retry_header}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    reason(status),
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://{addr}"), count, server)
    }

    #[test]
    fn retry_429_then_200_succeeds() {
        use std::sync::atomic::Ordering;
        let success = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"pong"}]}}]}"#.to_string();
        let (endpoint, count, server) = spawn_sequence_server(vec![
            (429, String::new(), Some("0".to_string())),
            (200, success, None),
        ]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let ai = executor
            .execute(
                &sample_request(),
                "sk-secret-example",
                &CancellationToken::new(),
            )
            .expect("429-then-200 must succeed");
        server.join().expect("server thread joins");
        assert_eq!(ai.content, "pong");
        assert_eq!(ai.model, "gemini-3.6-flash");
        assert_eq!(count.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn retry_503_then_200_succeeds() {
        use std::sync::atomic::Ordering;
        let success = r#"{"modelVersion":"gemini-3.6-flash","candidates":[{"content":{"parts":[{"text":"pong"}]}}]}"#.to_string();
        let (endpoint, count, server) = spawn_sequence_server(vec![
            (503, String::new(), Some("0".to_string())),
            (200, success, None),
        ]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let ai = executor
            .execute(
                &sample_request(),
                "sk-secret-example",
                &CancellationToken::new(),
            )
            .expect("503-then-200 must succeed");
        server.join().expect("server thread joins");
        assert_eq!(ai.content, "pong");
        assert_eq!(ai.model, "gemini-3.6-flash");
        assert_eq!(count.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn retry_400_is_never_retried() {
        use std::sync::atomic::Ordering;
        let (endpoint, count, server) = spawn_sequence_server(vec![(400, String::new(), None)]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        server.join().expect("server thread joins");
        assert!(matches!(result, Err(ExecutorError::InvalidRequest)));
        assert_eq!(count.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn status_400_with_context_body_maps_to_context_length_exceeded() {
        use std::sync::atomic::Ordering;
        // A 400 naming the token limit is a compaction trigger, not a
        // malformed request — and, like every 400, it fires exactly once.
        let body = r#"{"error":{"code":400,"message":"Request exceeds the maximum number of tokens allowed","status":"INVALID_ARGUMENT"}}"#.to_string();
        let (endpoint, count, server) = spawn_sequence_server(vec![(400, body, None)]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        server.join().expect("server thread joins");
        assert!(
            matches!(result, Err(ExecutorError::ContextLengthExceeded)),
            "context-length 400 must classify as ContextLengthExceeded, got {result:?}"
        );
        assert_eq!(count.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn retry_attempts_are_capped_at_three() {
        use std::sync::atomic::Ordering;
        // `Retry-After: 0` keeps this a cap proof, not a timing proof: the
        // attempt bound and classification are what matter here, and a zero
        // hint retries immediately. Real-backoff timing is proven once in the
        // transport `retry_after_*` test instead of slept out per provider.
        let (endpoint, count, server) = spawn_sequence_server(vec![
            (503, String::new(), Some("0".to_string())),
            (503, String::new(), Some("0".to_string())),
            (503, String::new(), Some("0".to_string())),
        ]);
        let executor = GeminiExecutor::with_endpoint(endpoint);
        let result = executor.execute(
            &sample_request(),
            "sk-secret-example",
            &CancellationToken::new(),
        );
        server.join().expect("server thread joins");
        assert!(matches!(result, Err(ExecutorError::ProviderUnavailable)));
        assert_eq!(count.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn execute_stream_events_emits_gemini_text_thought_and_tool_calls() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let captured_path = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let captured_body = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let path_srv = std::sync::Arc::clone(&captured_path);
        let body_srv = std::sync::Arc::clone(&captured_body);

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            let mut header_end = None;
            while let Ok(n) = stream.read(&mut buf) {
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if header_end.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                    }
                }
                if let Some(end) = header_end {
                    let hdrs = String::from_utf8_lossy(&raw[..end]);
                    *path_srv.lock().expect("lock") =
                        hdrs.lines().next().unwrap_or_default().to_string();
                    let len = hdrs
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    if raw.len() >= end + len {
                        *body_srv.lock().expect("lock") =
                            String::from_utf8_lossy(&raw[end..end + len]).to_string();
                        break;
                    }
                }
            }
            let sse = concat!(
                "data: {\"modelVersion\":\"gemini-3.1-pro-preview\",\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"thinking...\",\"thought\":true}]}}]}\n\n",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hi \"}]}}]}\n\n",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"there\"},{\"functionCall\":{\"name\":\"read_file\",\"args\":{\"path\":\"lib.rs\"}},\"thoughtSignature\":\"sig-1\"}]}}],\"usageMetadata\":{\"promptTokenCount\":14,\"candidatesTokenCount\":6}}\n\n"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse.len(),
                sse
            );
            stream.write_all(resp.as_bytes()).expect("write");
        });

        let executor = GeminiExecutor::with_endpoint(format!("http://{addr}/v1beta"));
        let mut req = sample_request();
        req.model = "gemini-3.1-pro-preview".to_string();
        req.model_config = Some(
            ModelConfig::new("gemini-3.1-pro-preview").with_effort(Some("medium".to_string())),
        );
        let events = std::sync::Mutex::new(Vec::new());
        let resp = executor
            .execute_stream_events(&req, "sk-secret", &CancellationToken::new(), &|ev| {
                events.lock().expect("lock").push(ev);
            })
            .expect("gemini stream ok");
        server.join().expect("join");

        assert!(captured_path
            .lock()
            .expect("lock")
            .contains("/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse"));
        let sent: serde_json::Value =
            serde_json::from_str(&captured_body.lock().expect("lock")).expect("json");
        assert_eq!(
            sent["generationConfig"]["thinkingConfig"]["thinkingLevel"],
            "MEDIUM"
        );
        assert!(sent["generationConfig"]["thinkingConfig"]
            .get("includeThoughts")
            .is_none());
        assert_eq!(resp.content, "Hi there");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(
            resp.tool_calls[0].thought_signature.as_deref(),
            Some("sig-1")
        );
        assert_eq!(
            resp.usage,
            Some(TokenUsage {
                input_tokens: 14,
                output_tokens: 6,
                cached_tokens: 0
            })
        );
        let evs = events.into_inner().expect("lock");
        assert!(evs.contains(&StreamEvent::ThinkingDelta("thinking...".to_string())));
        assert!(evs.contains(&StreamEvent::TextDelta("Hi ".to_string())));
        assert!(evs.contains(&StreamEvent::TextDelta("there".to_string())));
    }

    #[test]
    fn execute_stream_events_handles_trailing_usage_only_and_finish_reason_only_frames() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            let mut header_end = None;
            while let Ok(n) = stream.read(&mut buf) {
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if header_end.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                    }
                }
                if let Some(end) = header_end {
                    let hdrs = String::from_utf8_lossy(&raw[..end]);
                    let len = hdrs
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    if raw.len() >= end + len {
                        break;
                    }
                }
            }
            let sse = concat!(
                "data: {\"modelVersion\":\"gemini-3.1-pro-preview\",\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello \"}]}}]}\n\n",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"world\"}]}}]}\n\n",
                "data: {\"candidates\":[{\"finishReason\":\"STOP\",\"index\":0}]}\n\n",
                "data: {\"candidates\":[{\"content\":{\"role\":\"model\"},\"finishReason\":\"STOP\"}]}\n\n",
                "data: {\"usageMetadata\":{\"promptTokenCount\":21,\"candidatesTokenCount\":8},\"modelVersion\":\"gemini-3.1-pro-preview\"}\n\n"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse.len(),
                sse
            );
            stream.write_all(resp.as_bytes()).expect("write");
            stream.flush().expect("flush");
        });

        let executor = GeminiExecutor::with_endpoint(format!("http://{addr}/v1beta"));
        let mut req = sample_request();
        req.model = "gemini-3.1-pro-preview".to_string();
        let events = std::sync::Mutex::new(Vec::new());
        let resp = executor
            .execute_stream_events(&req, "sk-secret", &CancellationToken::new(), &|ev| {
                events.lock().expect("lock").push(ev);
            })
            .expect("trailing usage-only and finishReason-only frames must deserialize cleanly");
        server.join().expect("join");

        assert_eq!(resp.content, "Hello world");
        assert_eq!(resp.model, "gemini-3.1-pro-preview");
        assert_eq!(
            resp.usage,
            Some(TokenUsage {
                input_tokens: 21,
                output_tokens: 8,
                cached_tokens: 0
            })
        );
        let evs = events.into_inner().expect("lock");
        assert_eq!(
            evs,
            vec![
                StreamEvent::TextDelta("Hello ".to_string()),
                StreamEvent::TextDelta("world".to_string()),
            ]
        );
    }

    #[test]
    fn s11_09_gemini_parses_cached_content_token_count() {
        let json = r#"{
            "modelVersion": "gemini-3.6-flash",
            "candidates": [{"content": {"parts": [{"text": "ok"}]}}],
            "usageMetadata": {
                "promptTokenCount": 2000,
                "candidatesTokenCount": 50,
                "cachedContentTokenCount": 1400
            }
        }"#;
        let parsed: GenerateContentResponse = serde_json::from_str(json).expect("parse");
        let ai = to_ai_response(parsed, "gemini-3.6-flash").expect("to_ai");
        assert_eq!(
            ai.usage,
            Some(TokenUsage {
                input_tokens: 2000,
                output_tokens: 50,
                cached_tokens: 1400,
            })
        );
    }
}
