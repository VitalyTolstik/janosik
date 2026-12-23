//! Capture only fields that a later inverse cannot recover from retained
//! rows. Link edges, label membership, comments and attachments keep their
//! own identities. The public action never supplies this private data.
use super::{Saved, SavedCard, SavedColumn};
use crate::db::writer::{input, Command, WriteError};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::BTreeMap;

pub(in crate::db::writer) async fn capture(
    db: &mut SqliteConnection,
    cmd: &Command,
) -> Result<Option<Value>, WriteError> {
    let a = &cmd.action;
    let board = &cmd.board_id;
    let kind = a["type"].as_str().ok_or(WriteError::Invalid)?;
    let target = match kind {
        "DELETE_CARD" => input::id(&a["cardId"])?,
        "DELETE_COLUMN" | "ARCHIVE_COLUMN_CARDS" => input::id(&a["columnId"])?,
        "DELETE_LABEL" => return label(db, board, input::id(&a["labelId"])?).await,
        "DELETE_CHECKLIST" | "DELETE_CHECKLIST_ITEM" => return checklist(db, cmd, kind).await,
        "UPDATE_CARD" => return text(db, cmd).await,
        _ => return Ok(None),
    };
    let (column, cards) = if kind == "DELETE_CARD" {
        let rows = sqlx::query_as::<_, SavedCard>(
            "SELECT k.id,k.columnId column_id,
                CASE WHEN k.archivedAt IS NOT NULL THEN k.position ELSE
                (SELECT count(*) FROM Card r WHERE r.columnId=k.columnId
                   AND r.archivedAt IS NULL AND r.deletedAt IS NULL
                   AND (r.position,r.id)<(k.position,k.id)) END AS position,
                k.updatedAt updated_at,k.lastActorId last_actor_id,k.archivedAt archived_at,
                k.archivedFromColumnId archived_from_column_id
             FROM Card k JOIN [Column] c ON c.id=k.columnId
             WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL
               AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
        )
        .bind(target)
        .bind(board)
        .fetch_all(&mut *db)
        .await?;
        if rows.is_empty() {
            return Ok(None);
        }
        (None, rows)
    } else {
        let Some(col)=sqlx::query_as::<_,SavedColumn>(
            "SELECT (SELECT count(*) FROM [Column] r WHERE r.boardId=c.boardId AND r.deletedAt IS NULL
                AND (r.position,r.id)<(c.position,c.id)) AS position,c.updatedAt updated_at
             FROM [Column] c WHERE c.id=? AND c.boardId=? AND c.deletedAt IS NULL"
        ).bind(target).bind(board).fetch_optional(&mut *db).await? else{return Ok(None)};
        let rows=sqlx::query_as::<_,SavedCard>(
            "SELECT id,columnId column_id,position,updatedAt updated_at,lastActorId last_actor_id,
                archivedAt archived_at, archivedFromColumnId archived_from_column_id
             FROM Card WHERE columnId=? AND deletedAt IS NULL AND archivedAt IS NULL ORDER BY position,id"
        ).bind(target).fetch_all(&mut *db).await?;
        (Some(col), rows)
    };
    let saved = Saved {
        kind: kind.to_owned(),
        target: target.to_owned(),
        column,
        cards,
        archive_stamp: if kind == "ARCHIVE_COLUMN_CARDS" {
            a["at"].as_i64()
        } else {
            None
        },
        versions: Default::default(),
    };
    Ok(Some(
        serde_json::to_value(saved).map_err(|_| WriteError::Corrupt)?,
    ))
}

async fn checklist(
    db: &mut SqliteConnection,
    cmd: &Command,
    kind: &str,
) -> Result<Option<Value>, WriteError> {
    let a = &cmd.action;
    let list = input::id(&a["checklistId"])?;
    let item = a["itemId"].as_str();
    let index = sqlx::query_scalar::<_, i64>(
        "SELECT CASE WHEN ?4 IS NULL THEN (
           SELECT count(*) FROM Checklist q WHERE q.cardId=l.cardId AND q.deletedAt IS NULL
             AND (q.position,q.id)<(l.position,l.id)
         ) ELSE (
           SELECT count(*) FROM ChecklistItem q WHERE q.checklistId=l.id AND q.deletedAt IS NULL
             AND (q.position,q.id)<(i.position,i.id)
         ) END
         FROM Checklist l JOIN Card k ON k.id=l.cardId JOIN [Column] c ON c.id=k.columnId
         LEFT JOIN ChecklistItem i ON i.id=?4 AND i.checklistId=l.id AND i.deletedAt IS NULL
         WHERE l.id=?1 AND l.deletedAt IS NULL AND k.id=?2 AND c.boardId=?3
          AND k.deletedAt IS NULL AND (?4 IS NULL OR i.id IS NOT NULL)",
    )
    .bind(list)
    .bind(input::id(&a["cardId"])?)
    .bind(&cmd.board_id)
    .bind(item)
    .fetch_optional(db)
    .await?;
    Ok(index.map(|index| json!({"kind":kind,"target":item.unwrap_or(list),"index":index})))
}

