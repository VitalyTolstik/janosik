use super::*;
use crate::policy::CommandAccess;
use sha2::{Digest, Sha256};

const KEY_TTL_MS: i64 = 24 * 60 * 60 * 1_000;

#[derive(sqlx::FromRow)]
struct Original {
    card: String,
    author: String,
    token: Option<String>,
    original: Option<String>,
    unchanged: bool,
    deleted: bool,
}

fn identifier(id: &str) -> bool {
    id != "__proto__"
        && (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

async fn header_target(
    db: &mut SqliteConnection,
    actor: &str,
    key: &str,
    hash: &str,
    now: i64,
) -> Result<Option<String>, WriteError> {
    let existing = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT requestHash,resourceId FROM IdempotencyRecord
         WHERE scope='add_comment' AND actorKey=? AND key=? AND expiresAt>?",
    )
    .bind(actor)
    .bind(key)
    .bind(now)
    .fetch_optional(db)
    .await?;
    match existing {
        None => Ok(None),
        Some((saved, Some(id))) if saved == hash => Ok(Some(id)),
        _ => Err(WriteError::IdentityConflict),
    }
}

async fn remember(
    db: &mut SqliteConnection,
    actor: &str,
    key: &str,
    hash: &str,
    id: &str,
    now: i64,
) -> Result<(), WriteError> {
    // Rehydrate the current live row on a retry. The key must not retain an
    // extra copy of private comment text after a deletion or an edit.
    sqlx::query("DELETE FROM IdempotencyRecord WHERE id IN
        (SELECT id FROM IdempotencyRecord WHERE scope='add_comment' AND expiresAt<=? ORDER BY expiresAt LIMIT 64)")
        .bind(now).execute(&mut *db).await?;
    let result=sqlx::query(
        "INSERT INTO IdempotencyRecord(id,scope,actorKey,key,requestHash,status,responseStatus,resourceId,createdAt,expiresAt)
         VALUES(?1,'add_comment',?2,?3,?4,'completed',201,?5,?6,?7)
         ON CONFLICT(scope,actorKey,key) DO UPDATE SET requestHash=excluded.requestHash,
            status='completed',responseStatus=201,responseBody=NULL,resourceId=excluded.resourceId,
            createdAt=excluded.createdAt,expiresAt=excluded.expiresAt WHERE expiresAt<=?6"
    ).bind(cuid2::create_id()).bind(actor).bind(key).bind(hash).bind(id)
        .bind(now).bind(now+KEY_TTL_MS).execute(db).await?;
    if result.rows_affected() != 1 {
        return Err(WriteError::IdentityConflict);
    }
    Ok(())
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    ctx: &Context,
    data: Create,
    key: Option<String>,
    grant: CommandAccess,
) -> Reply {
    let kind = data.kind.as_deref().unwrap_or("note");
    if !valid_kind(kind) {
        return Err(WriteError::InvalidField("kind"));
    }
    if data.command_id.as_deref().is_some_and(|id| !identifier(id)) {
        return Err(WriteError::InvalidField("commandId"));
    }
    let text = content(&data.text, &ctx.actor.user_id)?;
    let hash = hex::encode(Sha256::digest(json!([ctx.card, text, kind]).to_string()));
    let actor = json!([ctx.actor.user_id, ctx.actor.token_id]).to_string();
    // The REST key covers intent even if a retry regenerated its commandId.
    let target = match &key {
        Some(k) => header_target(db, &actor, k, &hash, ctx.now).await?,
        None => None,
    };
    let known = target.is_some();
    let id = target.or(data.command_id).unwrap_or_else(cuid2::create_id);
    let existing = sqlx::query_as::<_, Original>(
        "SELECT m.cardId card,m.authorId author,m.apiTokenId token,
                (SELECT a.details->>'createHash' FROM Activity a
                 WHERE a.commentId=m.id AND a.type='comment_added' AND a.cardId=m.cardId
                   AND a.boardId=?1 LIMIT 1) original,
                m.text=?2 AND m.kind=?3 unchanged,m.deletedAt IS NOT NULL deleted
         FROM Comment m WHERE m.id=?4",
    )
    .bind(&ctx.board)
    .bind(text)
    .bind(kind)
    .bind(&id)
    .fetch_optional(&mut *db)
    .await?;
    let replayed = existing.is_some();
    if let Some(old) = existing {
        if old.card != ctx.card
            || old.author != ctx.actor.user_id
            || old.token != ctx.actor.token_id
            || old.deleted
            || !old.original.map_or(old.unchanged, |saved| saved == hash)
        {
            return Err(WriteError::IdentityConflict);
        }
    } else {
        if known {
            return Err(WriteError::IdentityConflict);
        }
        grant.require_fresh()?;
        sqlx::query(
            "INSERT INTO Comment(id,cardId,authorId,text,kind,actorType,apiTokenId,agentSessionId,agentName,
                                 historyCutoverAt,createdAt,updatedAt)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10,?10)"
        ).bind(&id).bind(&ctx.card).bind(&ctx.actor.user_id).bind(text).bind(kind).bind(ctx.actor.kind())
            .bind(&ctx.actor.token_id).bind(&ctx.actor.session_id).bind(&ctx.name)
            .bind(ctx.now).execute(&mut *db).await?;
        sqlx::query("UPDATE Card SET updatedAt=max(updatedAt,?),lastActorId=? WHERE id=?")
            .bind(ctx.now)
            .bind(&ctx.actor.user_id)
            .bind(&ctx.card)
            .execute(&mut *db)
            .await?;
        super::super::attachments::reconcile(db, &ctx.board, "", text).await?;
        ctx.publish(
            db,
            &id,
            "comment_added",
            json!({"commentId":id,"text":text,"createHash":hash}),
            None,
        )
        .await?;
    }
    if let Some(key) = key.filter(|_| !known) {
        remember(db, &actor, &key, &hash, &id, ctx.now).await?;
    }
    Ok(Receipt {
        response: dto(db, &id).await?,
        replayed,
    })
}
