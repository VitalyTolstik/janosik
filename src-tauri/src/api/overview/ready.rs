//! Both ready endpoints use the same point-in-time projection. Held polls
//! share the event hub's bounded admission and never keep a reader checked out.
use super::*;
use crate::{
    db::writer::workflow::normalize_board,
    events::{Delivery, Target},
};
use serde::Deserialize;
use tokio::time::{Duration, Instant};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Params {
    limit: Option<String>,
    since: Option<String>,
    wait: Option<String>,
}

struct Page {
    boards: Vec<Value>,
    cards: Vec<SqlJson<Value>>,
    next_expiry: Option<i64>,
}

async fn load(
    db: &mut SqliteConnection,
    scope: Option<&str>,
    limit: usize,
) -> Result<Page, WriteError> {
    let all=sqlx::query_scalar::<_,SqlJson<Value>>(
        "SELECT json_object('id',b.id,'title',b.title,'archived',json(iif(b.archivedAt IS NULL,'false','true')),
            'seq',coalesce((SELECT max(seq) FROM Command WHERE boardId=b.id),0),
            'workflow',json(b.workflow),
            'columns',json((SELECT json_group_array(c.id ORDER BY c.position,c.id)
                FROM [Column] c WHERE c.boardId=b.id AND c.deletedAt IS NULL)))
          FROM Board b WHERE b.deletedAt IS NULL AND (?1 IS NULL OR b.id=?1)
          ORDER BY b.createdAt DESC,b.id"
    ).bind(scope).fetch_all(&mut *db).await?;
    let (mut boards, mut initial, mut done) = (Vec::new(), Vec::new(), Vec::new());
    for SqlJson(mut board) in all {
        if board["archived"] == false {
            normalize_board(&mut board);
            let columns = board["columns"].as_array().ok_or(WriteError::Corrupt)?;
            if let Some(first) = columns.first() {
                let workflow = &board["workflow"];
                initial.push(
                    columns
                        .iter()
                        .find(|c| **c == workflow["initialColumnId"])
                        .unwrap_or(first)
                        .clone(),
                );
                let configured = workflow["doneColumnIds"].as_array();
                let before = done.len();
                done.extend(
                    columns
                        .iter()
                        .filter(|c| configured.is_some_and(|ids| ids.contains(c)))
                        .cloned(),
                );
                if done.len() == before {
                    done.push(columns.last().unwrap().clone())
                }
            }
        }
        boards.push(json!({"id":board["id"],"title":board["title"],"archived":board["archived"],"seq":board["seq"]}));
    }
    let candidates = if initial.is_empty() {
        vec![]
    } else {
        sqlx::query_as::<_, (Option<i64>, SqlJson<Value>)>(include_str!("ready/cards.sql"))
            .bind(SqlJson(initial))
            .bind(SqlJson(done))
            .bind(limit as i64)
            .fetch_all(db)
            .await?
    };
    // Ready rows sort first, followed by the nearest eligible lease expiry.
    let next_expiry = candidates.iter().find_map(|(expiry, _)| *expiry);
    let cards = candidates
        .into_iter()
        .take_while(|(expiry, _)| expiry.is_none())
        .map(|(_, card)| card)
        .collect();
    Ok(Page {
        boards,
        cards,
        next_expiry,
    })
}

pub(super) async fn workspace(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let Query(params) = query.map_err(|_| WriteError::InvalidField("query"))?;
    let limit = result_limit(params.limit.as_deref())?;
    let mut tx = state.profile.pool.begin().await?;
    let scope = workspace_scope(&mut tx, &principal).await?;
    let page = load(&mut tx, scope.as_deref(), limit).await?;
    tx.commit().await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"boards":page.boards,"cards":page.cards,"limit":limit})),
    )
        .into_response())
}

fn capacity() -> Response {
    (StatusCode::SERVICE_UNAVAILABLE,[(header::RETRY_AFTER,"5")],
        Json(json!({"code":"ready_poll_capacity","message":"Too many held ready polls; retry shortly","retryable":true,"retryAfter":5}))).into_response()
}

