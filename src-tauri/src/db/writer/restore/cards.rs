//! Restore placement and stamps from the writer's preimage. Content, links,
//! labels and issued keys stay on the retained rows throughout deletion.

mod children;
#[cfg(test)]
mod tests;

use super::{Saved, SavedCard};
use crate::db::writer::{
    command::{current_version, Mutation},
    create, Command, WriteError,
};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::{BTreeSet, HashSet};

const CARDS_PER_COLUMN: i64 = 1_000;

#[derive(sqlx::FromRow)]
struct Retained {
    title: Option<String>,
    version: i64,
    issue_key: Option<String>,
    epic: Option<String>,
    restorable: bool,
}

#[derive(Serialize)]
struct Row<'a> {
    #[serde(flatten)]
    card: &'a SavedCard,
    expected: i64,
    key: String,
}

async fn retained(
    db: &mut SqliteConnection,
    board: &str,
    saved: &Saved,
    guarded: bool,
) -> Result<Vec<Retained>, WriteError> {
    let rows = sqlx::query_as::<_, Retained>(include_str!("../../../../queries/restore_cards.sql"))
        .bind(Json(&saved.cards))
        .bind(board)
        .bind(&saved.kind)
        .bind(saved.archive_stamp)
        .fetch_all(&mut *db)
        .await?;
    if rows.len() != saved.cards.len() {
        return Err(WriteError::RestoreTargetMissing);
    }
    let mut ids = HashSet::new();
    for (row, card) in rows.iter().zip(&saved.cards) {
        if !ids.insert(&card.id) {
            return Err(WriteError::Corrupt);
        }
        let expected = saved
            .versions
            .get(&format!("card:{}", card.id))
            .ok_or(WriteError::Corrupt)?;
        // Undoing a label edit on an archived card increments its version.
        // A current board guard and the original archive stamp allow us to
        // change placement only. Deleted rows always require an exact CAS.
        let archive_edit =
            guarded && saved.kind == "ARCHIVE_COLUMN_CARDS" && row.version > *expected;
        if !row.restorable || (*expected != row.version && !archive_edit) {
            return Err(WriteError::VersionConflict(
                current_version(db, board).await?,
            ));
        }
    }
    Ok(rows)
}

async fn plan<'a>(
    db: &mut SqliteConnection,
    board: &str,
    saved: &'a Saved,
    retained: Vec<Retained>,
    now: i64,
) -> Result<Vec<Row<'a>>, WriteError> {
    // Reserve only missing legacy keys, in the same order as the restore.
    let missing = retained
        .iter()
        .filter(|row| row.issue_key.is_none())
        .count();
    let mut keys = if missing == 0 {
        None
    } else {
        Some(create::allocate_range(db, board, now, missing as i64).await?)
    };
    let mut rows = Vec::with_capacity(retained.len());
    for (card, row) in saved.cards.iter().zip(retained) {
        let key = if let Some(key) = row.issue_key {
            key
        } else {
            let (prefix, next) = keys.as_mut().ok_or(WriteError::Corrupt)?;
            let key = format!("{prefix}-{next:03}");
            *next += 1;
            key
        };
        rows.push(Row {
            card,
            expected: row.version,
            key,
        });
    }
    Ok(rows)
}

async fn place(
    db: &mut SqliteConnection,
    board: &str,
    column: &str,
    start: i64,
    rows: &[Row<'_>],
    from_archive: bool,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    // Re-rank only the remaining live cards, preserving their relative
    // order even when the previous positions contained ties or gaps.
    if rows[0].card.archived_at.is_none() {
        sqlx::query(
            "WITH ranked AS (
               SELECT id,row_number() OVER (ORDER BY position,id)-1 AS idx FROM Card
               WHERE columnId=?1 AND deletedAt IS NULL AND archivedAt IS NULL
             )
             UPDATE Card SET position=r.idx+CASE WHEN r.idx>=?2 THEN ?3 ELSE 0 END
             FROM ranked r WHERE Card.id=r.id
               AND Card.position<>r.idx+CASE WHEN r.idx>=?2 THEN ?3 ELSE 0 END",
        )
        .bind(column)
        .bind(start)
        .bind(rows.len() as i64)
        .execute(&mut *db)
        .await?;
    }
    // TOUCH_CARD changes the stamp without a version increment. A more
    // recent touch on an archived card remains the last edit after recovery.
    let mut updated: Vec<(String, i64, String)> = sqlx::query_as(
        "UPDATE Card AS k SET
           columnId=?1,position=CASE WHEN j.value->>'archivedAt' IS NULL
             THEN ?2+j.key ELSE j.value->>'position' END,
           updatedAt=CASE WHEN ?3 AND k.updatedAt<>k.archivedAt
             THEN k.updatedAt ELSE j.value->>'updatedAt' END,
           lastActorId=CASE WHEN ?3 AND k.updatedAt<>k.archivedAt
             THEN k.lastActorId ELSE j.value->>'lastActorId' END,
           archivedAt=j.value->>'archivedAt',archivedFromColumnId=j.value->>'archivedFromColumnId',
           issueKey=coalesce(k.issueKey,j.value->>'key'),deletedAt=NULL,version=k.version+1
         FROM json_each(?4) j
         WHERE k.id=j.value->>'id' AND k.version=j.value->>'expected'
           AND (k.deletedAt IS NULL)=?3
         RETURNING id,version,issueKey",
    )
    .bind(column)
    .bind(start)
    .bind(from_archive)
    .bind(Json(rows))
    .fetch_all(&mut *db)
    .await?;
    if updated.len() != rows.len() {
        return Err(WriteError::VersionConflict(
            current_version(db, board).await?,
        ));
    }
    updated.sort_unstable();
    let mut keys = serde_json::Map::new();
    for (id, version, key) in updated {
        result.versions.push((format!("card:{id}"), version));
        keys.insert(id, Value::String(key));
    }
    result
        .extras
        .insert("issueKeys".into(), Value::Object(keys));
    Ok(())
}

