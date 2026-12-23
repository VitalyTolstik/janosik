//! Epic membership stays on the card across a soft delete. Only a fresh
//! identity consumes a board number. A retry or restore keeps the first one.
mod edit;
#[cfg(test)]
mod tests;
mod validation;

use super::{
    command::{current_version, Mutation},
    input::{id, trim},
    Command, WriteError, MAX_SAFE_INT,
};
use crate::policy::{Operation, PolicyGate};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

const EPICS_PER_BOARD: i64 = 200;

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    validation::prepare(cmd, at)
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let a = &cmd.action;
    let at = a["at"].as_i64().ok_or(WriteError::Invalid)?;
    // PolicyGate resolved the single active local user, including for agent calls.
    if a["ownerId"]
        .as_str()
        .is_some_and(|owner| owner != cmd.actor.user_id)
    {
        return Err(WriteError::Invalid);
    }
    match a["type"].as_str() {
        Some("ADD_EPIC" | "RESTORE_EPIC") => insert(db, cmd, at, now).await,
        Some("SET_CARD_EPIC") => assign(db, cmd, at).await,
        Some("DELETE_EPIC") => delete(db, &cmd.board_id, id(&a["epicId"])?, at).await,
        Some("UPDATE_EPIC" | "SET_EPIC_STATUS") => edit::apply(db, cmd, at).await,
        _ => Err(WriteError::Unsupported),
    }
}

fn changed(key: &str, version: i64, detail: Value) -> Mutation {
    Mutation {
        versions: vec![(format!("epic:{key}"), version)],
        detail: Some(detail),
        ..Mutation::default()
    }
}

async fn insert(
    db: &mut SqliteConnection,
    cmd: &Command,
    at: i64,
    now: i64,
) -> Result<Mutation, WriteError> {
    let board = &cmd.board_id;
    let epic = &cmd.action["epic"];
    let key = id(&epic["id"])?;
    let owner = epic["ownerId"].as_str();
    let retained: Option<(bool, bool, i64, Option<String>)> = sqlx::query_as(
        "SELECT boardId=?,deletedAt IS NOT NULL,issueNumber,ownerId FROM Epic WHERE id=?",
    )
    .bind(board)
    .bind(key)
    .fetch_optional(&mut *db)
    .await?;
    let restore = cmd.action["type"] == "RESTORE_EPIC";
    let prior = match retained {
        Some((true, true, number, previous)) => {
            if !restore {
                // A redo also revives a row, so ADD cannot bypass restore policy.
                PolicyGate::check(db, &cmd.actor, Some(board), Operation::Restore, now).await?;
            }
            if owner.is_some_and(|user| user != cmd.actor.user_id)
                && !(restore && owner == previous.as_deref())
            {
                return Err(WriteError::Invalid);
            }
            Some(number)
        }
        None if restore => return Err(WriteError::RestoreTargetMissing),
        Some(_) => return Err(WriteError::IdConflict(current_version(db, board).await?)),
        None if owner.is_some_and(|user| user != cmd.actor.user_id) => {
            return Err(WriteError::Invalid)
        }
        None => None,
    };
    let (title, version, number): (String, i64, i64) = if restore {
        // Summary snapshots omit the body and can predate the final edit.
        // Restore the retained row, never a client-supplied snapshot.
        sqlx::query_as(
            "UPDATE Epic SET deletedAt=NULL,version=version+1
             WHERE id=? AND boardId=? AND deletedAt IS NOT NULL RETURNING title,version,issueNumber",
        )
        .bind(key)
        .bind(board)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(WriteError::RestoreTargetMissing)?
    } else {
        let (count, position, highest): (i64, i64, i64) = sqlx::query_as(
            "SELECT count(*) FILTER(WHERE deletedAt IS NULL),
                    min(2147483647,coalesce(max(position) FILTER(WHERE deletedAt IS NULL),-1)+1),
                    coalesce(max(issueNumber),0) FROM Epic WHERE boardId=?",
        )
        .bind(board)
        .fetch_one(&mut *db)
        .await?;
        if count >= EPICS_PER_BOARD {
            return Err(WriteError::Wip(
                String::new(),
                current_version(db, board).await?,
            ));
        }
        // An ADD after undo revives the same identity, including its number.
        let number = match prior {
            Some(number) => number,
            None => sqlx::query_scalar(
                "UPDATE Board SET lastEpicNumber=max(lastEpicNumber,?2)+1
                 WHERE id=?1 AND max(lastEpicNumber,?2)<?3 RETURNING lastEpicNumber",
            )
            .bind(board)
            .bind(highest)
            .bind(MAX_SAFE_INT)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::Exhausted)?,
        };
        sqlx::query_as(
            "INSERT INTO Epic(id,boardId,issueNumber,position,title,description,status,ownerId,
                              startDate,dueDate,createdAt,updatedAt,completedAt)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11,iif(?7='completed',?11,NULL))
             ON CONFLICT(id) DO UPDATE SET position=excluded.position,title=excluded.title,
                description=excluded.description,status=excluded.status,ownerId=excluded.ownerId,
                startDate=excluded.startDate,dueDate=excluded.dueDate,createdAt=excluded.createdAt,
                updatedAt=excluded.updatedAt,completedAt=excluded.completedAt,
                deletedAt=NULL,version=Epic.version+1
             WHERE Epic.boardId=excluded.boardId AND Epic.deletedAt IS NOT NULL
             RETURNING title,version,issueNumber",
        )
        .bind(key)
        .bind(board)
        .bind(number)
        .bind(position)
        .bind(trim(epic["title"].as_str().ok_or(WriteError::Invalid)?))
        .bind(epic["description"].as_str())
        .bind(epic["status"].as_str())
        .bind(owner)
        .bind(epic["startDate"].as_i64())
        .bind(epic["dueDate"].as_i64())
        .bind(at)
        .fetch_one(db)
        .await?
    };
    let mut result = changed(
        key,
        version,
        json!({
            "detail":title,"changes":[{"field":"epic","from":null,"to":title}]
        }),
    );
    result
        .extras
        .insert("epicIssueNumbers".into(), json!({ (key):number }));
    Ok(result)
}

