//! Board trash exposes deleted content and is deliberately owner-only.
//! Live label assignments use the same scoped snapshot as board details.
#[cfg(test)]
mod tests;

use super::{
    access::Principal, comments::idempotency_key, reads::snapshot, transfer::aggregate, AppState,
};
use crate::db::writer::{
    board_lifecycle::{Change, Update, RETENTION_DAYS, RETENTION_MS},
    WriteError,
};
use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::types::Json as SqlJson;
use std::sync::Arc;

const LIMIT: usize = 200;
type Reply = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/boards", post(create))
        .route("/api/v1/boards/deleted", get(deleted_boards))
        .route("/api/v1/boards/deleted/{id}/restore", post(restore_board))
        .route("/api/v1/boards/{id}", delete(remove))
        .route("/api/v1/boards/{id}/deleted", get(deleted))
        .route(
            "/api/v1/boards/{id}/deleted/{item_type}/{item_id}/restore",
            post(restore),
        )
        .route(
            "/api/v1/boards/{id}/labels/{label_id}/assignments",
            get(assignments),
        )
}

fn owner(principal: &Principal) -> Result<(), WriteError> {
    if matches!(principal, Principal::Owner { .. }) {
        Ok(())
    } else {
        Err(WriteError::PatForbidden)
    }
}

async fn submit(
    state: &AppState,
    principal: &Principal,
    change: Change,
) -> Result<Value, WriteError> {
    let request = Update {
        actor: principal.actor(),
        change,
    };
    Ok(state
        .profile
        .writer()
        .submit_board_lifecycle(request)
        .await?
        .response)
}

fn response(body: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

async fn deleted_boards(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
) -> Reply {
    owner(&principal)?;
    let rows = sqlx::query_as::<_, (String, String, i64, i64, bool)>(
        "SELECT id,title,deletedAt,aggregateRevision,restorable FROM BoardTrash
         WHERE deletedAt>=CAST(unixepoch('subsec')*1000 AS INTEGER)-?
         ORDER BY deletedAt DESC,id LIMIT ?",
    )
    .bind(RETENTION_MS)
    .bind((LIMIT + 1) as i64)
    .fetch_all(&state.profile.pool)
    .await?;
    let truncated = rows.len() > LIMIT;
    let items: Vec<_> = rows.into_iter().take(LIMIT)
        .map(|(id, title, at, revision, restorable)| json!({
            "type":"boards","id":id,"title":title,"deletedAt":at,
            "purgeAt":at.saturating_add(RETENTION_MS),"revision":revision,"restorable":restorable
        }))
        .collect();
    Ok(response(
        json!({"retentionDays":RETENTION_DAYS,"limit":LIMIT,"truncated":truncated,"items":items}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RestoreBoard {
    revision: i64,
}

async fn restore_board(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    body: Result<Json<RestoreBoard>, JsonRejection>,
) -> Reply {
    owner(&principal)?;
    let Json(RestoreBoard { revision }) = body.map_err(|_| WriteError::Invalid)?;
    Ok(response(
        submit(&state, &principal, Change::RestoreBoard { board, revision }).await?,
    ))
}

async fn create(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Reply {
    owner(&principal)?;
    let Json(body) = body.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            WriteError::TooLarge
        } else {
            WriteError::Invalid
        }
    })?;
    if !body.is_object() {
        return Err(WriteError::Invalid);
    }
    let key = idempotency_key(&headers)?;
    let outcome = submit(&state, &principal, Change::Create { body, key }).await?;
    let id = outcome["id"].as_str().ok_or(WriteError::Corrupt)?;
    let mut snap = snapshot(&state, &principal, id).await?;
    let board = aggregate(&mut snap.tx, id, false).await?;
    snap.tx.commit().await?;
    Ok((StatusCode::CREATED, response(board)).into_response())
}

async fn remove(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
) -> Reply {
    owner(&principal)?;
    Ok(response(
        submit(&state, &principal, Change::Delete(id)).await?,
    ))
}

async fn restore(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, kind, item)): Path<(String, String, String)>,
) -> Reply {
    owner(&principal)?;
    let change = Change::Restore {
        board,
        kind,
        item,
        root: state.profile.root().to_path_buf(),
    };
    Ok(response(submit(&state, &principal, change).await?))
}

async fn assignments(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, label)): Path<(String, String)>,
) -> Reply {
    let mut snap = snapshot(&state, &principal, &board).await?;
    sqlx::query("SELECT 1 FROM Label WHERE boardId=? AND id=? AND deletedAt IS NULL")
        .bind(&board)
        .bind(&label)
        .fetch_optional(&mut *snap.tx)
        .await?
        .ok_or(WriteError::NotFound)?;
    let SqlJson(rows) = sqlx::query_scalar::<_,SqlJson<Value>>(
        "SELECT json_group_array(json_object('cardId',k.id,'index',x.position,'updatedAt',k.updatedAt)
            ORDER BY x.position,k.id)
         FROM CardLabel x JOIN Card k ON k.id=x.cardId JOIN [Column] c ON c.id=k.columnId
         WHERE x.labelId=? AND c.boardId=? AND k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)"
    ).bind(label).bind(board).fetch_one(&mut *snap.tx).await?;
    snap.tx.commit().await?;
    Ok(response(rows))
}

fn excerpt(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.encode_utf16().count() <= 120 {
        return flat;
    }
    let mut result = String::new();
    let mut units = 0;
    for ch in flat.chars() {
        units += ch.len_utf16();
        if units > 117 {
            break;
        }
        result.push(ch);
    }
    result.push('…');
    result
}

async fn deleted(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
) -> Reply {
    owner(&principal)?;
    let mut snap = snapshot(&state, &principal, &board).await?;
    let rows = sqlx::query_as::<_, (String, String, String, i64, SqlJson<Value>)>(include_str!(
        "board_lifecycle/deleted.sql"
    ))
    .bind(board)
    .bind(RETENTION_MS)
    .bind((LIMIT + 1) as i64)
    .fetch_all(&mut *snap.tx)
    .await?;
    snap.tx.commit().await?;
    let truncated = rows.len() > LIMIT;
    let items = rows
        .into_iter()
        .take(LIMIT)
        .map(|(kind, id, title, at, SqlJson(mut row))| {
            row["title"] = json!(if kind == "comments" {
                excerpt(&title)
            } else {
                title
            });
            row["type"] = json!(kind);
            row["id"] = json!(id);
            row["deletedAt"] = json!(at);
            row["purgeAt"] = json!(at.saturating_add(RETENTION_MS));
            row
        })
        .collect::<Vec<_>>();
    Ok(response(
        json!({"retentionDays":RETENTION_DAYS,"limit":LIMIT,"truncated":truncated,"items":items}),
    ))
}
