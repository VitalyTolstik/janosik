use super::{Actor, Operation, PolicyGate, WriteError};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::BTreeSet;

const ACTIONS: &[&str] = &[
    "move_to_done",
    "workflow.update",
    "delete_board",
    "attachment.delete",
    "member.invite",
    "member.update",
    "member.remove",
    "share.create",
    "share.update",
    "share.revoke",
    "share.delete",
];

fn defaults() -> Value {
    json!({"schemaVersion":1,"destructive":"approval","requireApprovalFor":&ACTIONS[1..],
        "approverRoles":["ADMIN"],"maxCommandsPerRun":100,"maxCardsPerRun":50,
        "approvalTtlMinutes":60})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Rules {
    schema_version: u32,
    destructive: String,
    require_approval_for: Vec<String>,
    approver_roles: Vec<String>,
    max_commands_per_run: i64,
    max_cards_per_run: i64,
    approval_ttl_minutes: i64,
}

pub(in crate::db::writer) fn validate(raw: &Value) -> Result<(), WriteError> {
    let rules: Rules =
        serde_json::from_value(raw.clone()).map_err(|_| WriteError::InvalidField("policy"))?;
    if rules.schema_version != 1
        || !matches!(rules.destructive.as_str(), "approval" | "deny")
        || rules.approver_roles != ["ADMIN"]
        || !(1..=100).contains(&rules.max_commands_per_run)
        || !(1..=50).contains(&rules.max_cards_per_run)
        || !(5..=1440).contains(&rules.approval_ttl_minutes)
        || rules.require_approval_for.len() > ACTIONS.len()
        || rules
            .require_approval_for
            .iter()
            .any(|name| !ACTIONS.contains(&name.as_str()))
        || rules
            .require_approval_for
            .iter()
            .collect::<BTreeSet<_>>()
            .len()
            != rules.require_approval_for.len()
    {
        return Err(WriteError::InvalidField("policy"));
    }
    Ok(())
}

pub(crate) async fn get(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    now: i64,
) -> Result<Value, WriteError> {
    owner(db, actor, board, now, false).await?;
    let Json(mut dto): Json<Value> = sqlx::query_scalar(
        "SELECT json_object('policy',json(agentPolicy),'version',agentPolicyVersion,
            'paused',json(CASE WHEN agentsPausedAt IS NOT NULL THEN 'true' ELSE 'false' END),
            'pausedAt',agentsPausedAt,'pausedBy',agentsPausedBy,'pauseReason',agentsPauseReason,
            'lastSavedAt',(SELECT createdAt FROM Activity WHERE boardId=?1
                AND type='agent_policy_changed' ORDER BY createdAt DESC,id DESC LIMIT 1),
            'lastSavedBy',(SELECT actorId FROM Activity WHERE boardId=?1
                AND type='agent_policy_changed' ORDER BY createdAt DESC,id DESC LIMIT 1))
         FROM Board WHERE id=?1 AND deletedAt IS NULL",
    )
    .bind(board)
    .fetch_one(db)
    .await?;
    dto["effective"] = if dto["policy"].is_null() {
        defaults()
    } else {
        dto["policy"].clone()
    };
    Ok(dto)
}

async fn owner(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    now: i64,
    write: bool,
) -> Result<(), WriteError> {
    if actor.token_id.is_some() {
        return Err(WriteError::PatForbidden);
    }
    PolicyGate::check(db, actor, None, Operation::OwnerOnly, now).await?;
    PolicyGate::check(
        db,
        actor,
        Some(board),
        if write {
            Operation::Edit
        } else {
            Operation::ReadBoard
        },
        now,
    )
    .await
}

pub(super) async fn set(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    policy: Value,
    version: i64,
    now: i64,
) -> Result<Value, WriteError> {
    owner(db, actor, board, now, true).await?;
    if !policy.is_null() {
        validate(&policy)?;
    }
    let raw = (!policy.is_null()).then_some(Json(policy));
    let version_limit = i64::from(i32::MAX);
    let revised = sqlx::query(
        "UPDATE Board SET agentPolicy=?,agentPolicyVersion=agentPolicyVersion+1,
            aggregateRevision=aggregateRevision+1
         WHERE id=? AND deletedAt IS NULL AND agentPolicyVersion=?
               AND agentPolicyVersion<? AND aggregateRevision<?",
    )
    .bind(raw)
    .bind(board)
    .bind(version)
    .bind(version_limit)
    .bind(super::super::MAX_SAFE_INT)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if revised != 1 {
        let current: i64 = sqlx::query_scalar("SELECT agentPolicyVersion FROM Board WHERE id=?")
            .bind(board)
            .fetch_one(&mut *db)
            .await?;
        return Err(WriteError::VersionConflict(current));
    }
    sqlx::query(
        "INSERT INTO Activity(id,boardId,type,actorId,actorType,createdAt)
        VALUES(?,?,'agent_policy_changed',?,'human',?)",
    )
    .bind(cuid2::create_id())
    .bind(board)
    .bind(&actor.user_id)
    .bind(now)
    .execute(&mut *db)
    .await?;
    get(db, actor, board, now).await
}
