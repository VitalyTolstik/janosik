use super::*;
use crate::{
    db::writer::{attachments, comments, restore::retention_expired, MAX_SAFE_INT},
    media,
};
use sqlx::types::Json;
use std::path::Path;

pub(super) async fn board(
    db: &mut SqliteConnection,
    board: &str,
    revision: i64,
    now: i64,
) -> Reply {
    let deleted: Option<i64> = sqlx::query_scalar("SELECT deletedAt FROM Board WHERE id=?")
        .bind(board)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(WriteError::RestoreTargetMissing)?;
    let Some(deleted) = deleted else {
        return ok(true);
    };
    if retention_expired(deleted, now) {
        return Err(WriteError::RetentionExpired);
    }
    let (current, restorable) = sqlx::query_as::<_, (i64, bool)>(
        "SELECT aggregateRevision,restorable FROM BoardTrash WHERE id=?",
    )
    .bind(board)
    .fetch_one(&mut *db)
    .await?;
    if !restorable {
        return Err(WriteError::RestoreTargetMissing);
    }
    if current != revision {
        return Err(WriteError::VersionConflict(
            command::current_version(db, board).await?,
        ));
    }
    let members = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT members FROM BoardDeletion WHERE boardId=? AND deletedAt=?",
    )
    .bind(board)
    .bind(deleted)
    .fetch_optional(&mut *db)
    .await?;
    // Older board deletes could leave authority on an independent tombstone.
    clear_deleted_claims(db, board).await?;
    for (table, scope, _) in MEMBERS {
        // Comments and attachments were hidden by their parents, not marked
        // deleted by the cascade. Reuse those rows without touching their
        // own tombstones, access records or the retained command preimages.
        let ids = match &members {
            Some(Json(rows)) => Some(rows[table].as_array().ok_or(WriteError::Corrupt)?),
            None => None,
        };
        let sql = format!(
            "UPDATE {table} SET deletedAt=NULL
                          WHERE deletedAt=?1 AND ({scope}) AND
                             (?3 IS NULL OR id IN (SELECT value FROM json_each(?3)))"
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(deleted)
            .bind(board)
            .bind(ids.map(Json))
            .execute(&mut *db)
            .await?;
    }
    set_deleted(db, board, None).await?;
    sqlx::query("DELETE FROM BoardDeletion WHERE boardId=?")
        .bind(board)
        .execute(db)
        .await?;
    ok(false)
}

pub(super) async fn item(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    kind: &str,
    id: &str,
    root: &Path,
    now: i64,
) -> Reply {
    let query = match kind {
        "cards" => "SELECT k.deletedAt,c.deletedAt IS NOT NULL AND NOT
            (k.archivedAt IS NOT NULL AND c.id='orphan:'||c.boardId)
            FROM Card k JOIN [Column] c ON c.id=k.columnId
            WHERE c.boardId=? AND k.id=?",
        "columns" => "SELECT deletedAt,0 FROM [Column] WHERE boardId=? AND id=? AND id NOT LIKE 'orphan:%'",
        "comments" => "SELECT m.deletedAt,0 FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
            WHERE c.boardId=? AND m.id=? AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL) AND k.deletedAt IS NULL",
        "attachments" => "SELECT a.deletedAt,0 FROM Attachment a JOIN Card k ON k.id=a.cardId
            JOIN [Column] c ON c.id=k.columnId AND c.boardId=a.boardId
            WHERE c.boardId=? AND a.id=? AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
              AND k.deletedAt IS NULL
              AND a.isInline=0 AND a.descriptionEmbed=0 AND a.descriptionDetached=0",
        _ => return Err(WriteError::InvalidField("itemType")),
    };
    let (deleted, parent_deleted) = sqlx::query_as::<_, (Option<i64>, bool)>(query)
        .bind(board)
        .bind(id)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(WriteError::RestoreTargetMissing)?;
    let Some(at) = deleted else {
        return ok(true);
    };
    if retention_expired(at, now) {
        return Err(WriteError::RetentionExpired);
    }
    if parent_deleted {
        return Err(WriteError::ColumnDeleted);
    }

    if matches!(kind, "cards" | "columns") {
        // The standard restore path checks the retained command preimage,
        // entity versions, placement, workflow and WIP inside this write.
        let action = if kind == "cards" {
            json!({"type":"RESTORE_CARD","boardId":board,"card":{"id":id},"at":now})
        } else {
            json!({"type":"RESTORE_COLUMN","boardId":board,"column":{"id":id},"at":now})
        };
        let cmd = Command {
            actor: actor.clone(),
            board_id: board.to_owned(),
            command_id: cuid2::create_id(),
            action,
            if_match: None,
            if_match_versions: Default::default(),
        };
        command::apply_at(db, cmd, now, None).await?;
        return ok(false);
    }

    let mut result = ok(false)?;
    let (card, event, details, comment) = if kind == "comments" {
        let (card, missing) = comment_body(db, board, id, root).await?;
        let mut details = json!({"commentId":id});
        if !missing.is_empty() {
            details["unavailableAttachmentIds"] = json!(missing);
            result.response["unavailableAttachmentIds"] = json!(missing);
        }
        (card, "comment_restored", details, Some(id))
    } else {
        let (card, name) = file(db, board, id, root).await?;
        (
            card,
            "attachment_restored",
            json!({"attachmentId":id,"fileName":name}),
            None,
        )
    };
    sqlx::query(
        "INSERT INTO Activity(id,boardId,cardId,commentId,type,actorId,actorType,details,createdAt)
         VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .bind(cuid2::create_id())
    .bind(board)
    .bind(card)
    .bind(comment)
    .bind(event)
    .bind(&actor.user_id)
    .bind(actor.kind())
    .bind(Json(details))
    .bind(now)
    .execute(&mut *db)
    .await?;
    let bumped = sqlx::query(
        "UPDATE Board SET aggregateRevision=aggregateRevision+1
         WHERE id=? AND deletedAt IS NULL AND aggregateRevision<?",
    )
    .bind(board)
    .bind(MAX_SAFE_INT)
    .execute(db)
    .await?;
    if bumped.rows_affected() != 1 {
        return Err(WriteError::Exhausted);
    }
    Ok(result)
}

