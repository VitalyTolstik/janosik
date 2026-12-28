//! Small, board-scoped snapshots consumed by the existing React read model.
mod attachments;
mod cards;
mod comments;
mod detail;
mod epics;
mod events;
mod history;
#[cfg(test)]
mod history_tests;
mod intents;
mod summary;
#[cfg(test)]
mod tests;

use super::{access::Principal, problem, AppState};
use crate::{
    db::writer::{done_columns, WriteError},
    policy::{Operation, PolicyGate},
};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
pub(super) use cards::hydrate as card_summaries;
pub(super) use cards::ArchiveCounts;
pub(crate) use detail::card_on_connection;
pub(super) use detail::load_with_done as card_details;
pub(super) use events::ReplayBudget;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{types::Json as SqlJson, Sqlite, Transaction};
use std::sync::Arc;

type Read = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .merge(attachments::routes())
        .merge(comments::routes())
        .merge(events::routes())
        .route("/api/v1/auth/config", get(config))
        .route("/api/v1/auth/me", get(me))
        .route("/api/v1/boards", get(boards))
        .route("/api/v1/boards/{id}/summary", get(summary::summary))
        .route("/api/v1/boards/{id}/activity", get(history::board))
        .route("/api/v1/cards/{card_id}/activity", get(history::card))
        .route("/api/v1/boards/{id}/epics/{epic_id}", get(epics::detail))
        .route("/api/v1/boards/{id}/cards", get(cards::page))
        .route(
            "/api/v1/boards/{id}/cards/by-key/{key}",
            get(detail::by_key),
        )
        // "by-key" is also a legal card ID. Its static prefix wins over
        // {card_id}, but neither "context" nor "move" is a valid issue key.
        .route(
            "/api/v1/boards/{id}/cards/by-key/context",
            get(|state, principal, Path(id): Path<String>| {
                intents::context(state, principal, Path((id, "by-key".into())))
            }),
        )
        .route(
            "/api/v1/boards/{id}/cards/by-key/move",
            post(|state, principal, Path(id): Path<String>, headers, body| {
                intents::move_card(state, principal, Path((id, "by-key".into())), headers, body)
            }),
        )
        .route(
            "/api/v1/boards/{id}/cards/by-key/claim",
            post(|state, principal, Path(id): Path<String>, headers, body| {
                intents::claim(state, principal, Path((id, "by-key".into())), headers, body)
            }),
        )
        .route(
            "/api/v1/boards/{id}/cards/{card_id}/claim",
            post(intents::claim),
        )
        .route(
            "/api/v1/boards/{id}/cards/{card_id}",
            get(detail::detail).patch(intents::patch),
        )
        .route(
            "/api/v1/boards/{id}/cards/{card_id}/context",
            get(intents::context),
        )
        .route(
            "/api/v1/boards/{id}/cards/{card_id}/move",
            post(intents::move_card),
        )
}

async fn config() -> Json<Value> {
    Json(json!({
        "allowRegistration":false,"allowPublicShares":false,"docsBaseUrl":null,
        "limits":{"boards":null,"importBytes":25*1024*1024}
    }))
}

async fn me(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
) -> Read {
    let actor = principal.actor();
    let mut tx = state.profile.pool.begin().await?;
    principal.check_credential(&mut tx).await?;
    let SqlJson(mut user) = sqlx::query_scalar::<_, SqlJson<Value>>(
        "SELECT json_object('id',id,'email',email,'displayName',displayName,'avatarColor',avatarColor,
          'avatarPath',avatarPath,'locale',locale,'createdAt',createdAt,
          'impersonatedBy',NULL,'token',NULL,'session',NULL)
         FROM User WHERE id=? AND disabledAt IS NULL",
    )
    .bind(&actor.user_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(WriteError::Forbidden)?;
    if let Some(token) = actor.token_id {
        let SqlJson(identity) = sqlx::query_scalar::<_, SqlJson<Value>>(
            "SELECT json_object('id',id,'name',name,'scopePreset',scopePreset,
             'trustedCi',json(iif(trustedCi,'true','false')),'journalRead',json('false'),
             'effectiveTokenScope',iif(readOnly,'observer',scopePreset),'boardId',boardId,
             'readOnly',json(iif(readOnly,'true','false')),'rateLimitPerMinute',rateLimitPerMinute,
             'individualPausedAt',individualPausedAt,'stopAllPausedAt',stopAllPausedAt,
             'paused',json(iif(individualPausedAt IS NOT NULL OR stopAllPausedAt IS NOT NULL,'true','false')))
             FROM ApiToken WHERE id=? AND userId=? AND revokedAt IS NULL
             AND (expiresAt IS NULL OR expiresAt>CAST(unixepoch('subsec')*1000 AS INTEGER))",
        )
        .bind(token)
        .bind(&actor.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(WriteError::Forbidden)?;
        user["token"] = identity;
    }
    tx.commit().await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(user)).into_response())
}

