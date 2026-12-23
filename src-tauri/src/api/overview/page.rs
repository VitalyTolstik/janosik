use super::{filters::Position, *};
use futures_util::TryStreamExt;
use std::collections::{BTreeMap, BinaryHeap};

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    board: String,
    board_title: String,
    token: Option<String>,
    token_name: Option<String>,
    agent: Option<String>,
    visible_session: Option<String>,
    session_name: Option<String>,
    kind: Option<String>,
    created: i64,
    status: String,
    ordered: Option<i64>,
    live: bool,
    stale: bool,
    paused: bool,
    search: Option<String>,
}

impl Row {
    fn matches(&self, q: &Filters, text: &str) -> bool {
        (q.kind.is_empty() || self.kind.as_ref() == Some(&q.kind))
            && q.token_id
                .as_ref()
                .is_none_or(|v| self.token.as_ref() == Some(v))
            && q.session_id
                .as_ref()
                .is_none_or(|v| self.agent.as_ref() == Some(v))
            && q.from.is_none_or(|v| self.created >= v)
            && q.to.is_none_or(|v| self.created <= v)
            && (text.is_empty()
                || self
                    .search
                    .as_deref()
                    .is_some_and(|s| s.to_lowercase().contains(text)))
    }
    fn matches_status(&self, status: &str) -> bool {
        match status {
            "all" => true,
            "live" => self.live,
            "stale" => self.stale,
            "paused" => self.paused,
            "decided" => self.status != "pending",
            _ => self.status == status,
        }
    }
}

const FACETS: usize = 200;
#[derive(Default)]
struct Facets {
    tokens: BTreeMap<String, Value>,
    sessions: BTreeMap<(i64, String), Value>,
}

impl Facets {
    fn add(&mut self, row: &Row, sessions: bool) {
        if let Some(id) = &row.token {
            self.tokens.entry(id.clone()).or_insert_with(
                || json!({"id":id,"name":row.token_name,"own":row.token_name.is_some()}),
            );
            if self.tokens.len() > FACETS + 1 {
                self.tokens.pop_last();
            }
        }
        if let Some(id) = &row.visible_session {
            // Session picker shows the most recently started sessions. Other
            // sections expose only session ids actually used by their rows.
            let key = (if sessions { row.created } else { 0 }, id.clone());
            self.sessions.entry(key).or_insert_with(|| {
                json!({"id":id,"name":row.session_name,
                "boardId":row.board,"boardTitle":row.board_title})
            });
            if self.sessions.len() > FACETS + 1 {
                if sessions {
                    self.sessions.pop_first();
                } else {
                    self.sessions.pop_last();
                }
            }
        }
    }

    fn result(self, sessions: bool) -> Value {
        let mut agents: Vec<_> = self.sessions.into_values().collect();
        if sessions {
            agents.reverse();
        }
        let mut tokens: Vec<_> = self.tokens.into_values().collect();
        let more = (agents.len() > FACETS, tokens.len() > FACETS);
        agents.truncate(FACETS);
        tokens.truncate(FACETS);
        json!({"sessions":agents,"tokens":tokens,"sessionsTruncated":more.0,"tokensTruncated":more.1})
    }
}

pub(super) async fn read(
    db: &mut SqliteConnection,
    q: &Filters,
    now: i64,
    owner: &str,
    binding: &str,
    cursor: Option<Position>,
) -> Result<Value, WriteError> {
    let mut keys = BinaryHeap::with_capacity(q.limit + 2);
    let mut facets = Facets::default();
    let (mut pending, mut matched, mut total) = (0_i64, 0_i64, 0_i64);
    let needle = q.q.to_lowercase();
    let sessions = q.section == "sessions";
    // Every request needs exact counts before cursor/limit. Keep at most one
    // extra position and the bounded facets, regardless of board age.
    let mut rows = sqlx::query_as::<_, Row>(include_str!("index.sql"))
        .bind(&q.section)
        .bind(&q.board_id)
        .bind(now)
        .bind(now - STALE_MS)
        .bind(owner)
        .bind(!needle.is_empty())
        .fetch(&mut *db);
    while let Some(row) = rows.try_next().await? {
        facets.add(&row, sessions);
        if !row.matches(q, &needle) {
            continue;
        }
        matched += 1;
        pending += i64::from(row.status == "pending");
        if !row.matches_status(&q.status) {
            continue;
        }
        total += 1;
        let key = Position {
            pending: row.status == "pending",
            at: row.ordered,
            id: row.id,
        };
        if cursor.as_ref().is_some_and(|c| key <= *c) {
            continue;
        }
        keys.push(key);
        if keys.len() > q.limit + 1 {
            keys.pop();
        }
    }
    drop(rows);
    let mut keys = keys.into_sorted_vec();
    let next = if keys.len() > q.limit {
        let extra = keys.pop().ok_or(WriteError::Corrupt)?;
        let last = keys.last().ok_or(WriteError::Corrupt)?;
        if last.pending && !extra.pending {
            Some(
                Position {
                    pending: false,
                    at: None,
                    id: String::new(),
                }
                .encode(&q.section, binding),
            )
        } else {
            Some(last.encode(&q.section, binding))
        }
    } else {
        None
    };
    let ids: Vec<_> = keys.into_iter().map(|pos| pos.id).collect();
    let fetched = sqlx::query_scalar::<_, SqlJson<Value>>(include_str!("items.sql"))
        .bind(SqlJson(&ids))
        .bind(&q.section)
        .bind(now)
        .bind(now - STALE_MS)
        .bind(owner)
        .fetch_all(db)
        .await?;
    if fetched.len() != ids.len() {
        return Err(WriteError::Corrupt);
    }
    let mut items = Vec::with_capacity(fetched.len());
    for SqlJson(mut item) in fetched {
        let remove_summary = item["commandSummary"]["actionTypes"]
            .as_array()
            .is_none_or(Vec::is_empty);
        let object = item.as_object_mut().ok_or(WriteError::Corrupt)?;
        if remove_summary {
            object.remove("commandSummary");
        }
        object.retain(|key, value| {
            !value.is_null() || !matches!(key.as_str(), "impact" | "cardIssueKey")
        });
        items.push(item);
    }
    let mut result = json!({"nextCursor":next,"total":total,"facets":facets.result(sessions)});
    result["items"] = Value::Array(items);
    if q.section == "approvals" {
        result["matchingCounts"] =
            json!({"pending":pending,"decided":matched-pending,"total":matched});
    }
    Ok(result)
}
