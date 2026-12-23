//! Agent session lifecycle. All authorization, idempotency, ownership changes,
//! activity and SSE hints share the transaction held by the writer.
mod lifecycle;
mod rows;
mod start;

use super::{events, trim, Actor, Receipt, Reply, WriteError, MAX_SAFE_INT};
use crate::policy::{Operation, PolicyGate};
use rows::Session;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

pub(crate) use rows::read;

const MINUTE: i64 = 60_000;
const STALE: i64 = 5 * MINUTE;

#[derive(Serialize, Deserialize)]
pub(crate) struct Update {
    pub actor: Actor,
    pub board: String,
    pub change: Change,
    pub data: Value,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Change {
    Start(Option<String>),
    Heartbeat(String),
    End(String),
    Pause {
        session: Option<String>,
        paused: bool,
    },
}

impl Update {
    fn validate(&self) -> Result<(), WriteError> {
        let body = self
            .data
            .as_object()
            .ok_or(WriteError::InvalidField("body"))?;
        for (key, value) in body {
            let (field, max) = match (&self.change, key.as_str()) {
                (Change::Start(_), "name") => ("name", 100),
                (Change::Start(_), "clientName") => ("clientName", 100),
                (Change::Start(_), "model") => ("model", 100),
                (Change::Heartbeat(_) | Change::End(_), "summary") => ("summary", 2000),
                (Change::Heartbeat(_), "currentCardId") => ("currentCardId", 128),
                (Change::Pause { .. }, "reason") => ("reason", 500),
                (Change::Heartbeat(_), "status")
                    if matches!(value.as_str(), Some("active" | "idle" | "waiting_approval")) =>
                {
                    continue
                }
                (Change::End(_), "status")
                    if matches!(value.as_str(), Some("completed" | "failed" | "cancelled")) =>
                {
                    continue
                }
                _ => return Err(WriteError::InvalidField("body")),
            };
            if !value.is_null()
                && !value
                    .as_str()
                    .is_some_and(|s| !s.contains('\0') && s.chars().count() <= max)
            {
                return Err(WriteError::InvalidField(field));
            }
        }
        Ok(())
    }

    fn clean(&self, field: &str) -> Option<&str> {
        self.data[field]
            .as_str()
            .map(trim)
            .filter(|s| !s.is_empty())
    }

    async fn log(
        &self,
        db: &mut SqliteConnection,
        kind: &str,
        session: Option<&str>,
        details: Value,
        now: i64,
    ) -> Result<(), WriteError> {
        sqlx::query(
            "INSERT INTO Activity(id,boardId,type,actorId,actorType,apiTokenId,agentSessionId,agentName,details,createdAt)
             VALUES(?1,?2,?3,?4,?5,?6,?7,(SELECT name FROM ApiToken WHERE id=?6 AND userId=?4),?8,?9)",
        )
        .bind(cuid2::create_id())
        .bind(&self.board)
        .bind(kind)
        .bind(&self.actor.user_id)
        .bind(self.actor.kind())
        .bind(&self.actor.token_id)
        .bind(self.actor.token_id.as_ref().and(session))
        .bind(Json(details))
        .bind(now)
        .execute(db)
        .await?;
        Ok(())
    }
}

pub(super) async fn apply(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let op = match &update.change {
        Change::Start(_) => Operation::StartSession,
        Change::Heartbeat(_) => Operation::HeartbeatSession,
        Change::End(_) => Operation::EndSession,
        Change::Pause { .. } => {
            if update.actor.token_id.is_some() {
                return Err(WriteError::PatForbidden);
            }
            PolicyGate::check(db, &update.actor, None, Operation::OwnerOnly, now).await?;
            Operation::ReadBoard
        }
    };
    PolicyGate::check(db, &update.actor, Some(&update.board), op, now).await?;
    update.validate()?;
    // The target may be stale or already ended. A different attribution
    // header still needs to belong to this board and credential.
    if let Some(header) = update.actor.session_id.as_deref() {
        let target = match &update.change {
            Change::Heartbeat(id) | Change::End(id) => Some(id.as_str()),
            _ => None,
        };
        if target != Some(header) {
            let current = Session::load(db, &update.board, header)
                .await
                .map_err(|e| {
                    if matches!(e, WriteError::NotFound) {
                        WriteError::InvalidSession
                    } else {
                        e
                    }
                })?;
            current.check_owner(&update.actor)?;
            if current.closed() {
                return Err(WriteError::SessionClosed);
            }
            if current.paused_at.is_some() && op == Operation::StartSession {
                return Err(WriteError::Paused);
            }
        }
    }
    let response = match &update.change {
        Change::Start(key) => return start::apply(db, &update, key.as_deref(), now).await,
        Change::Heartbeat(id) => update.heartbeat(db, id, now).await?,
        Change::End(id) => update.end(db, id, now).await?,
        Change::Pause { session, paused } => {
            update.pause(db, session.as_deref(), *paused, now).await?
        }
    };
    Ok(Receipt {
        response,
        replayed: false,
    })
}

/// Automatic stamps never revive a stale or ended session. The publication
/// marker is shared with explicit heartbeats and triggers one hint per minute.
pub(super) async fn touch(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    now: i64,
) -> Result<(), WriteError> {
    let Some(id) = actor.session_id.as_deref() else {
        return Ok(());
    };
    sqlx::query(
        "UPDATE AgentSession SET
           lastHeartbeatAt=iif(lastHeartbeatAt<=?6,?5,lastHeartbeatAt),
           lastHeartbeatPublishedAt=iif(lastHeartbeatPublishedAt IS NULL OR lastHeartbeatPublishedAt<=?6,
                                        ?5,lastHeartbeatPublishedAt)
         WHERE id=?1 AND boardId=?2 AND apiTokenId=?3 AND userId=?4 AND endedAt IS NULL
           AND status IN ('active','idle','waiting_approval') AND lastHeartbeatAt>?7
           AND (lastHeartbeatAt<=?6 OR lastHeartbeatPublishedAt IS NULL OR lastHeartbeatPublishedAt<=?6)",
    )
    .bind(id).bind(board).bind(&actor.token_id).bind(&actor.user_id)
    .bind(now).bind(now - MINUTE).bind(now - STALE)
    .execute(db).await?;
    Ok(())
}
