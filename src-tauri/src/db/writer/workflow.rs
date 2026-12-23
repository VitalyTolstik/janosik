//! Workflow configuration, WIP settings and transition checks performed on
//! the same writer snapshot as the command. No client-supplied role or undo
//! flag participates in access decisions.

mod config;
#[cfg(test)]
mod tests;
mod transition;

use super::{columns, command::Mutation, input, Command, WriteError};
use config::Config;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

fn validation(field: &str, message: String) -> WriteError {
    WriteError::InvalidWorkflow(json!({
        "code":"validation_failed", "field":field, "message":message,
        "statusCode":400, "retryable":false, "currentVersion":null, "requestId":""
    }))
}

fn invalid(field: &str, message: &str) -> WriteError {
    validation(field, format!("Invalid command ({field}): {message}"))
}

fn invalid_reference(field: &str, message: &str) -> WriteError {
    validation(
        &format!("action.workflow.{field}"),
        format!("Invalid workflow (workflow.{field}): {message}"),
    )
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let source = &cmd.action;
    let mut action = input::base(cmd, at)?;
    match source["type"].as_str() {
        Some("SET_BOARD_WORKFLOW") => {
            if !source["workflow"].is_null() {
                action["workflow"] = json!(Config::parse(&source["workflow"])?);
            }
        }
        Some("SET_COLUMN_WIP_LIMIT") => {
            action["columnId"] = json!(columns::column_id(&source["columnId"])?);
            if !source["wipLimit"].is_null() {
                let limit = source["wipLimit"]
                    .as_f64()
                    .ok_or_else(|| invalid("action.wipLimit", "must be a finite number"))?;
                if limit.fract() != 0.0 || limit < 1.0 {
                    return Err(invalid("action.wipLimit", "must be an integer >= 1"));
                }
                if limit > 99.0 {
                    return Err(invalid("action.wipLimit", "must be at most 99"));
                }
                action["wipLimit"] = json!(limit as i64);
            }
        }
        _ => return Err(WriteError::Unsupported),
    }
    cmd.action = action;
    Ok(())
}

/// Keep the editor and executor on the same effective graph, including a
/// future or malformed stored schema. A disabled workflow remains visible.
pub(crate) fn normalize_board(board: &mut Value) {
    if let Some(fields) = board.as_object_mut() {
        fields.remove("workflowInvalid");
    }
    if board["workflow"].is_null() {
        return;
    }
    let workflow = Config::stored(&board["workflow"]);
    let invalid = workflow.enabled && workflow.transitions.is_empty();
    board["workflow"] = json!(workflow);
    if invalid {
        board["workflowInvalid"] = json!(true);
    }
}

async fn stored(db: &mut SqliteConnection, board: &str) -> Result<Option<Json<Value>>, WriteError> {
    // Done classification also runs before PolicyGate. Let the gate report a
    // missing board instead of turning absence into a storage error.
    let raw = sqlx::query_scalar::<_, Option<Json<Value>>>("SELECT workflow FROM Board WHERE id=?")
        .bind(board)
        .fetch_optional(db)
        .await?
        .flatten();
    Ok(raw.filter(|Json(value)| !value.is_null()))
}

/// Done classification is independent of transition enforcement. Callers
/// intersect these IDs with live columns and fall back to the last live
/// column if the intersection is empty.
pub(crate) async fn configured_done(
    db: &mut SqliteConnection,
    board: &str,
) -> Result<Vec<String>, WriteError> {
    let Some(Json(raw)) = stored(db, board).await? else {
        return Ok(Vec::new());
    };
    Ok(Config::stored(&raw)
        .done_column_ids
        .into_iter()
        .map(str::to_owned)
        .collect())
}

/// Validate references only for a new configuration. Deleting a column keeps
/// its saved edges so a later recovery can reinstate the original rules.
pub(super) async fn check(db: &mut SqliteConnection, cmd: &Command) -> Result<(), WriteError> {
    match cmd.action["type"].as_str() {
        Some("SET_BOARD_WORKFLOW") if !cmd.action["workflow"].is_null() => {
            let config = Config::parse(&cmd.action["workflow"])?;
            let columns = columns::column_ids(db, &cmd.board_id).await?;
            config.check_references(&columns)
        }
        Some("MOVE_CARD" | "UNARCHIVE_CARD") => {
            let Some(Json(raw)) = stored(db, &cmd.board_id).await? else {
                return Ok(());
            };
            let workflow = Config::stored(&raw);
            if workflow.enabled {
                transition::check(db, cmd, &workflow).await?;
            }
            // The placement writer enforces capacity after workflow checks.
            Ok(())
        }
        _ => Ok(()),
    }
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    _now: i64,
) -> Result<Mutation, WriteError> {
    match cmd.action["type"].as_str() {
        Some("SET_BOARD_WORKFLOW") => set_workflow(db, cmd).await,
        Some("SET_COLUMN_WIP_LIMIT") => set_limit(db, cmd).await,
        _ => Err(WriteError::Unsupported),
    }
}

fn summary(workflow: Option<&Value>) -> String {
    let Some(value) = workflow else {
        return "off".into();
    };
    let status = if value["enabled"] == true {
        "on"
    } else {
        "off"
    };
    let count = value["transitions"].as_array().map_or(0, Vec::len);
    format!("{status} ({count})")
}

async fn set_workflow(db: &mut SqliteConnection, cmd: &Command) -> Result<Mutation, WriteError> {
    let previous = stored(db, &cmd.board_id)
        .await?
        .map(|Json(raw)| json!(Config::stored(&raw)));
    let next = cmd.action.get("workflow");
    if previous.as_ref() == next {
        return Ok(Mutation::noop());
    }
    // A clear writes a real SQL NULL, not a JSON scalar.
    sqlx::query("UPDATE Board SET workflow=? WHERE id=?")
        .bind(next.map(Json))
        .bind(&cmd.board_id)
        .execute(db)
        .await?;
    Ok(Mutation {
        detail: Some(
            json!({"changes":[{"field":"workflow","from":summary(previous.as_ref()),"to":summary(next)}]}),
        ),
        ..Mutation::default()
    })
}

async fn set_limit(db: &mut SqliteConnection, cmd: &Command) -> Result<Mutation, WriteError> {
    let column = columns::column_id(&cmd.action["columnId"])?;
    let next = cmd.action["wipLimit"].as_i64();
    let at = cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let Some((title, previous)) = sqlx::query_as::<_, (String, Option<i64>)>(
        "SELECT title,wipLimit FROM [Column] WHERE id=? AND boardId=? AND deletedAt IS NULL",
    )
    .bind(column)
    .bind(&cmd.board_id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };
    if previous == next {
        return Ok(Mutation::noop());
    }
    // Lowering a limit below occupancy is allowed. Existing cards stay put.
    let version = sqlx::query_scalar(
        "UPDATE [Column] SET wipLimit=?,updatedAt=?,version=version+1
         WHERE id=? AND boardId=? AND deletedAt IS NULL RETURNING version",
    )
    .bind(next)
    .bind(at)
    .bind(column)
    .bind(&cmd.board_id)
    .fetch_one(db)
    .await?;
    Ok(Mutation {
        versions: vec![(format!("column:{column}"), version)],
        detail: Some(json!({"detail":title,"changes":[{
            "field":"wipLimit","from":previous.map(|n| n.to_string()),"to":next.map(|n| n.to_string())
        }]})),
        ..Mutation::default()
    })
}
