//! REST and SSE replay the same authorized SQLite snapshot. Admit a complete
//! delta or request a fresh snapshot, never present a prefix as the full gap.
use crate::db::writer::WriteError;
use axum::body::{Body, Bytes};
use futures_util::TryStreamExt;
use sqlx::{Row, SqliteConnection};
use std::{collections::VecDeque, sync::Arc};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const MAX_COMMANDS: usize = 5_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
// Stay within the WebView parser's per-frame limit, including "data: ".
// A replay that always overruns the parser would reconnect at the same seq.
const MAX_SSE_JSON: i64 = 1_000_000 - 6;
const PAGE_BYTES: usize = 256 * 1024;
const PAGE_ROWS: usize = 64;

pub(in crate::api) struct Budget {
    readers: Semaphore,
    bytes: Arc<Semaphore>,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            readers: Semaphore::new(6),
            bytes: Arc::new(Semaphore::new(32 * 1024 * 1024)),
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Filters {
    pub run_id: Option<String>,
    pub api_token_id: Option<String>,
    pub agent_session_id: Option<String>,
}

pub(super) struct Delta {
    json: Vec<u8>,
    events: VecDeque<String>,
    _bytes: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for Delta {
    fn as_ref(&self) -> &[u8] {
        &self.json
    }
}

impl Delta {
    pub(super) fn pop(&mut self) -> Option<String> {
        self.events.pop_front()
    }

    pub(super) fn into_body(self) -> Body {
        // The socket may still own a slice after the response body is gone.
        Body::from(Bytes::from_owner(self))
    }
}

macro_rules! scope {
    () => {
        " WHERE c.boardId=?1 AND c.seq>?2 AND c.seq<=?3
            AND (?4 IS NULL OR c.runId=?4)
            AND (?5 IS NULL OR c.apiTokenId=?5)
            AND (?6 IS NULL OR c.agentSessionId=?6)"
    };
}

const COUNT: &str = concat!(
    "SELECT count(*) FROM (SELECT 1 FROM Command c INDEXED BY Command_boardId_seq_idx",
    scope!(),
    " LIMIT ?7)"
);

macro_rules! page {
    ($column:expr) => {
        concat!(
            "SELECT c.seq, ",
            $column,
            " FROM Command c INDEXED BY Command_boardId_seq_idx
              LEFT JOIN CommandDetail d ON NOT ?7 AND d.commandId=c.id
                   AND d.createdAt=c.createdAt AND d.boardId=c.boardId",
            scope!(),
            " ORDER BY c.seq LIMIT ?9"
        )
    };
}

const SIZES: &str = page!(concat!(
    "octet_length(",
    include_str!("delta/frame.sql"),
    ")"
));
const FRAMES: &str = page!(include_str!("delta/frame.sql"));

#[derive(Default)]
struct Page {
    rows: usize,
    bytes: usize,
    through: i64,
}

/// The caller owns a single read transaction spanning the baseline, the
/// high-water mark, the sizing pass and every page of the public projection.
pub(super) async fn load(
    db: &mut SqliteConnection,
    budget: &Budget,
    board: &str,
    since: i64,
    upper: i64,
    filters: &Filters,
    sse: bool,
) -> Result<Option<Delta>, WriteError> {
    let Ok(_reader) = budget.readers.try_acquire() else {
        return Ok(None);
    };
    if since < 0 || since > upper {
        return Ok(None);
    }
    // seq is global. Both the cursor and a live hint must still belong to
    // this board. Neither needs to match the filters or be consecutive.
    if upper > 0
        && !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM Command WHERE boardId=?1 AND seq=?3)
                AND (?2=0 OR ?2=?3 OR EXISTS(SELECT 1 FROM Command WHERE boardId=?1 AND seq=?2))",
        )
        .bind(board)
        .bind(since)
        .bind(upper)
        .fetch_one(&mut *db)
        .await?
    {
        return Ok(None);
    }
    let query = |sql: &'static str, from: i64, through: i64| {
        sqlx::query(sql)
            .bind(board)
            .bind(from)
            .bind(through)
            .bind(filters.run_id.as_deref().filter(|s| !s.is_empty()))
            .bind(filters.api_token_id.as_deref().filter(|s| !s.is_empty()))
            .bind(
                filters
                    .agent_session_id
                    .as_deref()
                    .filter(|s| !s.is_empty()),
            )
    };
    // Reject oversized histories before touching any JSON or display snapshots.
    let count = query(COUNT, since, upper)
        .bind((MAX_COMMANDS + 1) as i64)
        .fetch_one(&mut *db)
        .await?
        .try_get::<i64, _>(0)? as usize;
    if count > MAX_COMMANDS {
        return Ok(None);
    }
    // Include REST brackets and separators, or "data: " and two newlines.
    let mut total = if sse {
        count * 8
    } else {
        2 + count.saturating_sub(1)
    };
    let limit = MAX_BYTES.min(budget.bytes.available_permits());
    if total > limit {
        return Ok(None);
    }
    let frames = |sql, from, through, take: usize| {
        query(sql, from, through)
            .bind(sse)
            .bind(MAX_BYTES as i64)
            .bind(take as i64)
    };
    let mut pages: Vec<Page> = Vec::new();
    {
        // Keep only lengths and keyset boundaries until the complete response
        // is admitted. A single large frame gets a page of its own.
        let mut sizes = frames(SIZES, since, upper, count).fetch(&mut *db);
        let mut seen = 0;
        while let Some(row) = sizes.try_next().await? {
            let Some(size) = row.try_get::<Option<i64>, _>(1)? else {
                return Ok(None);
            };
            if size <= 0 || size > (limit - total) as i64 || (sse && size > MAX_SSE_JSON) {
                return Ok(None);
            }
            let size = size as usize;
            if pages
                .last()
                .is_none_or(|p| p.rows == PAGE_ROWS || p.bytes + size > PAGE_BYTES)
            {
                pages.push(Page::default());
            }
            let page = pages.last_mut().ok_or(WriteError::Corrupt)?;
            page.rows += 1;
            page.bytes += size;
            page.through = row.try_get(0)?;
            seen += 1;
            total += size;
        }
        if seen != count {
            return Ok(None);
        }
    }
    let Ok(permit) = budget.bytes.clone().try_acquire_many_owned(total as u32) else {
        return Ok(None);
    };
    let mut delta = Delta {
        json: Vec::with_capacity(if sse { 0 } else { total }),
        events: VecDeque::with_capacity(if sse { count } else { 0 }),
        _bytes: permit,
    };
    if !sse {
        delta.json.push(b'[');
    }
    let mut from = since;
    for page in pages {
        let rows = frames(FRAMES, from, page.through, page.rows)
            .fetch_all(&mut *db)
            .await?;
        if rows.len() != page.rows {
            return Ok(None);
        }
        let mut remaining = page.bytes;
        for row in rows {
            let frame: &str = row.try_get(1)?;
            let Some(left) = remaining.checked_sub(frame.len()) else {
                return Ok(None);
            };
            remaining = left;
            if sse {
                delta.events.push_back(frame.to_owned());
            } else {
                if delta.json.len() > 1 {
                    delta.json.push(b',');
                }
                delta.json.extend_from_slice(frame.as_bytes());
            }
        }
        if remaining != 0 {
            return Ok(None);
        }
        from = page.through;
    }
    if !sse {
        delta.json.push(b']');
    }
    Ok(Some(delta))
}

#[cfg(test)]
mod tests;
