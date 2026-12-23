//! Board and personal streams share admission and lifetime, never a payload.
//! SQLite snapshots end before any response is handed to the HTTP server.
mod delta;
mod live;
#[cfg(test)]
mod tests;

use super::{
    invalid, snapshot, snapshot_for, AppState, Operation, PolicyGate, Principal, Read, WriteError,
};
use crate::events::Target;
use axum::{
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
pub(in crate::api) use delta::Budget as ReplayBudget;
use serde::Deserialize;
use std::sync::Arc;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/boards/{board_id}/commands", get(commands))
        .route("/api/v1/boards/{id}/events", get(board_events))
        .route("/api/v1/users/me/events", get(personal_events))
}

const MAX_SEQ: i64 = 9_007_199_254_740_991;

fn cursor(raw: Option<&str>) -> Option<i64> {
    let s = raw.unwrap_or("");
    if s.is_empty() {
        return Some(0);
    }
    if !s.bytes().all(|n| n.is_ascii_digit()) {
        return None;
    }
    s.parse().ok().filter(|n| *n <= MAX_SEQ)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commands {
    since: Option<String>,
    run_id: Option<String>,
    api_token_id: Option<String>,
    agent_session_id: Option<String>,
}

fn head(response: &mut Response, seq: i64) {
    response
        .headers_mut()
        .insert("x-board-seq", HeaderValue::from(seq));
}

async fn commands(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    query: Result<Query<Commands>, QueryRejection>,
) -> Read {
    let Ok(Query(query)) = query else {
        return Ok(invalid());
    };
    let Some(since) = cursor(query.since.as_deref()) else {
        return Ok(invalid());
    };
    let filters = delta::Filters {
        api_token_id: query.api_token_id.filter(|s| !s.is_empty()),
        agent_session_id: query.agent_session_id.filter(|s| !s.is_empty()),
        run_id: query.run_id.filter(|s| !s.is_empty()),
    };
    let mut snap = snapshot(&state, &principal, &board).await?;
    let result = delta::load(
        &mut snap.tx,
        &state.replay,
        &board,
        since,
        snap.seq,
        &filters,
        false,
    )
    .await?;
    snap.tx.commit().await?;
    let mut response = match result {
        Some(page) => (
            [(header::CONTENT_TYPE, "application/json")],
            page.into_body(),
        )
            .into_response(),
        None => ([("x-delta-resync", "1")], Json(serde_json::json!([]))).into_response(),
    };
    head(&mut response, snap.seq);
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoardQuery {
    since: Option<String>,
    // Accepted for clients shared with the hosted edition. No presence roster
    // or client identifier can alter authorization or the selected channel.
    #[serde(rename = "client")]
    _client: Option<String>,
    #[serde(rename = "presence")]
    _presence: Option<String>,
    session: Option<String>,
}

fn bind_session(principal: &mut Principal, raw: Option<String>) -> Result<(), WriteError> {
    let Some(id) = raw.filter(|id| !id.is_empty()) else {
        return Ok(());
    };
    let Principal::Pat { session_id, .. } = principal else {
        return Err(WriteError::InvalidSession);
    };
    if id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        || session_id.as_ref().is_some_and(|header| header != &id)
    {
        return Err(WriteError::InvalidSession);
    }
    *session_id = Some(id);
    Ok(())
}

async fn authorize(
    state: &AppState,
    principal: &Principal,
    board: Option<&str>,
) -> Result<(), WriteError> {
    let mut tx = state.profile.pool.begin().await?;
    principal.check_credential(&mut tx).await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    let operation = if board.is_some() {
        Operation::FollowBoard
    } else {
        Operation::OwnerOnly
    };
    PolicyGate::check(&mut tx, &principal.actor(), board, operation, now).await?;
    tx.commit().await?;
    Ok(())
}

async fn board_events(
    State(state): State<Arc<AppState>>,
    Extension(mut principal): Extension<Principal>,
    Path(board): Path<String>,
    headers: HeaderMap,
    query: Result<Query<BoardQuery>, QueryRejection>,
) -> Read {
    let Ok(Query(query)) = query else {
        return Ok(invalid());
    };
    let Some(since) = cursor(query.since.as_deref()) else {
        return Ok(invalid());
    };
    bind_session(&mut principal, query.session)?;
    authorize(&state, &principal, Some(&board)).await?;
    // Subscribe before fixing the upper bound. Commands committed in this
    // window are either in the snapshot or queued, sometimes both.
    let subscription = state
        .profile
        .writer()
        .events()
        .subscribe(Target::Board(board.clone()))?;
    let mut snap = snapshot_for(
        state.profile.pool.begin().await?,
        &principal,
        &board,
        Operation::FollowBoard,
    )
    .await?;
    let upper = snap.seq;
    let page = delta::load(
        &mut snap.tx,
        &state.replay,
        &board,
        since,
        upper,
        &delta::Filters::default(),
        true,
    )
    .await?;
    snap.tx.commit().await?;
    let resync = page.is_none();
    let mut response =
        live::Feed::board(state, principal, subscription, board, upper, page).response(&headers);
    if resync {
        response
            .headers_mut()
            .insert("x-delta-resync", HeaderValue::from_static("1"));
    }
    head(&mut response, upper);
    // Unlike the command cursor, the revision also covers comments and
    // attachments committed between the initial summary and this subscription.
    response.headers_mut().insert(
        "x-janosik-aggregate-revision",
        HeaderValue::from(snap.revision),
    );
    Ok(response)
}

async fn personal_events(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    headers: HeaderMap,
) -> Read {
    let Principal::Owner { user_id } = &principal else {
        return Err(WriteError::ScopeDenied);
    };
    authorize(&state, &principal, None).await?;
    let subscription = state
        .profile
        .writer()
        .events()
        .subscribe(Target::User(user_id.clone()))?;
    // Revalidate after admission to close the same check/subscribe race.
    authorize(&state, &principal, None).await?;
    Ok(live::Feed::personal(state, principal, subscription).response(&headers))
}
