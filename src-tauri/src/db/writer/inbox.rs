//! Personal attention. Reads and queued changes use the same visibility
//! rules. Comment notifications are written inside the comment transaction.
mod comments;
pub(super) mod rows;
#[cfg(test)]
mod tests;

use super::{Actor, Receipt, Reply, WriteError};
use crate::policy::{Operation, PolicyGate};
pub(super) use comments::sync_comment;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Category {
    #[default]
    All,
    Mentions,
    Approvals,
    System,
}

impl Category {
    fn tab(self) -> Option<&'static str> {
        match self {
            Self::All => None,
            Self::Mentions => Some("mention"),
            Self::Approvals => Some("approval"),
            Self::System => Some("system"),
        }
    }
}

pub(crate) struct Page {
    pub(crate) board: Option<String>,
    pub(crate) category: Category,
    pub(crate) unread_only: bool,
    pub(crate) cursor: Option<(i64, String)>,
    pub(crate) limit: usize,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Update {
    Due {
        actor: Actor,
    },
    Single {
        actor: Actor,
        id: String,
        read: bool,
    },
    All {
        actor: Actor,
        board: Option<String>,
        category: Category,
    },
}

async fn authorize(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: Option<&str>,
    now: i64,
) -> Result<(), WriteError> {
    PolicyGate::check(db, actor, None, Operation::OwnerOnly, now).await?;
    if let Some(key) = board {
        let visible: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM Board WHERE id=? AND deletedAt IS NULL)",
        )
        .bind(key)
        .fetch_one(db)
        .await?;
        if !visible {
            return Err(WriteError::ScopeDenied);
        }
    }
    Ok(())
}

pub(crate) async fn list(
    db: &mut SqliteConnection,
    actor: &Actor,
    page: Page,
) -> Result<Value, WriteError> {
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    authorize(db, actor, page.board.as_deref(), now).await?;
    rows::list(db, &actor.user_id, page).await
}

pub(super) async fn apply(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let response = match update {
        Update::Due { actor } => {
            authorize(db, &actor, None, now).await?;
            crate::notifications::due(db, &actor.user_id, now).await?
        }
        Update::Single { actor, id, read } => {
            authorize(db, &actor, None, now).await?;
            rows::mark(db, &actor.user_id, &id, read.then_some(now)).await?
        }
        Update::All {
            actor,
            board,
            category,
        } => {
            authorize(db, &actor, board.as_deref(), now).await?;
            rows::mark_all(db, &actor.user_id, board.as_deref(), category, now).await?
        }
    };
    Ok(Receipt {
        response,
        replayed: false,
    })
}
