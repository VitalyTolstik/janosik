use super::*;

/// The delete receipt identifies every cascaded child. Earlier item deletes
/// may share its timestamp, and the UI snapshot can omit or invent children.
async fn revive_items(
    db: &mut SqliteConnection,
    board: &str,
    list: &str,
    deleted: i64,
    saved: &Deletion,
) -> Result<Vec<(String, i64)>, WriteError> {
    let children: BTreeMap<_, _> = saved
        .versions
        .iter()
        .filter_map(|(key, version)| key.strip_prefix("checklistItem:").map(|id| (id, *version)))
        .collect();
    if children.len() > ITEM_LIMIT {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, board).await?,
        ));
    }
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT i.id,i.version FROM json_each(?) j JOIN ChecklistItem i ON i.id=j.key
         WHERE i.checklistId=? AND i.deletedAt=? ORDER BY i.position,i.id",
    )
    .bind(Json(&children))
    .bind(list)
    .bind(deleted)
    .fetch_all(&mut *db)
    .await?;
    if rows.len() != children.len() {
        return Err(WriteError::RestoreTargetMissing);
    }
    if rows
        .iter()
        .any(|(id, version)| children.get(id.as_str()) != Some(version))
    {
        return Err(WriteError::VersionConflict(
            current_version(db, board).await?,
        ));
    }
    let mut versions: Vec<(String, i64)> = sqlx::query_as(
        "UPDATE ChecklistItem AS i SET deletedAt=NULL,position=j.key,version=version+1
         FROM json_each(?) j
         WHERE i.id=j.value->>0 AND i.checklistId=? AND i.deletedAt=? AND i.version=j.value->>1
         RETURNING 'checklistItem:'||id,version",
    )
    .bind(Json(&rows))
    .bind(list)
    .bind(deleted)
    .fetch_all(db)
    .await?;
    if versions.len() != rows.len() {
        return Err(WriteError::RestoreTargetMissing);
    }
    versions.sort_unstable();
    Ok(versions)
}

async fn insert(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &str,
    restore: bool,
) -> Result<Mutation, WriteError> {
    let action = &cmd.action;
    let key = if restore {
        id(&action["checklist"]["id"])?
    } else {
        id(&action["newChecklistId"])?
    };
    let existing: Option<(bool, Option<i64>, String, i64)> =
        sqlx::query_as("SELECT cardId=?,deletedAt,title,version FROM Checklist WHERE id=?")
            .bind(card)
            .bind(key)
            .fetch_optional(&mut *db)
            .await?;
    let retained = match (restore || action["redo"] == true, existing) {
        (true, Some((true, Some(stamp), title, version))) => Some((stamp, title, version)),
        (true, _) => return Err(WriteError::RestoreTargetMissing),
        (false, None) => None,
        (false, Some((true, None, ..))) => return Ok(Mutation::noop()),
        (false, _) => {
            return Err(WriteError::IdConflict(
                current_version(db, &cmd.board_id).await?,
            ))
        }
    };
    let mut order: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM Checklist WHERE cardId=? AND deletedAt IS NULL ORDER BY position,id",
    )
    .bind(card)
    .fetch_all(&mut *db)
    .await?;
    if order.len() >= LIST_LIMIT {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, &cmd.board_id).await?,
        ));
    }
    let mut result = Mutation::default();
    let version = if let Some((stamp, title, version)) = retained {
        let saved = deletion(db, &cmd.board_id, "DELETE_CHECKLIST", key, version).await?;
        order.insert(saved.index.min(order.len()), key.to_owned());
        result.versions = revive_items(db, &cmd.board_id, key, stamp, &saved).await?;
        result.detail = Some(if restore {
            json!({"detail":title})
        } else {
            change("checklist", None, Some(&title))
        });
        sqlx::query_scalar(
            "UPDATE Checklist SET deletedAt=NULL,version=version+1
             WHERE id=? AND cardId=? AND deletedAt=? RETURNING version",
        )
        .bind(key)
        .bind(card)
        .bind(stamp)
        .fetch_one(&mut *db)
        .await?
    } else {
        let title = text(&action["title"], 100)?;
        order.push(key.to_owned());
        sqlx::query("INSERT INTO Checklist(id,cardId,title,position) VALUES(?,?,?,?)")
            .bind(key)
            .bind(card)
            .bind(trim(title))
            .bind((order.len() - 1) as i64)
            .execute(&mut *db)
            .await?;
        result.detail = Some(change("checklist", None, Some(title)));
        0
    };
    sqlx::query(
        "UPDATE Checklist AS l SET position=j.key FROM json_each(?) j
         WHERE l.cardId=? AND l.deletedAt IS NULL AND l.id=j.value AND l.position<>j.key",
    )
    .bind(Json(&order))
    .bind(card)
    .execute(db)
    .await?;
    result
        .versions
        .insert(0, (format!("checklist:{key}"), version));
    Ok(result)
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    card: &str,
    kind: &str,
    at: i64,
) -> Result<Mutation, WriteError> {
    if matches!(kind, "ADD_CHECKLIST" | "RESTORE_CHECKLIST") {
        return insert(db, cmd, card, kind == "RESTORE_CHECKLIST").await;
    }
    let key = id(&cmd.action["checklistId"])?;
    let Some(previous) = sqlx::query_scalar::<_, String>(
        "SELECT title FROM Checklist WHERE cardId=? AND id=? AND deletedAt IS NULL",
    )
    .bind(card)
    .bind(key)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(Mutation::noop());
    };
    let mut result = Mutation::default();
    let (title, deleted) = if kind == "DELETE_CHECKLIST" {
        result.versions = sqlx::query_as(
            "UPDATE ChecklistItem SET deletedAt=?,version=version+1
             WHERE checklistId=? AND deletedAt IS NULL RETURNING 'checklistItem:'||id,version",
        )
        .bind(at)
        .bind(key)
        .fetch_all(&mut *db)
        .await?;
        result.versions.sort_unstable();
        (None, Some(at))
    } else {
        (Some(text(&cmd.action["title"], 100)?), None)
    };
    let version = sqlx::query_scalar(
        "UPDATE Checklist SET title=coalesce(?,title),deletedAt=?,version=version+1
         WHERE id=? AND cardId=? AND deletedAt IS NULL RETURNING version",
    )
    .bind(title.map(trim))
    .bind(deleted)
    .bind(key)
    .bind(card)
    .fetch_one(db)
    .await?;
    result.detail = Some(change("checklist", Some(&previous), title));
    result
        .versions
        .insert(0, (format!("checklist:{key}"), version));
    Ok(result)
}
