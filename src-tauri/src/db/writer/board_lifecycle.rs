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
pub(crate) const RETENTION_MS: i64 = RETENTION_DAYS * DAY;

// Restore in parent-first order; the delete cascade runs in reverse so its
// predicates still see the live parents. Links can have retained tombstones
// at either end, so their membership is scoped by board rather than card.
const MEMBERS: [(&str, &str, &str); 7] = [
    ("[Column]", "boardId=?2 AND id<>'orphan:'||?2", ""),
    (
        "Card",
        "columnId IN (SELECT id FROM [Column] WHERE boardId=?2)",
        ",claimedBy=NULL,claimedByTokenId=NULL,claimedBySessionId=NULL,leaseUntil=NULL",
    ),
    (
        "Checklist",
        "cardId IN (SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId
                    WHERE c.boardId=?2 AND k.deletedAt IS NULL)",
        "",
    ),
    (
        "ChecklistItem",
        "checklistId IN (SELECT l.id FROM Checklist l JOIN Card k ON k.id=l.cardId
                         JOIN [Column] c ON c.id=k.columnId WHERE c.boardId=?2
                         AND k.deletedAt IS NULL AND l.deletedAt IS NULL)",
        "",
    ),
    ("CardLink", "boardId=?2", ""),
    ("Label", "boardId=?2", ""),
    ("Epic", "boardId=?2", ",version=version+1"),
];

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
    RestoreBoard {
        board: String,
        revision: i64,
    },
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
        Change::RestoreBoard { board, revision } => restore::board(db, &board, revision, now).await,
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
    // Retained card versions are the preimage checks for a later card
    // restore. Drop their authority before ordinary token revocation can
    // stamp them. Live cards still follow the normal revocation path.
    clear_deleted_claims(db, board).await?;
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
    ] {
        sqlx::query(statement)
            .bind(now)
            .bind(board)
            .execute(&mut *db)
            .await?;
    }
    let mut members = serde_json::Map::new();
    for (table, scope, changes) in MEMBERS.into_iter().rev() {
        // Identifiers and predicates come only from the fixed cascade above.
        let sql = format!(
            "UPDATE {table} SET deletedAt=?1{changes}
                           WHERE deletedAt IS NULL AND ({scope}) RETURNING id"
        );
        let ids: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(now)
            .bind(board)
            .fetch_all(&mut *db)
            .await?;
        members.insert(table.to_owned(), json!(ids));
    }
    sqlx::query("INSERT INTO BoardDeletion(boardId,deletedAt,members) VALUES(?,?,?)")
        .bind(board)
        .bind(now)
        .bind(sqlx::types::Json(members))
        .execute(&mut *db)
        .await?;
    set_deleted(db, board, Some(now)).await?;
    ok(false)
}

async fn clear_deleted_claims(db: &mut SqliteConnection, board: &str) -> Result<(), WriteError> {
    sqlx::query(
        "UPDATE Card SET claimedBy=NULL,claimedByTokenId=NULL,claimedBySessionId=NULL,leaseUntil=NULL
         WHERE deletedAt IS NOT NULL AND (claimedBy IS NOT NULL OR claimedByTokenId IS NOT NULL
             OR claimedBySessionId IS NOT NULL OR leaseUntil IS NOT NULL)
           AND columnId IN (SELECT id FROM [Column] WHERE boardId=?)",
    )
    .bind(board)
    .execute(db)
    .await?;
    Ok(())
}

async fn set_deleted(
    db: &mut SqliteConnection,
    board: &str,
    deleted: Option<i64>,
) -> Result<(), WriteError> {
    let updated = sqlx::query(
        "UPDATE Board SET deletedAt=?,aggregateRevision=aggregateRevision+1
         WHERE id=? AND aggregateRevision<?",
    )
    .bind(deleted)
    .bind(board)
    .bind(super::MAX_SAFE_INT)
    .execute(db)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(WriteError::Exhausted);
    }
    Ok(())
}
