//! Board labels and their ordered card assignments share the writer transaction.

mod assignments;
#[cfg(test)]
mod tests;

use super::{
    command::{current_version, Mutation},
    input::{self, id, index, text, trim},
    restore, Command, WriteError,
};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::HashSet;

const LABELS_PER_BOARD: usize = 50;

fn color(value: &Value) -> Result<&str, WriteError> {
    let name = value.as_str().ok_or(WriteError::Invalid)?;
    // Include legacy amber for persisted labels and inverse snapshots.
    if matches!(
        name,
        "red"
            | "orange"
            | "yellow"
            | "brown"
            | "green"
            | "teal"
            | "cyan"
            | "blue"
            | "indigo"
            | "brand"
            | "fuchsia"
            | "pink"
            | "slate"
            | "plain"
            | "amber"
    ) {
        Ok(name)
    } else {
        Err(WriteError::Invalid)
    }
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let source = &cmd.action;
    let mut action = input::base(cmd, at)?;
    let kind = source["type"].as_str().ok_or(WriteError::Invalid)?;
    if matches!(kind, "ADD_LABEL" | "RESTORE_LABEL") {
        let label = &source["label"];
        action["label"] = json!({
            "id":id(&label["id"])?,
            "name":text(&label["name"], 50)?,
            "color":color(&label["color"])?
        });
    } else {
        action["labelId"] = json!(id(&source["labelId"])?);
    }
    match kind {
        "ADD_LABEL" => {
            if let Some(redo) = source.get("redo") {
                action["redo"] = json!(redo.as_bool().ok_or(WriteError::Invalid)?);
            }
        }
        "DELETE_LABEL" => {}
        "RENAME_LABEL" => action["name"] = json!(text(&source["name"], 50)?),
        "SET_LABEL_COLOR" => action["color"] = json!(color(&source["color"])?),
        "SET_CARD_LABEL" => {
            action["cardId"] = json!(id(&source["cardId"])?);
            action["on"] = json!(source["on"].as_bool().ok_or(WriteError::Invalid)?);
            if !source["index"].is_null() {
                action["index"] = json!(index(&source["index"])?);
            }
        }
        "RESTORE_LABEL" => {
            action["index"] = json!(index(&source["index"])?);
            if let Some(raw) = source.get("assignments") {
                let mut seen = HashSet::new();
                let mut entries = Vec::new();
                for entry in raw.as_array().ok_or(WriteError::Invalid)? {
                    let card = id(&entry["cardId"])?;
                    let pos = index(&entry["index"])?;
                    // A client cannot override per-card stamps or bump one card twice.
                    if seen.insert(card) {
                        entries.push(json!({"cardId":card,"index":pos}));
                    }
                }
                action["assignments"] = Value::Array(entries);
            }
        }
        _ => return Err(WriteError::Unsupported),
    }
    cmd.action = action;
    Ok(())
}

fn change(from: Option<&str>, to: Option<&str>) -> Value {
    json!({"changes":[{"field":"label","from":from,"to":to}]})
}

