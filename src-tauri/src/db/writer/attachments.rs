//! Serialize the authorization check, receipt, visible card count and
//! activity row. File contents never enter the queue or SQLite.
mod references;
use super::{Actor, Receipt, Reply, WriteError, MAX_SAFE_INT};
use crate::{
    media::Published,
    policy::{Operation, PolicyGate},
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{types::Json, SqliteConnection};
use std::collections::BTreeSet;

pub(super) use references::{after_command, before_command, ids as reference_ids, reconcile};
pub(crate) const LIMIT: i64 = 20;
const TTL: i64 = 86_400_000;

#[derive(Serialize, Deserialize)]
pub(crate) struct Update {
    pub actor: Actor,
    pub scope: Option<String>,
    pub change: Change,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Change {
    Upload(Box<Upload>),
    Delete {
        id: String,
        unused: bool,
        approval: Option<String>,
    },
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
pub(crate) enum Placement {
    Regular,
    Inline,
    Description,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Upload {
    pub card: String,
    pub placement: Placement,
    pub name: String,
    pub stored: String,
    pub thumbnail: Option<String>,
    pub key: Option<String>,
    pub mime: String,
    pub family: String,
    pub bytes: i64,
    pub digest: String,
}

pub(super) async fn settle(db: &mut SqliteConnection, files: Published, reply: &Reply) {
    let keep = match reply {
        Ok(receipt) => !receipt.replayed,
        // A failing commit may have reached disk. Never remove a referenced
        // file, even if the connection itself has become unusable.
        Err(WriteError::Storage(_)) => sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM Attachment WHERE storedName=?)",
        )
        .bind(files.name())
        .fetch_one(db)
        .await
        .unwrap_or(true),
        Err(_) => false,
    };
    if keep {
        files.preserve();
    }
}

async fn board_for(
    db: &mut SqliteConnection,
    scope: Option<&str>,
    card: &str,
) -> Result<String, WriteError> {
    let board: String = sqlx::query_scalar(
        "SELECT c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=? AND k.deletedAt IS NULL AND c.deletedAt IS NULL",
    )
    .bind(card)
    .fetch_optional(db)
    .await?
    .ok_or(WriteError::NotFound)?;
    if scope.is_some_and(|s| s != board) {
        return Err(WriteError::NotFound);
    }
    Ok(board)
}

pub(crate) async fn preflight(
    db: &mut SqliteConnection,
    actor: &Actor,
    scope: Option<&str>,
    card: &str,
    keyed: bool,
) -> Result<(), WriteError> {
    let board = board_for(db, scope, card).await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    let grant = PolicyGate::authorize(db, actor, Some(&board), Operation::Edit, now).await?;
    if keyed {
        Ok(())
    } else {
        grant.require_fresh()
    }
}

struct Context<'a> {
    actor: &'a Actor,
    board: &'a str,
    card: &'a str,
    now: i64,
}

impl Context<'_> {
    async fn publish(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        name: &str,
        event: Option<&str>,
    ) -> Result<(), WriteError> {
        if let Some(event) = event {
            sqlx::query(
                "INSERT INTO Activity(id,boardId,cardId,type,actorId,actorType,apiTokenId,agentSessionId,agentName,details,createdAt)
                 VALUES(?,?,?,?,?,?,?,?,(SELECT name FROM ApiToken WHERE id=?),?,?)"
            ).bind(cuid2::create_id()).bind(self.board).bind(self.card).bind(event).bind(&self.actor.user_id)
                .bind(self.actor.kind()).bind(&self.actor.token_id).bind(&self.actor.session_id)
                .bind(&self.actor.token_id).bind(Json(json!({"attachmentId":id,"fileName":name}))).bind(self.now)
                .execute(&mut *db).await?;
            recount(db, self.board, self.card).await?;
        }
        let bump = sqlx::query(
            "UPDATE Board SET aggregateRevision=aggregateRevision+1
                      WHERE id=? AND deletedAt IS NULL AND aggregateRevision<?",
        )
        .bind(self.board)
        .bind(MAX_SAFE_INT)
        .execute(&mut *db)
        .await?;
        if bump.rows_affected() != 1 {
            return Err(WriteError::Exhausted);
        }
        if let Some(session) = &self.actor.session_id {
            sqlx::query("UPDATE AgentSession SET lastHeartbeatAt=max(lastHeartbeatAt,?) WHERE id=? AND boardId=?")
                .bind(self.now).bind(session).bind(self.board).execute(&mut *db).await?;
        }
        Ok(())
    }
}

async fn recount(db: &mut SqliteConnection, board: &str, card: &str) -> Result<(), WriteError> {
    sqlx::query("UPDATE Card SET attachmentCount=(SELECT count(*) FROM Attachment
        WHERE cardId=?1 AND boardId=?2 AND deletedAt IS NULL AND isInline=0 AND descriptionDetached=0) WHERE id=?1")
        .bind(card).bind(board).execute(db).await?;
    Ok(())
}

