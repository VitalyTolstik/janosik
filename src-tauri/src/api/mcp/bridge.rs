use super::{error, Context};
use axum::{
    body::{to_bytes, Body},
    http::{header, Method, Request, StatusCode},
};
use serde_json::{json, Value};
use tower::ServiceExt;

const MAX_REPLY: usize = 4 * 1024 * 1024;

impl Context {
    pub(super) async fn get(&self, path: &str) -> Result<Value, Value> {
        self.send(Method::GET, path, Value::Null, None).await
    }

    /// Paths are assembled by the tool handlers, never supplied by callers.
    /// Use the same typed extractors, PolicyGate checks, and writer as REST.
    pub(super) async fn send(
        &self,
        method: Method,
        path: &str,
        body: Value,
        key: Option<&str>,
    ) -> Result<Value, Value> {
        let invalid = || error("validation_failed", "Error: invalid local request.");
        let route = path.split('?').next().unwrap_or_default();
        if !route.starts_with('/')
            || path.contains('#')
            || route[1..].split('/').any(|s| super::id(s).is_err())
            || !matches!(
                route.split('/').nth(1),
                Some("auth" | "boards" | "cards" | "comments" | "attachments")
            )
        {
            return Err(invalid());
        }
        let is_write = method != Method::GET;
        let mut builder = Request::builder()
            .method(method)
            .uri(format!("/api/v1{path}"))
            .extension(self.principal.clone());
        if let super::Principal::Pat {
            session_id: Some(session),
            ..
        } = &self.principal
        {
            builder = builder.header("x-agent-session", session);
        }
        if let Some(approval) = self.approval.as_ref().filter(|_| is_write) {
            builder = builder.header("x-approval-id", approval);
        }
        if let Some(key) = key {
            builder = builder.header("idempotency-key", key);
        }
        let payload = if body.is_null() {
            Body::empty()
        } else {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&body).map_err(|_| invalid())?)
        };
        let request = builder.body(payload).map_err(|_| invalid())?;
        let response = self
            .rest
            .clone()
            .oneshot(request)
            .await
            .unwrap_or_else(|never| match never {});
        let status = response.status();
        let data = to_bytes(response.into_body(), MAX_REPLY)
            .await
            .map_err(|_| {
                error(
                    "payload_too_large",
                    "Error: response too large. Request fewer cards or a smaller page.",
                )
            })?;
        let value = if data.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&data).unwrap_or(Value::Null)
        };
        if !status.is_success() {
            return Err(failure(status, value));
        }
        if value.is_null() && !data.is_empty() {
            return Err(error("invalid_response", "Error: invalid local response."));
        }
        Ok(value)
    }
}

pub(super) fn failure(status: StatusCode, value: Value) -> Value {
    let default = match status.as_u16() {
        400 | 422 => "validation_failed",
        401 => "unauthorized",
        403 => "forbidden",
        404 => "not_found",
        409 => "conflict",
        413 => "payload_too_large",
        429 => "rate_limited",
        503 => "service_unavailable",
        _ => "internal_error",
    };
    let code = value
        .get("code")
        .and_then(Value::as_str)
        .filter(|s| super::id(s).is_ok())
        .unwrap_or(default);
    let hint = match code {
        "version_conflict" => "Read the current version and reapply your changes.",
        "approval_required" => "Request approval before retrying.",
        "approval_mismatch" => "Approval does not match the exact submitted plan.",
        "agent_paused" => "An authorized human must resume this agent.",
        "agent_session_closed" => "Start a new session before continuing.",
        "not_found" => "Check the board and resource identifiers.",
        "wip_limit" => "The destination column is full.",
        "scope_denied" | "forbidden" => "The API key is not allowed to perform this operation.",
        "definition_of_done" => "Finish the Definition of Done checklist and provide evidence.",
        _ => "The local API rejected the request.",
    };
    let mut result = error(code, format!("Error {status} ({code}): {hint}"));
    let data = &mut result["structuredContent"];
    data["status"] = json!(status.as_u16());
    if matches!(status.as_u16(), 429 | 503) {
        data["retryable"] = json!(true);
    }
    // Preserve conflict details without reflecting arbitrary bodies or paths.
    for field in [
        "currentVersion",
        "versions",
        "field",
        "conflict",
        "columnId",
        "retryable",
        "retryAfter",
        "scope",
        "limit",
        "current",
        "expected",
        "actual",
        "approvalId",
        "pauseScope",
        "sessionId",
        "planHash",
    ] {
        if let Some(v) = value.get(field) {
            data[field] = v.clone();
        }
    }
    result
}
