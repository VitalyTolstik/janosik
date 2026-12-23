//! A batch is one FIFO job. The caller owns BEGIN IMMEDIATE and rolls back
//! every write, including the run and its session pointer, on any error.

mod runs;
#[cfg(test)]
mod tests;

use super::{command, valid_client_run_id, Actor, Command, Receipt, Reply, WriteError, MAX_BATCH};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Batch {
    pub(crate) commands: Vec<Command>,
    pub(crate) client_run_id: Option<String>,
}

pub(super) async fn plan_limits(
    db: &mut SqliteConnection,
    board: &str,
) -> Result<Value, WriteError> {
    let (commands, cards) = runs::read_limits(db, board).await?;
    Ok(json!({"commands":commands,"cards":cards}))
}

pub(super) async fn single(
    db: &mut SqliteConnection,
    cmd: Command,
    client_run_id: Option<String>,
    now: i64,
) -> Reply {
    if client_run_id
        .as_deref()
        .is_some_and(|id| !valid_client_run_id(id))
    {
        return Err(WriteError::Invalid);
    }
    if cmd.actor.token_id.is_none() {
        return command::apply_at(db, cmd, now, None).await;
    }
    if matches!(
        cmd.action["type"].as_str(),
        Some(
            "DELETE_CARD"
                | "DELETE_COLUMN"
                | "ARCHIVE_COLUMN_CARDS"
                | "DELETE_LABEL"
                | "DELETE_CHECKLIST"
                | "DELETE_CHECKLIST_ITEM"
                | "DELETE_EPIC",
        )
    ) {
        return execute(
            db,
            Batch {
                commands: vec![cmd],
                client_run_id,
            },
            true,
            now,
        )
        .await;
    }
    // Ordinary single writes do not create a run. A command first written
    // inside a batch must still honor a pinned run key on the single route.
    let board = cmd.board_id.clone();
    let pin = client_run_id.map(|key| {
        (
            cmd.command_id.clone(),
            runs::Run {
                actor: cmd.actor.clone(),
                board: board.clone(),
                client_run_id: Some(key),
                kind: "single",
            },
        )
    });
    let reply = command::apply_at(db, cmd, now, None).await?;
    if reply.replayed {
        if let (Some((key, run)), Some(id)) = (pin, reply.response["runId"].as_str()) {
            run.replay(db, &HashMap::from([(key, Some(id.to_owned()))]))
                .await?;
        }
    } else {
        // Only a column copy can create more than one card in a single action.
        let created = reply.response["issueKeys"]
            .as_object()
            .map_or(0, |keys| keys.len());
        if created > 1 {
            runs::limits(db, &board, 1, created).await?;
        }
    }
    Ok(reply)
}

pub(super) async fn apply(db: &mut SqliteConnection, batch: Batch, now: i64) -> Reply {
    execute(db, batch, false, now).await
}

type Stored = HashMap<String, Option<String>>;

async fn existing(db: &mut SqliteConnection, commands: &[Command]) -> Result<Stored, WriteError> {
    let first = commands.first().ok_or(WriteError::Invalid)?;
    let mut ids = HashSet::with_capacity(commands.len());
    for cmd in commands {
        if cmd.board_id != first.board_id || cmd.actor != first.actor {
            return Err(WriteError::Invalid);
        }
        if !ids.insert(cmd.command_id.as_str()) {
            return Err(WriteError::DuplicateCommand);
        }
    }
    // Include keys from other boards: apply_at must reject those collisions
    // before inspecting a clientRunId or accepting any part of a replay.
    Ok(sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT id,runId FROM Command WHERE id IN (SELECT value FROM json_each(?))",
    )
    .bind(Json(ids))
    .fetch_all(db)
    .await?
    .into_iter()
    .collect())
}

pub(super) async fn execute(
    db: &mut SqliteConnection,
    batch: Batch,
    single: bool,
    now: i64,
) -> Reply {
    let Batch {
        commands,
        client_run_id,
    } = batch;
    if !(1..=MAX_BATCH).contains(&commands.len())
        || client_run_id
            .as_deref()
            .is_some_and(|id| !valid_client_run_id(id))
    {
        return Err(WriteError::Invalid);
    }
    let stored = existing(db, &commands).await?;
    let first = &commands[0];
    let run = first.actor.token_id.as_ref().map(|_| runs::Run {
        actor: first.actor.clone(),
        board: first.board_id.clone(),
        client_run_id,
        kind: if single { "single" } else { "batch" },
    });
    let mut results = vec![Value::Null; commands.len()];
    let mut fresh = Vec::new();
    for (index, cmd) in commands.into_iter().enumerate() {
        if stored.contains_key(&cmd.command_id) {
            // Even a pinned run must pass today's policy, actor, action and
            // intent checks. A run key alone can never recover a receipt.
            let receipt = command::apply_at(db, cmd, now, None).await?;
            if !receipt.replayed {
                return Err(WriteError::Corrupt);
            }
            results[index] = receipt.response;
        } else {
            fresh.push((index, cmd));
        }
    }
    let replayed = fresh.is_empty();
    let mut run_id = None;
    if let Some(run) = &run {
        if replayed {
            run_id = run.replay(db, &stored).await?;
        } else if !stored.is_empty() {
            return Err(WriteError::RunConflict);
        } else {
            run.preflight(db, &fresh, now).await?;
        }
    }
    // Only fresh commands mutate state. Each CAS observes the preceding
    // changes, and mixed human retries still receive results in request order.
    for (index, cmd) in fresh {
        let receipt = if run.is_some() {
            command::apply_in_run(db, cmd, now).await?
        } else {
            command::apply_at(db, cmd, now, None).await?
        };
        if receipt.replayed {
            return Err(WriteError::Corrupt);
        }
        results[index] = receipt.response;
    }
    if let Some(run) = run.filter(|_| !replayed) {
        run_id = Some(run.finish(db, &mut results, now).await?);
    }
    let response = if single {
        results.pop().ok_or(WriteError::Corrupt)?
    } else {
        let mut response = json!({"runId":run_id});
        response["results"] = Value::Array(results);
        response
    };
    Ok(Receipt { response, replayed })
}
