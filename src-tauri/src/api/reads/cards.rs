use super::*;
use axum::extract::{rejection::QueryRejection, Path, Query};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use sqlx::SqliteConnection;
use std::{collections::BTreeMap, sync::Mutex};

/// Counts are valid for one board revision only. The first summary primes
/// the archive count, so paging does not repeat a full COUNT on the archive.
#[derive(Default)]
pub(in crate::api) struct ArchiveCounts(Mutex<BTreeMap<String, (i64, usize)>>);

impl ArchiveCounts {
    pub(super) fn put(&self, id: &str, revision: i64, total: usize) {
        if let Ok(mut cache) = self.0.lock() {
            if cache.len() >= 256 && !cache.contains_key(id) {
                cache.pop_first();
            }
            cache.insert(id.into(), (revision, total));
        }
    }

    fn get(&self, id: &str, revision: i64) -> Option<usize> {
        let cache = self.0.lock().ok()?;
        cache
            .get(id)
            .filter(|(r, _)| *r == revision)
            .map(|(_, n)| *n)
    }
}

pub(super) async fn hydrate(
    conn: &mut SqliteConnection,
    board: &str,
    ids: &[&str],
    done: &[String],
) -> Result<Vec<Value>, WriteError> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query_scalar::<_, SqlJson<Value>>(include_str!(
        "../../../queries/card_summaries.sql"
    ))
    .bind(board)
    .bind(SqlJson(ids))
    .bind(SqlJson(done))
    .fetch_all(conn)
    .await?;
    if rows.len() != ids.len() {
        return Err(WriteError::Corrupt);
    }
    Ok(rows.into_iter().map(|SqlJson(v)| omit_nulls(v)).collect())
}

pub(super) fn cursor(board: &str, column: Option<&str>, id: &str, sort: i64) -> String {
    let data = match column {
        Some(col) => json!({"v":1,"b":board,"k":"column","c":col,"p":sort,"id":id}),
        None => json!({"v":1,"b":board,"k":"archived","a":sort,"id":id}),
    };
    URL_SAFE_NO_PAD.encode(data.to_string())
}

#[derive(Deserialize)]
struct Cursor {
    v: u8,
    b: String,
    k: String,
    c: Option<String>,
    id: String,
    p: Option<i32>,
    a: Option<i64>,
}

fn decode(raw: &str, board: &str, column: Option<&str>) -> Option<(i64, String)> {
    // Three 128-unit ids can expand in JSON escapes and again in base64.
    if raw.len() > 4096 {
        return None;
    }
    let c: Cursor = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(raw).ok()?).ok()?;
    if c.v != 1
        || c.b != board
        || c.id.is_empty()
        || c.id.encode_utf16().count() > 128
        || c.c.as_deref() != column
    {
        return None;
    }
    let sort = match (column, c.k.as_str()) {
        (Some(_), "column") => i64::from(c.p?),
        (None, "archived") => c.a?,
        _ => return None,
    };
    Some((sort, c.id))
}

#[test]
fn cursor_accepts_the_full_unicode_id_limit() {
    let id = "界".repeat(128);
    let token = cursor("board", Some("column"), &id, 1);
    assert_eq!(decode(&token, "board", Some("column")), Some((1, id)));
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Params {
    ids: Option<String>,
    detail: Option<String>,
    column_id: Option<String>,
    archived: Option<u8>,
    cursor: Option<String>,
    limit: Option<u16>,
}

pub(super) async fn page(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let Ok(Query(params)) = query else {
        return Ok(invalid());
    };
    if let Some(raw) = params.ids {
        if params.detail.as_deref() != Some("full")
            || params.column_id.is_some()
            || params.archived.is_some()
        {
            return Ok(invalid());
        }
        let mut keys = Vec::new();
        for (index, key) in raw.split(',').enumerate() {
            if index >= 50 || key.is_empty() || key.encode_utf16().count() > 200 {
                return Ok(invalid());
            }
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        let mut snap = snapshot(&state, &principal, &id).await?;
        let mut details = detail::load(&mut snap.tx, &id, &keys).await?;
        for item in &mut details {
            stamp(&snap, item);
        }
        let mut dto = json!({"boardId":id});
        dto["cards"] = Value::Array(details);
        return finish(snap, &headers, dto).await;
    }
    if !matches!(params.detail.as_deref(), None | Some("summary")) {
        return Ok(invalid());
    }
    let column = match (params.column_id.as_deref(), params.archived) {
        (Some(c), None | Some(0)) if !c.is_empty() => Some(c),
        (None, Some(1)) => None,
        _ => return Ok(invalid()),
    };
    let limit = params.limit.unwrap_or(50).clamp(1, 100) as usize;
    let (sort, key) = match params.cursor {
        None => (
            if column.is_some() { i64::MIN } else { i64::MAX },
            String::new(),
        ),
        Some(raw) => match decode(&raw, &id, column) {
            Some(c) => c,
            None => return Ok(invalid()),
        },
    };
    let mut snap = snapshot(&state, &principal, &id).await?;
    let conn = &mut *snap.tx;
    let (mut rows, total): (Vec<(String, i64)>, usize) = if let Some(col) = column {
        let total: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM Card WHERE columnId=c.id AND deletedAt IS NULL AND archivedAt IS NULL)
             FROM [Column] c WHERE c.id=? AND c.boardId=? AND c.deletedAt IS NULL",
        )
        .bind(col)
        .bind(&id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(WriteError::NotFound)?;
        let rows = sqlx::query_as(
            "SELECT id,position FROM Card WHERE columnId=? AND deletedAt IS NULL AND archivedAt IS NULL
             AND (position,id)>(?,?) ORDER BY position,id LIMIT ?",
        )
        .bind(col)
        .bind(sort)
        .bind(key)
        .bind(limit as i64+1)
        .fetch_all(&mut *conn)
        .await?;
        (rows, total as usize)
    } else {
        let total = match state.counts.get(&id, snap.revision) {
            Some(n) => n,
            None => {
                let n: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM Card k JOIN [Column] c ON c.id=k.columnId
                     WHERE c.boardId=? AND k.archivedAt IS NOT NULL AND k.deletedAt IS NULL",
                )
                .bind(&id)
                .fetch_one(&mut *conn)
                .await?;
                state.counts.put(&id, snap.revision, n as usize);
                n as usize
            }
        };
        let rows = sqlx::query_as(include_str!("../../../queries/archive_page.sql"))
            .bind(&id)
            .bind(sort)
            .bind(key)
            .bind(limit as i64 + 1)
            .fetch_all(&mut *conn)
            .await?;
        (rows, total)
    };
    let more = rows.len() > limit;
    rows.truncate(limit);
    let next = rows
        .last()
        .filter(|_| more)
        .map(|(key, n)| cursor(&id, column, key, *n));
    let keys = rows.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>();
    let done = done_columns(conn, &id, false).await?;
    let cards = hydrate(conn, &id, &keys, &done).await?;
    finish(
        snap,
        &headers,
        json!({"boardId":id,"columnId":column,"archived":column.is_none(),
        "cards":cards,"nextCursor":next,"hasMore":more,"total":total}),
    )
    .await
}
