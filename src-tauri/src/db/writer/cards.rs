//! Card commands run after authentication, idempotency and precondition checks.
//! Read the target through its own column in the writer's transaction. Only
//! archived cards survive deletion of their old column.

mod archive;
pub(super) mod edit;
mod placement;
pub(crate) use placement::at_capacity;
#[cfg(test)]
mod tests;

use super::{
    command::Mutation,
    input::{self, id, index, text},
    Command, WriteError,
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

fn bounded(value: &Value, max: usize) -> Result<&str, WriteError> {
    value
        .as_str()
        .filter(|s| s.encode_utf16().count() <= max)
        .ok_or(WriteError::Invalid)
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let source = &cmd.action;
    let mut action = input::base(cmd, at)?;
    action["cardId"] = json!(id(&source["cardId"])?);
    match source["type"].as_str() {
        Some("UPDATE_CARD") => {
            if !source["title"].is_null() {
                action["title"] = json!(text(&source["title"], 300)?);
            }
            if !source["description"].is_null() {
                action["description"] = json!(bounded(&source["description"], 64_000)?);
            }
            if let Some(quiet) = source.get("quiet") {
                action["quiet"] = json!(quiet.as_bool().ok_or(WriteError::Invalid)?);
            }
        }
        Some("TOUCH_CARD" | "DELETE_CARD") => {}
        Some(kind @ ("SET_CARD_DUE_DATE" | "ARCHIVE_CARD")) => {
            let field = if kind == "ARCHIVE_CARD" {
                "archivedAt"
            } else {
                "dueDate"
            };
            if !source[field].is_null() {
                let stamp = source[field]
                    .as_i64()
                    .filter(|n| n.unsigned_abs() <= 8_640_000_000_000_000)
                    .ok_or(WriteError::Invalid)?;
                action[field] = json!(stamp);
            }
        }
        Some("SET_CARD_PRIORITY") => {
            if !matches!(
                source["priority"].as_str(),
                Some("blocker" | "highest" | "high" | "medium" | "low" | "lowest")
            ) {
                return Err(WriteError::Invalid);
            }
            action["priority"] = source["priority"].clone();
        }
        Some("SET_CARD_TASK_SPEC") => {
            for field in ["acceptanceCriteria", "definitionOfDone"] {
                if let Some(value) = source.get(field) {
                    let entries = value
                        .as_array()
                        .filter(|list| list.len() <= 50)
                        .ok_or(WriteError::Invalid)?;
                    for entry in entries {
                        bounded(entry, 500)?;
                    }
                    action[field] = value.clone();
                }
            }
        }
        Some("SET_CARD_COVER") => {
            if !source["cover"].is_null() {
                action["cover"] = input::cover(&source["cover"])?;
            }
        }
        Some("SET_CARD_ASSIGN") => {
            let assignee = source.get("assigneeId").ok_or(WriteError::Invalid)?;
            if !assignee.is_null() {
                id(assignee)?;
            }
            action["assigneeId"] = assignee.clone();
        }
        Some("MOVE_CARD") => {
            for field in ["fromColumnId", "toColumnId"] {
                action[field] = json!(id(&source[field])?);
            }
            for field in ["fromIndex", "toIndex"] {
                action[field] = json!(index(&source[field])?);
            }
            if let Some(epic) = source.get("epicId") {
                if !epic.is_null() {
                    id(epic)?;
                }
                action["epicId"] = epic.clone();
            }
        }
        Some("UNARCHIVE_CARD") => {
            if !source["columnId"].is_null() {
                action["columnId"] = json!(id(&source["columnId"])?);
            }
            if !source["index"].is_null() {
                action["index"] = json!(index(&source["index"])?);
            }
        }
        _ => return Err(WriteError::Unsupported),
    }
    if matches!(
        source["type"].as_str(),
        Some("ARCHIVE_CARD" | "UNARCHIVE_CARD")
    ) {
        if let Some(raw) = source.get("cardUpdatedAt") {
            action["cardUpdatedAt"] = json!(raw
                .as_i64()
                .filter(|n| n.unsigned_abs() <= 8_640_000_000_000_000)
                .ok_or(WriteError::Invalid)?);
        }
        if source["type"] == "ARCHIVE_CARD" && !source["archivedFromColumnId"].is_null() {
            action["archivedFromColumnId"] = json!(id(&source["archivedFromColumnId"])?);
        }
    }
    cmd.action = action;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Card {
    id: String,
    live: bool,
    title: String,
    column_id: String,
    column_title: String,
    updated_at: i64,
    archived_at: Option<i64>,
    origin: Option<String>,
    issue_key: Option<String>,
    epic_id: Option<String>,
    epic_title: Option<String>,
    epic_version: Option<i64>,
}

impl Card {
    fn touch_epic(&self, result: &mut Mutation) {
        if let (Some(epic), Some(version)) = (&self.epic_id, self.epic_version) {
            result.versions.push((format!("epic:{epic}"), version));
        }
    }
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let kind = action["type"].as_str().ok_or(WriteError::Invalid)?;
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    // The policy gate checks that every actor belongs to the active singleton user.
    if action["assigneeId"]
        .as_str()
        .is_some_and(|user| user != cmd.actor.user_id)
    {
        return Err(WriteError::Invalid);
    }
    let Some(card) = sqlx::query_as::<_, Card>(
        "SELECT k.id,k.title,c.id AS column_id,c.title AS column_title,k.updatedAt AS updated_at,
                k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL) AS live,
                k.archivedAt AS archived_at,origin.id AS origin,k.issueKey AS issue_key,
                e.id AS epic_id,CASE WHEN e.deletedAt IS NULL THEN e.title END AS epic_title,
                e.version AS epic_version
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         LEFT JOIN [Column] origin ON origin.id=k.archivedFromColumnId AND origin.boardId=c.boardId
         LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=c.boardId
         WHERE k.id=? AND c.boardId=?",
    )
    .bind(id(&action["cardId"])?)
    .bind(&cmd.board_id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return if kind == "UNARCHIVE_CARD" {
            Err(WriteError::RestoreTargetMissing)
        } else {
            Ok(Mutation::noop())
        };
    };

    // A retained tombstone satisfies the recovery preflight but cannot be
    // edited or unarchived. Only an internal restore can revive it.
    if !card.live {
        return Ok(Mutation::noop());
    }
    let mut result = Mutation::default();
    let mut stamp = at;
    match kind {
        "TOUCH_CARD" if card.updated_at == at => return Ok(Mutation::noop()),
        "TOUCH_CARD" => {}
        "DELETE_CARD" => placement::delete(db, cmd, &card, at, &mut result).await?,
        "ARCHIVE_CARD" => {
            if card.archived_at.is_some() {
                return Ok(Mutation::noop());
            }
            stamp = placement::archive(db, cmd, &card, at, &mut result).await?;
        }
        "UNARCHIVE_CARD" => {
            let Some(archived_at) = card.archived_at else {
                return Ok(Mutation::noop());
            };
            let Some(recovered) =
                placement::unarchive(db, cmd, &card, archived_at, now, &mut result).await?
            else {
                return Ok(Mutation::noop());
            };
            stamp = recovered;
        }
        "MOVE_CARD" => {
            let Some(updated) = placement::move_card(db, cmd, &card, at, &mut result).await? else {
                return Ok(Mutation::noop());
            };
            stamp = updated;
        }
        _ => {
            if !edit::apply(db, &card, action, &mut result).await? {
                return Ok(Mutation::noop());
            }
            if action["quiet"] == true {
                stamp = card.updated_at;
            }
        }
    }
    // A touch concludes an editing burst. It changes the timestamp and board
    // revision, while keeping the card version from the last content edit.
    let version = sqlx::query_scalar(
        "UPDATE Card SET updatedAt=?,lastActorId=?,version=version+? WHERE id=? RETURNING version",
    )
    .bind(stamp)
    .bind(&cmd.actor.user_id)
    .bind(i64::from(kind != "TOUCH_CARD"))
    .bind(&card.id)
    .fetch_one(db)
    .await?;
    result.versions.push((format!("card:{}", card.id), version));
    Ok(result)
}
