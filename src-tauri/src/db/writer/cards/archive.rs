//! Only the writer's unpaired archive history can prove an older origin.
//! A client-supplied inverse flag authorizes neither a move nor a timestamp.
use super::{Card, Command, Mutation, WriteError};
use crate::db::writer::command::current_version;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

async fn opposite(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &Card,
    edge: &Value,
) -> Result<Option<Value>, WriteError> {
    // Bound the walk to the UI's 50 history steps and their inverses. Stop
    // at a different principal, a recreation or a missing piece of evidence.
    let events=sqlx::query_as::<_,(bool,String,Option<Json<Value>>)>(
        "SELECT c.actorId=?3 AND c.apiTokenId IS ?4 AND c.agentSessionId IS ?5 AND c.actorType=?6,
                c.type,d.data->'archive'
         FROM CommandCardTouch t
         CROSS JOIN Command c ON c.seq=t.seq AND c.boardId=t.boardId AND c.createdAt=t.createdAt
         LEFT JOIN CommandDetail d ON d.commandId=c.id AND d.boardId=c.boardId AND d.createdAt=c.createdAt
         WHERE t.boardId=?1 AND t.touch='card:'||?2
          AND c.type IN ('ARCHIVE_CARD','UNARCHIVE_CARD','ARCHIVE_COLUMN_CARDS','RESTORE_CARD',
                 'ADD_CARD','DUPLICATE_CARD','RESTORE_COLUMN_CARDS','RESTORE_COLUMN','DUPLICATE_COLUMN')
         ORDER BY t.seq DESC LIMIT 101"
    ).bind(&cmd.board_id).bind(&card.id).bind(&cmd.actor.user_id)
        .bind(&cmd.actor.token_id).bind(&cmd.actor.session_id).bind(cmd.actor.kind())
        .fetch_all(db).await?;
    let mut pending: Vec<(String, Value)> = Vec::new();
    for (same, kind, data) in events {
        let Some(Json(saved)) = data else {
            return Ok(None);
        };
        if !same
            || !matches!(kind.as_str(), "ARCHIVE_CARD" | "UNARCHIVE_CARD")
            || !saved["edge"].is_object()
        {
            return Ok(None);
        }
        if pending
            .last()
            .is_some_and(|(k, e)| k != &kind && *e == saved["edge"])
        {
            pending.pop();
        } else if saved["inverse"] == true {
            pending.push((kind, saved["edge"].clone()));
        } else {
            return Ok((pending.is_empty()
                && cmd.action["type"] != kind
                && saved["edge"] == *edge)
                .then_some(saved));
        }
    }
    Ok(None)
}

pub(super) async fn record(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &Card,
    edge: Value,
    result: &mut Mutation,
) -> Result<i64, WriteError> {
    let must_prove = cmd.action["type"] == "ARCHIVE_CARD" && edge["from"] != card.column_id;
    let previous = if must_prove || cmd.action.get("cardUpdatedAt").is_some() {
        opposite(db, cmd, card, &edge).await?
    } else {
        None
    };
    if must_prove && previous.is_none() {
        return Err(WriteError::VersionConflict(
            current_version(db, &cmd.board_id).await?,
        ));
    }
    let at = cmd.action["at"].as_i64().ok_or(WriteError::Corrupt)?;
    // Only restore an actual stored stamp while the prior write still owns
    // the current one. A touch or an intervening edit must survive.
    let stamp = previous
        .as_ref()
        .and_then(|v| {
            (v["after"].as_i64() == Some(card.updated_at)
                && v["before"] == cmd.action["cardUpdatedAt"])
                .then(|| v["before"].as_i64())
                .flatten()
        })
        .unwrap_or(at);
    result.detail = Some(json!({"archive":{"inverse":previous.is_some(),"edge":edge,
        "before":card.updated_at,"after":stamp}}));
    Ok(stamp)
}
