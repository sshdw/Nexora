use std::borrow::Cow;
use std::time::Duration;

use nexora_core::provider::{
    AiAttachmentPayload, AiRequest, AiResponse, AiRole, CancellationToken, ExecutorError,
    PreparedConnectionPolicy, PreparedModelPolicy, ProviderExecutor, StreamEvent, TokenUsage,
    ToolCall, ToolDefinition,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::chatgpt_oauth;
use super::transport::{Credential, HttpClient, PostRequest, StreamOutcome, StreamPostError};

pub(crate) const PROVIDER_NAME: &str = "chatgpt_subscription";
pub(crate) const PROVIDER_DISPLAY_NAME: &str = "ChatGPT subscription";

const ENDPOINT: &str = "https://api.openai.com/v1/responses";
const TOOL_NAMESPACE: &str = "nexora";

pub(crate) struct ChatGptPlanExecutor {
    http: Option<HttpClient>,
    policy: Option<PreparedConnectionPolicy>,
    #[cfg(test)]
    test_transport: Option<(String, String)>,
}

impl ChatGptPlanExecutor {
    pub(crate) fn new() -> Self {
        Self {
            http: HttpClient::single_stream_attempt(),
            policy: None,
            #[cfg(test)]
            test_transport: None,
        }
    }

    #[cfg(test)]
    #[must_use]
    pub(crate) fn with_test_transport(endpoint: String, bearer: String) -> Self {
        Self {
            http: HttpClient::single_stream_attempt(),
            policy: None,
            test_transport: Some((endpoint, bearer)),
        }
    }

    /// Attach the prepared connection execution policy snapshot.
    #[must_use]
    pub(crate) fn with_execution_policy(mut self, policy: PreparedConnectionPolicy) -> Self {
        self.policy = Some(policy);
        self
    }

    fn model_policy(&self, model: &str) -> Cow<'_, PreparedModelPolicy> {
        if let Some(ref policy) = self.policy {
            return Cow::Borrowed(policy.for_model(model));
        }
        Cow::Owned(
            crate::application::capabilities::prepare_db_less_model_policy(
                PROVIDER_NAME,
                model,
                None,
            ),
        )
    }

    fn send(
        &self,
        endpoint: &str,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
        on_event: &dyn Fn(StreamEvent),
    ) -> Result<AiResponse, ExecutorError> {
        if credential.is_empty() {
            return Err(ExecutorError::Authentication);
        }
        let http = self.http.as_ref().ok_or(ExecutorError::Network)?;
        let policy = self.model_policy(&request.model);
        let (wire_json, advertised_tools) = request_body_with_policy(request, &policy)?;
        let body = serde_json::to_vec(&wire_json).map_err(|_| ExecutorError::InvalidRequest)?;
        let exchange = http.post_stream(
            token,
            &PostRequest {
                url: endpoint.to_owned(),
                credential: Credential::Bearer(credential),
                extra_headers: &[("Accept", "text/event-stream")],
                extra_headers_owned: &[],
                body: &body,
                timeout: Some(request.request_timeout.unwrap_or(Duration::from_mins(2))),
            },
            &mut |frame| {
                let event = serde_json::from_str(&frame.data)
                    .map_err(|_| StreamEnd::Failed(ExecutorError::UnexpectedResponse))?;
                match event {
                    PlanEvent::Text { delta } => on_event(StreamEvent::TextDelta(delta)),
                    PlanEvent::Completed { response } => {
                        let result = response
                            .into_response(&advertised_tools)
                            .map_err(StreamEnd::Failed)?;
                        return Err(StreamEnd::Completed(result));
                    }
                    PlanEvent::Failed { response } => {
                        return Err(StreamEnd::Failed(classify_failure(response.error.as_ref())));
                    }
                    PlanEvent::Incomplete | PlanEvent::Error => {
                        return Err(StreamEnd::Failed(ExecutorError::UnexpectedResponse));
                    }
                    PlanEvent::Other => {}
                }
                Ok(())
            },
        );
        match exchange {
            Err(StreamPostError::Handler(StreamEnd::Completed(response))) => Ok(response),
            Err(
                StreamPostError::Handler(StreamEnd::Failed(error))
                | StreamPostError::Transport(error),
            ) => Err(error),
            Ok(StreamOutcome::Completed) => Err(ExecutorError::UnexpectedResponse),
            Ok(StreamOutcome::Failure(error)) => Err(super::transport::map_http_error(
                error.status,
                error.retry_after_secs,
                error.is_context_length_exceeded,
            )),
        }
    }
}

enum StreamEnd {
    Completed(AiResponse),
    Failed(ExecutorError),
}

impl ProviderExecutor for ChatGptPlanExecutor {
    fn execute(
        &self,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
    ) -> Result<AiResponse, ExecutorError> {
        self.execute_stream_events(request, credential, token, &|_| {})
    }

