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
    let at = if now.abs_diff(at) > 300_000 { now } else { at };
    if cmd.action["type"] != "RENAME_BOARD" {
        return Err(WriteError::Invalid);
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
        return Err(WriteError::IdConflict);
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
        let latest: i64 =
            sqlx::query_scalar("SELECT coalesce(max(seq),0) FROM Command WHERE boardId=?")
                .bind(&cmd.board_id)
                .fetch_one(&mut *db)
                .await?;
        if expected != latest {
            return Err(WriteError::VersionConflict);
        }
    }
    for (key, expected) in &cmd.if_match_versions {
        if key.strip_prefix("board:") != Some(cmd.board_id.as_str()) || *expected < 0 {
            return Err(WriteError::Invalid);
        }
        let current: i64 = sqlx::query_scalar("SELECT version FROM Board WHERE id=?")
            .bind(&cmd.board_id)
            .fetch_one(&mut *db)
            .await?;
        if *expected != current {
            return Err(WriteError::VersionConflict);
        }
    }
    Ok(())
}

async fn rename(db: &mut SqliteConnection, cmd: &Command, seq: i64, now: i64) -> Reply {
    let previous: String = sqlx::query_scalar("SELECT title FROM Board WHERE id=?")
        .bind(&cmd.board_id)
        .fetch_one(&mut *db)
        .await?;
    let title = cmd.action["title"]
        .as_str()
        .ok_or(WriteError::Invalid)?
        .trim();
    let version: i64 = sqlx::query_scalar(
        "UPDATE Board SET title=?, updatedAt=?, version=version+1, aggregateRevision=aggregateRevision+1
         WHERE id=? RETURNING version",
    ).bind(title).bind(now).bind(&cmd.board_id).fetch_one(&mut *db).await?;
    let key = format!("board:{}", cmd.board_id);
    let response = json!({"seq":seq, "versions":{(key.clone()):version}});
    let changes = json!({"changes":[{"field":"title","from":previous,"to":title}]});
    sqlx::query(
        "INSERT INTO Command(id,boardId,actorId,actorType,apiTokenId,agentSessionId,seq,type,payload,result,touches,createdAt)
         VALUES(?,?,?,?,?,?,?,'RENAME_BOARD',?,?,?,?)"
    )
    .bind(&cmd.command_id).bind(&cmd.board_id).bind(&cmd.actor.user_id)
    .bind(cmd.actor.kind()).bind(&cmd.actor.token_id).bind(&cmd.actor.session_id).bind(seq).bind(Json(&cmd.action))
    .bind(Json(&response)).bind(Json([key])).bind(now).execute(&mut *db).await?;
    sqlx::query("INSERT INTO CommandDetail(commandId,boardId,createdAt,data) VALUES(?,?,?,?)")
        .bind(&cmd.command_id)
        .bind(&cmd.board_id)
        .bind(now)
        .bind(Json(changes))
        .execute(&mut *db)
        .await?;
    Ok(Receipt {
        response,
        replayed: false,
    })
}

pub(super) async fn apply(db: &mut SqliteConnection, mut cmd: Command) -> Reply {
    let now: i64 = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    prepare(&mut cmd, now)?;
    // The only implemented action is RENAME_BOARD, a worker edit.
    PolicyGate::check(db, &cmd.actor, Some(&cmd.board_id), Operation::Edit, now).await?;
    if let Some(receipt) = replay(db, &cmd).await? {
        return Ok(receipt);
    }
    check_version(db, &cmd).await?;
    let seq: i64 = sqlx::query_scalar(
        "UPDATE DesktopProfile SET commandSeq=commandSeq+1 WHERE id=1 AND commandSeq<? RETURNING commandSeq"
    ).bind(MAX_SAFE_INT).fetch_optional(&mut *db).await?.ok_or(WriteError::Exhausted)?;
    rename(db, &cmd, seq, now).await
}
