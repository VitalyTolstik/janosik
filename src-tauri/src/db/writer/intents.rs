//! Card intents pin one entity before enqueue and resolve placement under the
//! writer lock. The ordinary command path owns policy, workflow, WIP and undo.
mod identity;
mod request;
#[cfg(test)]
mod tests;

use super::{command, Actor, Command, Receipt, Reply, WriteError};
use crate::{
    api::reads::card_on_connection,
    policy::{Operation, PolicyGate},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{SqliteConnection, SqlitePool};

#[derive(Serialize, Deserialize, Clone, Copy)]
pub(crate) enum Kind {
    Patch,
    Move,
    Claim,
}

impl Kind {
    fn action(self) -> &'static str {
        match self {
            Self::Patch => "UPDATE_CARD",
            Self::Move => "MOVE_CARD",
            Self::Claim => "CLAIM_CARD",
        }
    }
}

/// Only the body is supplied by the caller. The route and the authenticated
/// principal supply every other field before this enters the private queue.
#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Intent {
    pub(crate) actor: Actor,
    pub(crate) board_id: String,
    pub(crate) card_id: String,
    pub(crate) operation: Kind,
    #[serde(default)]
    pub(crate) approval_id: Option<String>,
    pub(crate) body: Value,
}

impl Intent {
    /// An empty or partial precondition map must not drop the read-card guard.
    /// The writer checks it after earlier queued edits have committed.
    pub(crate) async fn pin(&mut self, pool: &SqlitePool) -> Result<(), WriteError> {
        self.validate()?;
        let key = format!("card:{}", self.card_id);
        if self.body["ifMatchVersions"].get(&key).is_some() {
            return Ok(());
        }
        let mut tx = pool.begin().await?;
        let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
            .fetch_one(&mut *tx)
            .await?;
        let _access = PolicyGate::authorize(
            &mut tx,
            &self.actor,
            Some(&self.board_id),
            Operation::Edit,
            now,
        )
        .await?;
        let version = sqlx::query_scalar::<_, i64>(
            "SELECT k.version FROM Card k JOIN [Column] c ON c.id=k.columnId
             WHERE c.boardId=? AND k.id=? AND k.deletedAt IS NULL
               AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
        )
        .bind(&self.board_id)
        .bind(&self.card_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(version) = version {
            self.body["ifMatchVersions"][&key] = json!(version);
        } else {
            // A retry can outlive its card. Only the writer may return a receipt.
            let recorded: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM CommandKey WHERE id=?)")
                    .bind(self.body["commandId"].as_str())
                    .fetch_one(&mut *tx)
                    .await?;
            if !recorded {
                return Err(WriteError::NotFound);
            }
        }
        tx.commit().await?;
        Ok(())
    }
}

pub(super) async fn apply(db: &mut SqliteConnection, intent: Intent, now: i64) -> Reply {
    let mut cmd = intent.command(now)?;
    let access =
        PolicyGate::authorize(db, &cmd.actor, Some(&cmd.board_id), Operation::Edit, now).await?;
    let fingerprint = identity::fingerprint(&intent)?;
    if let Some(receipt) = identity::replay(db, &mut cmd, &fingerprint).await? {
        // Check the saved destination and the approval that authorized this
        // exact receipt. A retry must not consume the approval a second time.
        super::approvals::check_intent_replay(
            db,
            &cmd,
            &receipt,
            intent.approval_id.as_deref(),
            now,
        )
        .await?;
        return response(db, &intent, &cmd.action, receipt).await;
    }

    access.require_fresh()?;
    intent.resolve(db, &mut cmd).await?;
    let key = cmd.command_id.clone();
    let action = cmd.action.clone();
    let receipt =
        super::approvals::single(db, cmd, None, intent.approval_id.as_deref(), now).await?;
    // A prior key would have been handled by the stricter intent replay above.
    if receipt.replayed {
        return Err(WriteError::IdentityConflict);
    }
    identity::record(db, &intent.board_id, &key, now, &fingerprint).await?;
    response(db, &intent, &action, receipt).await
}

/// Return the original command's receipt and resolved move, but the current
/// card snapshot. A deleted card has no body, including on an exact retry.
async fn response(
    db: &mut SqliteConnection,
    intent: &Intent,
    action: &Value,
    mut receipt: Receipt,
) -> Reply {
    let card = card_on_connection(db, &intent.board_id, &intent.card_id).await?;
    let result = &mut receipt.response;
    result["results"] = Value::Array(vec![result.clone()]);
    match intent.operation {
        Kind::Patch | Kind::Claim => {
            let column: Option<String> = sqlx::query_scalar(
                "SELECT c.id FROM Card k JOIN [Column] c ON c.id=k.columnId
                 WHERE c.boardId=? AND k.id=? AND k.deletedAt IS NULL
                   AND c.deletedAt IS NULL AND k.archivedAt IS NULL",
            )
            .bind(&intent.board_id)
            .bind(&intent.card_id)
            .fetch_optional(db)
            .await?;
            result["columnId"] = json!(column);
            if matches!(intent.operation, Kind::Claim) {
                // The original lease is part of the receipt, even when the
                // current card already belongs to a different session.
                result["claimedBy"] = action["claimedBy"].clone();
                result["leaseUntil"] = action["leaseUntil"].clone();
            }
        }
        Kind::Move => {
            let title: Option<String> = if card.is_some() {
                sqlx::query_scalar(
                    "SELECT title FROM [Column] WHERE boardId=? AND id=? AND deletedAt IS NULL",
                )
                .bind(&intent.board_id)
                .bind(action["toColumnId"].as_str())
                .fetch_optional(db)
                .await?
            } else {
                None
            };
            for key in ["fromColumnId", "toColumnId", "toIndex"] {
                result[key] = action[key].clone();
            }
            result["columnId"] = action["toColumnId"].clone();
            result["columnTitle"] = json!(title.unwrap_or_default());
        }
    }
    if let Some(card) = card {
        result["card"] = card;
    }
    Ok(receipt)
}
