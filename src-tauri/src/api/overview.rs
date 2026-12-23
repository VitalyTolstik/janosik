//! Human-only Agent Control reads. Counts, facets and the selected page use
//! one database snapshot and one clock. Reading never expires an approval.
pub(super) mod faces;
mod filters;
mod page;
mod ready;
mod search;
#[cfg(test)]
mod tests;

use super::{access::Principal, problem, reads, AppState};
use crate::{
    db::writer::WriteError,
    policy::{Operation, PolicyGate},
};
use axum::{
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use filters::Filters;
use serde_json::{json, Value};
use sqlx::{types::Json as SqlJson, SqliteConnection};
use std::sync::Arc;

type Read = Result<Response, WriteError>;
const STALE_MS: i64 = 300_000;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/agents/overview", get(overview))
        .route("/api/v1/boards/search", get(search::workspace))
        .route("/api/v1/boards/ready", get(ready::workspace))
        .route(
            "/api/v1/boards/{id}/ready",
            get(ready::board).layer(Extension(ready::Waiters::default())),
        )
        .route("/api/v1/boards/{id}/search/cards", get(faces::get))
        .route("/api/v1/boards/{id}/search", get(search::board))
        .route("/api/v1/boards/{id}", get(aggregate))
}

fn unsigned(raw: &str, max: u64, field: &'static str) -> Result<u64, WriteError> {
    if raw.is_empty() || !raw.bytes().all(|c| c.is_ascii_digit()) {
        return Err(WriteError::InvalidField(field));
    }
    raw.parse()
        .ok()
        .filter(|n| *n <= max)
        .ok_or(WriteError::InvalidField(field))
}

fn result_limit(raw: Option<&str>) -> Result<usize, WriteError> {
    match unsigned(raw.unwrap_or("30"), 100, "limit")? {
        0 => Err(WriteError::InvalidField("limit")),
        n => Ok(n as usize),
    }
}

/// A session narrows even an unscoped PAT. Resolve its board inside the
/// caller's snapshot, then let PolicyGate verify freshness and authority.
pub(super) async fn workspace_scope(
    db: &mut SqliteConnection,
    principal: &Principal,
) -> Result<Option<String>, WriteError> {
    principal.check_credential(db).await?;
    let scope = match principal {
        Principal::Pat {
            session_id: Some(session),
            token_id,
            user_id,
            board: None,
            ..
        } => Some(
            sqlx::query_scalar::<_, String>(
                "SELECT boardId FROM AgentSession WHERE id=? AND apiTokenId=? AND userId=?",
            )
            .bind(session)
            .bind(token_id)
            .bind(user_id)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::InvalidSession)?,
        ),
        _ => principal.board_filter().map(str::to_owned),
    };
    if let Some(board) = scope.as_deref() {
        let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
            .fetch_one(&mut *db)
            .await?;
        PolicyGate::check(
            db,
            &principal.actor(),
            Some(board),
            Operation::ReadBoard,
            now,
        )
        .await?;
    }
    Ok(scope)
}

async fn aggregate(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Read {
    if matches!(id.as_str(), "search" | "ready" | "import") {
        return Err(WriteError::NotFound);
    }
    let mut snap = reads::snapshot(&state, &principal, &id).await?;
    let mut data = super::transfer::aggregate(&mut snap.tx, &id, false).await?;
    data["role"] = json!("ADMIN");
    let SqlJson(extra) = sqlx::query_scalar::<_, SqlJson<Value>>(
        "SELECT json_object('agentPolicy',json(agentPolicy),'agentsPausedAt',agentsPausedAt,
            'agentsPausedBy',agentsPausedBy,'agentsPauseReason',agentsPauseReason)
         FROM Board WHERE id=?",
    )
    .bind(&id)
    .fetch_one(&mut *snap.tx)
    .await?;
    for (key, value) in extra.as_object().ok_or(WriteError::Corrupt)? {
        if !value.is_null() {
            data[key] = value.clone();
        }
    }
    reads::conditional(snap, &headers, data).await
}

async fn overview(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    query: Result<Query<Filters>, QueryRejection>,
) -> Read {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(WriteError::PatForbidden);
    }
    let Query(mut filters) = query.map_err(|_| WriteError::InvalidField("query"))?;
    if let Err(failure) = filters.validate() {
        return Ok(failure);
    }
    let mut tx = state.profile.pool.begin().await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    let actor = principal.actor();
    PolicyGate::check(&mut tx, &actor, None, Operation::OwnerOnly, now).await?;

    let boards = sqlx::query_scalar::<_,SqlJson<Value>>(
        "SELECT json_object('id',b.id,'title',b.title,'role','ADMIN','pendingApprovals',
            (SELECT count(*) FROM ApprovalRequest a WHERE a.boardId=b.id AND a.status='pending' AND a.expiresAt>?))
         FROM Board b WHERE b.archivedAt IS NULL AND b.deletedAt IS NULL ORDER BY b.createdAt DESC,b.id DESC",
    ).bind(now).fetch_all(&mut *tx).await?;
    let selected = match filters.board_id.as_deref() {
        Some(id) => Some(
            boards
                .iter()
                .find(|row| row.0["id"] == id)
                .ok_or(WriteError::NotFound)?,
        ),
        None => None,
    };
    if boards.is_empty() && filters.section == "approvals" {
        return Err(WriteError::ScopeDenied);
    }
    let scope = json!({"boardId":filters.board_id,
        "boardTitle":selected.map(|row| &row.0["title"]), "role":selected.map(|_| "ADMIN"),
        "canViewApprovals":!boards.is_empty()});
    let binding = filters.binding(&boards);
    let cursor = match filters.decode(&binding) {
        Ok(cursor) => cursor,
        Err(()) => return Ok(problem(StatusCode::BAD_REQUEST, "invalid_cursor")),
    };
    let mut counts = stats(&mut tx, filters.board_id.as_deref(), now).await?;
    counts["boards"] = Value::Array(boards.into_iter().map(|row| row.0).collect());
    let mut result = page::read(&mut tx, &filters, now, &actor.user_id, &binding, cursor).await?;
    tx.commit().await?;
    result["scope"] = scope;
    result["counts"] = counts;
    result["refreshedAt"] = json!(now);
    result["section"] = json!(filters.section);
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response())
}

async fn stats(
    db: &mut SqliteConnection,
    board: Option<&str>,
    now: i64,
) -> Result<Value, WriteError> {
    let SqlJson(counts) =
        sqlx::query_scalar::<_, SqlJson<Value>>(include_str!("overview/counts.sql"))
            .bind(board)
            .bind(now)
            .bind(now - STALE_MS)
            .fetch_one(db)
            .await?;
    Ok(counts)
}