pub(super) async fn board(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Extension(waiters): Extension<Waiters>,
    Path(board): Path<String>,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let Query(params) = query.map_err(|_| WriteError::InvalidField("query"))?;
    let limit = result_limit(params.limit.as_deref())?;
    let since = params
        .since
        .as_deref()
        .map(|s| unsigned(s, 9_007_199_254_740_991, "since"))
        .transpose()?;
    let wait = unsigned(params.wait.as_deref().unwrap_or("0"), 60_000, "wait")?;
    let mut snap = reads::snapshot(&state, &principal, &board).await?;
    let page = load(&mut snap.tx, Some(&board), limit).await?;
    snap.tx.commit().await?;
    if wait == 0 || page.available()? || since.is_some_and(|last| last != snap.seq as u64) {
        return reply(Some(&page), snap.seq, limit, false);
    }

    let mut sub = match state
        .profile
        .writer()
        .events()
        .subscribe(Target::Board(board.clone()))
    {
        Ok(subscription) => subscription,
        Err(WriteError::Busy) => return Ok(capacity()),
        Err(error) => return Err(error),
    };
    let deadline = Instant::now() + Duration::from_millis(wait);
    let mut previous = snap.seq;
    let mut fresh = true;
    let mut next_expiry = page.next_expiry;
    // Check again after subscribing, including wall-clock changes without a
    // command. Time-driven reads must bypass the sequence/revision cache.
    loop {
        let mut current = reads::snapshot(&state, &principal, &board).await?;
        let sampled = Instant::now();
        let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
            .fetch_one(&mut *current.tx)
            .await?;
        PolicyGate::check(
            &mut current.tx,
            &principal.actor(),
            Some(&board),
            Operation::FollowBoard,
            now,
        )
        .await?;
        let seq = current.seq;
        let timed_out = Instant::now() >= deadline;
        if fresh || timed_out || next_expiry.is_some_and(|expiry| expiry <= now) {
            let refreshed = load(&mut current.tx, Some(&board), limit).await?;
            if refreshed.available()? {
                current.tx.commit().await?;
                return reply(Some(&refreshed), seq, limit, true);
            }
            next_expiry = refreshed.next_expiry;
        } else if seq > previous && relevant(&mut current.tx, &board, previous, seq).await? {
            // Access is checked on this reader's own snapshot, including
            // when a different authorized reader materialized the page.
            let slot = waiters.slot(&board, seq, current.revision)?;
            let refreshed = slot
                .get_or_try_init(|| load(&mut current.tx, Some(&board), 100))
                .await?;
            if refreshed.available()? {
                current.tx.commit().await?;
                return reply(Some(refreshed), seq, limit, true);
            }
            next_expiry = refreshed.next_expiry;
        }
        previous = seq;
        current.tx.commit().await?;
        if timed_out {
            return reply(None, seq, limit, true);
        }
        let wake = next_expiry
            .map(|expiry| {
                sampled
                    + Duration::from_millis(expiry.saturating_sub(now).clamp(1, wait as i64) as u64)
            })
            .map_or(deadline, |expiry| expiry.min(deadline));
        fresh = loop {
            tokio::select! {
                biased;
                _=state.lifecycle.stop.cancelled()=>return Err(WriteError::Closed),
                _=tokio::time::sleep_until(wake)=>break true,
                event=sub.recv()=>match event{
                    Delivery::Json(_)=>continue,
                    Delivery::Command(seq) if seq<=previous=>continue,
                    Delivery::Resync=>break true,
                    _=>break false,
                }
            }
        };
    }
}

impl Page {
    fn available(&self) -> Result<bool, WriteError> {
        let info = self.boards.first().ok_or(WriteError::NotFound)?;
        Ok(info["archived"] == true || !self.cards.is_empty())
    }
}

