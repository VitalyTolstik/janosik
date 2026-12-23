//! Streamable HTTP for a single desktop profile. The outer API guard checks
//! Host, Origin and the bearer on every request, including GET and DELETE.
mod live;
mod session;
#[cfg(test)]
mod tests;
mod wire;

use super::{AppState, Context, Principal};
use axum::{
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Extension, Router,
};
use serde_json::{json, Value};
use session::{Admission, Registry, Session};
use std::sync::Arc;
use wire::{Fault, Http, Message, SESSION, VERSION};

struct Gateway {
    rest: Router,
    sessions: Registry,
    readers: Arc<tokio::sync::Semaphore>,
}

pub(in crate::api) fn routes(rest: Router) -> Router<Arc<AppState>> {
    Router::new()
        .route("/mcp", any(handle))
        .layer(Extension(Arc::new(Gateway {
            rest,
            sessions: Registry::default(),
            readers: super::read_slots(),
        })))
}

async fn handle(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Extension(gateway): Extension<Arc<Gateway>>,
    req: Request,
) -> Response {
    let ctx = Context {
        state,
        principal,
        rest: gateway.rest.clone(),
        readers: gateway.readers.clone(),
        connection: Arc::default(),
        approval: None,
    };
    let mut response = dispatch(&gateway.sessions, ctx, req).await.into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn dispatch(registry: &Registry, ctx: Context, req: Request) -> Http<Response> {
    if !matches!(ctx.principal, Principal::Pat { .. }) {
        return Err(Fault::Forbidden);
    }
    if req.uri().query().is_some() {
        return Err(Fault::Invalid);
    }
    let sid = wire::single(req.headers(), SESSION)?;
    let version = wire::single(req.headers(), VERSION)?;
    let session = sid
        .map(|id| registry.lookup(id, &ctx.principal, version))
        .transpose()?;
    match *req.method() {
        Method::DELETE => {
            let session = session.ok_or(Fault::MissingSession)?;
            session.close();
            Ok(StatusCode::NO_CONTENT.into_response())
        }
        Method::GET => {
            let session = session.ok_or(Fault::MissingSession)?;
            wire::accept(req.headers(), false)?;
            if !session.ready() {
                return Err(Fault::NotReady);
            }
            live::stream(ctx, session, registry).await
        }
        Method::POST => {
            let sse = wire::accept(req.headers(), true)?;
            let admission = registry.admit(session.as_deref())?;
            let protocol = version.map(str::to_owned);
            let msg = wire::read(req, admission.cancel_only).await?;
            // A slow upload must not outlive the credential or the session.
            live::check(&ctx, false).await?;
            let Some(session) = session else {
                if msg.method == "initialize" {
                    registry.reap_invalid(&ctx).await?;
                }
                return initialize(
                    registry,
                    &ctx.principal,
                    msg,
                    protocol.as_deref(),
                    sse,
                    admission,
                );
            };
            session.touch()?;
            post(ctx, session, admission, msg, sse).await
        }
        _ => Err(Fault::Method),
    }
}

fn initialize(
    registry: &Registry,
    principal: &Principal,
    msg: Message,
    header: Option<&str>,
    sse: bool,
    admission: Admission,
) -> Http<Response> {
    if msg.method != "initialize" {
        return Err(Fault::MissingSession);
    }
    let id = msg.id.ok_or(Fault::Invalid)?;
    let version = wire::negotiate(&msg.params, header)?;
    let sid = registry.open(principal, version)?;
    let result = json!({
        "protocolVersion": version,
        "capabilities": {"tools": {}},
        "serverInfo": {"name": "janosik", "version": env!("CARGO_PKG_VERSION")}
    });
    let mut response = wire::reply(id, Ok(result), sse, admission)?;
    response.headers_mut().insert(SESSION, sid);
    Ok(response)
}

async fn post(
    ctx: Context,
    session: Arc<Session>,
    admission: Admission,
    msg: Message,
    sse: bool,
) -> Http<Response> {
    if msg.method == "initialize" {
        return Err(Fault::Reinitialize);
    }
    let Some(id) = msg.id else {
        match msg.method.as_str() {
            "notifications/initialized" => session.initialize(),
            "notifications/cancelled" => session.cancel(&msg.params["requestId"]),
            name if name.starts_with("notifications/") => {}
            _ => return Err(Fault::Invalid),
        }
        return Ok(StatusCode::ACCEPTED.into_response());
    };
    if msg.method.starts_with("notifications/") {
        return Err(Fault::Invalid);
    }
    let call = session.register(&id)?;
    let result = match msg.method.as_str() {
        "ping" => Ok(json!({})),
        _ if !session.ready() => Err((-32002, "Server not initialized")),
        "tools/list" => Ok(super::list()),
        "tools/call" => {
            // An HTTP disconnect alone is not cancellation. The bounded task
            // owns its admission and id until it finishes or is cancelled.
            let task = tokio::spawn(async move {
                let Some(result) = live::invoke(ctx, call, msg.params).await? else {
                    return Ok(StatusCode::ACCEPTED.into_response());
                };
                wire::reply(id, result, sse, admission)
            });
            return task.await.map_err(|_| Fault::Internal)?;
        }
        _ => Err((-32601, "Method not found")),
    };
    wire::reply(id, result, sse, admission)
}

type RpcResult = Result<Value, (i64, &'static str)>;
