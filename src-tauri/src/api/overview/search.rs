//! Search the current SQLite snapshot. SQLite lower() is ASCII-only, so
//! inspect one field at a time in Rust and retain at most 200 excerpts.
use super::*;
use futures_util::TryStreamExt;
use regex::Regex;
use serde::Deserialize;
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap, HashSet},
    sync::LazyLock,
};

const CAP: usize = 200;
const KINDS: [&str; 6] = [
    "issueKey",
    "title",
    "description",
    "checklist",
    "comment",
    "attachment",
];

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Search {
    q: String,
    include_matches: Option<String>,
    references: Option<String>,
}

impl Search {
    fn parse(query: Result<Query<Self>, QueryRejection>) -> Result<Self, WriteError> {
        let Query(mut input) = query.map_err(|_| WriteError::InvalidField("query"))?;
        if input.q.trim().encode_utf16().count() > 200 || input.q.contains('\0') {
            return Err(WriteError::InvalidField("q"));
        }
        input.q = input.q.trim().to_lowercase();
        Ok(input)
    }
}

fn response(value: Value) -> Read {
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(value)).into_response())
}

pub(super) async fn board(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    query: Result<Query<Search>, QueryRejection>,
) -> Read {
    let mut snap = reads::snapshot(&state, &principal, &id).await?;
    let input = Search::parse(query)?;
    let details = match input.include_matches.as_deref() {
        None | Some("1" | "true") => true,
        Some("0" | "false") => false,
        _ => return Err(WriteError::InvalidField("includeMatches")),
    };
    let hits = documents(&mut snap.tx, Some(&id), &input.q, true, details).await?;
    snap.tx.commit().await?;
    response(
        json!({"cardIds":hits.ids,"matchesTotal":hits.total,"matchesTruncated":hits.total>hits.items.len(),"matches":hits.items}),
    )
}

pub(super) async fn workspace(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    query: Result<Query<Search>, QueryRejection>,
) -> Read {
    let input = Search::parse(query)?;
    let mut tx = state.profile.pool.begin().await?;
    let selected = workspace_scope(&mut tx, &principal).await?;
    let scope = selected.as_deref();
    let mut data = json!({"matches":[],"total":0,"truncated":false});
    if input.references.as_deref() == Some("1") {
        data["referenceMatches"] = references(&mut tx, scope, &input.q).await?;
    } else {
        let hits = documents(&mut tx, scope, &input.q, false, true).await?;
        data = json!({"matches":hits.items,"total":hits.total,"truncated":hits.total>hits.items.len()});
        if let Some(number) = epic_number(&input.q) {
            let epics=sqlx::query_scalar::<_,SqlJson<Value>>(
                "SELECT json_object('id',e.id,'issueNumber',e.issueNumber,'title',e.title,
                'boardId',b.id,'boardTitle',b.title) FROM Epic e JOIN Board b ON b.id=e.boardId
                WHERE (?1 IS NULL OR b.id=?1) AND e.issueNumber=?2 AND b.deletedAt IS NULL AND e.deletedAt IS NULL
                ORDER BY b.id LIMIT 200"
            ).bind(scope).bind(number).fetch_all(&mut *tx).await?;
            if !epics.is_empty() {
                data["epicKeyMatches"] = json!(epics);
            }
        }
    }
    tx.commit().await?;
    response(data)
}

fn epic_number(q: &str) -> Option<i64> {
    let number = q.strip_prefix("ep-")?;
    if number.starts_with('0') || !number.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    number
        .parse()
        .ok()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
}

async fn references(
    db: &mut SqliteConnection,
    scope: Option<&str>,
    q: &str,
) -> Result<Value, WriteError> {
    if q.is_empty() {
        return Ok(json!([]));
    }
    let issue = q.to_uppercase();
    let number = epic_number(q);
    let mut stream = sqlx::query_as::<
        _,
        (
            String,
            String,
            String,
            String,
            Option<String>,
            Option<i64>,
            i64,
            bool,
        ),
    >(include_str!("search/references.sql"))
    .bind(scope)
    .fetch(db);
    let (mut exact, mut cards, mut epics) = (vec![], vec![], vec![]);
    while let Some((id, title, board, board_title, key, n, _, epic)) = stream.try_next().await? {
        let bucket = if key.as_ref() == Some(&issue) || n.is_some() && n == number {
            if exact.len() >= CAP {
                continue;
            }
            &mut exact
        } else {
            let bucket = if epic { &mut epics } else { &mut cards };
            if bucket.len() >= CAP / 2
                || (!title.to_lowercase().contains(q) && !board_title.to_lowercase().contains(q))
            {
                continue;
            }
            bucket
        };
        let mut item = json!({"kind":if epic{"epic"}else{"card"},"id":id,"title":title,"boardId":board,"boardTitle":board_title});
        if let Some(key) = key {
            item["issueKey"] = json!(key)
        }
        if let Some(number) = n {
            item["issueNumber"] = json!(number)
        }
        bucket.push(item);
    }
    exact.extend(cards);
    exact.extend(epics);
    exact.truncate(CAP);
    Ok(Value::Array(exact))
}

