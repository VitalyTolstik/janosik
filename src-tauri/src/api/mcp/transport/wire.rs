use super::{json, Admission, RpcResult, Value};
use axum::{
    body::Bytes,
    extract::Request,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::TryStreamExt;
use std::time::Duration;

pub(super) const VERSION: &str = "mcp-protocol-version";
pub(super) const SESSION: &str = "mcp-session-id";
const BODY_LIMIT: usize = 256 * 1024;
const CANCEL_LIMIT: usize = 4 * 1024;

pub(super) type Http<T> = Result<T, Fault>;

#[derive(Debug)]
pub(super) enum Fault {
    Invalid,
    Parse,
    Method,
    Media,
    Accept,
    Version,
    MissingSession,
    Reinitialize,
    NotReady,
    Forbidden,
    NotFound,
    Conflict,
    TooLarge,
    Timeout,
    Busy,
    Internal,
}

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        use StatusCode as S;
        let (status, code, message) = match self {
            Self::Invalid => (S::BAD_REQUEST, -32600, "Invalid request"),
            Self::Parse => (S::BAD_REQUEST, -32700, "Invalid JSON"),
            Self::Method => (S::METHOD_NOT_ALLOWED, -32000, "Method not allowed"),
            Self::Media => (
                S::UNSUPPORTED_MEDIA_TYPE,
                -32000,
                "Expected application/json",
            ),
            Self::Accept => (S::NOT_ACCEPTABLE, -32000, "Invalid Accept header"),
            Self::Version => (S::BAD_REQUEST, -32000, "Invalid protocol version"),
            Self::MissingSession => (S::BAD_REQUEST, -32000, "Session required"),
            Self::Reinitialize => (S::BAD_REQUEST, -32600, "Session already initialized"),
            Self::NotReady => (S::BAD_REQUEST, -32002, "Server not initialized"),
            Self::Forbidden => (S::FORBIDDEN, -32000, "Forbidden"),
            Self::NotFound => (S::NOT_FOUND, -32000, "Session not found"),
            Self::Conflict => (S::CONFLICT, -32000, "Request already active"),
            Self::TooLarge => (S::PAYLOAD_TOO_LARGE, -32000, "Message too large"),
            Self::Timeout => (S::REQUEST_TIMEOUT, -32000, "Request timeout"),
            Self::Busy => (S::SERVICE_UNAVAILABLE, -32000, "Server busy"),
            Self::Internal => (S::INTERNAL_SERVER_ERROR, -32603, "Internal error"),
        };
        let mut response = (
            status,
            Json(json!({"jsonrpc":"2.0","error":{"code":code,"message":message}})),
        )
            .into_response();
        if status == S::SERVICE_UNAVAILABLE {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        }
        if status == S::METHOD_NOT_ALLOWED {
            response
                .headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("POST, GET, DELETE"));
        }
        response
    }
}

pub(super) fn single<'a>(headers: &'a HeaderMap, name: &str) -> Http<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let first = values
        .next()
        .map(|h| h.to_str())
        .transpose()
        .map_err(|_| Fault::Invalid)?;
    if values.next().is_some() {
        return Err(Fault::Invalid);
    }
    Ok(first)
}

/// POST clients advertise both formats. Prefer JSON at equal priority.
pub(super) fn accept(headers: &HeaderMap, post: bool) -> Http<bool> {
    let (mut json, mut events) = (0_f32, 0_f32);
    for header in headers.get_all(header::ACCEPT) {
        for item in header.to_str().map_err(|_| Fault::Accept)?.split(',') {
            let mut parts = item.split(';');
            let mime = parts.next().unwrap_or_default().trim();
            let mut weight = 1_f32;
            for param in parts {
                if let Some((name, value)) = param.trim().split_once('=') {
                    if name.trim().eq_ignore_ascii_case("q") {
                        weight = value.trim().parse().map_err(|_| Fault::Accept)?;
                        if !(0.0..=1.0).contains(&weight) {
                            return Err(Fault::Accept);
                        }
                    }
                }
            }
            if mime.eq_ignore_ascii_case("application/json") {
                json = json.max(weight);
            } else if mime.eq_ignore_ascii_case("text/event-stream") {
                events = events.max(weight);
            }
        }
    }
    if events == 0.0 || (post && json == 0.0) {
        return Err(Fault::Accept);
    }
    Ok(events > json)
}

