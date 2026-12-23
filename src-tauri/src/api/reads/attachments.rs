//! Read metadata in the same snapshot as its card and board permissions.
mod stream;
#[cfg(test)]
mod tests;

use super::*;
use axum::{
    extract::{rejection::QueryRejection, Query},
    http::Method,
};
use serde::Deserialize;
use sqlx::SqlitePool;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/cards/{card_id}/attachments", get(list))
        .route(
            "/api/v1/attachments/{attachment_id}/board-context",
            get(context),
        )
        .route("/api/v1/attachments/{attachment_id}/content", get(content))
        .route(
            "/api/v1/attachments/{attachment_id}/thumbnail",
            get(thumbnail),
        )
}

#[derive(Deserialize)]
struct Filters {
    detached: Option<String>,
}

async fn list(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(card_id): Path<String>,
    headers: HeaderMap,
    query: Result<Query<Filters>, QueryRejection>,
) -> Read {
    let (mut snap, board) = card_snapshot(&state, &principal, &card_id).await?;
    let Ok(Query(filters)) = query else {
        return Ok(invalid());
    };
    // Both inline files and detached description media consume upload slots.
    let total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM Attachment WHERE cardId=? AND boardId=? AND deletedAt IS NULL",
    )
    .bind(&card_id)
    .bind(&board)
    .fetch_one(&mut *snap.tx)
    .await?;
    let rows = sqlx::query_scalar::<_, SqlJson<Value>>(concat!(
        include_str!("../../../queries/attachment_dto.sql"),
        " WHERE a.cardId=? AND a.boardId=? AND a.deletedAt IS NULL
            AND a.descriptionDetached=?3 AND (a.isInline=0 OR ?3)
            AND (?3=0 OR a.isInline=1 OR a.descriptionEmbed=1)
          ORDER BY a.createdAt DESC, a.id DESC"
    ))
    .bind(card_id)
    .bind(board)
    .bind(filters.detached.as_deref() == Some("1"))
    .fetch_all(&mut *snap.tx)
    .await?;
    let items = Value::Array(rows.into_iter().map(|SqlJson(row)| row).collect());
    let mut res = conditional(snap, &headers, items).await?;
    res.headers_mut()
        .insert("x-attachment-count", HeaderValue::from(total));
    Ok(res)
}

#[derive(sqlx::FromRow, PartialEq)]
#[sqlx(rename_all = "camelCase")]
struct Attachment {
    id: String,
    card_id: String,
    board_id: String,
    file_name: String,
    stored_name: String,
    thumbnail_name: Option<String>,
    mime_type: String,
    size_bytes: i64,
}

async fn attachment_snapshot<'a>(
    pool: &'a SqlitePool,
    principal: &Principal,
    id: &str,
) -> Result<(Snapshot<'a>, Attachment), WriteError> {
    let mut tx = pool.begin().await?;
    let item = sqlx::query_as::<_, Attachment>(
        "SELECT a.id,a.cardId,a.boardId,a.fileName,a.storedName,a.thumbnailName,a.mimeType,a.sizeBytes
           FROM Attachment a JOIN Card k ON k.id=a.cardId
           JOIN [Column] c ON c.id=k.columnId AND c.boardId=a.boardId
          WHERE a.id=?1 AND a.deletedAt IS NULL AND k.deletedAt IS NULL
            AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
            AND (?2 IS NULL OR a.boardId=?2)",
    )
    .bind(id)
    .bind(principal.board_filter())
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(WriteError::NotFound)?;
    let snap = snapshot_in(tx, principal, &item.board_id).await?;
    Ok((snap, item))
}

async fn context(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Read {
    let (snap, item) = attachment_snapshot(&state.profile.pool, &principal, &id).await?;
    conditional(snap, &headers, json!({"boardId":item.board_id})).await
}

async fn content(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Read {
    stream::send(
        &state,
        principal,
        &id,
        method,
        stream::Kind::Content(&headers),
    )
    .await
}

async fn thumbnail(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    method: Method,
) -> Read {
    stream::send(&state, principal, &id, method, stream::Kind::Thumbnail).await
}
