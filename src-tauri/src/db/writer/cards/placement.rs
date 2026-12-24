//! Live placement is ordered by (position, id). The submitted fromIndex is
//! advisory and imported rows may have gaps or ties in position.

use super::{Card, Command, Mutation, WriteError};
use crate::db::writer::{command::current_version, create::allocate_key};
use serde_json::json;
use sqlx::SqliteConnection;

pub(crate) fn at_capacity(count: i64, limit: Option<i64>) -> bool {
    count >= 1_000 || limit.is_some_and(|max| count >= max)
}

#[derive(sqlx::FromRow)]
struct Column {
    id: String,
    title: String,
    count: i64,
    limit: Option<i64>,
}

async fn destination(
    db: &mut SqliteConnection,
    board: &str,
    id: Option<&str>,
) -> Result<Option<Column>, WriteError> {
    Ok(sqlx::query_as(
        "SELECT c.id,c.title,c.wipLimit AS [limit],
                (SELECT count(*) FROM Card WHERE columnId=c.id AND archivedAt IS NULL AND deletedAt IS NULL) AS count
         FROM [Column] c WHERE c.boardId=?1 AND (?2 IS NULL OR c.id=?2) AND c.deletedAt IS NULL
         ORDER BY c.position,c.id LIMIT 1",
    ).bind(board).bind(id).fetch_optional(db).await?)
}

impl Column {
    async fn check_capacity(
        &self,
        db: &mut SqliteConnection,
        board: &str,
    ) -> Result<(), WriteError> {
        if at_capacity(self.count, self.limit) {
            return Err(WriteError::Wip(
                self.id.clone(),
                current_version(db, board).await?,
            ));
        }
        Ok(())
    }
}

async fn bump(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    let version = sqlx::query_scalar(
        "UPDATE [Column] SET version=version+1 WHERE id=? AND boardId=? AND deletedAt IS NULL RETURNING version",
    ).bind(column).bind(board).fetch_one(db).await?;
    result.versions.push((format!("column:{column}"), version));
    Ok(())
}

/// Exclude the moving card before ranking. Leave a hole for it only in
/// the destination. Neighbors retain their versions, timestamps and authors.
async fn reorder(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    card: &str,
    insert: Option<i64>,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    sqlx::query(
        "WITH ranked AS (
            SELECT id,row_number() OVER (ORDER BY position,id)-1 AS idx
            FROM Card WHERE columnId=?1 AND id<>?2 AND archivedAt IS NULL AND deletedAt IS NULL
         )
         UPDATE Card SET position=r.idx+coalesce(r.idx>=?3,0) FROM ranked r
         WHERE Card.id=r.id AND Card.position<>r.idx+coalesce(r.idx>=?3,0)",
    )
    .bind(column)
    .bind(card)
    .bind(insert)
    .execute(&mut *db)
    .await?;
    bump(db, board, column, result).await
}

pub(super) async fn move_card(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &Card,
    at: i64,
    result: &mut Mutation,
) -> Result<Option<i64>, WriteError> {
    let action = &cmd.action;
    let board = &cmd.board_id;
    if card.archived_at.is_some() || action["fromColumnId"] != card.column_id {
        return Ok(None);
    }
    let Some(to) = destination(db, board, action["toColumnId"].as_str()).await? else {
        return Ok(None);
    };
    let same = card.column_id == to.id;
    let epic = action
        .get("epicId")
        .map_or(card.epic_id.as_deref(), |v| v.as_str());
    let membership = epic != card.epic_id.as_deref();
    let mut epic_title = None;
    if membership || !same {
        card.touch_epic(result);
    }
    if let Some(id) = epic.filter(|_| membership) {
        let (title, version): (String,i64) = sqlx::query_as(
            "SELECT title,version FROM Epic WHERE id=? AND boardId=? AND deletedAt IS NULL AND status='active'",
        ).bind(id).bind(board).fetch_optional(&mut *db).await?.ok_or(WriteError::Invalid)?;
        result.versions.push((format!("epic:{id}"), version));
        epic_title = Some(title);
    }
    let mut changes = Vec::new();
    let position = action["toIndex"]
        .as_i64()
        .ok_or(WriteError::Invalid)?
        .min(to.count - i64::from(same));
    let order_changed = if same {
        let before: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM Card WHERE columnId=? AND deletedAt IS NULL AND archivedAt IS NULL
             AND (position,id)<(SELECT position,id FROM Card WHERE id=?)",
        ).bind(&card.column_id).bind(&card.id).fetch_one(&mut *db).await?;
        if before != position {
            changes.push(json!({"field":"position","from":(before+1).to_string(),"to":(position+1).to_string()}));
        }
        before != position
    } else {
        to.check_capacity(db, board).await?;
        if to.title != card.column_title {
            changes.push(json!({"field":"column","from":card.column_title,"to":to.title}));
        }
        reorder(db, board, &card.column_id, &card.id, None, result).await?;
        true
    };
    if !membership && !order_changed {
        return Ok(None);
    }
    if order_changed {
        reorder(db, board, &to.id, &card.id, Some(position), result).await?;
        sqlx::query("UPDATE Card SET columnId=?,position=? WHERE id=?")
            .bind(&to.id)
            .bind(position)
            .bind(&card.id)
            .execute(&mut *db)
            .await?;
    }
    if membership {
        sqlx::query("UPDATE Card SET epicId=? WHERE id=?")
            .bind(epic)
            .bind(&card.id)
            .execute(&mut *db)
            .await?;
        changes.push(json!({"field":"epic","from":card.epic_title,"to":epic_title}));
    }
    if !changes.is_empty() {
        result.detail = Some(json!({"detail":to.title,"changes":changes}));
    }
    // Only an epic change stamps the content during MOVE_CARD.
    Ok(Some(if membership { at } else { card.updated_at }))
}