async fn insert(
    db: &mut SqliteConnection,
    cmd: &Command,
    restore: bool,
) -> Result<Mutation, WriteError> {
    let board = &cmd.board_id;
    let label = &cmd.action["label"];
    let key = id(&label["id"])?;
    let redo = cmd.action["redo"] == true;
    let existing: Option<(bool, Option<i64>, String, i64)> =
        sqlx::query_as("SELECT boardId=?,deletedAt,name,version FROM Label WHERE id=?")
            .bind(board)
            .bind(key)
            .fetch_optional(&mut *db)
            .await?;
    let retained = match (restore || redo, existing) {
        (true, Some((true, Some(deleted), name, version))) => Some((name, version, deleted)),
        (true, _) => return Err(WriteError::RestoreTargetMissing),
        (false, None) => None,
        (false, Some((true, None, ..))) => return Ok(Mutation::noop()),
        (false, _) => return Err(WriteError::IdConflict(current_version(db, board).await?)),
    };
    let mut ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM Label WHERE boardId=? AND deletedAt IS NULL ORDER BY position,id",
    )
    .bind(board)
    .fetch_all(&mut *db)
    .await?;
    if ids.len() >= LABELS_PER_BOARD {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, board).await?,
        ));
    }
    let mut result = Mutation::default();
    let version = if let Some((name, version, deleted)) = retained {
        let data = restore::metadata(db, board, "DELETE_LABEL", key)
            .await?
            .ok_or(WriteError::RestoreTargetMissing)?;
        let saved: assignments::Snapshot =
            serde_json::from_value(data).map_err(|_| WriteError::Corrupt)?;
        if saved.versions.get(&format!("label:{key}")) != Some(&version) {
            return Err(WriteError::VersionConflict(
                current_version(db, board).await?,
            ));
        }
        assignments::apply(db, cmd, key, &mut result, Some((&saved, deleted))).await?;
        ids.insert(saved.index.min(ids.len()), key.to_owned());
        result.detail = Some(if redo {
            change(None, Some(&name))
        } else {
            json!({"detail":name})
        });
        sqlx::query_scalar(
            "UPDATE Label SET deletedAt=NULL,version=version+1
             WHERE id=? AND boardId=? AND deletedAt IS NOT NULL RETURNING version",
        )
        .bind(key)
        .bind(board)
        .fetch_one(&mut *db)
        .await?
    } else {
        let name = text(&label["name"], 50)?;
        let color = color(&label["color"])?;
        ids.push(key.to_owned());
        result.detail = Some(change(None, Some(name)));
        sqlx::query("INSERT INTO Label(id,boardId,name,color) VALUES(?,?,?,?)")
            .bind(key)
            .bind(board)
            .bind(trim(name))
            .bind(color)
            .execute(&mut *db)
            .await?;
        0
    };
    // Close gaps left by earlier deletions without changing other label versions.
    sqlx::query(
        "UPDATE Label AS l SET position=j.key FROM json_each(?) j
         WHERE l.boardId=? AND l.deletedAt IS NULL AND l.id=j.value AND l.position<>j.key",
    )
    .bind(Json(&ids))
    .bind(board)
    .execute(db)
    .await?;
    result.versions.insert(0, (format!("label:{key}"), version));
    Ok(result)
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    _now: i64,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let kind = action["type"].as_str().ok_or(WriteError::Invalid)?;
    if matches!(kind, "ADD_LABEL" | "RESTORE_LABEL") {
        return insert(db, cmd, kind == "RESTORE_LABEL").await;
    }
    let key = id(&action["labelId"])?;
    let Some((name, current)) = sqlx::query_as::<_, (String, String)>(
        "SELECT name,color FROM Label WHERE boardId=? AND id=? AND deletedAt IS NULL",
    )
    .bind(&cmd.board_id)
    .bind(key)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };
    let mut result = Mutation::default();
    let (new_name, new_color, deleted) = match kind {
        "SET_CARD_LABEL" => {
            assignments::apply(db, cmd, key, &mut result, None).await?;
            if result.versions.is_empty() {
                return Ok(Mutation::noop());
            }
            let on = action["on"] == true;
            let mut detail = change((!on).then_some(&name), on.then_some(&name));
            detail["detail"] = json!(name);
            result.detail = Some(detail);
            return Ok(result);
        }
        "DELETE_LABEL" => {
            assignments::apply(db, cmd, key, &mut result, None).await?;
            result.detail = Some(change(Some(&name), None));
            (
                name.as_str(),
                current.as_str(),
                Some(action["at"].as_i64().ok_or(WriteError::Invalid)?),
            )
        }
        "RENAME_LABEL" => {
            let raw = text(&action["name"], 50)?;
            if trim(raw) == name {
                return Ok(Mutation::noop());
            }
            result.detail = Some(change(Some(&name), Some(raw)));
            (trim(raw), current.as_str(), None)
        }
        "SET_LABEL_COLOR" => {
            let next = color(&action["color"])?;
            if next == current {
                return Ok(Mutation::noop());
            }
            result.detail = Some(change(Some(&current), Some(next)));
            (name.as_str(), next, None)
        }
        _ => return Err(WriteError::Unsupported),
    };
    let version = sqlx::query_scalar(
        "UPDATE Label SET name=?,color=?,deletedAt=?,version=version+1
         WHERE boardId=? AND id=? AND deletedAt IS NULL RETURNING version",
    )
    .bind(new_name)
    .bind(new_color)
    .bind(deleted)
    .bind(&cmd.board_id)
    .bind(key)
    .fetch_one(db)
    .await?;
    result.versions.insert(0, (format!("label:{key}"), version));
    Ok(result)
}
