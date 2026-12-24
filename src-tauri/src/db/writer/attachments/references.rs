//! Keep description media reversible across direct edits and undo. A
//! reference from another card or comment on the same board keeps it live.
mod strip;

use super::{recount, Context};
use crate::db::writer::{comments, Command, WriteError};
use futures_util::TryStreamExt;
use regex::{Captures, Regex};
use sqlx::{types::Json, SqliteConnection};
use std::{collections::BTreeSet, sync::LazyLock};

static REFERENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/attachments/([A-Za-z0-9_-]{1,128})/content").unwrap());

pub(in crate::db::writer) fn ids(text: &str) -> BTreeSet<&str> {
    REFERENCE
        .captures_iter(text)
        .map(|m| m.get(1).unwrap().as_str())
        .collect()
}

// GC deliberately scans a superset of rendered destinations, without
// granting any new URL access. CommonMark unescapes ASCII punctuation and
// decodes numeric references; sol, lowbar and UnderBar are the only named
// references that resolve to characters in a canonical attachment path.
pub(super) fn retain_ids(text: &str, retained: &mut BTreeSet<String>) {
    static ESCAPES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\([!-/:-@\[-`{-~])").unwrap());
    static ENTITIES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"&(?:sol|lowbar|UnderBar|#(?P<decimal>[0-9]{1,7})|#[xX](?P<hex>[0-9a-fA-F]{1,6}));",
        )
        .unwrap()
    });
    let unescaped = ESCAPES.replace_all(text, "$1");
    let normalized = ENTITIES.replace_all(&unescaped, |entry: &Captures<'_>| {
        let raw = &entry[0];
        match raw {
            "&sol;" => "/".into(),
            "&lowbar;" | "&UnderBar;" => "_".into(),
            _ => {
                let number = entry
                    .name("decimal")
                    .and_then(|digits| digits.as_str().parse().ok())
                    .or_else(|| {
                        entry
                            .name("hex")
                            .and_then(|digits| u32::from_str_radix(digits.as_str(), 16).ok())
                    });
                number
                    .and_then(char::from_u32)
                    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_'))
                    .map_or_else(|| raw.to_owned(), |c| c.to_string())
            }
        }
    });
    retained.extend(ids(&normalized).into_iter().map(str::to_owned));
}

pub(in crate::db::writer) async fn reconcile(
    db: &mut SqliteConnection,
    board: &str,
    before: &str,
    after: &str,
) -> Result<(), WriteError> {
    if before == after || (!before.contains("/attachments/") && !after.contains("/attachments/")) {
        return Ok(());
    }
    let old = ids(before);
    let new = ids(after);
    let changed: Vec<_> = old.symmetric_difference(&new).copied().collect();
    if changed.is_empty() {
        return Ok(());
    }
    refresh(db, board, Some(changed), new).await
}

pub(super) async fn in_use(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
) -> Result<bool, WriteError> {
    Ok(sqlx::query_scalar::<_,bool>(
            "SELECT EXISTS(SELECT 1 FROM Card k JOIN [Column] c ON c.id=k.columnId
              WHERE c.boardId=?1 AND k.deletedAt IS NULL AND instr(k.description,?2)>0)
             OR EXISTS(SELECT 1 FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
              WHERE c.boardId=?1 AND k.deletedAt IS NULL AND m.deletedAt IS NULL AND instr(m.text,?2)>0)"
        ).bind(board).bind(format!("/attachments/{id}/content")).fetch_one(db).await?)
}

// A delete, restore or bulk copy can change many references at once. Scan
// live text once, keeping only the candidate IDs, never the full board.
async fn referenced<'a>(
    db: &mut SqliteConnection,
    board: &str,
    candidates: &'a [(String, String, bool)],
    present: &BTreeSet<&str>,
) -> Result<BTreeSet<&'a str>, WriteError> {
    let mut missing = BTreeSet::new();
    let mut active = BTreeSet::new();
    for (id, _, _) in candidates {
        if present.contains(id.as_str()) {
            active.insert(id.as_str());
        } else {
            missing.insert(id.as_str());
        }
    }
    if missing.len() <= 1 {
        if let Some(id) = missing.first() {
            if in_use(db, board, id).await? {
                active.insert(*id);
            }
        }
        return Ok(active);
    }
    let mut texts=sqlx::query_scalar::<_,String>(
        "SELECT k.description FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE c.boardId=?1 AND k.deletedAt IS NULL AND instr(k.description,'/attachments/')>0
         UNION ALL SELECT m.text FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
         WHERE c.boardId=?1 AND k.deletedAt IS NULL AND m.deletedAt IS NULL AND instr(m.text,'/attachments/')>0"
    ).bind(board).fetch(db);
    while let Some(text) = texts.try_next().await? {
        for id in ids(&text) {
            if let Some(found) = missing.take(id) {
                active.insert(found);
            }
        }
        if missing.is_empty() {
            break;
        }
    }
    Ok(active)
}

async fn refresh(
    db: &mut SqliteConnection,
    board: &str,
    changed: Option<Vec<&str>>,
    present: BTreeSet<&str>,
) -> Result<(), WriteError> {
    let candidates: Vec<(String, String, bool)> = sqlx::query_as(
        "SELECT a.id,a.cardId,a.descriptionDetached FROM Attachment a JOIN Card k ON k.id=a.cardId
         JOIN [Column] c ON c.id=k.columnId AND c.boardId=a.boardId WHERE a.boardId=?1
         AND (a.descriptionEmbed=1 OR a.isInline=1) AND a.deletedAt IS NULL AND
         (?2 IS NULL OR a.id IN (SELECT value FROM json_each(?2)))",
    )
    .bind(board)
    .bind(changed.map(Json))
    .fetch_all(&mut *db)
    .await?;
    let active = referenced(db, board, &candidates, &present).await?;
    let mut dirty = BTreeSet::new();
    for (id, card, detached) in &candidates {
        let used = active.contains(id.as_str());
        if used == *detached {
            sqlx::query("UPDATE Attachment SET descriptionDetached=? WHERE id=?")
                .bind(!used)
                .bind(id)
                .execute(&mut *db)
                .await?;
            dirty.insert(card);
        }
    }
    for id in dirty {
        recount(db, board, id).await?;
    }
    Ok(())
}

pub(in crate::db::writer) async fn before_command(
    db: &mut SqliteConnection,
    cmd: &Command,
) -> Result<Option<String>, WriteError> {
    if cmd.action["type"] != "UPDATE_CARD" || !cmd.action["description"].is_string() {
        return Ok(None);
    }
    Ok(sqlx::query_scalar(
        "SELECT coalesce(k.description,'') FROM Card k JOIN [Column] c ON k.columnId=c.id
         WHERE k.id=? AND c.boardId=?",
    )
    .bind(cmd.action["cardId"].as_str())
    .bind(&cmd.board_id)
    .fetch_optional(db)
    .await?)
}

pub(in crate::db::writer) async fn after_command(
    db: &mut SqliteConnection,
    cmd: &Command,
    before: Option<String>,
) -> Result<(), WriteError> {
    if let Some(old) = before {
        let text = cmd.action["description"].as_str().unwrap_or_default();
        reconcile(db, &cmd.board_id, &old, text).await?;
    } else if matches!(
        cmd.action["type"].as_str(),
        Some(
            "DELETE_CARD"
                | "DELETE_COLUMN"
                | "RESTORE_CARD"
                | "RESTORE_COLUMN"
                | "DUPLICATE_CARD"
                | "DUPLICATE_COLUMN"
        )
    ) || cmd.action["redo"] == true
    {
        refresh(db, &cmd.board_id, None, BTreeSet::new()).await?;
    }
    Ok(())
}

pub(super) async fn scrub(
    db: &mut SqliteConnection,
    ctx: &Context<'_>,
    id: &str,
) -> Result<(), WriteError> {
    let needle = format!("/attachments/{id}/content");
    let affected:Vec<(String,String)>=sqlx::query_as(
        "SELECT m.id,m.cardId FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON k.columnId=c.id
         WHERE c.boardId=? AND k.deletedAt IS NULL AND m.deletedAt IS NULL AND instr(m.text,?)>0"
    ).bind(ctx.board).bind(&needle).fetch_all(&mut *db).await?;
    // Verify every history before the first change. A gap may persist
    // integrity markers only, never a partial deletion or a rewritten body.
    let mut gap = false;
    for (comment, _) in &affected {
        if !comments::verified(db, comment).await? {
            sqlx::query("UPDATE Comment SET historyIncompleteReason='writer_gap' WHERE id=?")
                .bind(comment)
                .execute(&mut *db)
                .await?;
            gap = true;
        }
    }
    if gap {
        return Err(WriteError::HistoryGap);
    }
    let cards: Vec<String> = sqlx::query_scalar(
        "SELECT k.id FROM Card k JOIN [Column] c ON k.columnId=c.id
         WHERE c.boardId=? AND k.deletedAt IS NULL AND instr(k.description,?)>0",
    )
    .bind(ctx.board)
    .bind(&needle)
    .fetch_all(&mut *db)
    .await?;
    if cards.is_empty() && affected.is_empty() {
        return Ok(());
    }
    let pattern = strip::pattern(id).map_err(|_| WriteError::Corrupt)?;
    for card in cards {
        let before: String = sqlx::query_scalar("SELECT description FROM Card WHERE id=?")
            .bind(&card)
            .fetch_one(&mut *db)
            .await?;
        let after = strip::apply(&before, id, &pattern);
        if after != before {
            sqlx::query("UPDATE Card SET description=?,version=version+1 WHERE id=?")
                .bind(&after)
                .bind(card)
                .execute(&mut *db)
                .await?;
            reconcile(db, ctx.board, &before, &after).await?;
        }
    }
    for (comment, card) in affected {
        let before: String = sqlx::query_scalar("SELECT text FROM Comment WHERE id=?")
            .bind(&comment)
            .fetch_one(&mut *db)
            .await?;
        let after = strip::apply(&before, id, &pattern);
        if after != before {
            comments::remove_reference(db, ctx.actor, ctx.board, &card, &comment, &after, ctx.now)
                .await?;
        }
    }
    Ok(())
}