pub(super) async fn archive(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &Card,
    at: i64,
    result: &mut Mutation,
) -> Result<i64, WriteError> {
    let archived_at = cmd.action["archivedAt"].as_i64().unwrap_or(at);
    let from = cmd.action["archivedFromColumnId"]
        .as_str()
        .unwrap_or(&card.column_id);
    let stamp = super::archive::record(
        db,
        cmd,
        card,
        json!({
            "from":from,"to":card.column_id,"archivedAt":archived_at
        }),
        result,
    )
    .await?;
    // Once record() has proved the opposite edge, return the archived row
    // to its original storage as well. A following bulk undo checks both
    // the logical origin and the physical parent on this board.
    sqlx::query(
        "UPDATE Card SET archivedAt=?1,archivedFromColumnId=?2,
            columnId=coalesce(
                (SELECT id FROM [Column] WHERE id=?2 AND boardId=?4 AND deletedAt IS NULL),
                (SELECT id FROM [Column] WHERE id='orphan:'||?4 AND boardId=?4 AND deletedAt IS NOT NULL),
                columnId)
         WHERE id=?3",
    )
        .bind(archived_at)
        .bind(from)
        .bind(&card.id)
        .bind(&cmd.board_id)
        .execute(&mut *db)
        .await?;
    reorder(db, &cmd.board_id, &card.column_id, &card.id, None, result).await?;
    card.touch_epic(result);
    Ok(stamp)
}

pub(super) async fn unarchive(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &Card,
    archived_at: i64,
    now: i64,
    result: &mut Mutation,
) -> Result<Option<i64>, WriteError> {
    let board = &cmd.board_id;
    let Some(to) = destination(db, board, cmd.action["columnId"].as_str()).await? else {
        if cmd.action["columnId"].is_null() {
            return Ok(None);
        }
        return Err(WriteError::VersionConflict(
            current_version(db, board).await?,
        ));
    };
    to.check_capacity(db, board).await?;
    let position = cmd.action["index"]
        .as_i64()
        .unwrap_or(to.count)
        .min(to.count);
    reorder(db, board, &to.id, &card.id, Some(position), result).await?;
    if card.issue_key.is_none() {
        let key = allocate_key(db, board, now).await?;
        sqlx::query("UPDATE Card SET issueKey=? WHERE id=? AND issueKey IS NULL")
            .bind(&key)
            .bind(&card.id)
            .execute(&mut *db)
            .await?;
        result
            .extras
            .insert("issueKeys".into(), json!({ (card.id.clone()): key }));
    }
    sqlx::query("UPDATE Card SET columnId=?,position=?,archivedAt=NULL,archivedFromColumnId=NULL WHERE id=?")
        .bind(&to.id).bind(position).bind(&card.id).execute(&mut *db).await?;
    card.touch_epic(result);
    let stamp = if let Some(from) = &card.origin {
        super::archive::record(
            db,
            cmd,
            card,
            json!({
                "from":from,"to":to.id,"archivedAt":archived_at
            }),
            result,
        )
        .await?
    } else {
        cmd.action["at"].as_i64().ok_or(WriteError::Corrupt)?
    };
    Ok(Some(stamp))
}

pub(super) async fn delete(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &Card,
    at: i64,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    // Preserve labels, links, archived origin and issue key for recovery.
    let mut items: Vec<(String, i64)> = sqlx::query_as(
        "UPDATE ChecklistItem SET deletedAt=?1,version=version+1
         WHERE deletedAt IS NULL AND checklistId IN (
           SELECT id FROM Checklist WHERE cardId=?2 AND deletedAt IS NULL
         ) RETURNING id,version",
    )
    .bind(at)
    .bind(&card.id)
    .fetch_all(&mut *db)
    .await?;
    let mut lists: Vec<(String,i64)> = sqlx::query_as(
        "UPDATE Checklist SET deletedAt=?,version=version+1 WHERE cardId=? AND deletedAt IS NULL RETURNING id,version",
    ).bind(at).bind(&card.id).fetch_all(&mut *db).await?;
    sqlx::query("UPDATE Card SET deletedAt=? WHERE id=?")
        .bind(at)
        .bind(&card.id)
        .execute(&mut *db)
        .await?;
    sqlx::query("DELETE FROM AttentionNotification WHERE cardId=? AND boardId=?")
        .bind(&card.id)
        .bind(&cmd.board_id)
        .execute(&mut *db)
        .await?;
    if card.archived_at.is_none() {
        bump(db, &cmd.board_id, &card.column_id, result).await?;
        card.touch_epic(result);
    }
    lists.sort_unstable();
    items.sort_unstable();
    result.versions.extend(
        lists
            .into_iter()
            .map(|(id, v)| (format!("checklist:{id}"), v)),
    );
    result.versions.extend(
        items
            .into_iter()
            .map(|(id, v)| (format!("checklistItem:{id}"), v)),
    );
    result.detail = Some(json!({"detail":card.title}));
    Ok(())
}
