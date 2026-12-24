use super::{settings, Actor, SqliteConnection, Token, Value, WriteError};
use crate::db::writer::{events, MAX_SAFE_INT};
use serde_json::json;

pub(super) async fn revoke(
    db: &mut SqliteConnection,
    user: &str,
    id: &str,
    now: i64,
) -> Result<(), WriteError> {
    // The caller established ownership in the same writer transaction.
    sqlx::query("UPDATE ApiToken SET revokedAt=? WHERE id=? AND userId=? AND revokedAt IS NULL")
        .bind(now)
        .bind(id)
        .bind(user)
        .execute(&mut *db)
        .await?;
    sqlx::query(
        "UPDATE AgentSession SET status='cancelled',endedAt=?,endReason='cancelled',
            currentCardId=NULL,currentRunId=NULL
         WHERE apiTokenId=? AND userId=? AND endedAt IS NULL",
    )
    .bind(now)
    .bind(id)
    .bind(user)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE ApprovalRequest SET status='cancelled',decidedAt=?
         WHERE requestedByTokenId=? AND requestedBy=? AND status IN ('pending','approved')
           AND consumedAt IS NULL",
    )
    .bind(now)
    .bind(id)
    .bind(user)
    .execute(&mut *db)
    .await?;

    // Snapshot invalidation is per board, even with multiple claims. Exhausted
    // counters must not prevent the owner from killing a credential.
    events::releasing_claims(db, id).await?;
    sqlx::query(
        "UPDATE Board SET aggregateRevision=aggregateRevision+1
         WHERE aggregateRevision<? AND id IN (
             SELECT c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId
             WHERE k.claimedByTokenId=?
         )",
    )
    .bind(MAX_SAFE_INT)
    .bind(id)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE Card SET claimedBy=NULL,claimedByTokenId=NULL,claimedBySessionId=NULL,
            leaseUntil=NULL,
            version=CASE WHEN deletedAt IS NULL THEN min(version+1,2147483647) ELSE version END,
            updatedAt=CASE WHEN deletedAt IS NULL THEN ? ELSE updatedAt END
         WHERE claimedByTokenId=?",
    )
    .bind(now)
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn bind_port(
    db: &mut SqliteConnection,
    user: &str,
    port: u16,
    now: i64,
) -> Result<Value, WriteError> {
    if !crate::window::API_PORTS.contains(&port) {
        return Err(WriteError::Invalid);
    }
    let previous: Option<i64> = sqlx::query_scalar("SELECT mcpPort FROM DesktopProfile WHERE id=1")
        .fetch_one(&mut *db)
        .await?;
    let changed = previous.is_some_and(|old| old != i64::from(port));
    if changed {
        let keys: Vec<String> =
            sqlx::query_scalar("SELECT id FROM ApiToken WHERE userId=? AND revokedAt IS NULL")
                .bind(user)
                .fetch_all(&mut *db)
                .await?;
        for id in keys {
            revoke(db, user, &id, now).await?;
        }
    }
    sqlx::query("UPDATE DesktopProfile SET mcpPort=? WHERE id=1")
        .bind(port)
        .execute(db)
        .await?;
    Ok(json!({"changed":changed}))
}

pub(super) async fn pause(
    db: &mut SqliteConnection,
    user: &str,
    id: &str,
    at: Option<i64>,
    reason: Option<String>,
) -> Result<Value, WriteError> {
    sqlx::query(
        "UPDATE ApiToken SET individualPausedAt=?1, individualPausedBy=?2, individualPausedReason=?3
         WHERE id=?4 AND userId=?5 AND revokedAt IS NULL AND (individualPausedAt IS NULL)<>(?1 IS NULL)",
    )
    .bind(at)
    .bind(at.map(|_| user))
    .bind(settings::reason(reason)?)
    .bind(id)
    .bind(user)
    .execute(&mut *db)
    .await?;
    Ok(Token::get(db, user, id).await?.dto())
}

pub(super) async fn pause_all(
    db: &mut SqliteConnection,
    user: &str,
    at: Option<i64>,
) -> Result<Value, WriteError> {
    // This is a stamp on currently issued keys, not an account-level switch.
    let affected = sqlx::query(
        "UPDATE ApiToken SET stopAllPausedAt=?1, stopAllPausedBy=?2
         WHERE userId=?3 AND revokedAt IS NULL AND (stopAllPausedAt IS NULL)<>(?1 IS NULL)",
    )
    .bind(at)
    .bind(at.map(|_| user))
    .bind(user)
    .execute(&mut *db)
    .await?
    .rows_affected();
    let latest: Option<(i64, Option<String>)> = sqlx::query_as(
        "SELECT stopAllPausedAt,stopAllPausedBy FROM ApiToken
         WHERE userId=? AND revokedAt IS NULL AND stopAllPausedAt IS NOT NULL
         ORDER BY stopAllPausedAt DESC LIMIT 1",
    )
    .bind(user)
    .fetch_optional(db)
    .await?;
    Ok(json!({
        "affected":affected,"paused":latest.is_some(),
        "pausedAt":latest.as_ref().map(|(time,_)|time),
        "pausedBy":latest.and_then(|(_,by)|by)
    }))
}

pub(super) async fn used(
    db: &mut SqliteConnection,
    actor: &Actor,
    id: &str,
    now: i64,
) -> Result<(), WriteError> {
    if actor.token_id.as_deref() != Some(id) {
        return Err(WriteError::Forbidden);
    }
    // Access queues this after authentication. The owner or the credential
    // might have changed by the time the FIFO reaches the stamp.
    let last = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT t.lastUsedAt FROM ApiToken t
         JOIN DesktopProfile p ON p.id=1 AND p.ownerId=t.userId
         JOIN User u ON u.id=p.ownerId AND u.disabledAt IS NULL
         WHERE t.id=? AND t.userId=? AND t.tokenHash=? AND t.revokedAt IS NULL
           AND t.scopePreset IN ('observer','worker','reviewer','admin')
           AND (t.expiresAt IS NULL OR t.expiresAt>?)",
    )
    .bind(id)
    .bind(&actor.user_id)
    .bind(&actor.token_hash)
    .bind(now)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::Forbidden)?;
    if last.is_none_or(|stamp| stamp <= now.saturating_sub(60_000)) {
        sqlx::query("UPDATE ApiToken SET lastUsedAt=? WHERE id=?")
            .bind(now)
            .bind(id)
            .execute(db)
            .await?;
    }
    Ok(())
}
