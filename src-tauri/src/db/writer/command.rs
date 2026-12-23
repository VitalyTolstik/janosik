use super::{Command, Receipt, Reply, WriteError, MAX_SAFE_INT};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

use crate::policy::{Operation, PolicyGate};

fn prepare(cmd: &mut Command, now: i64) -> Result<(), WriteError> {
    if cmd.command_id.is_empty()
        || cmd.command_id.encode_utf16().count() > 64
        || cmd
            .if_match
            .is_some_and(|seq| !(0..=MAX_SAFE_INT).contains(&seq))
    {
        return Err(WriteError::Invalid);
    }
    let at = cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?;
    if at.unsigned_abs() > 8_640_000_000_000_000 {
        return Err(WriteError::Invalid);
    }
    let at = if now.abs_diff(at) > 300_000 { now } else { at };
    match cmd.action["type"].as_str() {
        Some("ADD_CARD") => return super::create::prepare(cmd, at),
        Some("RENAME_BOARD") => {}
        Some(_) => return Err(WriteError::Unsupported),
        None => return Err(WriteError::Invalid),
    }
    let title = cmd.action["title"].as_str().ok_or(WriteError::Invalid)?;
    if title.trim().is_empty() || title.encode_utf16().count() > 100 {
        return Err(WriteError::Invalid);
    }
    cmd.action = json!({"type":"RENAME_BOARD", "title":title, "boardId":cmd.board_id, "at":at});
    Ok(())
}

/// Compare parsed JSON so object order is immaterial. The server stamps the
/// route board and may clamp the client clock, just like actionFingerprint.
fn same_action(mut stored: Value, mut incoming: Value) -> bool {
    for value in [&mut stored, &mut incoming] {
        let Some(object) = value.as_object_mut() else {
            return false;
        };
        object.remove("at");
        object.remove("boardId");
    }
    stored == incoming
}

/// A conflict reports the latest committed sequence on the requested board.
pub(super) async fn current_version(
    db: &mut SqliteConnection,
    board: &str,
) -> Result<i64, WriteError> {
    sqlx::query_scalar("SELECT coalesce(max(seq),0) FROM Command WHERE boardId=?")
        .bind(board)
        .fetch_one(db)
        .await
        .map_err(WriteError::Storage)
}

async fn replay(db: &mut SqliteConnection, cmd: &Command) -> Result<Option<Receipt>, WriteError> {
    let key: Option<(String, i64)> =
        sqlx::query_as("SELECT boardId, createdAt FROM CommandKey WHERE id=?")
            .bind(&cmd.command_id)
            .fetch_optional(&mut *db)
            .await?;
    let Some((board, created_at)) = key else {
        return Ok(None);
    };
    if board != cmd.board_id {
        return Err(WriteError::IdConflict(
            current_version(db, &cmd.board_id).await?,
        ));
    }
    let (actor, kind, token, Json(action), Json(response)): (
        String,
        String,
        Option<String>,
        Json<Value>,
        Json<Value>,
    ) = sqlx::query_as(
        "SELECT actorId, actorType, apiTokenId, payload, result FROM Command
         WHERE id=? AND createdAt=? AND boardId=?",
    )
    .bind(&cmd.command_id)
    .bind(created_at)
    .bind(&cmd.board_id)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::Corrupt)?;
    if actor != cmd.actor.user_id
        || kind != cmd.actor.kind()
        || token != cmd.actor.token_id
        || !same_action(action, cmd.action.clone())
    {
        return Err(WriteError::IdentityConflict);
    }
    Ok(Some(Receipt {
        response,
        replayed: true,
    }))
}

