use super::{current_version, Json, Mutation, Saved, SqliteConnection, WriteError};
use std::collections::BTreeMap;

type Expected<'a> = BTreeMap<&'a str, i64>;

fn expected<'a>(saved: &'a Saved, prefix: &str) -> Expected<'a> {
    saved
        .versions
        .iter()
        .filter_map(|(key, version)| key.strip_prefix(prefix).map(|id| (id, *version)))
        .collect()
}

/// Validate the whole parent chain before clearing any tombstones. A shared
/// deletion timestamp by itself cannot distinguish two independent deletes.
async fn check(
    db: &mut SqliteConnection,
    board: &str,
    cards: &[&str],
    lists: &Expected<'_>,
    items: &Expected<'_>,
) -> Result<(), WriteError> {
    if !lists.is_empty() {
        let (found, valid): (i64, bool) = sqlx::query_as(
            "SELECT count(*),coalesce(min(l.version=j.value AND l.deletedAt IS NOT NULL
                                           AND l.deletedAt IS k.deletedAt),1)
             FROM json_each(?1) j CROSS JOIN Checklist l ON l.id=j.key
             CROSS JOIN Card k ON k.id=l.cardId
             WHERE l.cardId IN (SELECT value FROM json_each(?2))",
        )
        .bind(Json(lists))
        .bind(Json(cards))
        .fetch_one(&mut *db)
        .await?;
        if found != lists.len() as i64 {
            return Err(WriteError::RestoreTargetMissing);
        }
        if !valid {
            return Err(WriteError::VersionConflict(
                current_version(db, board).await?,
            ));
        }
    }
    if !items.is_empty() {
        let (found, valid): (i64, bool) = sqlx::query_as(
            "SELECT count(*),coalesce(min(i.version=j.value AND i.deletedAt IS NOT NULL
                                           AND i.deletedAt IS l.deletedAt),1)
             FROM json_each(?1) j CROSS JOIN ChecklistItem i ON i.id=j.key
             CROSS JOIN Checklist l ON l.id=i.checklistId
             WHERE i.checklistId IN (SELECT key FROM json_each(?2))",
        )
        .bind(Json(items))
        .bind(Json(lists))
        .fetch_one(&mut *db)
        .await?;
        if found != items.len() as i64 {
            return Err(WriteError::RestoreTargetMissing);
        }
        if !valid {
            return Err(WriteError::VersionConflict(
                current_version(db, board).await?,
            ));
        }
    }
    Ok(())
}

pub(super) async fn revive(
    db: &mut SqliteConnection,
    board: &str,
    saved: &Saved,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    let cards: Vec<_> = saved.cards.iter().map(|card| card.id.as_str()).collect();
    if saved.kind != "ARCHIVE_COLUMN_CARDS" {
        // Only children explicitly changed by the original cascade appear
        // in versions. Previously deleted rows retain their purge deadlines.
        let lists = expected(saved, "checklist:");
        let items = expected(saved, "checklistItem:");
        check(db, board, &cards, &lists, &items).await?;
        for (wanted, update) in [
            (&lists, "UPDATE Checklist AS l SET deletedAt=NULL,version=l.version+1
                      FROM json_each(?) j WHERE l.id=j.key AND l.version=j.value AND l.deletedAt IS NOT NULL
                      RETURNING 'checklist:'||id,version"),
            (&items, "UPDATE ChecklistItem AS i SET deletedAt=NULL,version=i.version+1
                      FROM json_each(?) j WHERE i.id=j.key AND i.version=j.value AND i.deletedAt IS NOT NULL
                      RETURNING 'checklistItem:'||id,version"),
        ] {
            if wanted.is_empty() {
                continue;
            }
            let mut rows: Vec<(String, i64)> = sqlx::query_as(update)
                .bind(Json(wanted)).fetch_all(&mut *db).await?;
            if rows.len() != wanted.len() {
                return Err(WriteError::VersionConflict(current_version(db, board).await?));
            }
            rows.sort_unstable();
            result.versions.extend(rows);
        }
    }
    // Measure the resulting collections inside the same transaction. An
    // archived card may have acquired labels or checklists in the meantime.
    let overflow: bool = sqlx::query_scalar(
        "SELECT EXISTS(
           SELECT 1 FROM json_each(?1) j WHERE
             (SELECT count(*) FROM CardLabel a CROSS JOIN Label l ON l.id=a.labelId
              WHERE a.cardId=j.value AND l.boardId=?2 AND l.deletedAt IS NULL)>20
             OR (SELECT count(*) FROM Checklist l WHERE l.cardId=j.value AND l.deletedAt IS NULL)>20
             OR EXISTS(
                SELECT 1 FROM Checklist l WHERE l.cardId=j.value AND l.deletedAt IS NULL
                  AND (SELECT count(*) FROM ChecklistItem i
                       WHERE i.checklistId=l.id AND i.deletedAt IS NULL)>100
             )
         )",
    )
    .bind(Json(cards))
    .bind(board)
    .fetch_one(&mut *db)
    .await?;
    if overflow {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, board).await?,
        ));
    }
    Ok(())
}
