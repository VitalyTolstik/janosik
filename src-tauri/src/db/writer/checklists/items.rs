use super::*;

async fn insert(
    db: &mut SqliteConnection,
    cmd: &Command,
    list: &str,
    restore: bool,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let key = if restore {
        id(&action["item"]["id"])?
    } else {
        id(&action["newItemId"])?
    };
    let existing: Option<(bool, bool, String, i64)> = sqlx::query_as(
        "SELECT checklistId=?,deletedAt IS NOT NULL,text,version FROM ChecklistItem WHERE id=?",
    )
    .bind(list)
    .bind(key)
    .fetch_optional(&mut *db)
    .await?;
    let retained = match (restore || action["redo"] == true, existing) {
        (true, Some((true, true, text, version))) => Some((text, version)),
        (true, _) => return Err(WriteError::RestoreTargetMissing),
        (false, None) => None,
        (false, Some((true, false, ..))) => return Ok(Mutation::noop()),
        (false, _) => {
            return Err(WriteError::IdConflict(
                current_version(db, &cmd.board_id).await?,
            ))
        }
    };
    let mut order: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM ChecklistItem WHERE checklistId=? AND deletedAt IS NULL ORDER BY position,id"
    ).bind(list).fetch_all(&mut *db).await?;
    if order.len() >= ITEM_LIMIT {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, &cmd.board_id).await?,
        ));
    }
    let mut result = Mutation::default();
    if let Some((raw, version)) = retained {
        let saved = deletion(db, &cmd.board_id, "DELETE_CHECKLIST_ITEM", key, version).await?;
        order.insert(saved.index.min(order.len()), key.to_owned());
        // Restore versions all live siblings. Redo of an add reuses the saved
        // slot but increments only the revived item, like the initial write.
        let rows: Vec<(String, i64)> = sqlx::query_as(
            "UPDATE ChecklistItem AS i SET position=j.key,deletedAt=NULL,version=version+iif(?1 OR i.id=?2,1,0)
             FROM json_each(?3) j WHERE i.checklistId=?4 AND i.id=j.value
               AND (i.deletedAt IS NULL OR i.id=?2) AND (?1 OR i.id=?2 OR i.position<>j.key)
             RETURNING id,version",
        )
        .bind(restore)
        .bind(key)
        .bind(Json(&order))
        .bind(list)
        .fetch_all(db)
        .await?;
        result.versions = rows
            .into_iter()
            .filter(|(id, _)| restore || id == key)
            .map(|(id, version)| (format!("checklistItem:{id}"), version))
            .collect();
        result.versions.sort_unstable();
        result.detail = Some(if restore {
            json!({"detail":raw})
        } else {
            change("checklistItem", None, Some(&raw))
        });
    } else {
        let raw = text(&action["text"], 500)?;
        sqlx::query(
            "UPDATE ChecklistItem AS i SET position=j.key FROM json_each(?) j
             WHERE i.checklistId=? AND i.deletedAt IS NULL AND i.id=j.value AND i.position<>j.key",
        )
        .bind(Json(&order))
        .bind(list)
        .execute(&mut *db)
        .await?;
        sqlx::query("INSERT INTO ChecklistItem(id,checklistId,text,position) VALUES(?,?,?,?)")
            .bind(key)
            .bind(list)
            .bind(trim(raw))
            .bind(order.len() as i64)
            .execute(db)
            .await?;
        result.versions.push((format!("checklistItem:{key}"), 0));
        result.detail = Some(change("checklistItem", None, Some(raw)));
    }
    Ok(result)
}

async fn edit(
    db: &mut SqliteConnection,
    action: &Value,
    list: &str,
    kind: &str,
    at: i64,
) -> Result<Mutation, WriteError> {
    let key = id(&action["itemId"])?;
    let Some((previous, done)) = sqlx::query_as::<_, (String, bool)>(
        "SELECT text,done FROM ChecklistItem WHERE id=? AND checklistId=? AND deletedAt IS NULL",
    )
    .bind(key)
    .bind(list)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };
    let (next, checked, deleted, detail) = match kind {
        "SET_CHECKLIST_ITEM_DONE" => {
            let checked = action["done"].as_bool().ok_or(WriteError::Invalid)?;
            if checked == done {
                return Ok(Mutation::noop());
            }
            let detail = json!({"detail":previous,"changes":[{
                "field":"checklistItemDone","from":done.to_string(),"to":checked.to_string()
            }]});
            (previous.as_str(), checked, None, detail)
        }
        "RENAME_CHECKLIST_ITEM" => {
            let raw = text(&action["text"], 500)?;
            (
                trim(raw),
                done,
                None,
                change("checklistItem", Some(&previous), Some(raw)),
            )
        }
        "DELETE_CHECKLIST_ITEM" => (
            previous.as_str(),
            done,
            Some(at),
            change("checklistItem", Some(&previous), None),
        ),
        _ => return Err(WriteError::Unsupported),
    };
    let version = sqlx::query_scalar(
        "UPDATE ChecklistItem SET text=?,done=?,deletedAt=?,version=version+1
         WHERE id=? AND checklistId=? AND deletedAt IS NULL RETURNING version",
    )
    .bind(next)
    .bind(checked)
    .bind(deleted)
    .bind(key)
    .bind(list)
    .fetch_one(db)
    .await?;
    Ok(Mutation {
        versions: vec![(format!("checklistItem:{key}"), version)],
        detail: Some(detail),
        ..Mutation::default()
    })
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &str,
    kind: &str,
    at: i64,
) -> Result<Mutation, WriteError> {
    let list = id(&cmd.action["checklistId"])?;
    let restore = kind == "RESTORE_CHECKLIST_ITEM";
    let Some(mut version) = sqlx::query_scalar::<_, i64>(
        "SELECT version FROM Checklist WHERE id=? AND cardId=? AND deletedAt IS NULL",
    )
    .bind(list)
    .bind(card)
    .fetch_optional(&mut *db)
    .await?
    else {
        return if restore || cmd.action["redo"] == true {
            Err(WriteError::RestoreTargetMissing)
        } else {
            Ok(Mutation::noop())
        };
    };
    let mut result = if restore || kind == "ADD_CHECKLIST_ITEM" {
        insert(db, cmd, list, restore).await?
    } else {
        edit(db, &cmd.action, list, kind, at).await?
    };
    if restore {
        version = sqlx::query_scalar(
            "UPDATE Checklist SET version=version+1 WHERE id=? AND cardId=? RETURNING version",
        )
        .bind(list)
        .bind(card)
        .fetch_one(db)
        .await?;
    }
    if !result.noop {
        result
            .versions
            .insert(0, (format!("checklist:{list}"), version));
    }
    Ok(result)
}