#[derive(Default)]
struct Hits {
    ids: Vec<String>,
    total: usize,
    items: Vec<Value>,
}

#[derive(sqlx::FromRow)]
struct Field {
    id: String,
    title: String,
    issue_key: Option<String>,
    archived: bool,
    column_id: String,
    column_title: String,
    board_id: String,
    board_title: String,
    board_archived: bool,
    kind: i64,
    at: i64,
    entry: Option<String>,
    body: String,
}

impl Field {
    fn hit(&self, q: &str, board: bool) -> Value {
        let mut item = json!({"cardId":self.id,"matchIn":KINDS[self.kind as usize]});
        if !board {
            item["boardId"] = json!(self.board_id);
            item["boardTitle"] = json!(self.board_title);
            if self.kind == 0 {
                item["columnId"] = json!(self.column_id);
                item["columnTitle"] = json!(self.column_title);
                item["cardArchived"] = json!(self.archived);
                item["boardArchived"] = json!(self.board_archived);
            }
        }
        if !board || self.kind <= 1 {
            item["cardTitle"] = json!(self.title)
        }
        if self.kind <= 1 {
            if let Some(key) = &self.issue_key {
                item["issueKey"] = json!(key)
            }
        } else {
            item["text"] = json!(excerpt(&self.body, q));
            if let Some(id) = &self.entry {
                item[if self.kind == 4 {
                    "commentId"
                } else {
                    "attachmentId"
                }] = json!(id)
            }
        }
        item
    }
}

async fn documents(
    db: &mut SqliteConnection,
    scope: Option<&str>,
    q: &str,
    board: bool,
    details: bool,
) -> Result<Hits, WriteError> {
    let mut hits = Hits::default();
    if q.is_empty() {
        return Ok(hits);
    }
    let mut stream = sqlx::query_as::<_, Field>(include_str!("search/documents.sql"))
        .bind(scope)
        .bind(q.to_uppercase())
        .bind(board)
        .fetch(db);
    let mut seen = HashSet::new();
    let mut latest = HashMap::new();
    let mut top = BTreeMap::new();
    while let Some(row) = stream.try_next().await? {
        if row.kind != 0 && !row.body.to_lowercase().contains(q) {
            continue;
        }
        if board && seen.insert(row.id.clone()) {
            hits.ids.push(row.id.clone())
        }
        if !details {
            continue;
        }
        // One result per card and kind, even if a single thread has more
        // matches than the entire page. The newest matching row wins.
        let key = (row.id.clone(), row.kind);
        let rank = |time| {
            (
                if board {
                    row.kind
                } else {
                    i64::from(row.kind != 0)
                },
                Reverse(time),
                key.clone(),
            )
        };
        if let Some(&time) = latest.get(&key) {
            if time >= row.at {
                continue;
            }
            top.remove(&rank(time));
        }
        let order = rank(row.at);
        latest.insert(key, row.at);
        if top.len() == CAP && top.last_key_value().is_some_and(|(last, _)| last <= &order) {
            continue;
        }
        top.insert(order, row.hit(q, board));
        if top.len() > CAP {
            top.pop_last();
        }
    }
    hits.total = latest.len();
    hits.items = top.into_values().collect();
    Ok(hits)
}

fn excerpt(text: &str, q: &str) -> String {
    static MARKDOWN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\[@?([^\]\n]+)\]\((?:https?://)?janosik\.invalid/mention/[^)]*\)").unwrap()
    });
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)https?://janosik\.invalid/mention/[^\s<>"'`)\]]*"#).unwrap()
    });
    let plain = MARKDOWN.replace_all(text, "@$1");
    let plain = URL.replace_all(&plain, "@member");
    let lower = plain.to_lowercase();
    let index = lower
        .find(q)
        .map(|pos| lower[..pos].chars().count())
        .unwrap_or_default();
    let start = index.saturating_sub(40);
    let mut result = String::new();
    if start > 0 {
        result.push('…')
    }
    let mut remaining = 180;
    for c in plain.chars().skip(start) {
        if c.len_utf16() > remaining {
            result.push('…');
            break;
        }
        result.push(c);
        remaining -= c.len_utf16();
    }
    result
}
