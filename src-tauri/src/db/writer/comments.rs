//! Comments, revision history, the public feed and the owner's inbox have
//! one commit boundary. Comments do not allocate a board-command sequence.
mod create;
mod edit;
mod inline;
pub(super) use edit::remove_reference;
mod mentions;

use super::{inbox, trim, Actor, Receipt, Reply, WriteError, MAX_SAFE_INT};
use crate::policy::{Operation, PolicyGate};
pub(super) use mentions::mask_markdown;
pub(crate) use mentions::mentions;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

#[derive(Serialize, Deserialize)]
pub(crate) struct Update {
    pub actor: Actor,
    pub scope: Option<String>,
    pub change: Change,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Change {
    Create {
        card: String,
        data: Create,
        key: Option<String>,
    },
    Edit {
        id: String,
        data: Edit,
    },
    Delete {
        id: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Create {
    text: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    command_id: Option<String>,
}

fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Edit {
    // Omission preserves a value. An explicit JSON null is invalid.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    text: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    expected_text: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    expected_kind: Option<String>,
}

pub(crate) fn valid_kind(kind: &str) -> bool {
    matches!(
        kind,
        "note" | "status" | "question" | "blocker" | "evidence" | "handoff"
    )
}

fn content<'a>(input: &'a str, owner: &str) -> Result<&'a str, WriteError> {
    let text = trim(input);
    if text.is_empty() || input.encode_utf16().count() > 10_000 || text.contains('\0') {
        return Err(WriteError::InvalidField("text"));
    }
    let unknown: Vec<_> = mentions(text)
        .into_iter()
        .filter(|id| id != owner)
        .collect();
    if !unknown.is_empty() {
        return Err(WriteError::UnknownMention(unknown));
    }
    Ok(text)
}

pub(crate) fn project(mut item: Value) -> Result<Value, WriteError> {
    let ids = mentions(item["text"].as_str().ok_or(WriteError::Corrupt)?);
    item["mentionedUserIds"] = json!(ids);
    if item["editedAt"].is_null() {
        item.as_object_mut()
            .ok_or(WriteError::Corrupt)?
            .remove("editedAt");
    }
    Ok(item)
}

async fn dto(db: &mut SqliteConnection, comment_id: &str) -> Result<Value, WriteError> {
    let Json(item) = sqlx::query_scalar::<_, Json<Value>>(concat!(
        include_str!("../../../queries/comment_dto.sql"),
        " WHERE m.id=? AND m.deletedAt IS NULL"
    ))
    .bind(comment_id)
    .fetch_optional(db)
    .await?
    .ok_or(WriteError::NotFound)?;
    project(item)
}

pub(crate) async fn verified(
    db: &mut SqliteConnection,
    comment_id: &str,
) -> Result<bool, WriteError> {
    sqlx::query_scalar(
        "SELECT m.editedAt IS m.historyVerifiedEditedAt AND (
             m.historyVerifiedRevisionNumber IS NULL OR
             (m.historyVerifiedRevisionNumber>0 AND m.historyVerifiedRevisionNumber=m.lastRevisionNumber
              AND m.editedAt IS NOT NULL AND EXISTS (
                 SELECT 1 FROM CommentRevision r WHERE r.commentId=m.id
                   AND r.revisionNumber=m.historyVerifiedRevisionNumber
                   AND r.createdAt>m.historyCutoverAt AND r.createdAt=m.editedAt AND r.afterText=m.text)))
          FROM Comment m WHERE m.id=?"
    ).bind(comment_id).fetch_optional(db).await?.ok_or(WriteError::NotFound)
}

struct Context {
    board: String,
    card: String,
    actor: Actor,
    name: Option<String>,
    now: i64,
}

impl Context {
    async fn publish(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        event: &str,
        details: Value,
        previous: Option<(&str, &str)>,
    ) -> Result<(), WriteError> {
        sqlx::query(
            "INSERT INTO Activity(id,boardId,cardId,commentId,type,actorId,actorType,apiTokenId,agentSessionId,agentName,details,createdAt)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
        ).bind(cuid2::create_id()).bind(&self.board).bind(&self.card).bind(id).bind(event)
            .bind(&self.actor.user_id).bind(self.actor.kind()).bind(&self.actor.token_id)
            .bind(&self.actor.session_id).bind(&self.name).bind(Json(details)).bind(self.now)
            .execute(&mut *db).await?;
        inbox::sync_comment(db, &self.board, id, self.now, &self.actor, previous).await?;
        let bumped = sqlx::query(
            "UPDATE Board SET aggregateRevision=aggregateRevision+1
             WHERE id=? AND deletedAt IS NULL AND aggregateRevision<?",
        )
        .bind(&self.board)
        .bind(MAX_SAFE_INT)
        .execute(&mut *db)
        .await?;
        if bumped.rows_affected() != 1 {
            return Err(WriteError::Exhausted);
        }
        if let Some(session) = &self.actor.session_id {
            sqlx::query("UPDATE AgentSession SET lastHeartbeatAt=max(lastHeartbeatAt,?) WHERE id=? AND boardId=?")
                .bind(self.now).bind(session).bind(&self.board).execute(&mut *db).await?;
        }
        Ok(())
    }
}

pub(super) async fn apply(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let Update {
        actor,
        scope,
        change,
    } = update;
    let (card,board):(String,String)=match &change {
        Change::Create{card,..}=>sqlx::query_as(
            "SELECT k.id,c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId
             WHERE k.id=? AND k.deletedAt IS NULL AND c.deletedAt IS NULL"
        ).bind(card).fetch_optional(&mut *db).await?,
        Change::Edit{id,..}|Change::Delete{id}=>sqlx::query_as(
            "SELECT k.id,c.boardId FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
             WHERE m.id=? AND m.deletedAt IS NULL AND k.deletedAt IS NULL AND c.deletedAt IS NULL"
        ).bind(id).fetch_optional(&mut *db).await?,
    }.ok_or(WriteError::NotFound)?;
    if scope.as_ref().is_some_and(|s| s != &board) {
        return Err(WriteError::NotFound);
    }
    let grant = PolicyGate::authorize(db, &actor, Some(&board), Operation::Edit, now).await?;
    let name = if let Some(token) = &actor.token_id {
        sqlx::query_scalar("SELECT name FROM ApiToken WHERE id=?")
            .bind(token)
            .fetch_optional(&mut *db)
            .await?
    } else {
        None
    };
    let context = Context {
        card,
        board,
        actor,
        name,
        now,
    };
    match change {
        Change::Create { data, key, .. } => create::apply(db, &context, data, key, grant).await,
        Change::Edit { id, data } => {
            grant.require_fresh()?;
            edit::apply(db, &context, &id, Some(data)).await
        }
        Change::Delete { id } => {
            grant.require_fresh()?;
            edit::apply(db, &context, &id, None).await
        }
    }
}
