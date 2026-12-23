use super::*;
use axum::extract::{rejection::QueryRejection, Path, Query};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use sqlx::SqliteConnection;
use std::{collections::BTreeMap, sync::Mutex};
use tokio::sync::OnceCell;

type Total = Arc<OnceCell<usize>>;

/// Requests for different pages can arrive concurrently. Share just one
/// count for each board revision, without holding the map lock across SQL.
#[derive(Default)]
pub(in crate::api) struct ArchiveCounts(Mutex<BTreeMap<String, (i64, Total)>>);

impl ArchiveCounts {
    fn slot(&self, id: &str, revision: i64) -> Total {
        let Ok(mut cache) = self.0.lock() else {
            return Total::default();
        };
        if let Some((latest, total)) = cache.get(id) {
            if *latest == revision {
                return total.clone();
            }
            // An older read transaction may finish after a new summary.
            if *latest > revision {
                return Total::default();
            }
        } else if cache.len() >= 256 {
            cache.pop_first();
        }
        let total = Total::default();
        cache.insert(id.into(), (revision, total.clone()));
        total
    }

    pub(super) fn put(&self, id: &str, revision: i64, total: usize) {
        // The summary already has the full ID list. A concurrent count for
        // the same revision returns the same value.
        let _ = self.slot(id, revision).set(total);
    }

    async fn total(
        &self,
        conn: &mut SqliteConnection,
        id: &str,
        revision: i64,
    ) -> Result<usize, WriteError> {
        self.slot(id, revision)
            .get_or_try_init(|| async {
                let n: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM Card k JOIN [Column] c ON c.id=k.columnId
                     WHERE c.boardId=? AND k.archivedAt IS NOT NULL AND k.deletedAt IS NULL",
                )
                .bind(id)
                .fetch_one(conn)
                .await?;
                Ok(n as usize)
            })
            .await
            .copied()
    }
}

pub(in crate::api) async fn hydrate(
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
        let total = state.counts.total(conn, &id, snap.revision).await?;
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

#[tokio::test]
async fn archive_count_is_shared_per_revision_and_older_snapshots_do_not_evict_it(
) -> Result<(), sqlx::Error> {
    use sqlx::Connection;
    let counts = ArchiveCounts::default();
    let mut db = SqliteConnection::connect("sqlite::memory:").await?;
    sqlx::raw_sql(
        "CREATE TABLE [Column](id TEXT, boardId TEXT);
         CREATE TABLE Card(columnId TEXT, archivedAt INTEGER, deletedAt INTEGER);
         INSERT INTO [Column] VALUES ('c','b'),('x','other');
         INSERT INTO Card VALUES ('c',1,NULL),('c',1,5),('x',2,NULL);",
    )
    .execute(&mut db)
    .await?;
    let pending = counts.slot("b", 1);
    assert!(Arc::ptr_eq(&pending, &counts.slot("b", 1)));
    assert_eq!(counts.total(&mut db, "b", 1).await.unwrap(), 1);
    assert_eq!(pending.get(), Some(&1));
    // Removing the table makes any accidental second COUNT observable.
    sqlx::query("DROP TABLE Card").execute(&mut db).await?;
    assert_eq!(counts.total(&mut db, "b", 1).await.unwrap(), 1);
    assert!(counts.total(&mut db, "other", 1).await.is_err());
    assert!(counts.total(&mut db, "b", 2).await.is_err());
    counts.put("b", 2, 4);
    counts.put("b", 1, 1);
    assert_eq!(counts.total(&mut db, "b", 2).await.unwrap(), 4);
    Ok(())
}
