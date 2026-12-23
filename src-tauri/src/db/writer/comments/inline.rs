use super::{Context, Json, SqliteConnection, WriteError};
use crate::db::writer::attachments::reference_ids;

/// Run after the comment has been edited or tombstoned, in its transaction.
/// Only current bodies keep a pasted file live. Revisions retain their text.
pub(super) async fn retire(
    db: &mut SqliteConnection,
    ctx: &Context,
    before: &str,
    after: &str,
) -> Result<(), WriteError> {
    if !before.contains("/attachments/") {
        return Ok(());
    }
    let old = reference_ids(before);
    let new = reference_ids(after);
    let removed: Vec<_> = old.difference(&new).copied().collect();
    if removed.is_empty() {
        return Ok(());
    }

    // A PAT shares the owner's user ID. Only the exact uploader token grants
    // it permission to retire a file, even when the file has no other links.
    // Inline files never contributed to the visible card count or activity.
    sqlx::query(
        "UPDATE Attachment AS a SET deletedAt=?1
         WHERE a.id IN (SELECT value FROM json_each(?2))
           AND a.boardId=?3 AND a.isInline=1 AND a.deletedAt IS NULL AND a.uploadedById=?4
           AND (?5 IS NULL OR a.uploadedByTokenId=?5)
           AND EXISTS (SELECT 1 FROM Card k JOIN [Column] c ON c.id=k.columnId
                       WHERE k.id=a.cardId AND c.boardId=?3)
           AND NOT EXISTS (
               SELECT 1 FROM Card k JOIN [Column] c ON c.id=k.columnId
               WHERE c.boardId=?3 AND k.deletedAt IS NULL
                 AND instr(k.description,'/attachments/' || a.id || '/content')>0)
           AND NOT EXISTS (
               SELECT 1 FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
               WHERE c.boardId=?3 AND k.deletedAt IS NULL AND m.deletedAt IS NULL
                 AND instr(m.text,'/attachments/' || a.id || '/content')>0)",
    )
    .bind(ctx.now)
    .bind(Json(removed))
    .bind(&ctx.board)
    .bind(&ctx.actor.user_id)
    .bind(&ctx.actor.token_id)
    .execute(db)
    .await?;
    Ok(())
}
