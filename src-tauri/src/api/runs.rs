//! Board-scoped run history. The two preview routes share one read-only path.
use super::{access::Principal, commands, problem, reads::snapshot, AppState};
use crate::db::writer::{
    runs::{self, Filters, Revert},
    trim, WriteError,
};
use axum::{
    extract::{
        rejection::{JsonRejection, QueryRejection},
        Path, Query, State,
    },
    http::{header::CACHE_CONTROL, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[cfg(test)]
mod tests;

type Reply = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/boards/{board}/runs", get(list))
        .route("/api/v1/boards/{board}/runs/{id}", get(detail))
        .route(
            "/api/v1/boards/{board}/runs/{id}/revert/preview",
            post(preview),
        )
        .route("/api/v1/boards/{board}/runs/{id}/revert", post(revert))
}

fn response(body: Value) -> Response {
    ([(CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

async fn list(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    query: Result<Query<Filters>, QueryRejection>,
) -> Reply {
    let mut snap = snapshot(&state, &principal, &board).await?;
    let Query(filters) = query.map_err(|_| WriteError::InvalidField("query"))?;
    let page = runs::list(&mut snap.tx, &board, filters).await?;
    snap.tx.commit().await?;
    Ok(response(page))
}

async fn detail(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, id)): Path<(String, String)>,
) -> Reply {
    let mut snap = snapshot(&state, &principal, &board).await?;
    let value = runs::detail(&mut snap.tx, &board, &id, &principal.actor()).await?;
    snap.tx.commit().await?;
    Ok(response(value))
}

async fn preview(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, id)): Path<(String, String)>,
) -> Reply {
    let mut snap = snapshot(&state, &principal, &board).await?;
    let value = runs::preview(&mut snap.tx, &board, &id, &principal.actor()).await?;
    snap.tx.commit().await?;
    Ok(response(value))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    #[serde(default)]
    dry_run: bool,
    command_id: Option<String>,
}

async fn revert(
    state: State<Arc<AppState>>,
    principal: Extension<Principal>,
    Path((board_id, run_id)): Path<(String, String)>,
    body: Result<Json<Input>, JsonRejection>,
) -> Reply {
    let input = commands::read(&principal, &board_id, body)?;
    if input
        .command_id
        .as_deref()
        .is_some_and(|s| s.encode_utf16().count() > 64)
    {
        return Err(WriteError::InvalidField("commandId"));
    }
    if input.dry_run {
        return preview(state, principal, Path((board_id, run_id))).await;
    }
    if !matches!(&principal.0, Principal::Owner { .. }) {
        return Ok(problem(StatusCode::FORBIDDEN, "pat_forbidden"));
    }
    let command_id = input
        .command_id
        .as_deref()
        .map(trim)
        .filter(|id| !id.is_empty())
        .ok_or(WriteError::InvalidField("commandId"))?
        .to_owned();
    let receipt = state
        .profile
        .writer()
        .submit_revert(Revert {
            actor: principal.actor(),
            board_id,
            run_id,
            command_id,
        })
        .await?;
    let id = receipt.response["run"]["id"]
        .as_str()
        .ok_or(WriteError::Corrupt)?;
    let header = HeaderValue::try_from(id).map_err(|_| WriteError::Corrupt)?;
    let mut res = response(receipt.response);
    res.headers_mut().insert("x-run-id", header);
    Ok(res)
}