#[derive(sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
struct Media {
    id: String,
    stored_name: String,
    mime_type: String,
    size_bytes: i64,
    thumbnail_name: Option<String>,
}

impl Media {
    fn original(&self, root: &Path) -> Result<std::fs::File, WriteError> {
        media::open_content(
            root,
            &self.stored_name,
            &self.mime_type,
            Some(self.size_bytes),
        )
        .map_err(|_| WriteError::AttachmentOriginalUnavailable)
    }
}

async fn comment_body(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
    root: &Path,
) -> Result<(String, Vec<String>), WriteError> {
    // A row hidden by another operation is not an explicit comment delete.
    let (card,text) = sqlx::query_as::<_,(String,String)>(
        "SELECT m.cardId,m.text FROM Comment m WHERE m.id=? AND EXISTS(
         SELECT 1 FROM Activity a WHERE a.boardId=? AND a.cardId=m.cardId AND a.commentId=m.id
           AND a.type='comment_deleted' AND a.createdAt=m.deletedAt AND a.details->>'commentId'=m.id)"
    ).bind(id).bind(board).fetch_optional(&mut *db).await?.ok_or(WriteError::RestoreTargetMissing)?;
    if !comments::verified(db, id).await? {
        return Err(WriteError::RestoreTargetMissing);
    }
    // Never resurrect an independently retired inline file by guessing
    // ownership from a URL or matching deletion times.
    // Missing links do not invalidate a verified comment. Keep its original
    // text and edit history. Report only ids found in this authorized body.
    let mut refs = attachments::reference_ids(&text);
    if !refs.is_empty() {
        let media = sqlx::query_as::<_, Media>(
            "SELECT a.id,a.storedName,a.mimeType,a.sizeBytes,a.thumbnailName FROM Attachment a
             JOIN Card k ON a.cardId=k.id JOIN [Column] c ON c.id=k.columnId AND c.boardId=a.boardId
             WHERE a.boardId=? AND a.id IN (SELECT value FROM json_each(?))
             AND a.deletedAt IS NULL AND k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
        )
        .bind(board)
        .bind(Json(&refs))
        .fetch_all(&mut *db)
        .await?;
        for entry in media {
            if entry.original(root).is_ok() {
                refs.remove(entry.id.as_str());
            }
        }
    }
    sqlx::query("UPDATE Comment SET deletedAt=NULL WHERE id=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    attachments::reconcile(db, board, "", &text).await?;
    Ok((card, refs.into_iter().map(str::to_owned).collect()))
}

async fn file(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
    root: &Path,
) -> Result<(String, String), WriteError> {
    let (card,name) = sqlx::query_as::<_,(String,String)>(
        "SELECT a.cardId,a.fileName FROM Attachment a WHERE a.id=? AND a.boardId=? AND EXISTS(
            SELECT 1 FROM Activity t WHERE t.boardId=a.boardId AND t.cardId=a.cardId
              AND t.type='attachment_deleted' AND t.createdAt=a.deletedAt AND t.details->>'attachmentId'=a.id)"
    ).bind(id).bind(board).fetch_optional(&mut *db).await?.ok_or(WriteError::RestoreTargetMissing)?;
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM Attachment WHERE cardId=? AND deletedAt IS NULL",
    )
    .bind(&card)
    .fetch_one(&mut *db)
    .await?;
    if count >= attachments::LIMIT {
        return Err(WriteError::AttachmentLimit);
    }
    let entry = sqlx::query_as::<_,Media>("SELECT id,storedName,mimeType,sizeBytes,thumbnailName FROM Attachment WHERE id=? AND boardId=?")
        .bind(id).bind(board).fetch_one(&mut *db).await?;
    let mut original = entry.original(root)?;
    let inspected = media::inspect::inspect(&mut original, &entry.mime_type)
        .map_err(|_| WriteError::AttachmentOriginalUnavailable)?;
    if inspected.mime != entry.mime_type {
        return Err(WriteError::AttachmentOriginalUnavailable);
    }
    let mut thumbnail = entry.thumbnail_name;
    if let Some(name) = &thumbnail {
        if media::thumbnail_missing(root, name).map_err(|_| WriteError::RestoreTargetMissing)? {
            thumbnail = None;
        } else {
            media::open_content(root, name, "image/png", None)
                .map_err(|_| WriteError::RestoreTargetMissing)?;
        }
    }
    sqlx::query("UPDATE Attachment SET deletedAt=NULL,thumbnailName=? WHERE id=? AND boardId=?")
        .bind(thumbnail)
        .bind(id)
        .bind(board)
        .execute(&mut *db)
        .await?;
    sqlx::query(
        "UPDATE Card SET attachmentCount=(SELECT count(*) FROM Attachment WHERE cardId=?1
         AND boardId=?2 AND deletedAt IS NULL AND isInline=0 AND descriptionDetached=0) WHERE id=?1"
    ).bind(&card).bind(board).execute(db).await?;
    Ok((card, name))
}
