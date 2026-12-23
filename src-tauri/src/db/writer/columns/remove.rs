use super::{changed, current_version, order, Column, Command, Mutation, WriteError};
use serde_json::json;
use sqlx::SqliteConnection;

/// Deleting the last configured Done column can make another column count as Done.
/// Preserve the workflow itself so restoring a column revives its rules.
pub(in crate::db::writer) async fn affected_epics(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    deleting: bool,
) -> Result<Vec<String>, WriteError> {
    let rows: Vec<String> = sqlx::query_scalar(
        "WITH live AS (
           SELECT c.id,c.position,
             EXISTS(SELECT 1 FROM json_each(b.workflow,'$.doneColumnIds') WHERE value=c.id) AS done
           FROM [Column] c JOIN Board b ON b.id=c.boardId WHERE c.boardId=?1 AND c.deletedAt IS NULL
         ), replacement AS (
           SELECT id FROM live WHERE ?3 AND id<>?2
             AND NOT EXISTS(SELECT 1 FROM live WHERE done AND id<>?2)
             AND ?2=(SELECT id FROM live ORDER BY done DESC,position DESC,id DESC LIMIT 1)
           ORDER BY position DESC,id DESC LIMIT 1
         )
         SELECT DISTINCT e.id FROM Card k JOIN Epic e ON e.id=k.epicId AND e.boardId=?1
         WHERE k.columnId IN (?2,(SELECT id FROM replacement))
           AND k.deletedAt IS NULL AND k.archivedAt IS NULL AND e.deletedAt IS NULL
         ORDER BY e.id",
    )
    .bind(board)
    .bind(column)
    .bind(deleting)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(|id| format!("epic:{id}")).collect())
}

fn append_versions(result: &mut Mutation, kind: &str, mut rows: Vec<(String, i64)>) {
    // SQLite does not guarantee RETURNING order. Keep the command log deterministic.
    rows.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    result
        .versions
        .extend(rows.into_iter().map(|(id, v)| (format!("{kind}:{id}"), v)));
}

pub(super) async fn archive(
    db: &mut SqliteConnection,
    cmd: &Command,
    column: &Column,
    at: i64,
) -> Result<Mutation, WriteError> {
    let touches = affected_epics(db, &cmd.board_id, &column.id, false).await?;
    let cards = sqlx::query_as::<_, (String, i64)>(
        "UPDATE Card SET archivedAt=?1,archivedFromColumnId=columnId,updatedAt=?1,
                         lastActorId=?2,version=version+1
         WHERE columnId=?3 AND deletedAt IS NULL AND archivedAt IS NULL
           AND EXISTS(SELECT 1 FROM [Column] WHERE id=?3 AND boardId=?4 AND deletedAt IS NULL)
         RETURNING id,version",
    )
    .bind(at)
    .bind(&cmd.actor.user_id)
    .bind(&column.id)
    .bind(&cmd.board_id)
    .fetch_all(&mut *db)
    .await?;
    if cards.is_empty() {
        return Ok(Mutation::noop());
    }
    let version =
        sqlx::query_scalar("UPDATE [Column] SET version=version+1 WHERE id=? RETURNING version")
            .bind(&column.id)
            .fetch_one(db)
            .await?;
    let mut result = changed(&column.id, version, json!({"detail":column.title}));
    append_versions(&mut result, "card", cards);
    result.touches = touches;
    Ok(result)
}

/// Keep archived cards accessible after their original column is purged.
/// A conflicting foreign or visible row must never become their new parent.
async fn park_archive(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    at: i64,
) -> Result<(), WriteError> {
    let archived: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM Card WHERE columnId=? AND archivedAt IS NOT NULL AND deletedAt IS NULL)",
    )
    .bind(column).fetch_one(&mut *db).await?;
    if !archived {
        return Ok(());
    }
    let orphan = format!("orphan:{board}");
    let parent = sqlx::query(
        "INSERT INTO [Column](id,boardId,title,position,createdAt,updatedAt,deletedAt)
         VALUES(?1,?2,'Orphaned cards',0,?3,?3,?3)
         ON CONFLICT(id) DO UPDATE SET deletedAt=excluded.deletedAt
         WHERE [Column].boardId=excluded.boardId AND [Column].deletedAt IS NOT NULL",
    )
    .bind(&orphan)
    .bind(board)
    .bind(at)
    .execute(&mut *db)
    .await?;
    if parent.rows_affected() != 1 {
        return Err(WriteError::IdConflict(current_version(db, board).await?));
    }
    sqlx::query(
        "UPDATE Card SET columnId=? WHERE columnId=? AND archivedAt IS NOT NULL AND deletedAt IS NULL",
    )
    .bind(&orphan).bind(column).execute(db).await?;
    Ok(())
}

pub(super) async fn delete(
    db: &mut SqliteConnection,
    board: &str,
    column: &Column,
    at: i64,
) -> Result<Mutation, WriteError> {
    let touches = affected_epics(db, board, &column.id, true).await?;
    park_archive(db, board, &column.id, at).await?;
    // Cascade from the leaves while every live parent is still identifiable.
    // Label assignments, links and issued keys must survive for restoration.
    let items = sqlx::query_as(
        "UPDATE ChecklistItem SET deletedAt=?1,version=version+1
         WHERE deletedAt IS NULL AND checklistId IN (
           SELECT l.id FROM Card k JOIN Checklist l ON l.cardId=k.id
           WHERE k.columnId=?2 AND k.deletedAt IS NULL AND k.archivedAt IS NULL AND l.deletedAt IS NULL
         ) RETURNING id,version",
    )
    .bind(at).bind(&column.id).fetch_all(&mut *db).await?;
    let lists = sqlx::query_as(
        "UPDATE Checklist SET deletedAt=?1,version=version+1
         WHERE deletedAt IS NULL AND cardId IN (
           SELECT id FROM Card WHERE columnId=?2 AND deletedAt IS NULL AND archivedAt IS NULL
         ) RETURNING id,version",
    )
    .bind(at)
    .bind(&column.id)
    .fetch_all(&mut *db)
    .await?;
    sqlx::query(
        "DELETE FROM AttentionNotification WHERE (boardId=?1 OR boardId IS NULL) AND cardId IN (
           SELECT id FROM Card WHERE columnId=?2 AND deletedAt IS NULL AND archivedAt IS NULL
         )",
    )
    .bind(board)
    .bind(&column.id)
    .execute(&mut *db)
    .await?;
    let cards = sqlx::query_as(
        "UPDATE Card SET deletedAt=?1,updatedAt=?1,version=version+1
         WHERE columnId=?2 AND deletedAt IS NULL AND archivedAt IS NULL RETURNING id,version",
    )
    .bind(at)
    .bind(&column.id)
    .fetch_all(&mut *db)
    .await?;
    let version = sqlx::query_scalar(
        "UPDATE [Column] SET deletedAt=?1,updatedAt=?1,version=version+1
         WHERE id=?2 AND boardId=?3 AND deletedAt IS NULL RETURNING version",
    )
    .bind(at)
    .bind(&column.id)
    .bind(board)
    .fetch_one(&mut *db)
    .await?;
    let remaining = order::column_ids(db, board).await?;
    order::write_columns(db, board, &remaining).await?;
    let mut result = changed(
        &column.id,
        version,
        json!({"changes":[{"field":"column","from":column.title,"to":null}]}),
    );
    append_versions(&mut result, "card", cards);
    append_versions(&mut result, "checklist", lists);
    append_versions(&mut result, "checklistItem", items);
    result.touches = touches;
    Ok(result)
}