pub(super) async fn apply(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let Update {
        actor,
        scope,
        change,
    } = update;
    match change {
        Change::Upload(data) => {
            let board = board_for(db, scope.as_deref(), &data.card).await?;
            create(db, &actor, &board, &data, now).await
        }
        Change::Delete {
            id,
            unused,
            approval,
        } => {
            remove(
                db,
                &actor,
                scope.as_deref(),
                &id,
                unused,
                approval.as_deref(),
                now,
            )
            .await
        }
    }
}

async fn dto(db: &mut SqliteConnection, ctx: &Context<'_>, id: &str, replayed: bool) -> Reply {
    let Json(response)=sqlx::query_scalar(concat!(
        include_str!("../../../queries/attachment_dto.sql"),
        " WHERE a.id=? AND a.boardId=? AND a.cardId=? AND a.uploadedById=? AND a.uploadedByTokenId IS ?
          AND a.deletedAt IS NULL"
    )).bind(id).bind(ctx.board).bind(ctx.card).bind(&ctx.actor.user_id).bind(&ctx.actor.token_id)
        .fetch_optional(db).await?.ok_or(WriteError::IdentityConflict)?;
    Ok(Receipt { response, replayed })
}

async fn create(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    data: &Upload,
    now: i64,
) -> Reply {
    let ctx = Context {
        actor,
        board,
        card: &data.card,
        now,
    };
    let grant = PolicyGate::authorize(db, actor, Some(board), Operation::Edit, now).await?;
    let account = json!([actor.user_id, actor.token_id]).to_string();
    let hash = hex::encode(Sha256::digest(
        json!([
            board,
            data.card,
            data.name,
            data.mime,
            data.bytes,
            data.digest,
            data.placement
        ])
        .to_string(),
    ));
    if let Some(key) = &data.key {
        if let Some((saved, id)) = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT requestHash,resourceId FROM IdempotencyRecord WHERE scope='upload_attachment'
              AND actorKey=? AND key=? AND expiresAt>?",
        )
        .bind(&account)
        .bind(key)
        .bind(now)
        .fetch_optional(&mut *db)
        .await?
        {
            if hash != saved {
                return Err(WriteError::IdentityConflict);
            }
            return dto(db, &ctx, &id.ok_or(WriteError::IdentityConflict)?, true).await;
        }
    }
    grant.require_fresh()?;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM Attachment WHERE cardId=? AND boardId=? AND deletedAt IS NULL",
    )
    .bind(&data.card)
    .bind(board)
    .fetch_one(&mut *db)
    .await?;
    if count >= LIMIT {
        return Err(WriteError::AttachmentLimit);
    }
    let id = cuid2::create_id();
    sqlx::query("INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,mimeFamily,
        sizeBytes,uploadedById,uploadedByTokenId,uploadedBySessionId,isInline,descriptionEmbed,descriptionDetached,thumbnailName,createdAt)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)")
        .bind(&id).bind(&data.card).bind(board).bind(&data.name).bind(&data.stored).bind(&data.mime).bind(&data.family)
        .bind(data.bytes).bind(&actor.user_id).bind(&actor.token_id).bind(&actor.session_id)
        .bind(data.placement==Placement::Inline).bind(data.placement==Placement::Description).bind(data.placement!=Placement::Regular).bind(&data.thumbnail)
        .bind(now).execute(&mut *db).await?;
    let event = (data.placement == Placement::Regular).then_some("attachment_added");
    ctx.publish(db, &id, &data.name, event).await?;
    if let Some(key) = &data.key {
        sqlx::query(
            "DELETE FROM IdempotencyRecord WHERE id IN (SELECT id FROM IdempotencyRecord
            WHERE scope='upload_attachment' AND expiresAt<=? ORDER BY expiresAt LIMIT 64)",
        )
        .bind(now)
        .execute(&mut *db)
        .await?;
        sqlx::query("INSERT INTO IdempotencyRecord(id,scope,actorKey,key,requestHash,status,responseStatus,resourceId,createdAt,expiresAt)
            VALUES(?1,'upload_attachment',?2,?3,?4,'completed',201,?5,?6,?7)
            ON CONFLICT(scope,actorKey,key) DO UPDATE SET requestHash=excluded.requestHash,status='completed',
            responseStatus=201,responseBody=NULL,resourceId=excluded.resourceId,createdAt=excluded.createdAt,expiresAt=excluded.expiresAt
            WHERE expiresAt<=?6")
            .bind(cuid2::create_id()).bind(account).bind(key).bind(hash).bind(&id).bind(now).bind(now+TTL)
            .execute(&mut *db).await?;
    }
    dto(db, &ctx, &id, false).await
}

#[derive(sqlx::FromRow)]
struct Stored {
    board: String,
    card: String,
    name: String,
    owner: String,
    token: Option<String>,
    deleted: bool,
}

