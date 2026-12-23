use super::{changed, id, trim, Command, Mutation, WriteError};
use crate::db::writer::cards::edit::{dates, Change};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    at: i64,
) -> Result<Mutation, WriteError> {
    let patch = &cmd.action;
    let key = id(&patch["epicId"])?;
    let Some(Json(before)) = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_object('title',title,'description',description,'ownerId',ownerId,
            'status',status,'startDate',startDate,'dueDate',dueDate,'completedAt',completedAt)
         FROM Epic WHERE id=? AND boardId=? AND deletedAt IS NULL",
    )
    .bind(key)
    .bind(&cmd.board_id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };

    let mut after = before.clone();
    if patch["type"] == "SET_EPIC_STATUS" {
        if patch["status"] == before["status"] {
            return Ok(Mutation::noop());
        }
        after["status"] = patch["status"].clone();
        after["completedAt"] = if patch["status"] == "completed" {
            json!(at)
        } else {
            Value::Null
        };
    } else {
        if let Some(title) = patch["title"].as_str() {
            after["title"] = json!(trim(title));
        }
        for field in ["description", "ownerId", "startDate", "dueDate"] {
            if let Some(value) = patch.get(field) {
                after[field] = value.clone();
            }
        }
        if after == before {
            return Ok(Mutation::noop());
        }
    }

    let detail = details(db, &before, &after).await?;
    let version = sqlx::query_scalar(
        "UPDATE Epic SET title=?,description=?,ownerId=?,status=?,startDate=?,dueDate=?,
            completedAt=?,updatedAt=?,version=version+1
         WHERE id=? AND boardId=? AND deletedAt IS NULL RETURNING version",
    )
    .bind(after["title"].as_str())
    .bind(after["description"].as_str())
    .bind(after["ownerId"].as_str())
    .bind(after["status"].as_str())
    .bind(after["startDate"].as_i64())
    .bind(after["dueDate"].as_i64())
    .bind(after["completedAt"].as_i64())
    .bind(at)
    .bind(key)
    .bind(&cmd.board_id)
    .fetch_one(db)
    .await?;
    Ok(changed(key, version, detail))
}

async fn details(
    db: &mut SqliteConnection,
    before: &Value,
    after: &Value,
) -> Result<Value, WriteError> {
    let mut days = Vec::new();
    for (field, label) in [("startDate", "epicStart"), ("dueDate", "epicDue")] {
        if before[field] != after[field] {
            let mut change = dates(db, before[field].as_i64(), after[field].as_i64()).await?
                ["changes"][0]
                .take();
            change["field"] = json!(label);
            days.push(change);
        }
    }
    let render = |limit| {
        let mut changes = Vec::new();
        for (key, field) in [
            ("title", "epicTitle"),
            ("description", "epicDescription"),
            ("ownerId", "epicOwner"),
            ("status", "epicStatus"),
        ] {
            if before[key] != after[key] {
                changes.push(
                    Change {
                        field,
                        from: before[key].as_str(),
                        to: after[key].as_str(),
                    }
                    .snapshot(limit),
                );
            }
        }
        changes.extend_from_slice(&days);
        json!({"detail":after["title"],"changes":changes})
    };
    let detail = render(1_024);
    if serde_json::to_vec(&detail)
        .map_err(|_| WriteError::Corrupt)?
        .len()
        > 16 * 1_024
    {
        return Ok(render(512));
    }
    Ok(detail)
}
