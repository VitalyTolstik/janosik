//! Request, select and consume one exact plan within the writer transaction.
mod identity;
mod impact;
mod rows;
pub(crate) mod settings;

use super::{batch, command, Actor, Command, Receipt, Reply, WriteError, MAX_BATCH, MAX_VERSIONS};
use crate::policy::{CommandAccess, Operation, PolicyGate};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Connection, SqliteConnection};
use std::cell::Cell;

pub(crate) use identity::Plan;
pub(crate) use rows::{get, list, Filter};

#[derive(Serialize, Deserialize)]
pub(crate) struct Submission {
    pub(crate) batch: batch::Batch,
    pub(crate) single: bool,
    pub(crate) approval_id: Option<String>,
    pub(crate) plan_hash: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Update {
    Preview(Vec<Command>),
    Create(Vec<Command>, Option<String>, i64, String),
    Decide(Decision),
    Cancel {
        actor: Actor,
        board: String,
        id: String,
    },
    Settings {
        actor: Actor,
        board: String,
        policy: Value,
        version: i64,
    },
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Decision {
    pub(crate) actor: Actor,
    pub(crate) board: String,
    pub(crate) id: String,
    pub(crate) approve: bool,
    pub(crate) hash: String,
    pub(crate) comment: Option<String>,
}

impl Update {
    pub(super) fn check_size(&self) -> Result<(), WriteError> {
        match self {
            Self::Preview(commands) | Self::Create(commands, _, _, _) => {
                for cmd in commands {
                    super::check_action_bytes(&cmd.action)?;
                }
                Ok(())
            }
            _ => Err(WriteError::TooLarge),
        }
    }
}

#[derive(Clone, Copy)]
enum Permission {
    Preview(Requirement),
    Approved,
}

#[derive(Clone, Copy, Default)]
struct Requirement {
    kind: u8,
    scope: u8,
    risk: u8,
    approval: bool,
}

tokio::task_local! {
    static PROOF: Cell<Permission>;
}

/// Called only after scope, pause, session and destructive-deny checks.
pub(crate) fn permits(op: Operation, scope: u8, approval: bool) -> bool {
    PROOF
        .try_with(|proof| {
            if let Permission::Preview(mut requirement) = proof.get() {
                let (kind, risk) = match op {
                    Operation::DeleteBoard | Operation::DeleteColumn | Operation::DeleteEpic => {
                        (2, 2)
                    }
                    Operation::DeleteCard
                    | Operation::DeleteCardMetadata
                    | Operation::ArchiveColumn
                    | Operation::DeleteAttachment => (2, 1),
                    Operation::EnterDone => (1, 0),
                    Operation::ChangeWorkflow | Operation::ArchiveBoard => (0, 1),
                    _ => (0, 0),
                };
                requirement.kind = requirement.kind.max(kind);
                requirement.risk = requirement.risk.max(risk);
                requirement.scope = requirement.scope.max(scope);
                requirement.approval |= approval;
                proof.set(Permission::Preview(requirement));
            }
        })
        .is_ok()
}

fn describe(requirement: Requirement, commands: &[Command]) -> Value {
    let kind = ["custom", "done", "destructive"][usize::from(requirement.kind)];
    let risk = ["low", "medium", "high"][usize::from(requirement.risk)];
    let scope = match requirement.scope {
        3 => "admin",
        2 => "reviewer",
        _ => "worker",
    };
    let action = if commands.len() == 1 {
        commands[0].action["type"].as_str().unwrap_or("command")
    } else {
        "batch"
    };
    json!({
        "kind":kind,"requiresApproval":requirement.approval,"requiredScope":scope,"action":action,
        "risk":risk,"summary":format!("Apply {action} ({} commands)",commands.len())
    })
}

pub(super) async fn single(
    db: &mut SqliteConnection,
    cmd: Command,
    client_run_id: Option<String>,
    approval_id: Option<&str>,
    now: i64,
) -> Reply {
    submit(
        db,
        Submission {
            batch: batch::Batch {
                commands: vec![cmd],
                client_run_id,
            },
            single: true,
            approval_id: approval_id.map(str::to_owned),
            plan_hash: None,
        },
        now,
    )
    .await
}

pub(super) async fn submit(db: &mut SqliteConnection, submission: Submission, now: i64) -> Reply {
    let Submission {
        batch,
        single,
        approval_id,
        plan_hash,
    } = submission;
    let plan = Plan::new(&batch.commands)?;
    if plan_hash
        .as_ref()
        .is_some_and(|hash| !hash.eq_ignore_ascii_case(&plan.hash))
    {
        return Err(WriteError::PlanHashMismatch);
    }
    let actor = batch.commands[0].actor.clone();
    if actor.token_id.is_none() && approval_id.is_none() && plan_hash.is_none() {
        return if single {
            let cmd = batch
                .commands
                .into_iter()
                .next()
                .ok_or(WriteError::Invalid)?;
            batch::single(db, cmd, batch.client_run_id, now).await
        } else {
            batch::execute(db, batch, false, now).await
        };
    }
    if let Some(id) = approval_id.as_deref() {
        let saved = rows::verify(db, id, &actor, &plan, now).await?;
        let mut receipt = PROOF
            .scope(
                Cell::new(Permission::Approved),
                batch::execute(db, batch, single, now),
            )
            .await?;
        let run = receipt.response["runId"]
            .as_str()
            .ok_or(WriteError::ApprovalConflict)?;
        if receipt.replayed {
            if saved.as_deref() != Some(run) {
                return Err(WriteError::ApprovalConsumed);
            }
        } else {
            if saved.is_some() {
                return Err(WriteError::ApprovalConsumed);
            }
            rows::consume(db, id, &plan, Some(run), plan_hash.is_some(), now).await?;
        }
        if plan_hash.is_some() {
            receipt.response["planHash"] = json!(plan.hash);
        }
        return Ok(receipt);
    }
    // Preserve the usual no-run receipt for an ordinary single command.
    let mut tx = db.begin().await?;
    let result = if single {
        batch::single(
            &mut tx,
            batch.commands[0].clone(),
            batch.client_run_id.clone(),
            now,
        )
        .await
    } else {
        batch::execute(&mut tx, batch.clone(), false, now).await
    };
    match result {
        Ok(mut receipt) => {
            if plan_hash.is_some() {
                if let Some(run) = receipt.response["runId"].as_str() {
                    rows::stamp(&mut tx, &plan, run, receipt.replayed).await?;
                } else if actor.token_id.is_some() {
                    return Err(WriteError::RunConflict);
                }
                receipt.response["planHash"] = json!(plan.hash);
            }
            tx.commit().await?;
            Ok(receipt)
        }
        Err(WriteError::ApprovalRequired) if actor.token_id.is_some() => {
            tx.rollback().await?;
            // Evaluate the full plan under a savepoint. This also catches
            // invalid versions, workflow, WIP and insufficient scope in
            // later commands without retaining any changes or issued keys.
            let (attempt, op, _) = simulate(db, &batch, now, false).await?;
            if attempt?.replayed {
                return Err(WriteError::ApprovalConsumed);
            }
            let requirement = describe(op, &batch.commands);
            let approval = rows::create(db, &actor, &plan, &requirement, None, 60, now).await?;
            Err(WriteError::PendingApproval(json!({
                "code":"approval_required","approvalId":approval["id"],
                "planHash":plan.hash,"approval":approval
            })))
        }
        Err(error) => {
            tx.rollback().await?;
            Err(error)
        }
    }
}

/// Intent replays resolve placement from the stored command. The stricter
/// intent fingerprint was already matched before we accept the saved permit.
pub(super) async fn check_intent_replay(
    db: &mut SqliteConnection,
    cmd: &Command,
    receipt: &Receipt,
    approval_id: Option<&str>,
    now: i64,
) -> Result<(), WriteError> {
    let op = command::operation(db, cmd).await?;
    if let Some(id) = approval_id {
        let run = receipt.response["runId"]
            .as_str()
            .ok_or(WriteError::ApprovalConflict)?;
        rows::verify_replay(db, id, &cmd.actor, &cmd.board_id, run).await?;
        let _authorized = PROOF
            .scope(
                Cell::new(Permission::Approved),
                PolicyGate::authorize(db, &cmd.actor, Some(&cmd.board_id), op, now),
            )
            .await?;
    } else {
        let _authorized =
            PolicyGate::authorize(db, &cmd.actor, Some(&cmd.board_id), op, now).await?;
    }
    Ok(())
}

pub(super) struct AttachmentPermit {
    id: String,
    plan: Plan,
}

impl AttachmentPermit {
    pub(super) async fn consume(
        self,
        db: &mut SqliteConnection,
        now: i64,
    ) -> Result<(), WriteError> {
        rows::consume(db, &self.id, &self.plan, None, false, now).await
    }
}

pub(super) struct AttachmentTarget<'a> {
    pub board: &'a str,
    pub card: &'a str,
    pub id: &'a str,
    pub unused: bool,
    pub deleted: bool,
}

pub(super) async fn attachment_access(
    db: &mut SqliteConnection,
    actor: &Actor,
    target: AttachmentTarget<'_>,
    id: Option<&str>,
    now: i64,
) -> Result<(CommandAccess, Option<AttachmentPermit>), WriteError> {
    let op = Operation::DeleteAttachment;
    if target.deleted || id.is_some() {
        let permit = if target.deleted {
            // A replay still checks scope and policy. There is no mutation
            // left for an approval to authorize or consume.
            None
        } else if let Some(id) = id {
            let plan = Plan::attachment(target.board, target.card, target.id, target.unused)?;
            rows::verify(db, id, actor, &plan, now).await?;
            Some(AttachmentPermit {
                id: id.to_owned(),
                plan,
            })
        } else {
            return Err(WriteError::Corrupt);
        };
        let access = PROOF
            .scope(
                Cell::new(Permission::Approved),
                PolicyGate::authorize(db, actor, Some(target.board), op, now),
            )
            .await?;
        return Ok((access, permit));
    }
    match PolicyGate::authorize(db, actor, Some(target.board), op, now).await {
        Ok(access) => Ok((access, None)),
        Err(WriteError::ApprovalRequired) => {
            let plan = Plan::attachment(target.board, target.card, target.id, target.unused)?;
            let requirement = json!({"kind":"destructive","action":"attachment.delete",
                "risk":"medium","summary":"Delete another agent's attachment"});
            let approval = rows::create(db, actor, &plan, &requirement, None, 60, now).await?;
            Err(WriteError::PendingApproval(
                json!({"code":"approval_required",
                "approvalId":approval["id"],"planHash":plan.hash,"approval":approval}),
            ))
        }
        Err(other) => Err(other),
    }
}

async fn simulate(
    db: &mut SqliteConnection,
    batch: &batch::Batch,
    now: i64,
    show_changes: bool,
) -> Result<(Reply, Requirement, (Vec<Value>, usize)), WriteError> {
    let mut tx = db.begin().await?;
    let (receipt, operation) = PROOF
        .scope(
            Cell::new(Permission::Preview(Requirement::default())),
            async {
                let receipt = batch::execute(&mut tx, batch.clone(), false, now).await;
                let operation = PROOF.with(|value| match value.get() {
                    Permission::Preview(operation) => operation,
                    Permission::Approved => Requirement::default(),
                });
                (receipt, operation)
            },
        )
        .await;
    let impact = if let Ok(receipt) = &receipt {
        if show_changes && !receipt.replayed {
            Some(impact::after(&mut tx, &batch.commands[0].board_id, receipt).await?)
        } else {
            None
        }
    } else {
        None
    };
    tx.rollback().await?;
    let diff = if let Some((after, count)) = impact {
        (
            impact::diff(db, &batch.commands[0].board_id, after).await?,
            count,
        )
    } else {
        (Vec::new(), 0)
    };
    Ok((receipt, operation, diff))
}

pub(super) async fn manage(db: &mut SqliteConnection, update: Update, now: i64) -> Reply {
    let response = match update {
        Update::Create(commands, card_id, ttl, kind) => {
            let plan = Plan::new(&commands)?;
            let actor = commands[0].actor.clone();
            if actor.token_id.is_none() {
                return Err(WriteError::PatRequired);
            }
            if !(1..=1440).contains(&ttl) {
                return Err(WriteError::InvalidField("ttlMinutes"));
            }
            let batch = batch::Batch {
                commands,
                client_run_id: None,
            };
            let (attempt, op, _) = simulate(db, &batch, now, false).await?;
            if attempt?.replayed {
                return Err(WriteError::ApprovalConsumed);
            }
            let requirement = describe(op, &batch.commands);
            if requirement["kind"] != kind {
                return Err(WriteError::ApprovalMismatch);
            }
            rows::create(
                db,
                &actor,
                &plan,
                &requirement,
                card_id.as_deref(),
                ttl,
                now,
            )
            .await?
        }
        Update::Preview(commands) => {
            let plan = Plan::new(&commands)?;
            let count = commands.len();
            let creates: usize = commands
                .iter()
                .map(|cmd| match cmd.action["type"].as_str() {
                    Some("ADD_CARD" | "DUPLICATE_CARD") => 1,
                    Some("DUPLICATE_COLUMN") => {
                        cmd.action["newCardIds"].as_array().map_or(0, Vec::len)
                    }
                    _ => 0,
                })
                .sum();
            let batch = batch::Batch {
                commands,
                client_run_id: None,
            };
            let (attempt, op, (diff, touch_count)) = simulate(db, &batch, now, true).await?;
            let attempt = match attempt {
                Ok(receipt) if receipt.replayed && batch.commands[0].actor.token_id.is_some() => {
                    if let Some(run) = receipt.response["runId"].as_str() {
                        rows::stamp(db, &plan, run, true).await.map(|()| receipt)
                    } else {
                        Err(WriteError::RunConflict)
                    }
                }
                result => result,
            };
            let (can_apply, no_op, conflicts) = match attempt {
                Ok(receipt) => (
                    true,
                    receipt.response["results"].as_array().is_some_and(|rows| {
                        rows.iter().all(|row| {
                            row["versions"]
                                .as_object()
                                .is_some_and(|versions| versions.is_empty())
                        })
                    }),
                    vec![],
                ),
                Err(err) if matches!(err.status(), 400 | 403 | 409) => {
                    if matches!(
                        err,
                        WriteError::Forbidden | WriteError::Paused | WriteError::InvalidSession
                    ) {
                        return Err(err);
                    }
                    (false, false, vec![impact::conflict(&err)])
                }
                Err(err) => return Err(err),
            };
            let limits = batch::plan_limits(db, &plan.board).await?;
            let warnings = if op.approval {
                vec![
                    json!({"code":"approval_required","message":"The owner must approve this plan before it can apply."}),
                ]
            } else if no_op {
                vec![
                    json!({"code":"no_op","message":"The plan has no change to the current board."}),
                ]
            } else {
                Vec::new()
            };
            json!({"dryRun":true,"schemaVersion":1,"boardId":plan.board,"planHash":plan.hash,
                "plan":plan.value,"commandCount":count,"cardCreates":creates,
                "limits":limits,"requirement":describe(op, &batch.commands),
                "diff":diff,"diffTruncated":touch_count>100,"diffTouchCount":touch_count,
                "warnings":warnings,"conflicts":conflicts,"canApply":can_apply})
        }
        Update::Decide(decision) => rows::decide(db, decision, now).await?,
        Update::Cancel { actor, board, id } => rows::cancel(db, actor, &board, &id, now).await?,
        Update::Settings {
            actor,
            board,
            policy,
            version,
        } => settings::set(db, &actor, &board, policy, version, now).await?,
    };
    Ok(Receipt {
        response,
        replayed: false,
    })
}
