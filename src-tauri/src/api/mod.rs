//! Reserve a loopback socket once. The webview never searches for a server.
mod access;
#[cfg(test)]
mod access_tests;
#[cfg(test)]
mod attachment_tests;
mod attachments;
#[cfg(test)]
mod batch_tests;
mod commands;
#[cfg(test)]
mod comment_tests;
mod comments;
#[cfg(test)]
mod create_tests;
mod inbox;
mod mcp;
pub(crate) mod reads;
#[cfg(test)]
mod restart_tests;
#[cfg(test)]
mod rules_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod token_tests;
mod tokens;
#[cfg(test)]
mod undo_tests;

use crate::{
    profile::Profile,
    window::{DesktopSession, API_PORTS},
};
use axum::{
    extract::DefaultBodyLimit,
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use std::sync::Arc;
use std::{
    future::Future,
    io,
    net::{Ipv4Addr, SocketAddrV4, TcpListener},
};
use tokio::{net::TcpListener as AsyncListener, task::JoinHandle};

pub(crate) struct Server {
    pub(crate) session: DesktopSession,
    pub(crate) task: JoinHandle<io::Result<()>>,
}

impl Drop for Server {
    fn drop(&mut self) {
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
    let answer = AsyncMessageDialog::new()
        .set_title("Janosik Desktop")
        .set_description("Освободите один из портов 3847–3849.")
        .set_level(MessageLevel::Warning)
        .set_buttons(MessageButtons::OkCancelCustom(
            "Повторить".into(),
            "Выйти".into(),
        ))
        .show()
        .await;
    match answer {
        MessageDialogResult::Ok => true,
        MessageDialogResult::Custom(text) => text == "Повторить",
        _ => false,
    }
}

pub(crate) async fn startup_error(description: String) {
    AsyncMessageDialog::new()
        .set_title("Janosik Desktop")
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
}

fn problem(status: StatusCode, code: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"statusCode":status.as_u16(),"message":code,"code":code})),
    )
        .into_response()
}

fn router(profile: Arc<Profile>, session: &DesktopSession) -> Router {
    protect(profile, session, rest_routes())
}

fn rest_routes() -> Router<Arc<AppState>> {
    reads::routes()
        .merge(attachments::routes())
        .merge(comments::routes())
        .merge(inbox::routes())
        .merge(tokens::routes())
        .route(
            "/api/v1/boards/{board_id}/commands",
            post(commands::apply).layer(DefaultBodyLimit::max(commands::BODY_LIMIT)),
        )
        .route(
            "/api/v1/boards/{board_id}/commands/batch",
            post(commands::batch).layer(DefaultBodyLimit::max(commands::BODY_LIMIT)),
        )
}

fn protect(
    profile: Arc<Profile>,
    session: &DesktopSession,
    routes: Router<Arc<AppState>>,
) -> Router {
    let state = app_state(profile, session);
    // Both entry points authenticate at the boundary. The internal router
    // carries the authenticated principal, never the incoming bearer, and
    // contains no MCP route that could recurse back into the transport.
    let rest = routes
        .clone()
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(256 * 1024));
    routes
        .merge(mcp::transport::routes(rest))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), access::guard))
        .with_state(state)
}

fn app_state(profile: Arc<Profile>, session: &DesktopSession) -> Arc<AppState> {
    Arc::new(AppState {
        profile,
        access: access::Access::new(session),
        counts: Default::default(),
        uploads: Default::default(),
        replay: Default::default(),
    })
}

pub(crate) fn serve(listener: AsyncListener, profile: Arc<Profile>) -> io::Result<Server> {
    let port = listener.local_addr()?.port();
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|_| io::Error::other("desktop_random_unavailable"))?;
    let session = DesktopSession {
        port,
        access_token: hex::encode(secret),
    };
    let router = router(profile, &session);
    let task = tokio::spawn(async move { axum::serve(listener, router).await });
    Ok(Server { session, task })
}
