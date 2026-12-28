//! Reserve a loopback socket once. The webview never searches for a server.
mod access;
#[cfg(test)]
mod access_tests;
pub(super) mod approvals;
#[cfg(test)]
mod attachment_tests;
mod attachments;
#[cfg(test)]
mod batch_tests;
mod board_lifecycle;
mod commands;
#[cfg(test)]
mod comment_tests;
mod comments;
#[cfg(test)]
mod create_tests;
mod health;
mod inbox;
mod mcp;
mod overview;
pub(crate) mod reads;
#[cfg(test)]
mod restart_tests;
#[cfg(test)]
mod rules_tests;
mod runs;
mod sessions;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod token_tests;
mod tokens;
mod transfer;
pub(crate) use transfer::{save_board_file, SaveError};
#[cfg(test)]
mod undo_tests;

use crate::{
    profile::Profile,
    window::{DesktopSession, API_PORTS},
};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use futures_util::StreamExt;
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::{
    future::Future,
    io,
    net::{Ipv4Addr, SocketAddrV4, TcpListener},
};
use tokio::{net::TcpListener as AsyncListener, task::JoinHandle};
use tokio_util::sync::CancellationToken;

pub(crate) struct Server {
    pub(crate) session: DesktopSession,
    pub(crate) mcp_endpoint_changed: bool,
    pub(crate) task: JoinHandle<io::Result<()>>,
    lifecycle: Arc<Lifecycle>,
}

#[derive(Default)]
struct Lifecycle {
    quitting: AtomicBool,
    stop: CancellationToken,
}

impl Server {
    #[cfg(test)]
    pub(crate) fn test_fixture(session: DesktopSession, task: JoinHandle<io::Result<()>>) -> Self {
        Self {
            session,
            task,
            lifecycle: Arc::default(),
            mcp_endpoint_changed: false,
        }
    }

    pub(crate) fn set_quitting(&self, quitting: bool) {
        self.lifecycle.quitting.store(quitting, Ordering::Release);
    }

    pub(crate) fn shutdown_signal(&self) -> CancellationToken {
        self.lifecycle.stop.child_token()
    }

    pub(crate) async fn shutdown(mut self) {
        self.lifecycle.stop.cancel();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), &mut self.task).await;
        self.session.access_token.clear();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.lifecycle.stop.cancel();
        self.task.abort();
    }
}

fn first_free(
    ports: [u16; 3],
    mut bind: impl FnMut(SocketAddrV4) -> io::Result<TcpListener>,
) -> io::Result<Option<TcpListener>> {
    for port in ports {
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
        match bind(address) {
            Ok(listener) => return Ok(Some(listener)),
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

async fn reserve<F: Future<Output = bool>>(
    ports: [u16; 3],
    mut retry: impl FnMut() -> F,
) -> io::Result<Option<AsyncListener>> {
    loop {
        if let Some(listener) = first_free(ports, TcpListener::bind)? {
            listener.set_nonblocking(true)?;
            return AsyncListener::from_std(listener).map(Some);
        }
        if !retry().await {
            return Ok(None);
        }
    }
}

pub(crate) async fn listen() -> io::Result<Option<AsyncListener>> {
    reserve(API_PORTS, ask_retry).await
}

async fn ask_retry() -> bool {
    use crate::locale::startup;
    let retry = startup("Retry", "Повторить");
    let answer = AsyncMessageDialog::new()
        .set_title("Janosik Lite")
        .set_description(startup(
            "Free one of the ports 3847–3849 and try again.",
            "Освободите один из портов 3847–3849 и повторите попытку.",
        ))
        .set_level(MessageLevel::Warning)
        .set_buttons(MessageButtons::OkCancelCustom(
            retry.into(),
            startup("Quit", "Выйти").into(),
        ))
        .show()
        .await;
    match answer {
        MessageDialogResult::Ok => true,
        MessageDialogResult::Custom(text) => text == retry,
        _ => false,
    }
}

pub(crate) async fn startup_error(description: String) {
    AsyncMessageDialog::new()
        .set_title("Janosik Lite")
        .set_description(description)
        .set_level(MessageLevel::Error)
        .show()
        .await;
}

struct AppState {
    profile: Arc<Profile>,
    access: access::Access,
    counts: reads::ArchiveCounts,
    uploads: attachments::Limits,
    replay: reads::ReplayBudget,
    lifecycle: Arc<Lifecycle>,
}

fn problem(status: StatusCode, code: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"statusCode":status.as_u16(),"message":code,"code":code})),
    )
        .into_response()
}

#[cfg(test)]
fn router(profile: Arc<Profile>, session: &DesktopSession) -> Router {
    protect(profile, session, rest_routes())
}

