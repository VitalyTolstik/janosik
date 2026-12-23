use super::{current_version, Command, Json, Mutation, SqliteConnection, WriteError};
use serde_json::json;

const LABELS_PER_CARD: usize = 20;

#[derive(sqlx::FromRow)]
struct Assignment {
    card: String,
    stamp: i64,
    requested: Option<i64>,
    labels: Json<Vec<String>>,
}

/// Read the same board-scoped, ordered links as the card projection. An
/// archived card may live under an orphan column. Tombstones keep their links.
pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    label: &str,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    let action = &cmd.action;
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let (targets, on) = match action["type"].as_str() {
        Some("SET_CARD_LABEL") => (
            Some(std::slice::from_ref(action)),
            action["on"].as_bool().ok_or(WriteError::Invalid)?,
        ),
        Some("DELETE_LABEL") => (None, false),
        Some("RESTORE_LABEL") => (
            Some(
                action["assignments"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            ),
            true,
        ),
        _ => return Err(WriteError::Unsupported),
    };
    let rows = sqlx::query_as::<_, Assignment>(
        "WITH targets AS (
           SELECT cardId,NULL AS requested FROM CardLabel WHERE ?1 IS NULL AND labelId=?2
           UNION ALL
           SELECT value->>'cardId',value->>'index' FROM json_each(?1)
         )
         SELECT k.id AS card,k.updatedAt AS stamp,t.requested,
           (SELECT json_group_array(l.id ORDER BY p.position,l.id)
            FROM CardLabel p CROSS JOIN Label l ON l.id=p.labelId
            WHERE p.cardId=k.id AND l.boardId=?3 AND l.deletedAt IS NULL) AS labels
         FROM targets t CROSS JOIN Card k ON k.id=t.cardId
         CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?3
         WHERE k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    )
    .bind(targets.map(Json))
    .bind(label)
    .bind(&cmd.board_id)
    .fetch_all(&mut *db)
    .await?;
    if action["type"] == "RESTORE_LABEL" && targets.is_some_and(|ids| ids.len() != rows.len()) {
        return Err(WriteError::RestoreTargetMissing);
    }

    let mut before = Vec::new();
    let mut changed = Vec::new();
    for row in rows {
        let mut ids = row.labels.0;
        match (on, ids.iter().position(|id| id == label)) {
            (true, None) => {
                if ids.len() >= LABELS_PER_CARD {
                    return Err(WriteError::Wip(
                        String::new(),
                        current_version(db, &cmd.board_id).await?,
                    ));
                }
                let index = row
                    .requested
                    .map_or(ids.len(), |i| (i as usize).min(ids.len()));
                ids.insert(index, label.to_owned());
            }
            (false, Some(index)) => {
                if targets.is_none() {
                    before.push((index, row.card.clone(), row.stamp));
                }
                ids.remove(index);
            }
            _ => continue,
        }
        changed.push((row.card, ids));
    }
    if targets.is_none() {
        before.sort_unstable();
        let assignments: Vec<_> = before
            .into_iter()
            .map(|(index, card, stamp)| json!({"cardId":card,"index":index,"updatedAt":stamp}))
            .collect();
        result
            .extras
            .insert("preimage".into(), json!({"labelAssignments":assignments}));
    }
    // Keep write statements bounded on boards with a long archive. The
    // caller commits all batches, the assignment snapshot and the receipt together.
    for batch in changed.chunks(256) {
        if !on {
            sqlx::query(
                "DELETE FROM CardLabel WHERE labelId=? AND cardId IN (SELECT value->>0 FROM json_each(?))",
            ).bind(label).bind(Json(batch)).execute(&mut *db).await?;
        }
        sqlx::query(
            "INSERT INTO CardLabel(cardId,labelId,position)
             SELECT j.value->>0,l.value,l.key FROM json_each(?) j CROSS JOIN json_each(j.value,'$[1]') l
             WHERE true ON CONFLICT(cardId,labelId) DO UPDATE SET position=excluded.position
             WHERE CardLabel.position<>excluded.position",
        ).bind(Json(batch)).execute(&mut *db).await?;
        let versions: Vec<(String, i64)> = sqlx::query_as(
            "UPDATE Card SET updatedAt=?,lastActorId=?,version=version+1
             WHERE id IN (SELECT value->>0 FROM json_each(?)) RETURNING 'card:'||id,version",
        )
        .bind(at)
        .bind(&cmd.actor.user_id)
        .bind(Json(batch))
        .fetch_all(&mut *db)
        .await?;
        result.versions.extend(versions);
    }
    result.versions.sort_unstable();
    Ok(())
}
