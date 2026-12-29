//! A dependency is owned by its source. Its target sees a computed reverse
//! edge, and its own version remains unchanged. Never reuse an id to move
//! an edge to a different source or board, including after soft deletion.
use super::{
    command::{current_version, Mutation},
    input::{self, id},
    Command, WriteError,
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let mut action = input::base(cmd, at)?;
    for key in ["cardId", "linkId", "targetCardId"] {
        action[key] = json!(id(&cmd.action[key])?);
    }
    let kind = cmd.action["linkType"].as_str().ok_or(WriteError::Invalid)?;
    if !matches!(kind, "blocks" | "relates_to" | "duplicates") {
        return Err(WriteError::Invalid);
    }
    action["linkType"] = json!(kind);
    cmd.action = action;
    Ok(())
}

async fn title(
    db: &mut SqliteConnection,
    board: &str,
    card: &str,
) -> Result<Option<String>, WriteError> {
    Ok(sqlx::query_scalar(
        "SELECT k.title FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL
           AND (k.archivedAt IS NOT NULL OR c.deletedAt IS NULL)",
    )
    .bind(card)
    .bind(board)
    .fetch_optional(db)
    .await?)
}

// Walk from the target to the proposed source. UNION also bounds the walk
// on legacy cyclic data. A finished or archived card may become active again
// and is still a vertex; a deleted card is absent from the reducer.
async fn closes_cycle(
    db: &mut SqliteConnection,
    board: &str,
    from: &str,
    to: &str,
) -> Result<bool, WriteError> {
    Ok(sqlx::query_scalar(
        "WITH RECURSIVE reachable(id) AS (
           SELECT ?1 UNION
           SELECT l.toCardId FROM reachable r
           JOIN CardLink l INDEXED BY CardLink_fromCardId_position_idx ON l.fromCardId=r.id
           JOIN Card k ON k.id=l.toCardId JOIN [Column] c ON c.id=k.columnId
           WHERE l.boardId=?2 AND c.boardId=?2 AND l.deletedAt IS NULL AND l.type='blocks'
             AND k.deletedAt IS NULL AND (k.archivedAt IS NOT NULL OR c.deletedAt IS NULL)
         )
         SELECT EXISTS(SELECT 1 FROM reachable WHERE id=?3)",
    )
    .bind(to)
    .bind(board)
    .bind(from)
    .fetch_one(db)
    .await?)
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let board = &cmd.board_id;
    let action = &cmd.action;
    let source = id(&action["cardId"])?;
    let target = id(&action["targetCardId"])?;
    let link = id(&action["linkId"])?;
    let kind = id(&action["linkType"])?;
    let add = action["type"] == "ADD_CARD_LINK";
    let at = action["at"].as_i64().ok_or(WriteError::Invalid)?;
    if title(db, board, source).await?.is_none() {
        return Ok(Mutation::noop());
    }
    let target_title = title(db, board, target).await?;
    if add {
        if source == target || target_title.is_none() {
            return Ok(Mutation::noop());
        }
        let existing: Option<(bool, bool)> = sqlx::query_as(
            "SELECT boardId=? AND fromCardId=? AND toCardId=? AND type=?,deletedAt IS NULL
               FROM CardLink WHERE id=?",
        )
        .bind(board)
        .bind(source)
        .bind(target)
        .bind(kind)
        .bind(link)
        .fetch_optional(&mut *db)
        .await?;
        match existing {
            Some((false, _)) => {
                return Err(WriteError::IdConflict(current_version(db, board).await?))
            }
            Some((true, true)) => return Ok(Mutation::noop()),
            _ => {}
        }
        // The inverse of a blocking edge is both a duplicate pair and a
        // cycle. Reject it before the pair check so it never consumes a seq.
        if kind == "blocks" && closes_cycle(db, board, source, target).await? {
            return Err(WriteError::LinkCycle);
        }
        let linked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM CardLink WHERE boardId=?1 AND deletedAt IS NULL
               AND ((fromCardId=?2 AND toCardId=?3) OR (fromCardId=?3 AND toCardId=?2)))",
        )
        .bind(board)
        .bind(source)
        .bind(target)
        .fetch_one(&mut *db)
        .await?;
        if linked {
            return Ok(Mutation::noop());
        }
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM CardLink WHERE boardId=? AND fromCardId=? AND deletedAt IS NULL",
        )
        .bind(board)
        .bind(source)
        .fetch_one(&mut *db)
        .await?;
        if count >= 50 {
            return Err(WriteError::Wip(
                String::new(),
                current_version(db, board).await?,
            ));
        }
        // Normalize any imported gaps before appending, independent of the
        // new link id. Positions normally already form a dense sequence.
        compact(db, board, source).await?;
        let rows = sqlx::query(
            "INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type,position,createdAt)
             VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(id) DO UPDATE SET position=excluded.position,deletedAt=NULL
              WHERE boardId=?2 AND fromCardId=?3 AND toCardId=?4 AND type=?5 AND deletedAt IS NOT NULL",
        ).bind(link).bind(board).bind(source).bind(target).bind(kind).bind(count).bind(now)
         .execute(&mut *db).await?.rows_affected();
        if rows != 1 {
            return Err(WriteError::Corrupt);
        }
    } else {
        // A dangling link can still be removed. Use all supplied identifiers
        // so a guessed link id cannot delete another edge or falsify history.
        let rows = sqlx::query(
            "UPDATE CardLink SET deletedAt=? WHERE id=? AND boardId=? AND fromCardId=?
             AND toCardId=? AND type=? AND deletedAt IS NULL",
        )
        .bind(now)
        .bind(link)
        .bind(board)
        .bind(source)
        .bind(target)
        .bind(kind)
        .execute(&mut *db)
        .await?
        .rows_affected();
        if rows == 0 {
            return Ok(Mutation::noop());
        }
        compact(db, board, source).await?;
    }
    let version = sqlx::query_scalar(
        "UPDATE Card SET updatedAt=?,lastActorId=?,version=version+1 WHERE id=? RETURNING version",
    )
    .bind(at)
    .bind(&cmd.actor.user_id)
    .bind(source)
    .fetch_one(&mut *db)
    .await?;
    let name = json!(target_title);
    let (from, to) = if add {
        (Value::Null, name)
    } else {
        (name, Value::Null)
    };
    let mut detail = json!({"changes":[{"field":"link","from":from,"to":to}]});
    if let Some(title) = target_title {
        detail["detail"] = json!(title);
    }
    Ok(Mutation {
        versions: vec![(format!("card:{source}"), version)],
        detail: Some(detail),
        ..Mutation::default()
    })
}

async fn compact(db: &mut SqliteConnection, board: &str, source: &str) -> Result<(), WriteError> {
    sqlx::query(
        "WITH ranked AS MATERIALIZED (
           SELECT id,row_number() OVER(ORDER BY position,id)-1 AS rank FROM CardLink
            WHERE boardId=? AND fromCardId=? AND deletedAt IS NULL
         )
         UPDATE CardLink SET position=r.rank FROM ranked r
          WHERE CardLink.id=r.id AND CardLink.position<>r.rank",
    )
    .bind(board)
    .bind(source)
    .execute(db)
    .await?;
    Ok(())
}
