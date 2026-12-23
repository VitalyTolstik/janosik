//! Restore retained rows, never a card body, issue key or position supplied
//! by a client. Destructive writes save only the data that the row loses.
mod cards;
mod snapshot;
#[cfg(test)]
mod tests;

use super::{
    columns,
    command::{current_version, Mutation},
    input, Command, WriteError,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::BTreeMap;

pub(super) use snapshot::{capture, metadata, persist};

pub(super) fn retention_expired(deleted_at: i64, now: i64) -> bool {
    deleted_at < now.saturating_sub(super::board_lifecycle::RETENTION_DAYS * 86_400_000)
}

// Check the actual tombstones, never action.at or a client-supplied snapshot.
// Only the children in this deletion's preimage will be revived. Earlier,
// independently deleted cards in the same column must not block it.
async fn check_retention(
    db: &mut SqliteConnection,
    board: &str,
    saved: &Saved,
    now: i64,
) -> Result<(), WriteError> {
    if saved.kind == "ARCHIVE_COLUMN_CARDS" {
        return Ok(());
    }
    let ids = saved.cards.iter().map(|card| &card.id).collect::<Vec<_>>();
    let oldest = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT min(stamp) FROM (
            SELECT deletedAt AS stamp FROM [Column] WHERE boardId=?1 AND id=?2
            UNION ALL
            SELECT k.deletedAt FROM json_each(?3) j JOIN Card k ON k.id=j.value
            JOIN [Column] c ON c.id=k.columnId WHERE c.boardId=?1
         )",
    )
    .bind(board)
    .bind((saved.kind == "DELETE_COLUMN").then_some(&saved.target))
    .bind(Json(ids))
    .fetch_one(db)
    .await?;
    if oldest.is_some_and(|at| retention_expired(at, now)) {
        return Err(WriteError::RetentionExpired);
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    kind: String,
    target: String,
    column: Option<SavedColumn>,
    cards: Vec<SavedCard>,
    archive_stamp: Option<i64>,
    // The original receipt already contains all post-command versions.
    #[serde(skip)]
    versions: BTreeMap<String, i64>,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct SavedColumn {
    position: i64,
    updated_at: i64,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct SavedCard {
    id: String,
    column_id: String,
    position: i64,
    updated_at: i64,
    last_actor_id: Option<String>,
    archived_at: Option<i64>,
    archived_from_column_id: Option<String>,
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let a = &cmd.action;
    let mut clean = input::base(cmd, at)?;
    match a["type"].as_str() {
        Some("RESTORE_CARD") => clean["card"] = json!({"id":input::new_card_id(&a["card"]["id"])?}),
        Some("RESTORE_COLUMN") => {
            clean["column"] = json!({"id":columns::column_id(&a["column"]["id"])?})
        }
        Some("RESTORE_COLUMN_CARDS") => {
            clean["columnId"] = json!(columns::column_id(&a["columnId"])?);
            if let Some(raw) = a.get("cardIds") {
                let ids = raw
                    .as_array()
                    .filter(|v| !v.is_empty() && v.len() <= 1_000)
                    .ok_or(WriteError::Invalid)?;
                for id in ids {
                    input::new_card_id(id)?;
                }
                clean["cardIds"] = raw.clone();
            }
        }
        _ => return Err(WriteError::Unsupported),
    }
    cmd.action = clean;
    Ok(())
}

fn target(action: &Value) -> Result<(&'static str, &str), WriteError> {
    match action["type"].as_str() {
        Some("RESTORE_CARD") => Ok(("DELETE_CARD", input::id(&action["card"]["id"])?)),
        Some("RESTORE_COLUMN") => Ok((
            "DELETE_COLUMN",
            columns::column_id(&action["column"]["id"])?,
        )),
        Some("RESTORE_COLUMN_CARDS") => Ok((
            "ARCHIVE_COLUMN_CARDS",
            columns::column_id(&action["columnId"])?,
        )),
        Some("ADD_CARD" | "DUPLICATE_CARD") if action["redo"] == true => {
            Ok(("DELETE_CARD", input::id(&action["newCardId"])?))
        }
        Some("ADD_COLUMN" | "DUPLICATE_COLUMN") if action["redo"] == true => {
            Ok(("DELETE_COLUMN", columns::column_id(&action["newColumnId"])?))
        }
        _ => Err(WriteError::Invalid),
    }
}

/// A redo may change transport identity, but not the source of a copy or
/// the creation parameters. It can only revive an original recorded create.
pub(super) async fn check_redo(db: &mut SqliteConnection, cmd: &Command) -> Result<(), WriteError> {
    let a = &cmd.action;
    let id = match a["type"].as_str() {
        Some("ADD_LABEL") => input::id(&a["label"]["id"])?,
        Some("ADD_EPIC") => input::id(&a["epic"]["id"])?,
        Some("ADD_CHECKLIST") => input::id(&a["newChecklistId"])?,
        Some("ADD_CHECKLIST_ITEM") => input::id(&a["newItemId"])?,
        _ => target(a)?.1,
    };
    let original=sqlx::query_scalar::<_,Json<Value>>(
        "SELECT payload FROM Command
         WHERE boardId=? AND type=? AND actorId=? AND actorType='human'
           AND coalesce(payload->>'redo',0)=0
           AND touches<>'[]' AND coalesce(payload->>'newCardId',payload->>'newColumnId',
              payload->>'$.label.id',payload->>'$.epic.id',payload->>'newChecklistId',payload->>'newItemId')=?
         ORDER BY seq DESC LIMIT 1"
    ).bind(&cmd.board_id).bind(cmd.action["type"].as_str()).bind(&cmd.actor.user_id)
        .bind(id).fetch_optional(&mut *db).await?.ok_or(WriteError::RestoreTargetMissing)?;
    let normal = |mut a: Value| {
        if let Some(fields) = a.as_object_mut() {
            for field in ["at", "commandId", "activityIds", "redo"] {
                fields.remove(field);
            }
        }
        a
    };
    if normal(original.0) != normal(cmd.action.clone()) {
        return Err(WriteError::IdConflict(
            current_version(db, &cmd.board_id).await?,
        ));
    }
    Ok(())
}

async fn column(
    db: &mut SqliteConnection,
    board: &str,
    saved: &Saved,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    let column = saved.column.as_ref().ok_or(WriteError::Corrupt)?;
    let id = &saved.target;
    let key = format!("column:{id}");
    let expected = saved.versions.get(&key).ok_or(WriteError::Corrupt)?;
    let mut ids = columns::column_ids(db, board).await?;
    if ids.len() >= columns::COLUMN_LIMIT {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, board).await?,
        ));
    }
    let Some((version, title)) = sqlx::query_as::<_, (i64, String)>(
        "UPDATE [Column] SET deletedAt=NULL,updatedAt=?,version=version+1
         WHERE boardId=? AND id=? AND deletedAt IS NOT NULL AND version=?
         RETURNING version,title",
    )
    .bind(column.updated_at)
    .bind(board)
    .bind(id)
    .bind(expected)
    .fetch_optional(&mut *db)
    .await?
    else {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM [Column] WHERE boardId=? AND id=?)")
                .bind(board)
                .bind(id)
                .fetch_one(&mut *db)
                .await?;
        return if exists {
            Err(WriteError::VersionConflict(
                current_version(db, board).await?,
            ))
        } else {
            Err(WriteError::RestoreTargetMissing)
        };
    };
    let position = usize::try_from(column.position).map_err(|_| WriteError::Corrupt)?;
    ids.insert(position.min(ids.len()), id.clone());
    columns::write_columns(db, board, &ids).await?;
    result.versions.push((key, version));
    result.detail = Some(json!({"changes":[{"field":"column","from":null,"to":title}]}));
    Ok(())
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let (kind, id) = target(&cmd.action)?;
    let requested = cmd.action["cardIds"].as_array();
    let (data, versions) = match requested {
        Some(ids) => snapshot::archive_group(db, &cmd.board_id, id, input::id(&ids[0])?).await?,
        None => snapshot::load(db, &cmd.board_id, kind, id).await?,
    }
    .ok_or(WriteError::RestoreTargetMissing)?;
    let mut saved: Saved = serde_json::from_value(data).map_err(|_| WriteError::Corrupt)?;
    if saved.kind != kind || saved.target != id {
        return Err(WriteError::Corrupt);
    }
    if requested.is_some_and(|ids| {
        !ids.iter()
            .map(Value::as_str)
            .eq(saved.cards.iter().map(|card| Some(card.id.as_str())))
    }) {
        return Err(WriteError::VersionConflict(
            current_version(db, &cmd.board_id).await?,
        ));
    }
    check_retention(db, &cmd.board_id, &saved, now).await?;
    saved.versions = versions;
    let mut result = Mutation::default();
    if kind == "DELETE_COLUMN" {
        column(db, &cmd.board_id, &saved, &mut result).await?;
    }
    cards::revive(db, cmd, &saved, now, &mut result).await?;
    if kind == "DELETE_COLUMN" {
        result
            .touches
            .extend(columns::affected_epics(db, &cmd.board_id, id, true).await?);
    }
    Ok(result)
}
