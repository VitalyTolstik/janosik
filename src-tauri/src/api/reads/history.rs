//! Newest-first, board-scoped activity. At a shared timestamp commands
//! precede activities. Each stream has its own strict continuation key.
mod commands;
mod events;
mod params;

use super::*;
use axum::extract::{rejection::QueryRejection, Query};
use params::{Cursor, Filters, Page, Params};
use sqlx::SqliteConnection;
use std::cmp::Reverse;

pub(super) async fn board(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let Some(page) = query.ok().and_then(|Query(p)| p.parse()) else {
        return Ok(invalid());
    };
    let snap = snapshot(&state, &principal, &id).await?;
    feed(snap, &id, None, &headers, page).await
}

pub(super) async fn card(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let Some(page) = query.ok().and_then(|Query(p)| p.parse()) else {
        return Ok(invalid());
    };
    let (snap, board) = card_snapshot(&state, &principal, &id).await?;
    feed(snap, &board, Some(&id), &headers, page).await
}

async fn feed(
    mut snap: Snapshot<'_>,
    board: &str,
    card: Option<&str>,
    headers: &HeaderMap,
    page: Page,
) -> Read {
    let take = page.limit as i64 + 1;
    let cursor = page.cursor.as_ref();
    let mut items = commands::page(&mut snap.tx, board, card, &page.filters, cursor, take).await?;
    items.extend(events::page(&mut snap.tx, board, card, &page.filters, cursor, take).await?);
    // Stable sort preserves the command-first tie break and each SQL order.
    // The merge is bounded by two pages, independent of total history size.
    items.sort_by_key(|item| Reverse(item["at"].as_i64()));
    let has_more = items.len() > page.limit;
    items.truncate(page.limit);
    let next = if has_more {
        Some(Cursor::encode(items.last().ok_or(WriteError::Corrupt)?)?)
    } else {
        None
    };
    conditional(snap, headers, json!({"items":items, "nextCursor":next})).await
}