    fn execute_stream_events(
        &self,
        request: &AiRequest,
        credential: &str,
        token: &CancellationToken,
        on_event: &dyn Fn(StreamEvent),
    ) -> Result<AiResponse, ExecutorError> {
        if request.provider != PROVIDER_NAME {
            return Err(ExecutorError::InvalidRequest);
        }
        if token.is_cancelled() {
            return Err(ExecutorError::Cancelled);
        }
        #[cfg(test)]
        if let Some((ref endpoint, ref bearer)) = self.test_transport {
            if credential.is_empty() {
                return Err(ExecutorError::Authentication);
            }
            return self.send(endpoint, request, bearer, token, on_event);
        }
        let call =
            chatgpt_oauth::authorize_call(credential, &request.model, token).map_err(|err| {
                match err {
                    chatgpt_oauth::ChatGptOAuthError::TokenRefreshTransient => {
                        ExecutorError::ProviderUnavailable
                    }
                    _ => ExecutorError::Authentication,
                }
            })?;
        self.send(ENDPOINT, request, &call.access_token, token, on_event)
    }
}

fn push_tool_calls(input: &mut Vec<Value>, calls: &[ToolCall]) {
    for call in calls {
        input.push(json!({
            "type": "function_call",
            "namespace": TOOL_NAMESPACE,
            "call_id": call.id,
            "name": call.name,
            "arguments": call.arguments,
        }));
    }
}

fn encode_input_message(
    input: &mut Vec<Value>,
    message: &nexora_core::provider::AiMessage,
) -> Result<(), ExecutorError> {
    let role = match message.role {
        AiRole::System => "developer",
        AiRole::User => "user",
        AiRole::Assistant => {
            if message
                .attachments
                .iter()
                .any(|attachment| matches!(attachment.payload, AiAttachmentPayload::Base64(_)))
            {
                return Err(ExecutorError::InvalidRequest);
            }
            let text = message.composed_content();
            if !text.is_empty() {
                input.push(json!({ "role": "assistant", "content": text }));
            }
            push_tool_calls(input, &message.tool_calls);
            return Ok(());
        }
        AiRole::Tool => {
            let result = message
                .tool_result
                .as_ref()
                .ok_or(ExecutorError::InvalidRequest)?;
            input.push(json!({
                "type": "function_call_output",
                "call_id": result.call_id,
                "output": result.content,
            }));
            return Ok(());
        }
    };
    let mut content = Vec::new();
    let text = message.composed_content();
    if !text.is_empty() {
        content.push(json!({ "type": "input_text", "text": text }));
    }
    for attachment in &message.attachments {
        if let AiAttachmentPayload::Base64(data) = &attachment.payload {
            if message.role != AiRole::User {
                return Err(ExecutorError::InvalidRequest);
            }
            let mime = attachment
                .mime_type
                .as_deref()
                .ok_or(ExecutorError::InvalidRequest)?;
            let data_url = format!("data:{mime};base64,{data}");
            if matches!(
                mime,
                "image/png" | "image/jpeg" | "image/webp" | "image/gif"
            ) {
                content.push(json!({ "type": "input_image", "image_url": data_url }));
            } else if mime == "application/pdf" {
                content.push(json!({
                    "type": "input_file",
                    "filename": attachment.file_name,
                    "file_data": data_url,
                }));
            } else {
                return Err(ExecutorError::InvalidRequest);
            }
        }
    }
    if !content.is_empty() {
        input.push(json!({ "role": role, "content": content }));
    }
    push_tool_calls(input, &message.tool_calls);
    Ok(())
}

#[cfg(test)]
fn request_body(request: &AiRequest) -> Result<Value, ExecutorError> {
    let policy = crate::application::capabilities::prepare_db_less_model_policy(
        PROVIDER_NAME,
        &request.model,
        None,
    );
    request_body_with_policy(request, &policy).map(|(body, _)| body)
}