async fn delete(
    db: &mut SqliteConnection,
    board: &str,
    key: &str,
    at: i64,
) -> Result<Mutation, WriteError> {
    let Some((title, version)) = sqlx::query_as::<_, (String, i64)>(
        "UPDATE Epic SET deletedAt=?,version=version+1
         WHERE id=? AND boardId=? AND deletedAt IS NULL RETURNING title,version",
    )
    .bind(at)
    .bind(key)
    .bind(board)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.epicId=? AND c.boardId=? AND c.deletedAt IS NULL
           AND k.deletedAt IS NULL AND k.archivedAt IS NULL",
    )
    .bind(key)
    .bind(board)
    .fetch_one(db)
    .await?;
    let kept = if count == 1 {
        "card keeps its column"
    } else {
        "cards keep their columns"
    };
    Ok(changed(
        key,
        version,
        json!({
            "detail":format!("{title} ({count} {kept})"),
            "changes":[{"field":"epic","from":title,"to":null}]
        }),
    ))
}

async fn assign(db: &mut SqliteConnection, cmd: &Command, at: i64) -> Result<Mutation, WriteError> {
    let board = &cmd.board_id;
    let card = id(&cmd.action["cardId"])?;
    let target = cmd.action["epicId"].as_str();
    let current: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT k.title,e.id,CASE WHEN e.deletedAt IS NULL THEN e.title END
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=c.boardId
         WHERE c.boardId=? AND k.id=? AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    )
    .bind(board)
    .bind(card)
    .fetch_optional(&mut *db)
    .await?;
    let Some((title, previous, from)) = current else {
        return Ok(Mutation::noop());
    };
    if previous.as_deref() == target {
        return Ok(Mutation::noop());
    }
    let to = match target {
        None => None,
        Some(key) => Some(
            sqlx::query_scalar::<_, String>(
                "SELECT title FROM Epic WHERE id=? AND boardId=?
                 AND deletedAt IS NULL AND status='active'",
            )
            .bind(key)
            .bind(board)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::Invalid)?,
        ),
    };
    let version = sqlx::query_scalar(
        "UPDATE Card SET epicId=?,updatedAt=?,lastActorId=?,version=version+1
         WHERE id=? RETURNING version",
    )
    .bind(target)
    .bind(at)
    .bind(&cmd.actor.user_id)
    .bind(card)
    .fetch_one(db)
    .await?;
    Ok(Mutation {
        versions: vec![(format!("card:{card}"), version)],
        touches: previous
            .as_deref()
            .into_iter()
            .chain(target)
            .map(|id| format!("epic:{id}"))
            .collect(),
        detail: Some(json!({"detail":title,"changes":[{"field":"epic","from":from,"to":to}]})),
        ..Mutation::default()
    })
}