pub(super) async fn purge_expired(db: &mut SqliteConnection, now: i64) -> Reply {
    // Drop only independently tombstoned attachments past their restore
    // deadline. Keep any retained undo/revert preimage or active receipt
    // usable. Canonical file links may occur anywhere in the local profile,
    // including in recoverable parent rows and another board's preimages.
    let cutoff = now.saturating_sub(super::board_lifecycle::RETENTION_MS);
    let has_expired: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM Attachment WHERE deletedAt<?)")
            .bind(cutoff)
            .fetch_one(&mut *db)
            .await?;
    let mut retained = BTreeSet::new();
    if has_expired {
        // Decode JSON scalar strings before applying the same conservative
        // Markdown normalization as live text. All reads share the purge
        // transaction, so a concurrent edit cannot republish a reference
        // between the scan and deletion.
        let mut bodies = sqlx::query_scalar::<_, String>(
            "SELECT description FROM Card WHERE description IS NOT NULL
               AND (deletedAt IS NULL OR deletedAt>=?1)
             UNION ALL SELECT m.text FROM Comment m JOIN Card k ON k.id=m.cardId
               WHERE (m.deletedAt IS NULL OR m.deletedAt>=?1)
                 AND (k.deletedAt IS NULL OR k.deletedAt>=?1)
             UNION ALL SELECT leaf.atom FROM CommandPreimage p, json_tree(p.data) leaf
               WHERE leaf.type='text'",
        )
        .bind(cutoff)
        .fetch(&mut *db);
        while let Some(body) = bodies.try_next().await? {
            references::retain_ids(&body, &mut retained);
        }
    }
    let removed = sqlx::query_as::<_, (String, Option<String>)>(
        "DELETE FROM Attachment WHERE id IN (
           SELECT a.id FROM Attachment a WHERE a.deletedAt<?1
             AND NOT EXISTS (SELECT 1 FROM IdempotencyRecord r WHERE r.scope='upload_attachment'
                 AND r.resourceId=a.id AND r.expiresAt>?2)
             AND a.id NOT IN (SELECT value FROM json_each(?3))
           ORDER BY a.deletedAt,a.id LIMIT 64
         ) RETURNING storedName,thumbnailName",
    )
    .bind(cutoff)
    .bind(now)
    .bind(Json(retained))
    .fetch_all(db)
    .await?;
    Ok(Receipt {
        response: json!(removed),
        replayed: removed.is_empty(),
    })
}

async fn remove(
    db: &mut SqliteConnection,
    actor: &Actor,
    scope: Option<&str>,
    id: &str,
    unused: bool,
    approval: Option<&str>,
    now: i64,
) -> Reply {
    let row = sqlx::query_as::<_, Stored>(
        "SELECT a.boardId board,a.cardId card,a.fileName name,a.uploadedById owner,
                a.uploadedByTokenId token,a.deletedAt IS NOT NULL deleted FROM Attachment a
         JOIN Card k ON a.cardId=k.id JOIN [Column] c ON k.columnId=c.id AND c.boardId=a.boardId
         WHERE a.id=? AND k.deletedAt IS NULL AND c.deletedAt IS NULL",
    )
    .bind(id)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::NotFound)?;
    if scope.is_some_and(|s| s != row.board) {
        return Err(WriteError::NotFound);
    }
    let own =
        actor.user_id == row.owner && (actor.token_id.is_none() || actor.token_id == row.token);
    let (grant, permit) = if own {
        (
            PolicyGate::authorize(db, actor, Some(&row.board), Operation::Edit, now).await?,
            None,
        )
    } else {
        super::approvals::attachment_access(
            db,
            actor,
            super::approvals::AttachmentTarget {
                board: &row.board,
                card: &row.card,
                id,
                unused,
                deleted: row.deleted,
            },
            approval,
            now,
        )
        .await?
    };
    if !row.deleted {
        grant.require_fresh()?;
        let ctx = Context {
            actor,
            board: &row.board,
            card: &row.card,
            now,
        };
        if unused {
            // A draft could have been sent after the UI listed it. Never
            // turn that stale request into a destructive reference rewrite.
            if !sqlx::query_scalar::<_,bool>("SELECT descriptionDetached AND (isInline OR descriptionEmbed) FROM Attachment WHERE id=?")
               .bind(id).fetch_one(&mut *db).await? || references::in_use(db,ctx.board,id).await?{
               return Err(WriteError::AttachmentInUse)
            }
        } else {
            references::scrub(db, &ctx, id).await?;
        }
        sqlx::query("UPDATE Attachment SET deletedAt=? WHERE id=?")
            .bind(now)
            .bind(id)
            .execute(&mut *db)
            .await?;
        ctx.publish(db, id, &row.name, Some("attachment_deleted"))
            .await?;
        if let Some(permit) = permit {
            permit.consume(db, now).await?;
        }
    }
    Ok(Receipt {
        response: json!({"status":"ok"}),
        replayed: row.deleted,
    })
}