fn request_body_with_policy<'a>(
    request: &'a AiRequest,
    policy: &PreparedModelPolicy,
) -> Result<(Value, Vec<&'a ToolDefinition>), ExecutorError> {
    let mut input = Vec::new();
    for message in request.messages.iter() {
        encode_input_message(&mut input, message)?;
    }
    let mut payload =
        json!({ "model": request.model, "input": input, "store": false, "stream": true });
    if let Some(config) = &request.model_config {
        if config.temperature.is_some() || config.max_tokens.is_some() {
            return Err(ExecutorError::InvalidRequest);
        }
        if let Some(effort) = policy.validate_explicit_wire_effort(config.effort.as_deref())? {
            payload["reasoning"] = json!({"effort": effort.as_str()});
        }
    }
    let eligible = policy.eligible_tools(&request.tools);
    if !eligible.is_empty() {
        let tools: Vec<_> = eligible
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters,
                    "strict": false,
                })
            })
            .collect();
        payload["tools"] = json!([{
            "type": "namespace", "name": TOOL_NAMESPACE,
            "description": "Tools provided by Nexora", "tools": tools,
        }]);
    }
    Ok((payload, eligible))
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum PlanEvent {
    #[serde(rename = "response.output_text.delta")]
    Text { delta: String },
    #[serde(rename = "response.completed")]
    Completed { response: CompletedTurn },
    #[serde(rename = "response.failed")]
    Failed { response: FailedTurn },
    #[serde(rename = "response.incomplete")]
    Incomplete,
    #[serde(rename = "error")]
    Error,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct FailedTurn {
    error: Option<PlanError>,
}

#[derive(Deserialize)]
struct PlanError {
    code: String,
}

fn classify_failure(error: Option<&PlanError>) -> ExecutorError {
    match error.map(|error| error.code.as_str()) {
        Some("subscription_sharing_usage_limit_exceeded") => ExecutorError::RateLimited {
            retry_after_secs: None,
        },
        Some("subscription_sharing_usage_unavailable") => ExecutorError::ProviderUnavailable,
        Some("chatpass_v2_scope_not_authorized" | "chatpass_v2_invalid_authorization_context") => {
            ExecutorError::Authentication
        }
        Some("context_length_exceeded") => ExecutorError::ContextLengthExceeded,
        _ => ExecutorError::Failure,
    }
}

#[derive(Deserialize)]
struct CompletedTurn {
    model: String,
    output: Vec<OutputItem>,
    usage: Option<TokenUsage>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum OutputItem {
    Message {
        content: Vec<OutputContent>,
    },
    FunctionCall {
        namespace: Option<String>,
        call_id: String,
        name: String,
        arguments: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum OutputContent {
    OutputText {
        text: String,
    },
    Refusal {
        refusal: String,
    },
    #[serde(other)]
    Other,
}

impl CompletedTurn {
    fn into_response(
        self,
        advertised_tools: &[&ToolDefinition],
    ) -> Result<AiResponse, ExecutorError> {
        let mut text = String::new();
        let mut calls: Vec<ToolCall> = Vec::new();
        for item in self.output {
            match item {
                OutputItem::Message { content } => {
                    for part in content {
                        match part {
                            OutputContent::OutputText { text: chunk } => text.push_str(&chunk),
                            OutputContent::Refusal { refusal } => text.push_str(&refusal),
                            OutputContent::Other => {}
                        }
                    }
                }
                OutputItem::FunctionCall {
                    namespace,
                    call_id,
                    name,
                    arguments,
                } => {
                    let valid_namespace =
                        namespace.is_none() || namespace.as_deref() == Some(TOOL_NAMESPACE);
                    if !valid_namespace
                        || call_id.is_empty()
                        || calls.iter().any(|call| call.id == call_id)
                        || !advertised_tools.iter().any(|tool| tool.name == name)
                    {
                        return Err(ExecutorError::UnexpectedResponse);
                    }
                    calls.push(ToolCall {
                        id: call_id,
                        name,
                        arguments,
                        thought_signature: None,
                    });
                }
                OutputItem::Other => {}
            }
        }
        if text.is_empty() && calls.is_empty() {
            return Err(ExecutorError::UnexpectedResponse);
        }
        Ok(AiResponse {
            content: text,
            model: self.model,
            tool_calls: calls,
            usage: self.usage,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexora_core::provider::AiMessage;
    use std::fmt::Write as _;
    use std::io::{BufRead as _, BufReader, Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    fn fixture_request() -> AiRequest {
        AiRequest {
            provider: PROVIDER_NAME.to_owned(),
            model: "fixture-model".to_owned(),
            messages: Arc::new(vec![AiMessage {
                role: AiRole::User,
                content: "Synthetic input".to_owned(),
                attachments: vec![],
                tool_calls: vec![],
                tool_result: None,
            }]),
            tools: Arc::new(vec![]),
            model_config: None,
            request_timeout: Some(Duration::from_secs(5)),
        }
    }

    fn fixture_sse(events: Vec<Value>) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "POST /v1/responses HTTP/1.1");
            let mut header = String::new();
            let mut saw_auth = false;
            let mut body_length = 0;
            loop {
                header.clear();
                assert!(reader.read_line(&mut header).unwrap() > 0);
                if header.trim().is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("authorization") {
                    assert_eq!(value.trim(), "Bearer fixture-plan-bearer");
                    saw_auth = true;
                }
                if name.eq_ignore_ascii_case("content-length") {
                    body_length = value.trim().parse().unwrap();
                }
            }
            assert!(saw_auth);
            let mut body = vec![0; body_length];
            reader.read_exact(&mut body).unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["model"], "fixture-model");
            assert_eq!(value["store"], false);
            assert_eq!(value["stream"], true);
            assert_eq!(value["input"][0]["content"][0]["text"], "Synthetic input");
            assert!(value.get("temperature").is_none());
            let mut wire = String::new();
            for event in events {
                write!(wire, "data: {event}\n\n").unwrap();
            }
            write!(socket,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{wire}",
                wire.len(),
            ).unwrap();
        });
        (format!("http://{address}/v1/responses"), handle)
    }

    #[test]
    fn subscription_bearer_and_context_use_responses_and_require_completion() {
        assert_eq!(ENDPOINT, "https://api.openai.com/v1/responses");
        let delta = json!({"type": "response.output_text.delta", "delta": "Benign result"});
        let terminal = json!({
            "type":"response.completed",
            "response":{
                "model":"fixture-model",
                "output":[{"type":"message","content":[{"type":"output_text","text":"Benign result"}]}],
            }
        });
        let (url, server) = fixture_sse(vec![delta.clone(), terminal]);
        let events = Mutex::new(Vec::new());
        let executor = ChatGptPlanExecutor::new();
        let result = executor
            .send(
                &url,
                &fixture_request(),
                "fixture-plan-bearer",
                &CancellationToken::new(),
                &|event| events.lock().unwrap().push(event),
            )
            .unwrap();
        server.join().unwrap();
        assert_eq!(result.content, "Benign result");
        assert_eq!(
            events.into_inner().unwrap(),
            vec![StreamEvent::TextDelta("Benign result".into())]
        );

        let (url, server) = fixture_sse(vec![delta]);
        assert!(matches!(
            executor.send(
                &url,
                &fixture_request(),
                "fixture-plan-bearer",
                &CancellationToken::new(),
                &|_| {},
            ),
            Err(ExecutorError::UnexpectedResponse)
        ));
        server.join().unwrap();
    }

    fn capture_wire_sse(
        reply: &str,
    ) -> (
        String,
        Arc<Mutex<Option<Value>>>,
        std::thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(None::<Value>));
        let captured_srv = Arc::clone(&captured);
        let reply = reply.to_owned();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "POST /v1/responses HTTP/1.1");
            let mut header = String::new();
            let mut body_length = 0;
            loop {
                header.clear();
                assert!(reader.read_line(&mut header).unwrap() > 0);
                if header.trim().is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("content-length") {
                    body_length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; body_length];
            reader.read_exact(&mut body).unwrap();
            *captured_srv.lock().unwrap() = Some(serde_json::from_slice(&body).unwrap());
            let terminal = json!({
                "type": "response.completed",
                "response": {
                    "model": "fixture-model",
                    "output": [{
                        "type": "message",
                        "content": [{"type": "output_text", "text": reply}]
                    }]
                }
            });
            let wire = format!("data: {terminal}\n\n");
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{wire}",
                wire.len(),
            )
            .unwrap();
        });
        (format!("http://{address}/v1/responses"), captured, server)
    }

    fn text_message(role: AiRole, content: &str) -> AiMessage {
        AiMessage {
            role,
            content: content.to_owned(),
            attachments: vec![],
            tool_calls: vec![],
            tool_result: None,
        }
    }

    #[test]
    fn second_turn_encodes_assistant_history_as_string_not_output_text_parts() {
        let (url, captured, server) = capture_wire_sse("Second turn reply");
        let second_turn = AiRequest {
            provider: PROVIDER_NAME.to_owned(),
            model: "fixture-model".to_owned(),
            messages: Arc::new(vec![
                text_message(AiRole::System, "System instruction"),
                text_message(AiRole::User, "First question"),
                text_message(AiRole::Assistant, "First assistant reply"),
                text_message(AiRole::User, "Follow-up question"),
            ]),
            tools: Arc::new(vec![]),
            model_config: None,
            request_timeout: Some(Duration::from_secs(5)),
        };

        let executor = ChatGptPlanExecutor::new();
        let response = executor
            .send(
                &url,
                &second_turn,
                "fixture-plan-bearer",
                &CancellationToken::new(),
                &|_| {},
            )
            .expect("second turn succeeds");
        server.join().unwrap();
        assert_eq!(response.content, "Second turn reply");

        let wire_body = captured.lock().unwrap().take().expect("captured payload");
        let input = wire_body["input"].as_array().expect("input array");
        assert_eq!(input.len(), 4);
        assert_eq!(
            input[0],
            json!({
                "role": "developer",
                "content": [{"type": "input_text", "text": "System instruction"}]
            })
        );
        assert_eq!(
            input[1],
            json!({
                "role": "user",
                "content": [{"type": "input_text", "text": "First question"}]
            })
        );
        assert_eq!(
            input[2],
            json!({
                "role": "assistant",
                "content": "First assistant reply"
            })
        );
        assert!(
            input[2]["content"].is_string(),
            "assistant history inside easy input message must be a string, not output_text parts"
        );
        assert_eq!(
            input[3],
            json!({
                "role": "user",
                "content": [{"type": "input_text", "text": "Follow-up question"}]
            })
        );
    }

    #[test]
    fn function_call_accepts_null_or_nexora_namespace_and_rejects_foreign_namespace() {
        let mut request = fixture_request();
        request.tools = Arc::new(vec![nexora_core::provider::ToolDefinition {
            name: "read_file".to_owned(),
            description: "Read a file".to_owned(),
            parameters: json!({"type": "object", "properties": {}}),
        }]);

        let advertised: Vec<&ToolDefinition> = request.tools.iter().collect();

        // 1. Explicit `"namespace": null` is accepted.
        let turn_null: CompletedTurn = serde_json::from_value(json!({
            "model": "fixture-model",
            "output": [{
                "type": "function_call",
                "namespace": null,
                "call_id": "call-null-ns",
                "name": "read_file",
                "arguments": "{}"
            }]
        }))
        .expect("deserialize function_call with null namespace");
        let resp_null = turn_null
            .into_response(&advertised)
            .expect("null namespace function call must be accepted");
        assert_eq!(resp_null.tool_calls.len(), 1);
        assert_eq!(resp_null.tool_calls[0].id, "call-null-ns");
        assert_eq!(resp_null.tool_calls[0].name, "read_file");

        // 2. Omitted `namespace` field is also accepted.
        let turn_omitted: CompletedTurn = serde_json::from_value(json!({
            "model": "fixture-model",
            "output": [{
                "type": "function_call",
                "call_id": "call-omitted-ns",
                "name": "read_file",
                "arguments": "{}"
            }]
        }))
        .expect("deserialize function_call with omitted namespace");
        let resp_omitted = turn_omitted
            .into_response(&advertised)
            .expect("omitted namespace function call must be accepted");
        assert_eq!(resp_omitted.tool_calls.len(), 1);
        assert_eq!(resp_omitted.tool_calls[0].id, "call-omitted-ns");

        // 3. Matching `TOOL_NAMESPACE` ("nexora") continues to be accepted.
        let turn_nexora: CompletedTurn = serde_json::from_value(json!({
            "model": "fixture-model",
            "output": [{
                "type": "function_call",
                "namespace": TOOL_NAMESPACE,
                "call_id": "call-nexora-ns",
                "name": "read_file",
                "arguments": "{}"
            }]
        }))
        .expect("deserialize function_call with nexora namespace");
        let resp_nexora = turn_nexora
            .into_response(&advertised)
            .expect("nexora namespace function call must be accepted");
        assert_eq!(resp_nexora.tool_calls.len(), 1);
        assert_eq!(resp_nexora.tool_calls[0].id, "call-nexora-ns");

        // 4. Foreign namespace is still rejected.
        let turn_foreign: CompletedTurn = serde_json::from_value(json!({
            "model": "fixture-model",
            "output": [{
                "type": "function_call",
                "namespace": "foreign_ns",
                "call_id": "call-foreign-ns",
                "name": "read_file",
                "arguments": "{}"
            }]
        }))
        .expect("deserialize function_call with foreign namespace");
        assert!(matches!(
            turn_foreign.into_response(&advertised),
            Err(ExecutorError::UnexpectedResponse)
        ));
    }

    #[test]
    fn pr03_p6_chatgpt_plan_omits_default_and_rejects_unsupported_max_effort() {
        let mut req_default = fixture_request();
        req_default.model_config = Some(
            nexora_core::provider::ModelConfig::new("fixture-model")
                .with_effort(Some("default".into())),
        );
        let body_default = request_body(&req_default).expect("default effort omits reasoning");
        assert!(body_default.get("reasoning").is_none());

        // Without exact model-level metadata or manual override, `resolve_wire_effort_for_connection`
        // rejects `xhigh` even for a model name whose adapter supports `xhigh`.
        let mut req_unverified = fixture_request();
        req_unverified.model = "gpt-5".to_owned();
        req_unverified.model_config = Some(
            nexora_core::provider::ModelConfig::new("gpt-5").with_effort(Some("xhigh".into())),
        );
        assert!(matches!(
            request_body(&req_unverified),
            Err(ExecutorError::InvalidRequest)
        ));

        // Unknown model without manual override is gated out by resolve_wire_effort_for_connection.
        let mut req_unknown = fixture_request();
        req_unknown.model_config = Some(
            nexora_core::provider::ModelConfig::new("fixture-model")
                .with_effort(Some("xhigh".into())),
        );
        assert!(matches!(
            request_body(&req_unknown),
            Err(ExecutorError::InvalidRequest)
        ));

        // Manual override prepared through canonical resolution enables `xhigh` for that exact
        // model while adapter vocabulary filtering still excludes `max` on Responses API.
        let db = crate::infrastructure::database::in_memory_database();
        crate::application::capabilities::set_manual_override(
            &db,
            PROVIDER_NAME,
            "fixture-model",
            Some(crate::application::capabilities::ModelCapabilityOverride {
                supports_thinking: Some(true),
                supported_efforts: Some(vec!["xhigh".to_owned(), "max".to_owned()]),
                ..Default::default()
            }),
        )
        .expect("set manual override");
        let policy =
            crate::application::capabilities::prepare_connection_policy(&db, PROVIDER_NAME, None);
        let exec = ChatGptPlanExecutor::new().with_execution_policy(policy);
        let (body_override, _) =
            request_body_with_policy(&req_unknown, &exec.model_policy(&req_unknown.model))
                .expect("manual override permits xhigh");
        assert_eq!(body_override["reasoning"]["effort"], "xhigh");

        // Adapter gating still rejects `max` on the Responses API even if manually listed.
        let mut req_max = fixture_request();
        req_max.model_config = Some(
            nexora_core::provider::ModelConfig::new("fixture-model")
                .with_effort(Some("max".into())),
        );
        assert!(matches!(
            request_body_with_policy(&req_max, &exec.model_policy(&req_max.model)),
            Err(ExecutorError::InvalidRequest)
        ));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn ordinary_plan_models_keep_tools_without_override() {
        use crate::application::capabilities::{
            cache_api_metadata, clear_api_metadata_cache, prepare_connection_policy,
            resolve_model_capabilities, set_manual_override, CapabilityProvenance,
            ModelCapabilityOverride, TEST_CACHE_MUTEX,
        };
        use crate::infrastructure::providers::metadata::ApiModelMetadata;

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = crate::infrastructure::database::in_memory_database();

        let sample_tools = Arc::new(vec![ToolDefinition {
            name: "read_file".to_owned(),
            description: "Read a file".to_owned(),
            parameters: json!({"type": "object", "properties": {}}),
        }]);

        // 1. Positive control FIRST: ordinary supported Plan slugs keep namespace tools
        //    with empty cache and no overrides, WITHOUT inventing numeric windows or efforts.
        for slug in ["gpt-5", "gpt-4o", "o3", "o4-mini", "gpt-4.1"] {
            let caps = resolve_model_capabilities(&db, PROVIDER_NAME, slug);
            assert!(
                caps.supports_tools,
                "ordinary Plan slug {slug} must resolve supports_tools=true"
            );
            assert_eq!(
                caps.field_provenance.supports_tools,
                CapabilityProvenance::BuiltInCatalog
            );
            assert_eq!(
                caps.context_window, None,
                "Plan baseline must not invent numeric context window for {slug}"
            );
            assert!(
                caps.supported_efforts.is_empty(),
                "Plan baseline must not invent graded efforts for {slug}"
            );

            let mut req = fixture_request();
            req.model = slug.to_owned();
            req.tools = Arc::clone(&sample_tools);
            let exec = ChatGptPlanExecutor::new().with_execution_policy(prepare_connection_policy(
                &db,
                PROVIDER_NAME,
                None,
            ));
            let (body, advertised) =
                request_body_with_policy(&req, &exec.model_policy(&req.model)).expect("serialize");
            assert_eq!(advertised.len(), 1);
            assert_eq!(body["tools"][0]["type"], "namespace");
            assert_eq!(body["tools"][0]["name"], TOOL_NAMESPACE);
            assert_eq!(body["tools"][0]["tools"][0]["name"], "read_file");
        }

        // 2. Sparse metadata (`supports_tools: None`) preserves the Plan tool baseline.
        cache_api_metadata(
            PROVIDER_NAME,
            &[ApiModelMetadata {
                model_id: "gpt-5".to_owned(),
                ..ApiModelMetadata::default()
            }],
        );
        let mut req_gpt5 = fixture_request();
        req_gpt5.model = "gpt-5".to_owned();
        req_gpt5.tools = Arc::clone(&sample_tools);
        let sparse_body = request_body(&req_gpt5).expect("sparse metadata preserves baseline");
        assert!(sparse_body.get("tools").is_some());

        // 3. Explicit manual denial omits tools over the verified Plan tool baseline.
        set_manual_override(
            &db,
            PROVIDER_NAME,
            "gpt-5",
            Some(ModelCapabilityOverride {
                supports_tools: Some(false),
                ..Default::default()
            }),
        )
        .expect("set manual tool denial");
        let exec_manual_deny = ChatGptPlanExecutor::new()
            .with_execution_policy(prepare_connection_policy(&db, PROVIDER_NAME, None));
        let (body_manual_deny, _) =
            request_body_with_policy(&req_gpt5, &exec_manual_deny.model_policy(&req_gpt5.model))
                .expect("serialize with manual tool denial");
        assert!(body_manual_deny.get("tools").is_none());
        set_manual_override(&db, PROVIDER_NAME, "gpt-5", None).expect("clear manual override");

        // 4. Explicit API denial omits tools over the verified Plan tool baseline.
        cache_api_metadata(
            PROVIDER_NAME,
            &[ApiModelMetadata {
                model_id: "gpt-5".to_owned(),
                supports_tools: Some(false),
                ..ApiModelMetadata::default()
            }],
        );
        let body_api_deny = request_body(&req_gpt5).expect("serialize with API tool denial");
        assert!(body_api_deny.get("tools").is_none());

        // 5. Unknown custom Plan slug remains conservative without override, and enables
        //    tools when explicitly allowed via manual override.
        let mut req_custom = fixture_request();
        req_custom.model = "custom-chatgpt-plan-model".to_owned();
        req_custom.tools = Arc::clone(&sample_tools);
        assert!(
            request_body(&req_custom)
                .expect("serialize unlisted custom slug")
                .get("tools")
                .is_none(),
            "unknown custom Plan slug must stay conservative"
        );
        set_manual_override(
            &db,
            PROVIDER_NAME,
            "custom-chatgpt-plan-model",
            Some(ModelCapabilityOverride {
                supports_tools: Some(true),
                ..Default::default()
            }),
        )
        .expect("set manual tool allow");
        let exec_allow = ChatGptPlanExecutor::new()
            .with_execution_policy(prepare_connection_policy(&db, PROVIDER_NAME, None));
        let (body_allow, _) =
            request_body_with_policy(&req_custom, &exec_allow.model_policy(&req_custom.model))
                .expect("serialize with manual tool allow");
        assert!(body_allow.get("tools").is_some());

        clear_api_metadata_cache();
    }

    fn spawn_plan_sse_sequence(
        responses: Vec<Vec<Value>>,
    ) -> (String, Arc<Mutex<Vec<Value>>>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured_srv = Arc::clone(&captured);
        let handle = std::thread::spawn(move || {
            for events in responses {
                let (mut socket, _) = listener.accept().expect("accept");
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .expect("read timeout");
                let mut reader = BufReader::new(&mut socket);
                let mut line = String::new();
                reader.read_line(&mut line).expect("request line");
                assert_eq!(line.trim(), "POST /v1/responses HTTP/1.1");
                let mut header = String::new();
                let mut body_length = 0usize;
                loop {
                    header.clear();
                    assert!(reader.read_line(&mut header).expect("header") > 0);
                    if header.trim().is_empty() {
                        break;
                    }
                    let (name, value) = header.split_once(':').expect("header pair");
                    if name.eq_ignore_ascii_case("content-length") {
                        body_length = value.trim().parse().expect("content-length");
                    }
                }
                let mut body = vec![0; body_length];
                reader.read_exact(&mut body).expect("read body");
                captured_srv
                    .lock()
                    .unwrap()
                    .push(serde_json::from_slice(&body).expect("parse wire json"));
                let mut wire = String::new();
                for ev in events {
                    write!(wire, "data: {ev}\n\n").expect("format sse");
                }
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{wire}",
                    wire.len()
                )
                .expect("write sse");
            }
        });
        (format!("http://{addr}/v1/responses"), captured, handle)
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn plan_registry_executor_completes_tool_only_turn_and_continuation() {
        use crate::application::agent::runner::test_support::temp_workspace;
        use crate::application::agent::runner::AgentRunner;
        use crate::application::capabilities::{
            clear_api_metadata_cache, set_manual_override, ModelCapabilityOverride,
            TEST_CACHE_MUTEX,
        };
        use crate::application::execution::{ExecutionSources, RequestExecutionService};
        use crate::application::providers::ProviderService;
        use crate::infrastructure::providers::registry::NexoraProviderExecutors;
        use nexora_core::provider::{CredentialError, CredentialSource};

        struct StubCred;
        impl CredentialSource for StubCred {
            fn exists(&self, _p: &str) -> Result<bool, CredentialError> {
                Ok(true)
            }
            fn read(&self, _p: &str) -> Result<Option<String>, CredentialError> {
                Ok(Some("synthetic-oauth-handle".to_string()))
            }
        }

        let _guard = TEST_CACHE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        clear_api_metadata_cache();
        let db = crate::infrastructure::database::in_memory_database();
        ProviderService::new(&db)
            .create(PROVIDER_NAME, PROVIDER_DISPLAY_NAME)
            .expect("register plan provider");

        let ws = temp_workspace();
        std::fs::write(ws.join("note.txt"), "exact-plan-tool-observation").expect("seed file");

        // 1. Two-turn production AgentRunner loop over registry-configured Plan executor
        //    on ordinary `gpt-5` (positive baseline from #7, no manual override):
        //    Turn 1 -> namespace tools POST -> tool-only `response.completed` -> `read_file`
        //    dispatch -> Turn 2 -> paired `function_call` + `function_call_output` -> final text.
        let turn1 = vec![json!({
            "type": "response.completed",
            "response": {
                "model": "gpt-5",
                "output": [{
                    "type": "function_call",
                    "namespace": "nexora",
                    "call_id": "c1",
                    "name": "read_file",
                    "arguments": "{\"path\":\"note.txt\"}"
                }]
            }
        })];
        let turn2 = vec![
            json!({"type": "response.output_text.delta", "delta": "Read: exact-plan-tool-observation"}),
            json!({
                "type": "response.completed",
                "response": {
                    "model": "gpt-5",
                    "output": [{
                        "type": "message",
                        "content": [{"type": "output_text", "text": "Read: exact-plan-tool-observation"}]
                    }]
                }
            }),
        ];
        let (url, captured, srv) = spawn_plan_sse_sequence(vec![turn1, turn2]);
        let sources = ExecutionSources::with_test_sources(
            Arc::new(NexoraProviderExecutors::new().with_test_plan_transport(&url, "plan-bearer")),
            Arc::new(StubCred),
        );
        let exec = RequestExecutionService::with_sources(&db, sources)
            .resolve_executor_for(PROVIDER_NAME)
            .expect("resolve configured Plan executor");

        let answer = AgentRunner::new(exec.as_ref(), &ws)
            .run(
                PROVIDER_NAME,
                "gpt-5",
                "synthetic-oauth-handle",
                "Read note.txt",
            )
            .expect("two-turn Plan tool run succeeds");
        srv.join().expect("join 2-turn server");
        assert_eq!(answer, "Read: exact-plan-tool-observation");

        let posts = captured.lock().unwrap();
        assert_eq!(posts.len(), 2);
        assert_eq!(posts[0]["tools"][0]["type"], "namespace");
        assert_eq!(posts[0]["tools"][0]["name"], "nexora");
        assert!(posts[0]["tools"][0]["tools"]
            .as_array()
            .expect("namespace tools")
            .iter()
            .any(|t| t["name"] == "read_file"));

        let second_input = posts[1]["input"].as_array().expect("turn 2 input");
        let saw_call = second_input.iter().any(|item| {
            item["type"] == "function_call"
                && item["namespace"] == "nexora"
                && item["call_id"] == "c1"
                && item["name"] == "read_file"
        });
        let saw_output = second_input.iter().any(|item| {
            item["type"] == "function_call_output"
                && item["call_id"] == "c1"
                && item["output"]
                    .as_str()
                    .is_some_and(|s| s.contains("exact-plan-tool-observation"))
        });
        assert!(saw_call, "turn 2 must carry paired function_call c1");
        assert!(
            saw_output,
            "turn 2 must carry paired function_call_output with exact generated observation"
        );
        drop(posts);

        // 2. Both `execute` and `execute_stream_events` entrypoints honor manual allow on a custom slug.
        set_manual_override(
            &db,
            PROVIDER_NAME,
            "custom-plan-slug",
            Some(ModelCapabilityOverride {
                supports_tools: Some(true),
                ..Default::default()
            }),
        )
        .expect("allow custom plan slug");
        let single_done = || {
            vec![json!({
                "type": "response.completed",
                "response": {
                    "model": "custom-plan-slug",
                    "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}]
                }
            })]
        };
        let (url_both, cap_both, srv_both) =
            spawn_plan_sse_sequence(vec![single_done(), single_done()]);
        let exec_both = RequestExecutionService::with_sources(
            &db,
            ExecutionSources::with_test_sources(
                Arc::new(
                    NexoraProviderExecutors::new()
                        .with_test_plan_transport(&url_both, "plan-bearer"),
                ),
                Arc::new(StubCred),
            ),
        )
        .resolve_executor_for(PROVIDER_NAME)
        .expect("resolve custom allow executor");
        let mut req_custom = fixture_request();
        req_custom.model = "custom-plan-slug".to_owned();
        req_custom.tools = Arc::new(vec![ToolDefinition {
            name: "read_file".to_owned(),
            description: "Read".to_owned(),
            parameters: json!({"type": "object"}),
        }]);
        exec_both
            .execute(
                &req_custom,
                "synthetic-oauth-handle",
                &CancellationToken::new(),
            )
            .expect("non-stream execute");
        exec_both
            .execute_stream_events(
                &req_custom,
                "synthetic-oauth-handle",
                &CancellationToken::new(),
                &|_| {},
            )
            .expect("stream execute");
        srv_both.join().expect("join both entrypoints");
        let both_posts = cap_both.lock().unwrap();
        assert!(both_posts[0].get("tools").is_some());
        assert_eq!(both_posts[0].get("tools"), both_posts[1].get("tools"));
        drop(both_posts);

        // 3. Manual denial omits tools on wire AND rejects any smuggled function_call with
        //    ZERO tool execution on disk.
        std::fs::write(ws.join("forbidden.txt"), "untouched").expect("seed forbidden");
        set_manual_override(
            &db,
            PROVIDER_NAME,
            "gpt-5",
            Some(ModelCapabilityOverride {
                supports_tools: Some(false),
                ..Default::default()
            }),
        )
        .expect("deny gpt-5 tools");
        let smuggled = vec![json!({
            "type": "response.completed",
            "response": {
                "model": "gpt-5",
                "output": [{
                    "type": "function_call",
                    "namespace": "nexora",
                    "call_id": "c_denied",
                    "name": "write_file",
                    "arguments": "{\"path\":\"forbidden.txt\",\"content\":\"pwned\"}"
                }]
            }
        })];
        let (url_deny, cap_deny, srv_deny) = spawn_plan_sse_sequence(vec![smuggled]);
        let exec_deny = RequestExecutionService::with_sources(
            &db,
            ExecutionSources::with_test_sources(
                Arc::new(
                    NexoraProviderExecutors::new()
                        .with_test_plan_transport(&url_deny, "plan-bearer"),
                ),
                Arc::new(StubCred),
            ),
        )
        .resolve_executor_for(PROVIDER_NAME)
        .expect("resolve denied Plan executor");
        let deny_res = AgentRunner::new(exec_deny.as_ref(), &ws).run(
            PROVIDER_NAME,
            "gpt-5",
            "synthetic-oauth-handle",
            "try tool",
        );
        srv_deny.join().expect("join deny server");
        assert!(deny_res.is_err(), "smuggled tool on denied wire must fail");
        assert!(
            cap_deny.lock().unwrap()[0].get("tools").is_none(),
            "denied Plan wire request must omit tools"
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("forbidden.txt")).expect("read forbidden"),
            "untouched",
            "zero tool execution allowed when tools are denied"
        );

        let _ = std::fs::remove_dir_all(&ws);
        clear_api_metadata_cache();
    }
}
