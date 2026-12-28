//! Import creates one independent board in a single writer transaction.
//! Only projected board content crosses the boundary. Access grants, leases,
//! approval state, command receipts and old storage names are never imported.
mod boards;
mod cards;
mod media;
use super::{
    approvals, attachments, columns, comments, epics, input, labels, workflow, Actor, Command,
    Receipt, Reply, WriteError,
};
use crate::policy::{Operation, PolicyGate};
use cuid2::create_id;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::{BTreeMap, BTreeSet};

type Result<T> = std::result::Result<T, WriteError>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Envelope {
    pub app: String,
    pub schema_version: u32,
    pub exported_at: i64,
    pub boards: Vec<Value>,
}

struct BoardContent<'a> {
    board: &'a Value,
    columns: &'a [Value],
    labels: &'a [Value],
    epics: &'a [Value],
    cards: &'a serde_json::Map<String, Value>,
}

impl Envelope {
    fn content(&self) -> Result<BoardContent<'_>> {
        let [board] = self.boards.as_slice() else {
            return Err(WriteError::InvalidField("boards"));
        };
        if self.app != "janosik"
            || !(1..=4).contains(&self.schema_version)
            || !board["columns"].is_array()
            || !board["labels"].is_array()
        {
            return Err(WriteError::InvalidField("boards"));
        }
        input::id(&board["id"])?;
        input::text(&board["title"], 100)?;
        date(&board["createdAt"])?;
        date(&board["updatedAt"])?;
        optional_date(&board["archivedAt"])?;
        let epics = if self.schema_version >= 4 {
            // Undo can restore more epics than the creation limit.
            array(board, "epics", usize::MAX)?
        } else {
            &[]
        };
        Ok(BoardContent {
            board,
            columns: array(board, "columns", columns::COLUMN_LIMIT)?,
            labels: array(board, "labels", 50)?,
            epics,
            cards: board["cards"]
                .as_object()
                .ok_or(WriteError::InvalidField("boards"))?,
        })
    }

    pub(crate) fn preview(&self) -> Result<Value> {
        let content = self.content()?;
        cards::placements(&content)?;
        Ok(json!({
            "boards": 1,
            "cards": content.cards.len(),
            "columns": content.columns.len(),
            "labels": content.labels.len(),
            "epics": content.epics.len(),
            "withinLimit": true,
        }))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Attachment {
    pub id: String,
    pub card_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: i64,
    pub created_at: i64,
    pub is_inline: bool,
    pub description_embed: bool,
}

// A reader can supply display metadata only. The validated media store
// generates these fields before the request enters the writer queue.
#[derive(Serialize, Deserialize)]
pub(crate) struct Stored {
    pub original: Attachment,
    pub name: String,
    pub thumbnail: Option<String>,
    pub family: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Comment {
    pub card_id: String,
    pub text: String,
    pub kind: String,
    pub created_at: i64,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Import {
    pub actor: Actor,
    pub data: Envelope,
    pub files: Vec<Stored>,
    pub comments: Vec<Comment>,
    pub key: Option<String>,
    pub digest: String,
}

#[derive(Default)]
struct Ids(BTreeMap<String, String>);

impl Ids {
    fn add(&mut self, old: &str) -> Result<String> {
        let id = create_id();
        if self.0.insert(old.to_owned(), id.clone()).is_some() {
            return Err(WriteError::Invalid);
        }
        Ok(id)
    }
    fn get(&self, old: &str) -> Result<&str> {
        self.0
            .get(old)
            .map(String::as_str)
            .ok_or(WriteError::Invalid)
    }
}

struct Target {
    id: String,
    actor: Actor,
    now: i64,
    columns: Ids,
    labels: Ids,
    epics: Ids,
    cards: Ids,
    attachments: Ids,
    referenced: BTreeSet<String>,
}

impl Target {
    fn command(&self, action: Value) -> Command {
        Command {
            actor: self.actor.clone(),
            board_id: self.id.clone(),
            command_id: create_id(),
            action,
            if_match: None,
            if_match_versions: Default::default(),
        }
    }
    fn owner(&self, person: &Value) -> Result<Option<&str>> {
        if person.is_null() {
            return Ok(None);
        }
        input::id(person)?;
        Ok(Some(&self.actor.user_id))
    }
}

fn array<'a>(v: &'a Value, field: &str, limit: usize) -> Result<&'a [Value]> {
    match v.get(field) {
        None => Ok(&[]),
        Some(rows) => rows
            .as_array()
            .filter(|a| a.len() <= limit)
            .map(Vec::as_slice)
            .ok_or(WriteError::InvalidField("boards")),
    }
}

fn date(v: &Value) -> Result<i64> {
    v.as_i64()
        .filter(|n| n.unsigned_abs() <= 8_640_000_000_000_000)
        .ok_or(WriteError::Invalid)
}

fn optional_date(v: &Value) -> Result<Option<i64>> {
    if v.is_null() {
        Ok(None)
    } else {
        date(v).map(Some)
    }
}

fn cover(v: &Value) -> Result<(Option<&str>, Option<&str>)> {
    if v.is_null() {
        return Ok((None, None));
    }
    input::cover(v)?;
    Ok((v["type"].as_str(), v["value"].as_str()))
}

pub(super) async fn apply(db: &mut SqliteConnection, request: Import, now: i64) -> Reply {
    PolicyGate::check(db, &request.actor, None, Operation::OwnerOnly, now).await?;
    if let Some(key) = &request.key {
        let previous = sqlx::query_as::<_, (String, String)>(
            "SELECT requestHash,resourceId FROM IdempotencyRecord WHERE scope='import_board'
             AND actorKey=? AND key=? AND expiresAt>?",
        )
        .bind(&request.actor.user_id)
        .bind(key)
        .bind(now)
        .fetch_optional(&mut *db)
        .await?;
        if let Some((hash, id)) = previous {
            if hash != request.digest {
                return Err(WriteError::IdentityConflict);
            }
            return Ok(Receipt {
                response: json!({"id":id}),
                replayed: true,
            });
        }
    }
    let content = request.data.content()?;
    let mut target = Target {
        id: create_id(),
        actor: request.actor,
        now,
        columns: Ids::default(),
        labels: Ids::default(),
        epics: Ids::default(),
        cards: Ids::default(),
        attachments: Ids::default(),
        referenced: BTreeSet::new(),
    };
    for file in &request.files {
        target.attachments.add(&file.original.id)?;
    }
    boards::write(db, &mut target, &content).await?;
    cards::write(db, &mut target, &content, request.data.schema_version).await?;
    media::write(db, &mut target, request.comments, request.files).await?;
    if let Some(key) = request.key {
        sqlx::query(
            "INSERT INTO IdempotencyRecord(id,scope,actorKey,key,requestHash,status,responseStatus,resourceId,createdAt,expiresAt)
             VALUES(?,'import_board',?,?,?,'completed',201,?,?,?)
             ON CONFLICT(scope,actorKey,key) DO UPDATE SET requestHash=excluded.requestHash,
             resourceId=excluded.resourceId,createdAt=excluded.createdAt,expiresAt=excluded.expiresAt"
        ).bind(create_id()).bind(&target.actor.user_id).bind(key).bind(request.digest)
         .bind(&target.id).bind(now).bind(now+86_400_000).execute(db).await?;
    }
    Ok(Receipt {
        response: json!({"id":target.id}),
        replayed: false,
    })
}
