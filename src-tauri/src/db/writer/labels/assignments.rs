use super::{current_version, Command, Json, Mutation, SqliteConnection, WriteError};
use serde::Deserialize;
use serde_json::json;
use std::collections::BTreeMap;

const LABELS_PER_CARD: usize = 20;

#[derive(Deserialize)]
pub(super) struct Snapshot {
    pub(super) index: usize,
    pub(super) versions: BTreeMap<String, i64>,
    assignments: Vec<SavedAssignment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedAssignment {
    card_id: String,
    index: usize,
    updated_at: i64,
    last_actor_id: Option<String>,
    label_ids: Vec<String>,
}

#[derive(sqlx::FromRow)]
struct Assignment {
    card: String,
    stamp: i64,
    actor: Option<String>,
    version: i64,
    ordinal: i64,
    labels: Json<Vec<String>>,
}

/// Read the same board-scoped, ordered links as the card projection. An
/// archived card may live under an orphan column. Tombstones keep their links.
pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    label: &str,
    result: &mut Mutation,
    deletion: Option<(&Snapshot, i64)>,
) -> Result<(), WriteError> {
    let (snapshot, deleted_at) = deletion.unzip();
    let action = &cmd.action;
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let (targets, on) = match action["type"].as_str() {
        Some("SET_CARD_LABEL") => (
            Some(vec![action["cardId"]
                .as_str()
                .ok_or(WriteError::Invalid)?]),
            action["on"].as_bool().ok_or(WriteError::Invalid)?,
        ),
        Some("DELETE_LABEL") => (None, false),
        Some("ADD_LABEL" | "RESTORE_LABEL") => (
            Some(
                snapshot
                    .ok_or(WriteError::Corrupt)?
                    .assignments
                    .iter()
                    .map(|saved| saved.card_id.as_str())
                    .collect(),
            ),
            true,
        ),
        _ => return Err(WriteError::Unsupported),
    };
    let rows = sqlx::query_as::<_, Assignment>(
        "WITH targets AS (
           SELECT cardId,0 AS ordinal FROM CardLabel WHERE ?1 IS NULL AND labelId=?2
           UNION ALL
           SELECT value,key FROM json_each(?1)
         )
         SELECT k.id AS card,k.updatedAt AS stamp,k.lastActorId AS actor,k.version,t.ordinal,
           (SELECT json_group_array(l.id ORDER BY p.position,l.id)
            FROM CardLabel p CROSS JOIN Label l ON l.id=p.labelId
            WHERE p.cardId=k.id AND l.boardId=?3 AND l.deletedAt IS NULL) AS labels
         FROM targets t CROSS JOIN Card k ON k.id=t.cardId
         CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?3
         WHERE k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    )
    .bind(targets.as_ref().map(Json))
    .bind(label)
    .bind(&cmd.board_id)
    .fetch_all(&mut *db)
    .await?;
    if snapshot.is_some_and(|saved| saved.assignments.len() != rows.len()) {
        return Err(WriteError::RestoreTargetMissing);
    }

    let mut before = Vec::new();
    let mut changed = Vec::new();
    for row in rows {
        let mut ids = row.labels.0;
        let (requested, stamp, actor) = if let Some(saved) = snapshot {
            let link = saved
                .assignments
                .get(row.ordinal as usize)
                .ok_or(WriteError::Corrupt)?;
            let version = *saved
                .versions
                .get(&format!("card:{}", row.card))
                .ok_or(WriteError::Corrupt)?;
            if row.version < version || ids != link.label_ids || link.index > ids.len() {
                return Err(WriteError::VersionConflict(
                    current_version(db, &cmd.board_id).await?,
                ));
            }
            // A touch can change only the timestamp. A sequence of undos
            // can restore the link order while advancing the card version.
            if row.version == version && deleted_at == Some(row.stamp) {
                (
                    Some(link.index),
                    link.updated_at,
                    link.last_actor_id.clone(),
                )
            } else {
                (Some(link.index), row.stamp, row.actor)
            }
        } else {
            (
                action["index"].as_u64().map(|n| n as usize),
                at,
                Some(cmd.actor.user_id.clone()),
            )
        };
        match (on, ids.iter().position(|id| id == label)) {
            (true, None) => {
                if ids.len() >= LABELS_PER_CARD {
                    return Err(WriteError::Wip(
                        String::new(),
                        current_version(db, &cmd.board_id).await?,
                    ));
                }
                let index = requested.unwrap_or(ids.len()).min(ids.len());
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
        changed.push((row.card, ids, stamp, actor));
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
            "WITH stamps AS (SELECT value->>0 AS card,value->>2 AS stamp,value->>3 AS actor FROM json_each(?))
             UPDATE Card SET updatedAt=s.stamp,lastActorId=s.actor,version=version+1
             FROM stamps s WHERE id=s.card RETURNING 'card:'||id,version",
        )
        .bind(Json(batch))
        .fetch_all(&mut *db)
        .await?;
        result.versions.extend(versions);
    }
    result.versions.sort_unstable();
    Ok(())
}