fn rest_routes() -> Router<Arc<AppState>> {
    reads::routes()
        .merge(attachments::routes())
        .merge(comments::routes())
        .merge(inbox::routes())
        .merge(tokens::routes())
        .merge(approvals::routes())
        .merge(runs::routes())
        .merge(sessions::routes())
        .merge(transfer::routes())
        .merge(health::routes())
        .merge(overview::routes())
        .merge(board_lifecycle::routes())
        .route(
            "/api/v1/boards/{board_id}/commands",
            post(commands::apply).layer(DefaultBodyLimit::max(commands::BODY_LIMIT)),
        )
        .route(
            "/api/v1/boards/{board_id}/commands/batch",
            post(commands::batch).layer(DefaultBodyLimit::max(commands::BODY_LIMIT)),
        )
}

#[cfg(test)]
fn protect(
    profile: Arc<Profile>,
    session: &DesktopSession,
    routes: Router<Arc<AppState>>,
) -> Router {
    protect_with(profile, session, routes, Arc::default())
}

fn protect_with(
    profile: Arc<Profile>,
    session: &DesktopSession,
    routes: Router<Arc<AppState>>,
    lifecycle: Arc<Lifecycle>,
) -> Router {
    let state = app_state_with(profile, session, lifecycle.clone());
    // Both entry points authenticate at the boundary. The internal router
    // carries the authenticated principal, never the incoming bearer, and
    // contains no MCP route that could recurse back into the transport.
    let rest = routes
        .clone()
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn_with_state(
            lifecycle.clone(),
            guard_internal,
        ));
    routes
        .merge(mcp::transport::routes(rest))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), access::guard))
        .layer(middleware::from_fn_with_state(lifecycle, stop_connections))
        .with_state(state)
}

#[cfg(test)]
fn app_state(profile: Arc<Profile>, session: &DesktopSession) -> Arc<AppState> {
    app_state_with(profile, session, Arc::default())
}

fn app_state_with(
    profile: Arc<Profile>,
    session: &DesktopSession,
    lifecycle: Arc<Lifecycle>,
) -> Arc<AppState> {
    Arc::new(AppState {
        profile,
        access: access::Access::new(session),
        counts: Default::default(),
        uploads: Default::default(),
        replay: Default::default(),
        lifecycle,
    })
}

async fn guard_internal(
    State(lifecycle): State<Arc<Lifecycle>>,
    req: Request,
    next: Next,
) -> Response {
    // Already admitted MCP calls still pass through this router. Close the
    // write path while the WebView saves its last outstanding changes.
    if lifecycle.quitting.load(Ordering::Acquire)
        && !matches!(
            *req.method(),
            axum::http::Method::GET | axum::http::Method::HEAD
        )
    {
        return crate::db::writer::WriteError::Closed.into_response();
    }
    next.run(req).await
}

async fn stop_connections(
    State(lifecycle): State<Arc<Lifecycle>>,
    req: Request,
    next: Next,
) -> Response {
    let stopped = lifecycle.stop.clone();
    let response = tokio::select! {
        biased;
        () = stopped.cancelled() => return crate::db::writer::WriteError::Closed.into_response(),
        response = next.run(req) => response,
    };
    let (parts, body) = response.into_parts();
    if axum::body::HttpBody::size_hint(&body).exact().is_some() {
        return Response::from_parts(parts, body);
    }
    let frames = futures_util::stream::unfold(
        (body.into_data_stream(), stopped),
        |(mut data, stop)| async {
            let chunk = tokio::select! {
                biased;
                () = stop.cancelled() => None,
                next = data.next() => next,
            };
            chunk.map(|part| (part, (data, stop)))
        },
    );
    Response::from_parts(parts, Body::from_stream(frames))
}

pub(crate) async fn serve_profile(
    listener: AsyncListener,
    profile: Arc<Profile>,
) -> io::Result<Server> {
    use crate::db::writer::{tokens, Actor};
    let port = listener.local_addr()?.port();
    let setting = profile
        .writer()
        .submit_token(tokens::Update {
            actor: Actor {
                user_id: profile.owner_id().to_owned(),
                token_id: None,
                token_hash: None,
                session_id: None,
            },
            change: tokens::Change::BindPort(port),
        })
        .await
        .map_err(io::Error::other)?;
    let mut server = serve(listener, profile)?;
    server.mcp_endpoint_changed = setting.response["changed"] == true;
    Ok(server)
}

pub(crate) fn serve(listener: AsyncListener, profile: Arc<Profile>) -> io::Result<Server> {
    let port = listener.local_addr()?.port();
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|_| io::Error::other("desktop_random_unavailable"))?;
    let session = DesktopSession {
        port,
        access_token: hex::encode(secret),
    };
    let lifecycle = Arc::new(Lifecycle::default());
    let router = protect_with(profile, &session, rest_routes(), lifecycle.clone());
    let stop = lifecycle.stop.clone();
    let task = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(stop.cancelled_owned())
            .await
    });
    Ok(Server {
        session,
        task,
        lifecycle,
        mcp_endpoint_changed: false,
    })
}