async fn boards(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
) -> Read {
    let actor = principal.actor();
    let mut tx = state.profile.pool.begin().await?;
    let scope = super::overview::workspace_scope(&mut tx, &principal).await?;
    let rows = sqlx::query_scalar::<_, SqlJson<Value>>(
        "SELECT json_object('id',b.id,'title',b.title,'role','ADMIN',
           'archivedAt',b.archivedAt,
           'counters',json_object(
             'cards',(SELECT count(*) FROM [Column] c JOIN Card k ON k.columnId=c.id
                       WHERE c.boardId=b.id AND c.deletedAt IS NULL AND k.deletedAt IS NULL AND k.archivedAt IS NULL),
             'columns',(SELECT count(*) FROM [Column] c WHERE c.boardId=b.id AND c.deletedAt IS NULL)))
          FROM Board b WHERE b.deletedAt IS NULL AND (?3 IS NULL OR b.id=?3) AND (?1 IS NULL OR EXISTS(
             SELECT 1 FROM ApiToken t WHERE t.id=?1 AND t.userId=?2 AND t.revokedAt IS NULL
              AND (t.expiresAt IS NULL OR t.expiresAt>CAST(unixepoch('subsec')*1000 AS INTEGER))
              AND (t.boardId IS NULL OR t.boardId=b.id)))
          ORDER BY b.createdAt,b.id",
    )
    .bind(actor.token_id)
    .bind(actor.user_id)
    .bind(scope)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let data: Vec<_> = rows.into_iter().map(|SqlJson(v)| omit_nulls(v)).collect();
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

fn omit_nulls(mut item: Value) -> Value {
    if let Some(fields) = item.as_object_mut() {
        fields.retain(|_, v| !v.is_null());
    }
    item
}

pub(super) struct Snapshot<'a> {
    pub(super) tx: Transaction<'a, Sqlite>,
    pub(super) seq: i64,
    pub(super) revision: i64,
}

pub(super) async fn snapshot<'a>(
    state: &'a AppState,
    principal: &Principal,
    id: &str,
) -> Result<Snapshot<'a>, WriteError> {
    snapshot_in(state.profile.pool.begin().await?, principal, id).await
}

/// Keep parent resolution, permissions and all subsequent reads on the same
/// snapshot. A board-scoped PAT cannot infer whether a foreign card exists.
async fn card_snapshot<'a>(
    state: &'a AppState,
    principal: &Principal,
    card: &str,
) -> Result<(Snapshot<'a>, String), WriteError> {
    let mut tx = state.profile.pool.begin().await?;
    let board: String = sqlx::query_scalar(
        "SELECT c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=?1 AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
           AND (?2 IS NULL OR c.boardId=?2)",
    )
    .bind(card)
    .bind(principal.board_filter())
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(WriteError::NotFound)?;
    Ok((snapshot_in(tx, principal, &board).await?, board))
}

pub(super) async fn snapshot_in<'a>(
    tx: Transaction<'a, Sqlite>,
    principal: &Principal,
    id: &str,
) -> Result<Snapshot<'a>, WriteError> {
    snapshot_for(tx, principal, id, Operation::ReadBoard).await
}

async fn snapshot_for<'a>(
    mut tx: Transaction<'a, Sqlite>,
    principal: &Principal,
    id: &str,
    operation: Operation,
) -> Result<Snapshot<'a>, WriteError> {
    principal.check_credential(&mut tx).await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    PolicyGate::check(&mut tx, &principal.actor(), Some(id), operation, now).await?;
    let (seq, revision) = sqlx::query_as(
        "SELECT coalesce((SELECT max(seq) FROM Command WHERE boardId=b.id),0), aggregateRevision
           FROM Board b WHERE b.id=?",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    Ok(Snapshot { tx, seq, revision })
}

fn stamp(snapshot: &Snapshot<'_>, data: &mut Value) {
    data["seq"] = json!(snapshot.seq);
    data["atSeq"] = json!(snapshot.seq);
    data["aggregateRevision"] = json!(snapshot.revision);
}

async fn finish(snapshot: Snapshot<'_>, headers: &HeaderMap, mut data: Value) -> Read {
    stamp(&snapshot, &mut data);
    conditional(snapshot, headers, data).await
}

pub(super) async fn conditional(snapshot: Snapshot<'_>, headers: &HeaderMap, data: Value) -> Read {
    snapshot.tx.commit().await?;
    let bytes = serde_json::to_vec(&data).map_err(|_| WriteError::Corrupt)?;
    let tag = format!("\"{}\"", hex::encode(Sha256::digest(&bytes)));
    let matches = headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .any(|s| s == "*" || s.strip_prefix("W/").unwrap_or(s) == tag);
    let mut res = if matches {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        ([(header::CONTENT_TYPE, "application/json")], bytes).into_response()
    };
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    res.headers_mut().insert(
        header::ETAG,
        HeaderValue::try_from(tag).map_err(|_| WriteError::Corrupt)?,
    );
    res.headers_mut()
        .insert("x-board-seq", HeaderValue::from(snapshot.seq));
    Ok(res)
}

fn invalid() -> Response {
    problem(StatusCode::BAD_REQUEST, "invalid_query")
}