async fn text(db: &mut SqliteConnection, cmd: &Command) -> Result<Option<Value>, WriteError> {
    // Human-facing details truncate long text. Keep the actual previous text
    // of edited fields only, including an explicit null when it was empty.
    let a = &cmd.action;
    let id = input::id(&a["cardId"])?;
    let old: Option<(String, Option<String>, i64)> = sqlx::query_as(
        "SELECT k.title,CASE WHEN ? THEN k.description END,k.updatedAt
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL",
    )
    .bind(a.get("description").is_some())
    .bind(id)
    .bind(&cmd.board_id)
    .fetch_optional(db)
    .await?;
    Ok(old.map(|(title, description, updated)| {
        let mut v = json!({"kind":"UPDATE_CARD","target":id,"updatedAt":updated});
        if a.get("title").is_some() {
            v["title"] = json!(title);
        }
        if a.get("description").is_some() {
            v["description"] = json!(description);
        }
        v
    }))
}

async fn label(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
) -> Result<Option<Value>, WriteError> {
    let row: Option<Json<Value>> =
        sqlx::query_scalar(include_str!("../../../../queries/undo_label.sql"))
            .bind(board)
            .bind(id)
            .fetch_optional(db)
            .await?;
    Ok(row.map(|v| v.0))
}

pub(in crate::db::writer) async fn persist(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
    data: Value,
) -> Result<(), WriteError> {
    sqlx::query("INSERT INTO CommandPreimage(commandId,boardId,createdAt,data) VALUES(?,?,?,?)")
        .bind(&cmd.command_id)
        .bind(&cmd.board_id)
        .bind(now)
        .bind(Json(data))
        .execute(db)
        .await?;
    Ok(())
}

pub(super) async fn load(
    db: &mut SqliteConnection,
    board: &str,
    kind: &str,
    target: &str,
) -> Result<Option<(Value, BTreeMap<String, i64>)>, WriteError> {
    // Commands in a batch can share a timestamp. The committed sequence
    // determines which deletion produced the current retained rows.
    let entry = sqlx::query_as::<_, (Json<Value>, Json<BTreeMap<String, i64>>)>(include_str!(
        "../../../../queries/undo_snapshot.sql"
    ))
    .bind(board)
    .bind(kind)
    .bind(target)
    .fetch_optional(db)
    .await?;
    Ok(entry.map(|(Json(data), Json(versions))| (data, versions)))
}

pub(in crate::db::writer) async fn metadata(
    db: &mut SqliteConnection,
    board: &str,
    kind: &str,
    id: &str,
) -> Result<Option<Value>, WriteError> {
    let Some((mut state, versions)) = load(db, board, kind, id).await? else {
        return Ok(None);
    };
    state["versions"] = json!(versions);
    Ok(Some(state))
}

/// One column may have several archived groups on the undo stack. Use
/// a card in that group to find its original command, then compare the
/// complete ordered id list before releasing any rows from the archive.
pub(super) async fn archive_group(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    card: &str,
) -> Result<Option<(Value, BTreeMap<String, i64>)>, WriteError> {
    let entry=sqlx::query_as::<_,(Json<Value>,Json<BTreeMap<String,i64>>)>(
        "SELECT p.data,c.result->'versions'
         FROM CommandCardTouch t
         CROSS JOIN Command c ON c.seq=t.seq AND c.boardId=t.boardId AND c.createdAt=t.createdAt
         CROSS JOIN CommandPreimage p ON p.commandId=c.id AND p.createdAt=c.createdAt AND p.boardId=c.boardId
         WHERE t.boardId=? AND t.touch='card:'||? AND c.type='ARCHIVE_COLUMN_CARDS'
           AND p.data->>'target'=? AND p.data->>'kind'=c.type
         ORDER BY t.seq DESC LIMIT 1"
    ).bind(board).bind(card).bind(column).fetch_optional(db).await?;
    Ok(entry.map(|(Json(data), Json(versions))| (data, versions)))
}
