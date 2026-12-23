//! Agent sessions belong to one board and one PAT. A transport session is
//! never sufficient authority to start or control an agent session.
use super::{access::Principal, comments::idempotency_key, problem, AppState};
use crate::db::writer::{
    sessions::{self, Change, Update},
    WriteError,
};
use axum::{
    body::Bytes,
    extract::{
        rejection::QueryRejection, DefaultBodyLimit, FromRequest, Path, Query, Request, State,
    },
    http::{
        header::{CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE},
        StatusCode,
    },
    response::{IntoResponse, Response},
    routing::{get, post, MethodRouter},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[cfg(test)]
mod tests;

type Reply = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    use Action::*;
    Router::new()
        .route(
            "/api/v1/boards/{board_id}/agent-sessions",
            get(read).merge(route(Start)),
        )
        .route(
            "/api/v1/boards/{board_id}/agent-sessions/{session_id}",
            get(read),
        )
        .route(
            "/api/v1/boards/{board_id}/agent-sessions/{session_id}/heartbeat",
            route(Heartbeat),
        )
        .route(
            "/api/v1/boards/{board_id}/agent-sessions/{session_id}/end",
            route(End),
        )
        .route(
            "/api/v1/boards/{board_id}/agent-sessions/{session_id}/pause",
            route(Pause),
        )
        .route(
            "/api/v1/boards/{board_id}/agent-sessions/{session_id}/resume",
            route(Resume),
        )
        .route("/api/v1/boards/{board_id}/agents/pause", route(Pause))
        .route("/api/v1/boards/{board_id}/agents/resume", route(Resume))
        .route_layer(DefaultBodyLimit::max(16 * 1024))
}

#[derive(Deserialize)]
struct Target {
    board_id: String,
    session_id: Option<String>,
}

#[derive(Deserialize)]
struct Filters {
    active: Option<String>,
    limit: Option<String>,
}

async fn read(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(target): Path<Target>,
    filters: Result<Query<Filters>, QueryRejection>,
) -> Reply {
    let Query(filters) = filters.map_err(|_| WriteError::InvalidField("query"))?;
    let limit = match filters.limit {
        None => None,
        Some(raw) => Some(
            raw.parse::<i64>()
                .ok()
                .filter(|n| raw.bytes().all(|c| c.is_ascii_digit()) && (1..=101).contains(n))
                .ok_or(WriteError::InvalidField("limit"))?,
        ),
    };
    let mut tx = state.profile.pool.begin().await?;
    principal.check_credential(&mut tx).await?;
    let value = sessions::read(
        &mut tx,
        &principal.actor(),
        &target.board_id,
        target.session_id.as_deref(),
        matches!(filters.active.as_deref(), Some("true" | "1")),
        limit,
    )
    .await?;
    tx.commit().await?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

#[derive(Clone, Copy)]
enum Action {
    Start,
    Heartbeat,
    End,
    Pause,
    Resume,
}

fn route(action: Action) -> MethodRouter<Arc<AppState>> {
    post(mutate).layer(Extension(action))
}

async fn mutate(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Extension(action): Extension<Action>,
    Path(target): Path<Target>,
    request: Request,
) -> Reply {
    let actor = principal.actor();
    if matches!(action, Action::Pause | Action::Resume) && actor.token_id.is_some() {
        return Err(WriteError::PatForbidden);
    }
    if matches!(action, Action::Start | Action::Heartbeat) && actor.token_id.is_none() {
        return Err(WriteError::PatRequired);
    }
    let headers = request.headers().clone();
    let bytes = Bytes::from_request(request, &state).await.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            WriteError::TooLarge
        } else {
            WriteError::InvalidField("body")
        }
    })?;
    let data: Value = if bytes.is_empty() {
        json!({})
    } else {
        if headers.contains_key(CONTENT_ENCODING)
            || headers.get_all(CONTENT_TYPE).iter().count() != 1
            || !headers
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split(';').next())
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
        {
            return Ok(problem(StatusCode::BAD_REQUEST, "validation_failed"));
        }
        serde_json::from_slice(&bytes).map_err(|_| WriteError::InvalidField("body"))?
    };
    let change = match action {
        Action::Start => Change::Start(idempotency_key(&headers)?),
        Action::Heartbeat => {
            Change::Heartbeat(target.session_id.ok_or(WriteError::InvalidSession)?)
        }
        Action::End => Change::End(target.session_id.ok_or(WriteError::InvalidSession)?),
        Action::Pause | Action::Resume => Change::Pause {
            session: target.session_id,
            paused: matches!(action, Action::Pause),
        },
    };
    let status = if matches!(action, Action::Start) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let receipt = state
        .profile
        .writer()
        .submit_session(Update {
            actor,
            board: target.board_id,
            change,
            data,
        })
        .await?;
    Ok((
        status,
        [(CACHE_CONTROL, "no-store")],
        Json(receipt.response),
    )
        .into_response())
}
