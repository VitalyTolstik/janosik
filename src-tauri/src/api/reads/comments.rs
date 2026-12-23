//! Discussion reads share the writer's comment projection and history checks.
mod revisions;
#[cfg(test)]
mod tests;

use super::*;
use crate::db::writer::comments as writer;
use axum::extract::{rejection::QueryRejection, Query};
use serde::Deserialize;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/cards/{card_id}/board-context", get(card_context))
        .route(
            "/api/v1/comments/{comment_id}/board-context",
            get(comment_context),
        )
        .route("/api/v1/cards/{card_id}/comments", get(list))
        .route(
            "/api/v1/comments/{comment_id}/revisions",
            get(revisions::page),
        )
        .route(
            "/api/v1/cards/{card_id}/comments/{comment_id}/revisions",
            get(revisions::page),
        )
}

#[derive(Deserialize)]
struct CommentPath {
    comment_id: String,
    card_id: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Parent {
    board_id: String,
    reason: Option<String>,
}

/// A comment and its entire parent chain must still be live. Resolve a scoped
/// URL and the PAT's board constraint before interpreting any revision cursor.
async fn comment_snapshot<'a>(
    state: &'a AppState,
    principal: &Principal,
    path: &CommentPath,
) -> Result<(Snapshot<'a>, Parent), WriteError> {
    let mut tx = state.profile.pool.begin().await?;
    let parent = sqlx::query_as::<_, Parent>(
        "SELECT c.boardId AS board_id, m.historyIncompleteReason AS reason
         FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
         WHERE m.id=?1 AND m.deletedAt IS NULL AND k.deletedAt IS NULL AND c.deletedAt IS NULL
           AND (?2 IS NULL OR m.cardId=?2) AND (?3 IS NULL OR c.boardId=?3)",
    )
    .bind(&path.comment_id)
    .bind(path.card_id.as_deref())
    .bind(principal.board_filter())
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(WriteError::NotFound)?;
    let snap = snapshot_in(tx, principal, &parent.board_id).await?;
    Ok((snap, parent))
}

async fn card_context(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(card_id): Path<String>,
    headers: HeaderMap,
) -> Read {
    let (snap, board) = card_snapshot(&state, &principal, &card_id).await?;
    conditional(snap, &headers, json!({"boardId":board})).await
}

async fn comment_context(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(path): Path<CommentPath>,
    headers: HeaderMap,
) -> Read {
    let (snap, parent) = comment_snapshot(&state, &principal, &path).await?;
    conditional(snap, &headers, json!({"boardId":parent.board_id})).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    cursor: Option<String>,
    limit: Option<String>,
    kind: Option<String>,
}

type PageQuery = Result<Query<Params>, QueryRejection>;

impl Params {
    fn limit(&self, default: usize) -> Option<usize> {
        match self.limit.as_deref() {
            None | Some("") => Some(default),
            Some(raw) if raw.bytes().all(|b| b.is_ascii_digit()) => {
                raw.parse().ok().filter(|n| (1..=100).contains(n))
            }
            _ => None,
        }
    }

    fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref().filter(|s| !s.is_empty())
    }

    fn comment_bound(&self) -> Option<(i64, &str)> {
        let Some(raw) = self.cursor() else {
            return Some((i64::MAX, ""));
        };
        let (at, id) = raw.split_once(':')?;
        if !at.bytes().all(|b| b.is_ascii_digit())
            || id.is_empty()
            || id.chars().any(char::is_control)
        {
            return None;
        }
        let at = at.parse().ok()?;
        (at <= 8_640_000_000_000_000).then_some((at, id))
    }
}

macro_rules! list_sql {
    () => {
        concat!(
            include_str!("../../../queries/comment_dto.sql"),
            " WHERE m.cardId=?1 AND m.deletedAt IS NULL AND (m.createdAt,m.id)<(?2,?3)
                AND (?4 IS NULL OR m.kind=?4)
              ORDER BY m.createdAt DESC,m.id DESC LIMIT ?5"
        )
    };
}

#[cfg(test)]
const LIST_PLAN: &str = concat!("EXPLAIN QUERY PLAN ", list_sql!());

async fn list(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(card_id): Path<String>,
    headers: HeaderMap,
    query: PageQuery,
) -> Read {
    let (mut snap, _) = card_snapshot(&state, &principal, &card_id).await?;
    let Ok(Query(params)) = query else {
        return Ok(invalid());
    };
    let (Some(limit), Some((at, id))) = (params.limit(50), params.comment_bound()) else {
        return Ok(invalid());
    };
    let kind = params.kind.as_deref().filter(|s| !s.is_empty());
    if kind.is_some_and(|s| !writer::valid_kind(s)) {
        return Ok(invalid());
    }
    let rows = sqlx::query_scalar::<_, SqlJson<Value>>(list_sql!())
        .bind(card_id)
        .bind(at)
        .bind(id)
        .bind(kind)
        .bind(limit as i64 + 1)
        .fetch_all(&mut *snap.tx)
        .await?;
    let more = rows.len() > limit;
    let items = rows
        .into_iter()
        .take(limit)
        .map(|SqlJson(row)| writer::project(row))
        .collect::<Result<Vec<_>, _>>()?;
    let next = if more {
        let row = items.last().ok_or(WriteError::Corrupt)?;
        let at = row["createdAt"].as_i64().ok_or(WriteError::Corrupt)?;
        let id = row["id"].as_str().ok_or(WriteError::Corrupt)?;
        Some(format!("{at}:{id}"))
    } else {
        None
    };
    let mut body = json!({"nextCursor":next});
    body["items"] = Value::Array(items);
    conditional(snap, &headers, body).await
}