pub(super) async fn revive(
    db: &mut SqliteConnection,
    cmd: &Command,
    saved: &Saved,
    now: i64,
    result: &mut Mutation,
) -> Result<(), WriteError> {
    let board = &cmd.board_id;
    let Some(first) = saved.cards.first() else {
        return if saved.kind == "DELETE_COLUMN" {
            Ok(())
        } else {
            Err(WriteError::RestoreTargetMissing)
        };
    };
    let column = match saved.kind.as_str() {
        "DELETE_CARD" if saved.cards.len() == 1 && first.id == saved.target => &first.column_id,
        "DELETE_COLUMN" | "ARCHIVE_COLUMN_CARDS"
            if saved
                .cards
                .iter()
                .all(|card| card.column_id == saved.target && card.archived_at.is_none()) =>
        {
            &saved.target
        }
        _ => return Err(WriteError::Corrupt),
    };
    let archived = first.archived_at.is_some();
    let (title, limit, count): (String, Option<i64>, i64) = sqlx::query_as(
        "SELECT c.title,c.wipLimit,
             (SELECT count(*) FROM Card WHERE columnId=c.id AND archivedAt IS NULL AND deletedAt IS NULL)
         FROM [Column] c WHERE c.id=? AND c.boardId=? AND (c.deletedAt IS NULL OR ?)",
    )
    .bind(column).bind(board).bind(archived)
    .fetch_optional(&mut *db).await?.ok_or(WriteError::RestoreTargetMissing)?;
    let guarded = cmd.if_match.is_some()
        || cmd
            .if_match_versions
            .contains_key(&format!("board:{board}"));
    let cards = retained(db, board, saved, guarded).await?;
    let size = count + cards.len() as i64;
    if !archived && (size > CARDS_PER_COLUMN || limit.is_some_and(|max| size > max)) {
        return Err(WriteError::Wip(
            column.clone(),
            current_version(db, board).await?,
        ));
    }
    children::revive(db, board, saved, result).await?;
    if !archived {
        let epics = cards
            .iter()
            .filter_map(|row| row.epic.as_ref())
            .map(|id| format!("epic:{id}"))
            .collect::<BTreeSet<_>>();
        result.touches.extend(epics);
    }
    if saved.kind == "DELETE_CARD" {
        result.detail = Some(json!({"detail":cards[0].title}));
    } else if saved.kind == "ARCHIVE_COLUMN_CARDS" {
        result.detail = Some(json!({"detail":title}));
    }
    // A single card returns to its former index. A bulk restore puts all
    // original cards first and keeps subsequent additions at the end.
    let start = if saved.kind == "DELETE_CARD" {
        first.position.clamp(0, count)
    } else {
        0
    };
    let rows = plan(db, board, saved, cards, now).await?;
    place(
        db,
        board,
        column,
        start,
        &rows,
        saved.kind == "ARCHIVE_COLUMN_CARDS",
        result,
    )
    .await?;
    if !archived && saved.kind != "DELETE_COLUMN" {
        let version = sqlx::query_scalar(
            "UPDATE [Column] SET version=version+1
             WHERE id=? AND boardId=? AND deletedAt IS NULL RETURNING version",
        )
        .bind(column)
        .bind(board)
        .fetch_one(db)
        .await?;
        result.versions.push((format!("column:{column}"), version));
    }
    Ok(())
}
