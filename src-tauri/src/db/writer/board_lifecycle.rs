//! Board ownership, trash retention and restore are checked in the same
//! writer transaction as the affected content. No access grants are restored.
mod create;
mod restore;

use super::{command, input, tokens, Actor, Command, Receipt, Reply, WriteError};
use crate::policy::{Operation, PolicyGate};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::path::PathBuf;

pub(crate) const RETENTION_DAYS: i64 = 30;
const DAY: i64 = 86_400_000;

#[derive(Serialize, Deserialize)]
pub(crate) struct Update {
    pub actor: Actor,
    pub change: Change,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Change {
    Create {
        body: Value,
        key: Option<String>,
    },
    Delete(String),
    Restore {
        board: String,
        kind: String,
        item: String,
        // Profile-owned directory, supplied only by the HTTP handler.
        root: PathBuf,
    },
}

fn ok(replayed: bool) -> Reply {
    Ok(Receipt {
        response: json!({"status":"ok"}),
        replayed,
    })
}

pub(super) async fn apply(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let Update { actor, change } = update;
    PolicyGate::check(db, &actor, None, Operation::OwnerOnly, now).await?;
    match change {
        Change::Create { body, key } => create::board(db, actor, body, key, now).await,
        Change::Delete(board) => {
            PolicyGate::check(db, &actor, Some(&board), Operation::DeleteBoard, now).await?;
            delete_board(db, &actor, &board, now).await
        }
        Change::Restore {
            board,
            kind,
            item,
            root,
        } => {
            PolicyGate::check(db, &actor, Some(&board), Operation::Restore, now).await?;
            restore::item(db, &actor, &board, &kind, &item, &root, now).await
        }
    }
}

async fn delete_board(db: &mut SqliteConnection, actor: &Actor, board: &str, now: i64) -> Reply {
    // Revoke only keys pinned to this board. A profile-wide key keeps its
    // other grants, but not a live session, lease or approval here.
    let scoped = sqlx::query_scalar::<_, String>(
        "SELECT id FROM ApiToken WHERE userId=? AND boardId=? AND revokedAt IS NULL",
    )
    .bind(&actor.user_id)
    .bind(board)
    .fetch_all(&mut *db)
    .await?;
    for id in scoped {
        tokens::apply(
            db,
            tokens::Update {
                actor: actor.clone(),
                change: tokens::Change::Revoke(id),
            },
            now,
        )
        .await?;
    }
    // Never replace an earlier tombstone. No file, command or revision is
    // physically removed by a board delete.
    for statement in [
        "UPDATE AgentSession SET status='cancelled', endedAt=?1, endReason='cancelled',
            currentRunId=NULL,currentCardId=NULL WHERE boardId=?2 AND endedAt IS NULL",
        "UPDATE ApprovalRequest SET status='cancelled',decidedAt=?1
            WHERE boardId=?2 AND status IN ('pending','approved') AND consumedAt IS NULL",
        "UPDATE ChecklistItem SET deletedAt=?1 WHERE deletedAt IS NULL AND checklistId IN (
            SELECT l.id FROM Checklist l JOIN Card k ON k.id=l.cardId JOIN [Column] c ON c.id=k.columnId
            WHERE c.boardId=?2 AND k.deletedAt IS NULL AND l.deletedAt IS NULL)",
        "UPDATE Checklist SET deletedAt=?1 WHERE deletedAt IS NULL AND cardId IN (
            SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId
            WHERE c.boardId=?2 AND k.deletedAt IS NULL)",
        "UPDATE CardLink SET deletedAt=?1 WHERE boardId=?2 AND deletedAt IS NULL",
        "UPDATE Card SET deletedAt=?1,claimedBy=NULL,claimedByTokenId=NULL,
            claimedBySessionId=NULL,leaseUntil=NULL WHERE deletedAt IS NULL
            AND columnId IN (SELECT id FROM [Column] WHERE boardId=?2)",
        "UPDATE [Column] SET deletedAt=?1 WHERE boardId=?2 AND deletedAt IS NULL",
        "UPDATE Label SET deletedAt=?1 WHERE boardId=?2 AND deletedAt IS NULL",
        "UPDATE Epic SET deletedAt=?1,version=version+1 WHERE boardId=?2 AND deletedAt IS NULL",
        "UPDATE Board SET deletedAt=?1 WHERE id=?2 AND deletedAt IS NULL",
    ] {
        sqlx::query(statement).bind(now).bind(board).execute(&mut *db).await?;
    }
    ok(false)
}
