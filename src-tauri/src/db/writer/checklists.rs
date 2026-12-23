//! Checklist commands resolve the entire parent chain inside the writer transaction.

mod items;
mod lists;
#[cfg(test)]
mod tests;

use super::{
    command::{current_version, Mutation},
    input::{self, id, index, text, trim},
    Command, WriteError,
};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::HashSet;

const LIST_LIMIT: usize = 20;
const ITEM_LIMIT: usize = 100;

// Old snapshots may contain empty strings. Restore still has to match the
// retained row, while new titles and edits must be non-blank.
fn snapshot_text(value: &Value, max: usize) -> Result<&str, WriteError> {
    value
        .as_str()
        .filter(|s| s.encode_utf16().count() <= max)
        .ok_or(WriteError::Invalid)
}

fn snapshot_item(item: &Value) -> Result<Value, WriteError> {
    Ok(json!({
        "id":id(&item["id"])?,
        "text":snapshot_text(&item["text"],500)?,
        "done":item["done"].as_bool().ok_or(WriteError::Invalid)?
    }))
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let source = &cmd.action;
    let mut action = input::base(cmd, at)?;
    let kind = source["type"].as_str().ok_or(WriteError::Invalid)?;
    action["cardId"] = json!(id(&source["cardId"])?);
    if !matches!(kind, "ADD_CHECKLIST" | "RESTORE_CHECKLIST") {
        action["checklistId"] = json!(id(&source["checklistId"])?);
    }
    if matches!(
        kind,
        "SET_CHECKLIST_ITEM_DONE" | "RENAME_CHECKLIST_ITEM" | "DELETE_CHECKLIST_ITEM"
    ) {
        action["itemId"] = json!(id(&source["itemId"])?);
    }
    match kind {
        "ADD_CHECKLIST" | "RENAME_CHECKLIST" => {
            if kind == "ADD_CHECKLIST" {
                action["newChecklistId"] = json!(id(&source["newChecklistId"])?);
            }
            action["title"] = json!(text(&source["title"], 100)?);
        }
        "DELETE_CHECKLIST" | "DELETE_CHECKLIST_ITEM" => {}
        "ADD_CHECKLIST_ITEM" | "RENAME_CHECKLIST_ITEM" => {
            if kind == "ADD_CHECKLIST_ITEM" {
                action["newItemId"] = json!(id(&source["newItemId"])?);
            }
            action["text"] = json!(text(&source["text"], 500)?);
        }
        "SET_CHECKLIST_ITEM_DONE" => {
            action["done"] = json!(source["done"].as_bool().ok_or(WriteError::Invalid)?);
        }
        "RESTORE_CHECKLIST" => {
            let list = &source["checklist"];
            let raw = list["items"]
                .as_array()
                .filter(|v| v.len() <= ITEM_LIMIT)
                .ok_or(WriteError::Invalid)?;
            let mut seen = HashSet::new();
            let mut items = Vec::with_capacity(raw.len());
            for item in raw {
                if !seen.insert(id(&item["id"])?) {
                    return Err(WriteError::Invalid);
                }
                items.push(snapshot_item(item)?);
            }
            action["checklist"] = json!({
                "id":id(&list["id"])?,
                "title":snapshot_text(&list["title"],100)?,
                "items":items
            });
            action["index"] = json!(index(&source["index"])?);
        }
        "RESTORE_CHECKLIST_ITEM" => {
            action["item"] = snapshot_item(&source["item"])?;
            action["index"] = json!(index(&source["index"])?);
        }
        _ => return Err(WriteError::Unsupported),
    }
    cmd.action = action;
    Ok(())
}

fn change(field: &str, from: Option<&str>, to: Option<&str>) -> Value {
    json!({"detail":to.or(from),"changes":[{"field":field,"from":from,"to":to}]})
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    _now: i64,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let kind = action["type"].as_str().ok_or(WriteError::Invalid)?;
    let card = id(&action["cardId"])?;
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let visible: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL))",
    )
    .bind(card)
    .bind(&cmd.board_id)
    .fetch_one(&mut *db)
    .await?;
    if !visible {
        return if matches!(kind, "RESTORE_CHECKLIST" | "RESTORE_CHECKLIST_ITEM") {
            Err(WriteError::RestoreTargetMissing)
        } else {
            Ok(Mutation::noop())
        };
    }
    let mut result = match kind {
        "ADD_CHECKLIST" | "RENAME_CHECKLIST" | "DELETE_CHECKLIST" | "RESTORE_CHECKLIST" => {
            lists::apply(db, cmd, card, kind, at).await?
        }
        _ => items::apply(db, cmd, card, kind, at).await?,
    };
    if !result.noop {
        let version = sqlx::query_scalar(
            "UPDATE Card SET updatedAt=?,lastActorId=?,version=version+1 WHERE id=? RETURNING version",
        ).bind(at).bind(&cmd.actor.user_id).bind(card).fetch_one(db).await?;
        result.versions.insert(0, (format!("card:{card}"), version));
    }
    Ok(result)
}
