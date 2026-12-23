//! UI-owned personal tokens. Plaintext is generated inside the writer and
//! leaves only in the create/replace response after a successful commit.
mod lifecycle;
mod settings;
#[cfg(test)]
mod tests;

use super::{Actor, Receipt, Reply, WriteError};
use crate::policy::{Operation, PolicyGate};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;

#[derive(Serialize, Deserialize)]
pub(crate) struct Update {
    pub actor: Actor,
    pub change: Change,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Change {
    Create(Value),
    Patch(String, Value),
    Replace(String),
    Revoke(String),
    Pause(String, Option<String>),
    Resume(String),
    PauseAll(Option<String>),
    ResumeAll,
    Used(String),
    BindPort(u16),
}

// The row used for owner reads and replacements never contains a credential.
#[derive(Default, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
#[sqlx(rename_all = "camelCase")]
struct Token {
    id: String,
    name: String,
    board_id: Option<String>,
    scope_preset: String,
    read_only: bool,
    trusted_ci: bool,
    rate_limit_per_minute: Option<i64>,
    created_at: i64,
    expires_at: Option<i64>,
    last_used_at: Option<i64>,
    revoked_at: Option<i64>,
    individual_paused_at: Option<i64>,
    individual_paused_by: Option<String>,
    individual_paused_reason: Option<String>,
    stop_all_paused_at: Option<i64>,
    stop_all_paused_by: Option<String>,
}

impl Token {
    fn dto(&self) -> Value {
        let mut dto = json!(self);
        dto["effectiveTokenScope"] = if self.read_only {
            json!("observer")
        } else {
            json!(self.scope_preset)
        };
        dto["paused"] =
            json!(self.individual_paused_at.is_some() || self.stop_all_paused_at.is_some());
        dto["journalRead"] = json!(false);
        dto
    }

    async fn rows(
        db: &mut SqliteConnection,
        user: &str,
        id: Option<&str>,
    ) -> Result<Vec<Self>, WriteError> {
        Ok(sqlx::query_as(
            "SELECT id,name,boardId,scopePreset,readOnly,trustedCi,rateLimitPerMinute,
                    createdAt,expiresAt,lastUsedAt,revokedAt,individualPausedAt,individualPausedBy,
                    individualPausedReason,stopAllPausedAt,stopAllPausedBy
             FROM ApiToken WHERE userId=?1 AND (?2 IS NULL OR id=?2)
             ORDER BY createdAt DESC,id DESC",
        )
        .bind(user)
        .bind(id)
        .fetch_all(db)
        .await?)
    }

    async fn get(db: &mut SqliteConnection, user: &str, id: &str) -> Result<Self, WriteError> {
        Self::rows(db, user, Some(id))
            .await?
            .pop()
            .ok_or(WriteError::TokenNotFound)
    }

    async fn issue(
        mut self,
        db: &mut SqliteConnection,
        user: &str,
        now: i64,
    ) -> Result<Value, WriteError> {
        self.check_board(db).await?;
        self.id = cuid2::create_id();
        self.created_at = now;
        self.last_used_at = None;
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| WriteError::Closed)?;
        let token = format!("jnk_{}", URL_SAFE_NO_PAD.encode(bytes));
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        sqlx::query(
            "INSERT INTO ApiToken(id,userId,tokenHash,name,boardId,scopePreset,readOnly,trustedCi,
                rateLimitPerMinute,createdAt,expiresAt,individualPausedAt,individualPausedBy,
                individualPausedReason,stopAllPausedAt,stopAllPausedBy)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&self.id)
        .bind(user)
        .bind(hash)
        .bind(&self.name)
        .bind(&self.board_id)
        .bind(&self.scope_preset)
        .bind(self.read_only)
        .bind(self.trusted_ci)
        .bind(self.rate_limit_per_minute)
        .bind(now)
        .bind(self.expires_at)
        .bind(self.individual_paused_at)
        .bind(&self.individual_paused_by)
        .bind(&self.individual_paused_reason)
        .bind(self.stop_all_paused_at)
        .bind(&self.stop_all_paused_by)
        .execute(db)
        .await?;
        Ok(json!({"token":token, "apiToken":self.dto()}))
    }

    async fn patch(
        mut self,
        db: &mut SqliteConnection,
        user: &str,
        body: &Value,
    ) -> Result<Value, WriteError> {
        if self.revoked_at.is_some() {
            return Err(WriteError::TokenRevoked);
        }
        self.configure(body, false)?;
        if body.get("boardId").is_some() {
            self.check_board(db).await?;
        }
        sqlx::query(
            "UPDATE ApiToken SET name=?,boardId=?,scopePreset=?,readOnly=?,trustedCi=?,rateLimitPerMinute=?
             WHERE userId=? AND id=? AND revokedAt IS NULL",
        )
        .bind(&self.name)
        .bind(&self.board_id)
        .bind(&self.scope_preset)
        .bind(self.read_only)
        .bind(self.trusted_ci)
        .bind(self.rate_limit_per_minute)
        .bind(user)
        .bind(&self.id)
        .execute(db)
        .await?;
        Ok(self.dto())
    }
}

pub(crate) async fn list(
    db: &mut SqliteConnection,
    actor: &Actor,
    now: i64,
) -> Result<Value, WriteError> {
    PolicyGate::check(db, actor, None, Operation::OwnerOnly, now).await?;
    let rows = Token::rows(db, &actor.user_id, None).await?;
    Ok(Value::Array(rows.iter().map(Token::dto).collect()))
}

pub(super) async fn apply(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let Update { actor, change } = update;
    if !matches!(change, Change::Used(_)) {
        PolicyGate::check(db, &actor, None, Operation::OwnerOnly, now).await?;
    }
    let user = &actor.user_id;
    let response = match change {
        Change::Create(body) => Token::new(&body, now)?.issue(db, user, now).await?,
        Change::Patch(id, body) => {
            Token::get(db, user, &id)
                .await?
                .patch(db, user, &body)
                .await?
        }
        Change::Replace(id) => {
            let previous = Token::get(db, user, &id).await?;
            if previous.revoked_at.is_some() || previous.expires_at.is_some_and(|at| at <= now) {
                return Err(WriteError::TokenInactive);
            }
            lifecycle::revoke(db, user, &id, now).await?;
            previous.issue(db, user, now).await?
        }
        Change::Revoke(id) => {
            Token::get(db, user, &id).await?;
            lifecycle::revoke(db, user, &id, now).await?;
            json!({"status":"ok"})
        }
        Change::Pause(id, reason) => lifecycle::pause(db, user, &id, Some(now), reason).await?,
        Change::Resume(id) => lifecycle::pause(db, user, &id, None, None).await?,
        Change::PauseAll(reason) => {
            settings::reason(reason)?;
            lifecycle::pause_all(db, user, Some(now)).await?
        }
        Change::ResumeAll => lifecycle::pause_all(db, user, None).await?,
        Change::BindPort(port) => lifecycle::bind_port(db, &actor.user_id, port, now).await?,
        Change::Used(id) => {
            lifecycle::used(db, &actor, &id, now).await?;
            Value::Null
        }
    };
    Ok(Receipt {
        response,
        replayed: false,
    })
}
