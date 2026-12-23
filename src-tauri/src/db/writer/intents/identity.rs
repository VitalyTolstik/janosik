//! Retry identity is the client's intent, not the action derived from today's
//! card placement. The fingerprint lives only in the private command detail.
use super::{command, Command, Intent, Kind, Operation, PolicyGate, Receipt, WriteError};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{types::Json, SqliteConnection};

// Struct field order matches JSON.stringify in CardIntentsService. Validated
// values are strings and safe integers, so there are no nested keys to sort.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Fingerprint<'a> {
    schema_version: u8,
    #[serde(rename = "type")]
    kind: &'static str,
    board_id: &'a str,
    card_id: &'a str,
    actor_id: &'a str,
    fields: Fields<'a>,
}

#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
enum Fields<'a> {
    Patch {
        title: Field<'a>,
        description: Field<'a>,
        expected_description: Field<'a>,
    },
    Move {
        to_column_id: Field<'a>,
        position: Field<'a>,
    },
}

#[derive(Serialize)]
struct Field<'a> {
    present: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<&'a Value>,
}

pub(super) fn fingerprint(intent: &Intent) -> Result<String, WriteError> {
    let field = |key: &str| {
        let value = intent.body.get(key);
        Field {
            present: value.is_some(),
            value,
        }
    };
    let fields = match intent.operation {
        Kind::Patch => Fields::Patch {
            title: field("title"),
            description: field("description"),
            expected_description: field("expectedDescription"),
        },
        Kind::Move => Fields::Move {
            to_column_id: field("toColumnId"),
            position: field("position"),
        },
    };
    let bytes = serde_json::to_vec(&Fingerprint {
        schema_version: 1,
        kind: intent.operation.action(),
        board_id: &intent.board_id,
        card_id: &intent.card_id,
        actor_id: &intent.actor.user_id,
        fields,
    })
    .map_err(|_| WriteError::Invalid)?;
    Ok(format!("v2:{}", hex::encode(Sha256::digest(bytes))))
}

pub(super) async fn replay(
    db: &mut SqliteConnection,
    cmd: &mut Command,
    fingerprint: &str,
    now: i64,
) -> Result<Option<Receipt>, WriteError> {
    let Some((board, created)) =
        sqlx::query_as::<_, (String, i64)>("SELECT boardId,createdAt FROM CommandKey WHERE id=?")
            .bind(&cmd.command_id)
            .fetch_optional(&mut *db)
            .await?
    else {
        return Ok(None);
    };
    if board != cmd.board_id {
        return Err(WriteError::IdConflict(
            command::current_version(db, &cmd.board_id).await?,
        ));
    }
    // A bare v1 digest proves the same fields. A direct command has no
    // fingerprint and cannot prove an omitted field or compare-and-set.
    let bare = fingerprint.strip_prefix("v2:").ok_or(WriteError::Corrupt)?;
    let (Json(action), Json(response)) = sqlx::query_as::<_, (Json<Value>, Json<Value>)>(
        "SELECT c.payload,c.result FROM Command c JOIN CommandDetail d
           ON d.commandId=c.id AND d.createdAt=c.createdAt AND d.boardId=c.boardId
         WHERE c.id=?1 AND c.createdAt=?2 AND c.boardId=?3
           AND c.actorId=?4 AND c.actorType=?5 AND c.apiTokenId IS ?6 AND c.agentSessionId IS ?7
           AND json_extract(d.data,'$.intentFingerprint') IN (?8,?9)",
    )
    .bind(&cmd.command_id)
    .bind(created)
    .bind(&cmd.board_id)
    .bind(&cmd.actor.user_id)
    .bind(cmd.actor.kind())
    .bind(&cmd.actor.token_id)
    .bind(&cmd.actor.session_id)
    .bind(fingerprint)
    .bind(bare)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::IdentityConflict)?;
    if action["type"] != cmd.action["type"]
        || action["cardId"] != cmd.action["cardId"]
        || action["boardId"] != cmd.board_id
    {
        return Err(WriteError::IdentityConflict);
    }
    if response["seq"].as_i64().is_none() || !response["versions"].is_object() {
        return Err(WriteError::Corrupt);
    }
    cmd.action = action;
    // Re-check the actual saved destination even if the card moved since.
    let op = command::operation(db, cmd).await?;
    if op != Operation::Edit {
        let _access = PolicyGate::authorize(db, &cmd.actor, Some(&cmd.board_id), op, now).await?;
    }
    Ok(Some(Receipt {
        response,
        replayed: true,
    }))
}

/// A no-op needs a fingerprint too. Preserve any display changes the
/// command writer already recorded in this transaction.
pub(super) async fn record(
    db: &mut SqliteConnection,
    board: &str,
    key: &str,
    now: i64,
    fingerprint: &str,
) -> Result<(), WriteError> {
    let changed = sqlx::query(
        "INSERT INTO CommandDetail(commandId,boardId,createdAt,data)
         VALUES(?1,?2,?3,json_object('intentFingerprint',?4))
         ON CONFLICT(commandId,createdAt) DO UPDATE
         SET data=json_set(CommandDetail.data,'$.intentFingerprint',?4)
         WHERE CommandDetail.boardId=excluded.boardId",
    )
    .bind(key)
    .bind(board)
    .bind(now)
    .bind(fingerprint)
    .execute(db)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(WriteError::Corrupt);
    }
    Ok(())
}
