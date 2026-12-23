//! Run history is board-scoped. Preview is a read on a consistent snapshot.
//! Applying a revert repeats the analysis inside the serialized transaction
//! and sends every inverse through the regular command writer.
mod analyze;
mod capture;
mod inverse;
mod read;
mod revert;

use super::{command, Actor, Command, Receipt, Reply, WriteError};
use crate::policy::{Operation, PolicyGate};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::BTreeMap;

pub(super) use capture::{capture, finalize};
pub(super) use capture::{states as plan_states, State as PlanState};
pub(crate) use read::{detail, list, Filters};
pub(super) use revert::apply;

#[derive(Serialize, Deserialize)]
pub(crate) struct Revert {
    pub actor: Actor,
    pub board_id: String,
    pub run_id: String,
    pub command_id: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preimage {
    schema_version: u32,
    board_version: i64,
    #[serde(default)]
    post_board_revision: Option<i64>,
    entities: Vec<Entity>,
    inverse: Option<Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entity {
    touch: String,
    id: String,
    exists: bool,
    version: i64,
    snapshot: Value,
    post_version: Option<i64>,
    post_deleted_at: Option<i64>,
}

impl Preimage {
    fn public(&self) -> Value {
        json!({"schemaVersion":self.schema_version,"boardVersion":self.board_version,"entities":self.entities})
    }
}

pub(crate) async fn preview(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
    actor: &Actor,
) -> Result<Value, WriteError> {
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    PolicyGate::check(db, actor, Some(board), Operation::PreviewRevert, now).await?;
    let run = read::get(db, board, id).await?;
    let owner = actor.token_id.is_none();
    let plan = analyze::inspect(db, board, id, &run, owner).await?;
    let mut res = json!({"dryRun":true,"run":run,"conflicts":plan.conflicts,
        "canRevert":plan.can_revert(&run)});
    if owner {
        res["diff"] = plan.diff;
    }
    Ok(res)
}