pub(super) struct Message {
    pub(super) method: String,
    pub(super) id: Option<Value>,
    pub(super) params: Value,
}

fn valid_id(id: &Value) -> bool {
    id.as_str().is_some_and(|s| s.len() <= 128)
        || id
            .as_i64()
            .is_some_and(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
}

pub(super) async fn read(req: Request, cancel_only: bool) -> Http<Message> {
    if !single(req.headers(), "content-type")?
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
        || req.headers().contains_key(header::CONTENT_ENCODING)
    {
        return Err(Fault::Media);
    }
    let (limit, seconds) = if cancel_only {
        (CANCEL_LIMIT, 1)
    } else {
        (BODY_LIMIT, 5)
    };
    if let Some(length) = single(req.headers(), "content-length")? {
        if length.parse::<u64>().map_err(|_| Fault::Invalid)? > limit as u64 {
            return Err(if cancel_only {
                Fault::Busy
            } else {
                Fault::TooLarge
            });
        }
    }
    let bytes = tokio::time::timeout(Duration::from_secs(seconds), async move {
        let mut buf = Vec::new();
        let mut body = req.into_body().into_data_stream();
        while let Some(chunk) = body.try_next().await.map_err(|_| Fault::Invalid)? {
            if chunk.len() > limit - buf.len() {
                return Err(if cancel_only {
                    Fault::Busy
                } else {
                    Fault::TooLarge
                });
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    })
    .await
    .map_err(|_| Fault::Timeout)??;
    let mut raw: Value = serde_json::from_slice(&bytes).map_err(|_| Fault::Parse)?;
    let obj = raw.as_object_mut().ok_or(Fault::Invalid)?;
    let id = obj.remove("id");
    let method = obj
        .get("method")
        .and_then(Value::as_str)
        .ok_or(Fault::Invalid)?
        .to_owned();
    let params = obj.remove("params").unwrap_or_else(|| json!({}));
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || obj.contains_key("result")
        || obj.contains_key("error")
        || id.as_ref().is_some_and(|id| !valid_id(id))
        || method.is_empty()
        || !params.is_object()
    {
        return Err(Fault::Invalid);
    }
    if cancel_only && (id.is_some() || method != "notifications/cancelled") {
        return Err(Fault::Busy);
    }
    if method == "notifications/cancelled" && !valid_id(&params["requestId"]) {
        return Err(Fault::Invalid);
    }
    Ok(Message { method, id, params })
}

pub(super) fn negotiate(params: &Value, header: Option<&str>) -> Http<&'static str> {
    let offered = params["protocolVersion"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Fault::Version)?;
    if !params["capabilities"].is_object()
        || !params["clientInfo"]["name"].is_string()
        || !params["clientInfo"]["version"].is_string()
    {
        return Err(Fault::Invalid);
    }
    // A newer client can accept this server's latest implemented revision.
    let selected = match offered {
        "2025-03-26" => "2025-03-26",
        _ => "2025-06-18",
    };
    if header.is_some_and(|v| v != selected) {
        return Err(Fault::Version);
    }
    Ok(selected)
}

// A slow client may still hold a response in the HTTP write buffer.
// Keep its permit until the last byte slice is released.
struct Reply {
    bytes: Vec<u8>,
    _admission: Admission,
}

impl AsRef<[u8]> for Reply {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

pub(super) fn reply(
    id: Value,
    result: RpcResult,
    sse: bool,
    admission: Admission,
) -> Http<Response> {
    let mut value = json!({"jsonrpc":"2.0","id":id});
    match result {
        Ok(result) => value["result"] = result,
        Err((code, message)) => {
            value["error"] = json!({"code":code,"message":message});
        }
    };
    // POST has one final JSON-RPC reply. Compact JSON escapes all CR/LF.
    let mut bytes = Vec::new();
    let mime = if sse {
        bytes.extend_from_slice(b"data: ");
        "text/event-stream"
    } else {
        "application/json"
    };
    serde_json::to_writer(&mut bytes, &value).map_err(|_| Fault::Internal)?;
    if sse {
        bytes.extend_from_slice(b"\n\n");
    }
    let payload = Bytes::from_owner(Reply {
        bytes,
        _admission: admission,
    });
    Ok(([(header::CONTENT_TYPE, mime)], payload).into_response())
}
