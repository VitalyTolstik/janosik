//! Both the intent and command endpoints reach this guard under BEGIN IMMEDIATE.
//! Never trust a client-supplied user, token or session for attribution.
use super::{cards, command::Mutation, input, Actor, Command, WriteError};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

const MINUTE: i64 = 60_000;
const MAX_LEASE: i64 = 24 * 60 * MINUTE;

pub(super) fn duration(requested: Option<i64>) -> i64 {
    requested.unwrap_or(15 * MINUTE).clamp(MINUTE, MAX_LEASE)
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let mut action = input::base(cmd, at)?;
    let source = &cmd.action;
    action["cardId"] = json!(input::id(&source["cardId"])?);
    let holder = source
        .get("claimedBy")
        .ok_or(WriteError::InvalidField("action.claimedBy"))?;
    let expiry = &source["leaseUntil"];
    if holder.is_null() {
        if !expiry.is_null() {
            return Err(WriteError::InvalidField("action.leaseUntil"));
        }
        action["claimedBy"] = Value::Null;
        action["leaseUntil"] = Value::Null;
    } else {
        input::id(holder)?;
        // Raw actions carry an absolute timestamp. Retain a lapsed lease for
        // inverse commands, but never let a forward lease exceed the cap.
        let until = expiry
            .as_i64()
            .filter(|n| n.unsigned_abs() <= 8_640_000_000_000_000 && *n <= at + MAX_LEASE)
            .ok_or(WriteError::InvalidField("action.leaseUntil"))?;
        action["claimedBy"] = json!(cmd.actor.user_id);
        action["leaseUntil"] = json!(until);
    }
    cmd.action = action;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Claim {
    user: Option<String>,
    token: Option<String>,
    session: Option<String>,
    until: Option<i64>,
}

impl Claim {
    fn check(&self, actor: &Actor, release: bool, now: i64) -> Result<(), WriteError> {
        if self.user.is_none() || self.until.is_none_or(|t| t <= now) {
            return Ok(());
        }
        // The local human owner can explicitly release a lease. An admin
        // token still represents a particular client of that account.
        if release && actor.token_id.is_none() {
            return Ok(());
        }
        if self.user.as_ref() != Some(&actor.user_id)
            || self.token != actor.token_id
            || self.session != actor.session_id
        {
            return Err(WriteError::InvalidField("action.claimedBy"));
        }
        Ok(())
    }
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let card = input::id(&cmd.action["cardId"])?;
    let Some(previous) = sqlx::query_as::<_, Claim>(
        "SELECT k.claimedBy AS user, k.claimedByTokenId AS token,
                k.claimedBySessionId AS session, k.leaseUntil AS until
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    )
    .bind(card)
    .bind(&cmd.board_id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };
    let until = cmd.action["leaseUntil"].as_i64();
    let user = until.map(|_| &cmd.actor.user_id);
    previous.check(&cmd.actor, until.is_none(), now)?;
    if previous.user.as_ref() == user && previous.until == until {
        return Ok(Mutation::noop());
    }
    let version = sqlx::query_scalar(
        "UPDATE Card SET claimedBy=?1, claimedByTokenId=?2, claimedBySessionId=?3,
             leaseUntil=?4, updatedAt=?5, lastActorId=?6, version=version+1
         WHERE id=?7 RETURNING version",
    )
    .bind(user)
    .bind(until.and(cmd.actor.token_id.as_deref()))
    .bind(until.and(cmd.actor.session_id.as_deref()))
    .bind(until)
    .bind(cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?)
    .bind(&cmd.actor.user_id)
    .bind(card)
    .fetch_one(&mut *db)
    .await?;
    let mut changes = Vec::new();
    if previous.user.as_ref() != user {
        changes.push(json!({"field":"claimedBy","from":previous.user,"to":user}));
    }
    if previous.until != until {
        let mut dates = cards::edit::dates(db, previous.until, until).await?;
        let mut entry = dates["changes"][0].take();
        entry["field"] = json!("leaseUntil");
        changes.push(entry);
    }
    Ok(Mutation {
        versions: vec![(format!("card:{card}"), version)],
        detail: Some(json!({"changes":changes})),
        ..Mutation::default()
    })
}
