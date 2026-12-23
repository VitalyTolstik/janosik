//! ADD_CARD runs inside the writer's existing transaction.

use super::{
    command::{current_version, Mutation},
    Command, WriteError,
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

// Keep these in sync with shared/src/store/validate.ts and types/kanban.ts.
const CARDS_PER_COLUMN: usize = 1_000;
const LABELS_PER_CARD: usize = 20;

fn trim(value: &str) -> &str {
    // ECMAScript trims the byte order mark but keeps the next-line character.
    value.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}

fn text(value: &Value, max: usize) -> Result<&str, WriteError> {
    value
        .as_str()
        .filter(|s| !trim(s).is_empty() && s.encode_utf16().count() <= max)
        .ok_or(WriteError::Invalid)
}

fn id(value: &Value) -> Result<&str, WriteError> {
    let id = text(value, 128)?;
    if id == "__proto__" {
        return Err(WriteError::Invalid);
    }
    Ok(id)
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let input = &cmd.action;
    let card = id(&input["newCardId"])?;
    // The full card is fetched through one URL path segment.
    if matches!(card, "." | "..") || card.contains(['/', '\\', '\0']) {
        return Err(WriteError::Invalid);
    }
    let mut action = json!({
        "type":"ADD_CARD", "boardId":cmd.board_id, "at":at,
        "newCardId":card, "columnId":id(&input["columnId"])?,
        "title":text(&input["title"], 300)?
    });
    if !input["commandId"].is_null() {
        action["commandId"] = json!(id(&input["commandId"])?);
    }
    if let Some(epic) = input.get("epicId") {
        if !epic.is_null() {
            id(epic)?;
        }
        action["epicId"] = epic.clone();
    }
    if !input["atIndex"].is_null() {
        let index = input["atIndex"].as_u64().ok_or(WriteError::Invalid)?;
        action["atIndex"] = json!(index);
    }
    for (field, max) in [
        ("labelIds", LABELS_PER_CARD),
        ("activityIds", CARDS_PER_COLUMN),
    ] {
        if let Some(value) = input.get(field) {
            let ids = value
                .as_array()
                .filter(|v| v.len() <= max)
                .ok_or(WriteError::Invalid)?;
            for (index, item) in ids.iter().enumerate() {
                id(item)?;
                if field == "labelIds" && ids[..index].contains(item) {
                    return Err(WriteError::Invalid);
                }
            }
            action[field] = value.clone();
        }
    }
    // A redo needs a retained row and its original key. Never treat it as a new card.
    if !input["redo"].is_null() {
        if input["redo"] != false {
            return Err(WriteError::Invalid);
        }
        action["redo"] = json!(false);
    }
    cmd.action = action;
    Ok(())
}

async fn make_room(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    card: &str,
    index: Option<u64>,
) -> Result<i64, WriteError> {
    let (wip, count, taken): (Option<i64>, i64, bool) = sqlx::query_as(
        "SELECT c.wipLimit,
            (SELECT count(*) FROM Card WHERE columnId=c.id AND archivedAt IS NULL AND deletedAt IS NULL),
            EXISTS(SELECT 1 FROM Card WHERE id=?)
         FROM [Column] c WHERE c.id=? AND c.boardId=? AND c.deletedAt IS NULL",
    )
    .bind(card)
    .bind(column)
    .bind(board)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::Invalid)?;
    if taken {
        return Err(WriteError::IdConflict(current_version(db, board).await?));
    }
    if count >= CARDS_PER_COLUMN as i64 || wip.is_some_and(|limit| count >= limit) {
        return Err(WriteError::Wip(
            column.to_owned(),
            current_version(db, board).await?,
        ));
    }
    let position = index.map_or(count, |i| i.min(count as u64) as i64);
    // Use the reader's ordering even when imported positions have gaps or ties.
    // Reordering a neighbor must preserve its edit timestamp and version.
    sqlx::query(
        "WITH ranked AS (
           SELECT id, row_number() OVER (ORDER BY position,id)-1 AS idx
           FROM Card WHERE columnId=?1 AND archivedAt IS NULL AND deletedAt IS NULL
         )
         UPDATE Card SET position=r.idx+(r.idx>=?2) FROM ranked r
         WHERE Card.id=r.id AND Card.position<>r.idx+(r.idx>=?2)",
    )
    .bind(column)
    .bind(position)
    .execute(&mut *db)
    .await?;
    Ok(position)
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let card = action["newCardId"].as_str().ok_or(WriteError::Invalid)?;
    let column = action["columnId"].as_str().ok_or(WriteError::Invalid)?;
    let title = trim(action["title"].as_str().ok_or(WriteError::Invalid)?);
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let epic = action["epicId"].as_str();
    let position = make_room(db, &cmd.board_id, column, card, action["atIndex"].as_u64()).await?;
    let column_version: i64 = sqlx::query_scalar(
        "UPDATE [Column] SET version=version+1 WHERE id=? AND boardId=? RETURNING version",
    )
    .bind(column)
    .bind(&cmd.board_id)
    .fetch_one(&mut *db)
    .await?;
    let mut result = Mutation::default();
    result
        .versions
        .push((format!("column:{column}"), column_version));
    result.versions.push((format!("card:{card}"), 1));
    if let Some(epic_id) = epic {
        let (epic_title, version): (String, i64) = sqlx::query_as(
            "UPDATE Epic SET version=version+1
             WHERE id=? AND boardId=? AND deletedAt IS NULL AND status='active'
             RETURNING title,version",
        )
        .bind(epic_id)
        .bind(&cmd.board_id)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(WriteError::Invalid)?;
        result.versions.push((format!("epic:{epic_id}"), version));
        result.detail = Some(json!({
            "detail":title, "changes":[{"field":"epic","from":null,"to":epic_title}]
        }));
    }
    let Some((prefix, number)) = sqlx::query_as::<_, (String, i64)>(
        "UPDATE BoardCardKeyNamespace SET lastNumber=lastNumber+1,updatedAt=?
         WHERE boardId=? AND backfillCompletedAt IS NOT NULL AND lastNumber<?
         RETURNING prefix,lastNumber",
    )
    .bind(now)
    .bind(&cmd.board_id)
    .bind(i32::MAX)
    .fetch_optional(&mut *db)
    .await?
    else {
        let backfilling: bool = sqlx::query_scalar(
            "SELECT backfillCompletedAt IS NULL AND lastNumber<? FROM BoardCardKeyNamespace WHERE boardId=?",
        )
        .bind(i32::MAX)
        .bind(&cmd.board_id)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(WriteError::Corrupt)?;
        return Err(if backfilling {
            WriteError::CardKeysBackfilling
        } else {
            WriteError::Exhausted
        });
    };
    let key = format!("{prefix}-{number:03}");
    sqlx::query(
        "INSERT INTO Card(id,columnId,epicId,title,position,issueKey,lastActorId,createdAt,updatedAt,
                          version,acceptanceCriteria,definitionOfDone)
         VALUES(?,?,?,?,?,?,?,?,?,1,'[]','[]')",
    )
    .bind(card)
    .bind(column)
    .bind(epic)
    .bind(title)
    .bind(position)
    .bind(&key)
    .bind(&cmd.actor.user_id)
    .bind(at)
    .bind(at)
    .execute(&mut *db)
    .await?;
    if let Some(labels) = action["labelIds"].as_array() {
        for (index, label) in labels.iter().enumerate() {
            let inserted = sqlx::query(
                "INSERT INTO CardLabel(cardId,labelId,position)
                 SELECT ?,id,? FROM Label WHERE id=? AND boardId=? AND deletedAt IS NULL",
            )
            .bind(card)
            .bind(index as i64)
            .bind(label.as_str().ok_or(WriteError::Invalid)?)
            .bind(&cmd.board_id)
            .execute(&mut *db)
            .await?;
            if inserted.rows_affected() != 1 {
                return Err(WriteError::InvalidLabel(index));
            }
        }
    }
    result
        .extras
        .insert("issueKeys".into(), json!({ (card): key }));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::writer::Actor;

    fn command() -> Command {
        Command {
            actor: Actor {
                user_id: "owner".into(),
                token_id: None,
                session_id: None,
            },
            board_id: "board".into(),
            command_id: "key".into(),
            action: json!({
                "type":"ADD_CARD", "columnId":"col", "newCardId":"new", "title":" Title ",
                "actorId":"other", "boardId":"other", "at":3, "inverse":true,
                "issueKey":"BAD-001", "boardUpdatedAt":1, "cardActivity":[],
                "activityIds":["a"], "labelIds":["b","a"], "epicId":null, "atIndex":null
            }),
            if_match: None,
            if_match_versions: Default::default(),
        }
    }

    #[test]
    fn only_validated_create_fields_reach_the_log() {
        let mut cmd = command();
        prepare(&mut cmd, 9).unwrap();
        assert_eq!(
            cmd.action,
            json!({
                "type":"ADD_CARD", "columnId":"col", "newCardId":"new", "title":" Title ",
                "boardId":"board", "at":9, "activityIds":["a"], "labelIds":["b","a"], "epicId":null
            })
        );
    }

    #[test]
    fn validate_raw_utf16_lengths_ids_and_collection_bounds() {
        let mut cmd = command();
        cmd.action["title"] = json!("😀".repeat(150));
        cmd.action["newCardId"] = json!("😀".repeat(64));
        cmd.action["activityIds"] = json!(vec!["a"; 1_000]);
        prepare(&mut cmd, 9).unwrap();

        for (field, invalid) in [
            ("title", json!("\u{feff}")),
            ("title", json!(format!(" {}", "😀".repeat(150)))),
            ("newCardId", json!("😀".repeat(65))),
            ("newCardId", json!(".")),
            ("newCardId", json!("..")),
            ("newCardId", json!("x/y")),
            ("newCardId", json!("x\\y")),
            ("newCardId", json!("x\0y")),
            ("epicId", json!("__proto__")),
            ("atIndex", json!(-1)),
            ("atIndex", json!(0.5)),
            ("redo", json!(true)),
            ("activityIds", json!(vec!["a"; 1_001])),
            ("activityIds", json!([""])),
            ("labelIds", Value::Null),
            (
                "labelIds",
                json!((0..21).map(|i| i.to_string()).collect::<Vec<_>>()),
            ),
        ] {
            let mut cmd = command();
            cmd.action[field] = invalid;
            assert!(
                matches!(prepare(&mut cmd, 9), Err(WriteError::Invalid)),
                "{field}"
            );
        }
    }
}