async fn check_version(db: &mut SqliteConnection, cmd: &Command) -> Result<(), WriteError> {
    if let Some(expected) = cmd.if_match {
        let latest = current_version(db, &cmd.board_id).await?;
        if expected != latest {
            return Err(WriteError::VersionConflict(latest));
        }
    }
    if cmd.if_match_versions.is_empty() {
        return Ok(());
    }
    let mut wanted = Vec::with_capacity(cmd.if_match_versions.len());
    for (key, expected) in &cmd.if_match_versions {
        let (kind, id) = key.split_once(':').ok_or(WriteError::Invalid)?;
        if *expected < 0
            || id.is_empty()
            || !matches!(
                kind,
                "board" | "column" | "card" | "epic" | "label" | "checklist" | "checklistItem"
            )
            || (kind == "board" && id != cmd.board_id)
        {
            return Err(WriteError::Invalid);
        }
        wanted.push((kind, id, expected));
    }
    let matched: bool = sqlx::query_scalar(include_str!("../../../queries/check_versions.sql"))
        .bind(&cmd.board_id)
        .bind(Json(wanted))
        .fetch_one(&mut *db)
        .await?;
    if !matched {
        return Err(WriteError::VersionConflict(
            current_version(db, &cmd.board_id).await?,
        ));
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct Mutation {
    pub(super) versions: Vec<(String, i64)>,
    pub(super) detail: Option<Value>,
    pub(super) extras: serde_json::Map<String, Value>,
}

async fn rename(db: &mut SqliteConnection, cmd: &Command) -> Result<Mutation, WriteError> {
    let previous: String = sqlx::query_scalar("SELECT title FROM Board WHERE id=?")
        .bind(&cmd.board_id)
        .fetch_one(&mut *db)
        .await?;
    let title = cmd.action["title"]
        .as_str()
        .ok_or(WriteError::Invalid)?
        .trim();
    sqlx::query("UPDATE Board SET title=? WHERE id=?")
        .bind(title)
        .bind(&cmd.board_id)
        .execute(&mut *db)
        .await?;
    Ok(Mutation {
        detail: Some(json!({"changes":[{"field":"title","from":previous,"to":title}]})),
        ..Mutation::default()
    })
}

/// The action, receipt, ordered touches and visible board revision are a
/// single commit. Queue retries are answered directly from the stored result.
async fn record(
    db: &mut SqliteConnection,
    cmd: &Command,
    seq: i64,
    now: i64,
    change: Mutation,
) -> Reply {
    let version: i64 = sqlx::query_scalar(
        "UPDATE Board SET updatedAt=?, version=version+1, aggregateRevision=aggregateRevision+1
         WHERE id=? RETURNING version",
    )
    .bind(now)
    .bind(&cmd.board_id)
    .fetch_one(&mut *db)
    .await?;
    let mut touches = Vec::with_capacity(change.versions.len() + 1);
    let mut versions = serde_json::Map::new();
    let board = (format!("board:{}", cmd.board_id), version);
    for (key, n) in std::iter::once(board).chain(change.versions) {
        touches.push(key.clone());
        versions.insert(key, json!(n));
    }
    let mut response = Value::Object(change.extras);
    response["seq"] = json!(seq);
    response["versions"] = Value::Object(versions);
    let kind = cmd.action["type"].as_str().ok_or(WriteError::Invalid)?;
    sqlx::query(
        "INSERT INTO Command(id,boardId,actorId,actorType,apiTokenId,agentSessionId,seq,type,payload,result,touches,createdAt)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
    )
    .bind(&cmd.command_id).bind(&cmd.board_id).bind(&cmd.actor.user_id)
    .bind(cmd.actor.kind()).bind(&cmd.actor.token_id).bind(&cmd.actor.session_id).bind(seq).bind(kind).bind(Json(&cmd.action))
    .bind(Json(&response)).bind(Json(touches)).bind(now).execute(&mut *db).await?;
    if let Some(detail) = change.detail {
        sqlx::query("INSERT INTO CommandDetail(commandId,boardId,createdAt,data) VALUES(?,?,?,?)")
            .bind(&cmd.command_id)
            .bind(&cmd.board_id)
            .bind(now)
            .bind(Json(detail))
            .execute(&mut *db)
            .await?;
    }
    Ok(Receipt {
        response,
        replayed: false,
    })
}

async fn operation(db: &mut SqliteConnection, cmd: &Command) -> Result<Operation, WriteError> {
    // Resolve the destination from the board's live policy, even if its
    // workflow is disabled. Clients cannot label a Done creation as an edit.
    if cmd.action["type"] == "ADD_CARD" && cmd.actor.token_id.is_some() {
        let done: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM Board b, json_each(b.workflow,'$.doneColumnIds') cols
              WHERE b.id=? AND cols.value=?)",
        )
        .bind(&cmd.board_id)
        .bind(cmd.action["columnId"].as_str())
        .fetch_one(db)
        .await?;
        if done {
            return Ok(Operation::EnterDone);
        }
    }
    Ok(Operation::Edit)
}

pub(super) async fn apply(db: &mut SqliteConnection, mut cmd: Command) -> Reply {
    let now: i64 = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    prepare(&mut cmd, now)?;
    let op = operation(db, &cmd).await?;
    PolicyGate::check(db, &cmd.actor, Some(&cmd.board_id), op, now).await?;
    if let Some(receipt) = replay(db, &cmd).await? {
        return Ok(receipt);
    }
    check_version(db, &cmd).await?;
    let seq: i64 = sqlx::query_scalar(
        "UPDATE DesktopProfile SET commandSeq=commandSeq+1 WHERE id=1 AND commandSeq<? RETURNING commandSeq"
    ).bind(MAX_SAFE_INT).fetch_optional(&mut *db).await?.ok_or(WriteError::Exhausted)?;
    let change = match cmd.action["type"].as_str() {
        Some("RENAME_BOARD") => rename(db, &cmd).await?,
        Some("ADD_CARD") => super::create::apply(db, &cmd, now).await?,
        _ => return Err(WriteError::Unsupported),
    };
    record(db, &cmd, seq, now, change).await
}