fn reply(page: Option<&Page>, seq: i64, limit: usize, held: bool) -> Read {
    let mut response = if let Some(page) = page {
        let info = page.boards.first().ok_or(WriteError::NotFound)?;
        Json(
            json!({"boardId":info["id"],"boardTitle":info["title"],"archived":info["archived"],
            "seq":seq,"limit":limit,"cards":&page.cards[..page.cards.len().min(limit)]}),
        )
        .into_response()
    } else {
        StatusCode::NO_CONTENT.into_response()
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert("x-board-seq", seq.into());
    if held {
        headers.insert("x-ready-held", "1".parse().unwrap());
    }
    Ok(response)
}

async fn relevant(
    db: &mut SqliteConnection,
    board: &str,
    previous: i64,
    seq: i64,
) -> Result<bool, WriteError> {
    // Check the whole interval in case a batch committed before its first
    // event arrived. A board rename or a checklist must not wake the poll.
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM Command WHERE boardId=? AND seq>? AND seq<=? AND type IN (
            'ADD_CARD','UPDATE_CARD','MOVE_CARD','DELETE_CARD','ARCHIVE_CARD','UNARCHIVE_CARD',
            'DUPLICATE_CARD','RESTORE_CARD','ARCHIVE_COLUMN_CARDS','RESTORE_COLUMN_CARDS',
            'SET_CARD_PRIORITY','SET_CARD_ASSIGN','CLAIM_CARD','ADD_CARD_LINK','REMOVE_CARD_LINK',
            'ADD_COLUMN','RENAME_COLUMN','DELETE_COLUMN','MOVE_COLUMN','SORT_COLUMN',
            'SET_COLUMN_CARD_ORDER','RESTORE_COLUMN','SET_BOARD_WORKFLOW','ARCHIVE_BOARD','UNARCHIVE_BOARD'))"
    ).bind(board).bind(previous).bind(seq).fetch_one(db).await?)
}

#[derive(Default, Clone)]
pub(super) struct Waiters(Arc<std::sync::Mutex<std::collections::VecDeque<Entry>>>);

struct Entry {
    board: String,
    seq: i64,
    revision: i64,
    created: Instant,
    slot: Arc<tokio::sync::OnceCell<Page>>,
}

impl Waiters {
    fn slot(
        &self,
        board: &str,
        seq: i64,
        revision: i64,
    ) -> Result<Arc<tokio::sync::OnceCell<Page>>, WriteError> {
        let mut entries = self.0.lock().map_err(|_| WriteError::Busy)?;
        entries.retain(|entry| entry.created.elapsed() < Duration::from_secs(1));
        if let Some(entry) = entries
            .iter()
            .find(|e| e.board == board && e.seq == seq && e.revision == revision)
        {
            return Ok(entry.slot.clone());
        }
        // At most one short-lived entry per admitted poll. Never hold the
        // registry mutex across a query or store a profile-wide authority.
        if entries.len() >= 32 {
            entries.pop_front();
        }
        let slot = Arc::new(tokio::sync::OnceCell::new());
        entries.push_back(Entry {
            board: board.to_owned(),
            seq,
            revision,
            created: Instant::now(),
            slot: slot.clone(),
        });
        Ok(slot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn co_waiters_share_only_the_same_board_and_revision() {
        let waiters = Waiters::default();
        let initial = waiters.slot("board", 2, 3).unwrap();
        assert!(Arc::ptr_eq(&initial, &waiters.slot("board", 2, 3).unwrap()));
        for (board, seq, rev) in [("other", 2, 3), ("board", 3, 3), ("board", 2, 4)] {
            assert!(!Arc::ptr_eq(
                &initial,
                &waiters.slot(board, seq, rev).unwrap()
            ));
        }
        for seq in 4..70 {
            waiters.slot("board", seq, seq).unwrap();
        }
        assert_eq!(waiters.0.lock().unwrap().len(), 32);
    }
}
