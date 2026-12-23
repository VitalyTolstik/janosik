//! Board appearance, column membership and ordering within a writer transaction.

mod order;
mod remove;
#[cfg(test)]
mod tests;

pub(super) use order::{column_ids, write_columns};
pub(super) use remove::affected_epics;

use super::{
    command::{current_version, Mutation},
    input, Command, WriteError,
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

pub(super) const COLUMN_LIMIT: usize = 12;

pub(super) fn column_id(value: &Value) -> Result<&str, WriteError> {
    let id = input::id(value)?;
    if id.starts_with("orphan:") {
        return Err(WriteError::Invalid);
    }
    Ok(id)
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let mut action = input::base(cmd, at)?;
    let raw = &cmd.action;
    let kind = raw["type"].as_str().ok_or(WriteError::Invalid)?;
    match kind {
        "ARCHIVE_BOARD" | "UNARCHIVE_BOARD" => {}
        "SET_BOARD_COLUMN_STYLE" => {
            if !raw["columnStyle"].is_null() {
                let style = raw["columnStyle"].as_str().ok_or(WriteError::Invalid)?;
                if !matches!(
                    style,
                    "rail"
                        | "left"
                        | "wash"
                        | "title"
                        | "glow"
                        | "glass"
                        | "band"
                        | "dot"
                        | "signature"
                ) {
                    return Err(WriteError::Invalid);
                }
                action["columnStyle"] = json!(style);
            }
        }
        "ADD_COLUMN" => {
            action["newColumnId"] = json!(column_id(&raw["newColumnId"])?);
            action["title"] = json!(input::text(&raw["title"], 100)?);
            if !raw["redo"].is_null() {
                if raw["redo"] != false {
                    return Err(WriteError::Invalid);
                }
                action["redo"] = json!(false);
            }
        }
        "RENAME_COLUMN"
        | "MOVE_COLUMN"
        | "DELETE_COLUMN"
        | "ARCHIVE_COLUMN_CARDS"
        | "SORT_COLUMN"
        | "SET_COLUMN_CARD_ORDER"
        | "SET_COLUMN_ACCENT" => {
            action["columnId"] = json!(column_id(&raw["columnId"])?);
            match kind {
                "RENAME_COLUMN" => action["title"] = json!(input::text(&raw["title"], 100)?),
                "MOVE_COLUMN" => {
                    action["fromIndex"] = json!(input::index(&raw["fromIndex"])?);
                    action["toIndex"] = json!(input::index(&raw["toIndex"])?);
                }
                "SORT_COLUMN" => {
                    let by = raw["sortBy"].as_str().ok_or(WriteError::Invalid)?;
                    if !matches!(by, "createdAt" | "dueDate" | "title" | "priority") {
                        return Err(WriteError::Invalid);
                    }
                    // Only trusted journal replay may attach resolvedCardIds after prepare.
                    action["sortBy"] = json!(by);
                }
                "SET_COLUMN_CARD_ORDER" => {
                    let ids = raw["cardIds"]
                        .as_array()
                        .filter(|v| v.len() <= 1_000)
                        .ok_or(WriteError::Invalid)?;
                    for id in ids {
                        input::id(id)?;
                    }
                    action["cardIds"] = raw["cardIds"].clone();
                }
                "SET_COLUMN_ACCENT" if !raw["accent"].is_null() => {
                    action["accent"] = input::cover(&raw["accent"])?;
                }
                _ => {}
            }
        }
        _ => return Err(WriteError::Unsupported),
    }
    cmd.action = action;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Column {
    id: String,
    title: String,
    accent: Option<String>,
}

fn changed(id: &str, version: i64, detail: Value) -> Mutation {
    Mutation {
        versions: vec![(format!("column:{id}"), version)],
        detail: Some(detail),
        ..Mutation::default()
    }
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    _now: i64,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let kind = action["type"].as_str().ok_or(WriteError::Invalid)?;
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let board = &cmd.board_id;
    match kind {
        "ARCHIVE_BOARD" | "UNARCHIVE_BOARD" => {
            let archived = (kind == "ARCHIVE_BOARD").then_some(at);
            let updated = sqlx::query(
                "UPDATE Board SET archivedAt=?1 WHERE id=?2 AND deletedAt IS NULL
                 AND (archivedAt IS NULL)<>(?1 IS NULL)",
            )
            .bind(archived)
            .bind(board)
            .execute(db)
            .await?;
            return Ok(if updated.rows_affected() == 0 {
                Mutation::noop()
            } else {
                Mutation::default()
            });
        }
        "SET_BOARD_COLUMN_STYLE" => {
            let previous: Option<String> =
                sqlx::query_scalar("SELECT columnStyle FROM Board WHERE id=?")
                    .bind(board)
                    .fetch_one(&mut *db)
                    .await?;
            let style = action["columnStyle"].as_str();
            if previous.as_deref() == style {
                return Ok(Mutation::noop());
            }
            sqlx::query("UPDATE Board SET columnStyle=? WHERE id=?")
                .bind(style)
                .bind(board)
                .execute(db)
                .await?;
            return Ok(Mutation {
                detail: Some(json!({"changes":[{"field":"columnStyle",
                    "from":previous.as_deref().unwrap_or("signature"),"to":style.unwrap_or("signature")}]})),
                ..Mutation::default()
            });
        }
        "ADD_COLUMN" => return add(db, board, action, at).await,
        _ => {}
    }

    // Resolve the live parent before any child or bulk operation. Column ids are global.
    let column = sqlx::query_as::<_, Column>(
        "SELECT id,title,accentType||':'||accentValue AS accent FROM [Column]
         WHERE id=? AND boardId=? AND deletedAt IS NULL",
    )
    .bind(column_id(&action["columnId"])?)
    .bind(board)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::Invalid)?;

    match kind {
        "RENAME_COLUMN" => {
            let title = input::trim(action["title"].as_str().ok_or(WriteError::Invalid)?);
            if title == column.title {
                return Ok(Mutation::noop());
            }
            let version = sqlx::query_scalar(
                "UPDATE [Column] SET title=?,updatedAt=?,version=version+1 WHERE id=? RETURNING version",
            )
            .bind(title).bind(at).bind(&column.id).fetch_one(db).await?;
            Ok(changed(
                &column.id,
                version,
                json!({"changes":[{"field":"column","from":column.title,"to":title}]}),
            ))
        }
        "SET_COLUMN_ACCENT" => {
            let kind = action["accent"]["type"].as_str();
            let value = action["accent"]["value"].as_str();
            let accent = kind.zip(value).map(|(k, v)| format!("{k}:{v}"));
            if accent == column.accent {
                return Ok(Mutation::noop());
            }
            let version = sqlx::query_scalar(
                "UPDATE [Column] SET accentType=?,accentValue=?,updatedAt=?,version=version+1
                 WHERE id=? RETURNING version",
            )
            .bind(kind)
            .bind(value)
            .bind(at)
            .bind(&column.id)
            .fetch_one(db)
            .await?;
            Ok(changed(
                &column.id,
                version,
                json!({"detail":column.title,
                "changes":[{"field":"accent","from":column.accent,"to":accent}]}),
            ))
        }
        "MOVE_COLUMN" => order::move_column(db, board, &column, action).await,
        "SORT_COLUMN" | "SET_COLUMN_CARD_ORDER" => {
            order::reorder_cards(db, &column, action, sys_locale::get_locale).await
        }
        "DELETE_COLUMN" => remove::delete(db, board, &column, at).await,
        "ARCHIVE_COLUMN_CARDS" => remove::archive(db, cmd, &column, at).await,
        _ => Err(WriteError::Unsupported),
    }
}

async fn add(
    db: &mut SqliteConnection,
    board: &str,
    action: &Value,
    at: i64,
) -> Result<Mutation, WriteError> {
    let id = column_id(&action["newColumnId"])?;
    let title = action["title"].as_str().ok_or(WriteError::Invalid)?;
    let mut ids = column_ids(db, board).await?;
    if ids.len() >= COLUMN_LIMIT {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, board).await?,
        ));
    }
    let inserted = sqlx::query(
        "INSERT INTO [Column](id,boardId,title,position,createdAt,updatedAt)
         VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(id)
    .bind(board)
    .bind(input::trim(title))
    .bind(ids.len() as i64)
    .bind(at)
    .bind(at)
    .execute(&mut *db)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(WriteError::IdConflict(current_version(db, board).await?));
    }
    // A previous deletion or import can leave sparse positions.
    ids.push(id.to_owned());
    write_columns(db, board, &ids).await?;
    Ok(changed(
        id,
        0,
        json!({"changes":[{"field":"column","from":null,"to":title}]}),
    ))
}
