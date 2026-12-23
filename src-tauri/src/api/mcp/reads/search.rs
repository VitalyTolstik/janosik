//! Scoped search and ready-work projections. Only selected faces reach the
//! result. Description, checklist, comment and file matches reveal no text.
mod reference;
#[cfg(test)]
mod tests;
pub(super) use reference::parse as board_reference;

use super::*;
use futures_util::TryStreamExt;
use sqlx::{types::Json, SqliteConnection};
use std::collections::BTreeSet;

// Use the same board, placement and user filters for both indexed lookups
// and text search. A deleted column can still hold an archived card.
macro_rules! visible {
    () => { "c.boardId=?1 AND k.deletedAt IS NULL
        AND ((c.deletedAt IS NULL AND k.archivedAt IS NULL) OR (?2 AND k.archivedAt IS NOT NULL))
        AND (?3 IS NULL OR coalesce(k.priority,'medium')=?3)
        AND (?4 IS NULL OR k.assigneeId=?4)
        AND (?5 IS NULL OR EXISTS(
          SELECT 1 FROM CardLabel kl JOIN Label l ON l.id=kl.labelId
          WHERE kl.cardId=k.id AND kl.labelId=?5 AND l.boardId=?1 AND l.deletedAt IS NULL))" };
}

macro_rules! lookup {
    ($column:literal) => {
        concat!(
            "SELECT k.id FROM Card k CROSS JOIN [Column] c ON c.id=k.columnId WHERE ",
            $column,
            "=?6 AND ",
            visible!()
        )
    };
}

enum Exact {
    Key(String),
    Id(String),
}

impl Exact {
    fn parse(query: &str, reference: &Value) -> Option<Self> {
        if let Some(id) = reference["cardId"].as_str() {
            return Some(Self::Id(id.to_owned()));
        }
        if let Some(key) = reference["cardKey"].as_str() {
            return Some(Self::Key(key.to_uppercase()));
        }
        if query.is_empty() {
            return None;
        }
        // shared/card-keys.ts cardIssueKeyNumber. A key-shaped query
        // cannot fall back to an unrelated card with a matching raw id.
        let key = query.to_uppercase();
        if key.split_once('-').is_some_and(|(prefix, digits)| {
            (1..=12).contains(&prefix.len())
                && prefix.bytes().all(|c| c.is_ascii_alphanumeric())
                && digits.bytes().all(|c| c.is_ascii_digit())
                && matches!(digits.parse::<u64>(), Ok(1..=9_007_199_254_740_991))
        }) {
            Some(Self::Key(key))
        } else {
            Some(Self::Id(query.to_owned()))
        }
    }

    async fn lookup(
        &self,
        db: &mut SqliteConnection,
        board: &str,
        args: &Value,
        direct: bool,
    ) -> Result<Option<Value>, WriteError> {
        let (sql, needle) = match self {
            Self::Key(key) => (lookup!("k.issueKey"), key),
            Self::Id(id) => (lookup!("k.id"), id),
        };
        let id = sqlx::query_scalar::<_, String>(sql)
            .bind(board)
            .bind(direct || args["include_archived"] == true)
            .bind(args["priority"].as_str())
            .bind(args["assigneeId"].as_str())
            .bind(args["labelId"].as_str())
            .bind(needle)
            .fetch_optional(&mut *db)
            .await?;
        let Some(id) = id else { return Ok(None) };
        Ok(faces(db, board, vec![id], args["detail"] == "full")
            .await?
            .pop())
    }
}

// Keep documents out of the candidate set and sort keys.
macro_rules! eligible {
    () => {
        concat!(
            "
    WITH eligible AS MATERIALIZED (
      SELECT k.archivedAt IS NOT NULL AS archived,c.position AS col_pos,k.position AS pos,k.id
      FROM [Column] c CROSS JOIN Card k ON k.columnId=c.id
      WHERE ",
            visible!(),
            " AND (?6 IS NULL OR k.id<>?6)
    ) "
        )
    };
}

const FILTERED: &str = concat!(
    eligible!(),
    "SELECT e.*,'' FROM eligible e ORDER BY archived,col_pos,pos,id LIMIT ?7"
);

// SQLite's built-in lower() is ASCII only. Stream one field at a time
// without sorting or concatenating entire card documents in SQLite.
const TEXT: &str = concat!(eligible!(), "
    SELECT e.*,k.title FROM eligible e CROSS JOIN Card k ON k.id=e.id
    UNION ALL SELECT e.*,k.description FROM eligible e CROSS JOIN Card k ON k.id=e.id
      WHERE k.description IS NOT NULL
    UNION ALL SELECT e.*,i.text FROM eligible e CROSS JOIN Checklist l ON l.cardId=e.id
      CROSS JOIN ChecklistItem i ON i.checklistId=l.id WHERE l.deletedAt IS NULL AND i.deletedAt IS NULL
    UNION ALL SELECT e.*,m.text FROM eligible e CROSS JOIN Comment m ON m.cardId=e.id
      WHERE m.deletedAt IS NULL
    UNION ALL SELECT e.*,a.fileName FROM eligible e CROSS JOIN Attachment a ON a.cardId=e.id
      WHERE a.boardId=?1 AND a.deletedAt IS NULL AND NOT a.isInline AND NOT a.descriptionDetached");

async fn keys(
    db: &mut SqliteConnection,
    board: &str,
    args: &Value,
    exclude: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<Vec<String>, WriteError> {
    let sql = if query.is_empty() { FILTERED } else { TEXT };
    let mut stmt = sqlx::query_as::<_, (bool, i64, i64, String, String)>(sql)
        .bind(board)
        .bind(args["include_archived"] == true)
        .bind(args["priority"].as_str())
        .bind(args["assigneeId"].as_str())
        .bind(args["labelId"].as_str())
        .bind(exclude);
    if query.is_empty() {
        stmt = stmt.bind(limit as i64);
    }
    let needle = query.to_lowercase();
    let mut stream = stmt.fetch(db);
    let mut selected = BTreeSet::new();
    while let Some((archived, column, pos, key, text)) = stream.try_next().await? {
        let rank = (archived, column, pos, key);
        if selected.len() == limit && selected.last().is_some_and(|last| last <= &rank) {
            continue;
        }
        if !selected.contains(&rank) && (needle.is_empty() || text.to_lowercase().contains(&needle))
        {
            selected.insert(rank);
            if selected.len() > limit {
                selected.pop_last();
            }
        }
    }
    Ok(selected.into_iter().map(|(_, _, _, key)| key).collect())
}

fn snippet(value: &str) -> String {
    let mut remaining = 280;
    for (index, ch) in value.char_indices() {
        if ch.len_utf16() > remaining {
            return format!("{}…", &value[..index]);
        }
        remaining -= ch.len_utf16();
    }
    value.to_owned()
}

async fn faces(
    db: &mut SqliteConnection,
    board: &str,
    ids: Vec<String>,
    full: bool,
) -> Result<Vec<Value>, WriteError> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let found=sqlx::query_scalar::<_,Json<Value>>(
        "SELECT json_object('id',k.id,'title',k.title,'issueKey',k.issueKey,
          'boardId',b.id,'boardTitle',b.title,'column',iif(k.archivedAt IS NULL,c.title,'(archived)'),
          'priority',coalesce(k.priority,'medium'),'assigneeId',k.assigneeId,'dueDate',k.dueDate,
          'archived',json(iif(k.archivedAt IS NULL,'false','true')),'descriptionChars',k.descriptionLength,
          'description',CASE WHEN ?3 THEN substr(k.description,1,281) END)
         FROM json_each(?2) pick CROSS JOIN Card k ON k.id=pick.value
         CROSS JOIN [Column] c ON c.id=k.columnId CROSS JOIN Board b ON b.id=c.boardId
         WHERE b.id=?1 AND k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
         ORDER BY pick.key"
    ).bind(board).bind(Json(ids)).bind(full).fetch_all(db).await?;
    let mut hits = Vec::with_capacity(found.len());
    for Json(mut item) in found {
        let fields = item.as_object_mut().ok_or(WriteError::Corrupt)?;
        if fields["issueKey"].is_null() {
            fields.remove("issueKey");
        }
        if !full {
            fields.remove("description");
            fields.remove("descriptionChars");
        } else if let Some(text) = fields["description"].as_str() {
            fields.insert("description".to_owned(), json!(snippet(text)));
        }
        item["cardPath"] = json!(card::path(board, &item));
        hits.push(item);
    }
    Ok(hits)
}

async fn ready_cards(
    db: &mut SqliteConnection,
    board: &str,
    limit: usize,
) -> Result<Vec<Value>, WriteError> {
    let Json(mut info)=sqlx::query_scalar::<_,Json<Value>>(
        "SELECT json_object('title',title,'archivedAt',archivedAt,'workflow',json(workflow)) FROM Board WHERE id=?"
    ).bind(board).fetch_one(&mut *db).await?;
    if !info["archivedAt"].is_null() {
        return Ok(vec![]);
    }
    crate::db::writer::workflow::normalize_board(&mut info);
    let done = done_columns(db, board, false).await?;
    let work=sqlx::query_scalar::<_,Json<Value>>(
        "WITH initial AS (
            SELECT id,title FROM [Column] WHERE boardId=?1 AND deletedAt IS NULL
            ORDER BY (id=?2) DESC,position,id LIMIT 1
         ), done AS (SELECT value AS id FROM json_each(?3))
         SELECT json_object('id',k.id,'title',k.title,'boardId',?1,'boardTitle',?4,'column',c.title,
             'priority',coalesce(k.priority,'medium'),'descriptionChars',k.descriptionLength)
         FROM initial c CROSS JOIN Card k ON k.columnId=c.id
         WHERE k.deletedAt IS NULL AND k.archivedAt IS NULL AND k.assigneeId IS NULL
           AND (k.claimedBy IS NULL OR k.leaseUntil IS NULL OR k.leaseUntil<=unixepoch('subsec')*1000)
           AND NOT EXISTS (
             SELECT 1 FROM CardLink l INDEXED BY CardLink_toCardId_idx
             CROSS JOIN Card source ON source.id=l.fromCardId
             CROSS JOIN [Column] origin ON origin.id=source.columnId
             WHERE l.toCardId=k.id AND l.boardId=?1 AND l.deletedAt IS NULL AND l.type='blocks'
               AND l.fromCardId<>k.id AND source.deletedAt IS NULL AND source.archivedAt IS NULL
               AND origin.boardId=?1 AND origin.deletedAt IS NULL
               AND NOT EXISTS(SELECT 1 FROM done WHERE id=origin.id)
           )
         ORDER BY CASE k.priority WHEN 'blocker' THEN 0 WHEN 'highest' THEN 1 WHEN 'high' THEN 2
               WHEN 'low' THEN 4 WHEN 'lowest' THEN 5 ELSE 3 END,k.position,k.id LIMIT ?5"
    ).bind(board).bind(info["workflow"]["initialColumnId"].as_str()).bind(Json(done))
        .bind(s(&info["title"])).bind(limit as i64).fetch_all(db).await?;
    Ok(work.into_iter().map(|Json(item)| item).collect())
}

fn priority(item: &Value) -> usize {
    ["blocker", "highest", "high", "medium", "low", "lowest"]
        .iter()
        .position(|key| *key == s(&item["priority"]))
        .unwrap_or(3)
}

fn render(args: &Value, ready: bool, mut hits: Vec<Value>) -> Value {
    let mut truncated = false;
    loop {
        let mut text = match (hits.len(), ready) {
            (0, true) => "No cards are ready to work.".into(),
            (0, false) => "No cards matched.".into(),
            (n, true) => format!("# {n} card(s) ready\n"),
            (n, false) => format!("# {n} card(s)\n"),
        };
        for item in &hits {
            let key = item["issueKey"]
                .as_str()
                .map_or_else(String::new, |v| format!("{v} "));
            let rank = if ready {
                format!("{} — ", s(&item["priority"]))
            } else {
                String::new()
            };
            text.push_str(&format!(
                "\n- {key}{} — {} › {} — {rank}`{}`",
                s(&item["title"]),
                s(&item["boardTitle"]),
                s(&item["column"]),
                s(&item["id"])
            ));
        }
        let mut payload = json!({"results":hits});
        if truncated {
            payload["truncated"] = json!(true);
        }
        if ready || hits.len() <= 1 || super::super::format::fits(&payload, &text) {
            if truncated {
                text.push_str(
                    "\n\nSome matches exceed the response limit. Narrow the query or filters.",
                );
            }
            return respond(args, payload, text);
        }
        truncated = true;
        hits.truncate(hits.len() / 2);
    }
}

pub(super) async fn find(ctx: &Context, args: &Value, ready: bool) -> Result<Value, Value> {
    let query = s(&args["query"]).trim();
    let reference = board_reference(query, "card")?.unwrap_or(Value::Null);
    if !reference.is_null()
        && reference.get("cardId").is_none()
        && reference.get("cardKey").is_none()
    {
        return Err(error(
            "validation_failed",
            "This link does not identify a card.",
        ));
    }
    if !reference.is_null()
        && args
            .get("boardId")
            .is_some_and(|board| *board != reference["boardId"])
    {
        return Err(error(
            "validation_failed",
            "The link names a different board from boardId. Use the same board for both.",
        ));
    }
    let query = if reference.is_null() { query } else { "" };
    let limit = if reference.is_null() {
        args["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize
    } else {
        1
    };
    let boards = if let Some(board) = reference["boardId"].as_str().or(args["boardId"].as_str()) {
        json!([{"id":id(board)?}])
    } else {
        ctx.get("/boards").await?
    };
    let target = Exact::parse(query, &reference);
    // A one-result search can finish with only unique index probes, even
    // when the matching board is last. Never hold a connection per board.
    if limit == 1 && rows(&boards).len() > 1 {
        if let Some(target) = &target {
            for candidate in rows(&boards) {
                let board = arg(candidate, "id")?;
                let mut snap = snapshot(&ctx.state, &ctx.principal, board)
                    .await
                    .map_err(denied)?;
                let hit = target
                    .lookup(&mut snap.tx, board, args, false)
                    .await
                    .map_err(denied)?;
                snap.tx.commit().await.map_err(|e| denied(e.into()))?;
                if let Some(hit) = hit {
                    return Ok(render(args, false, vec![hit]));
                }
            }
        }
    }

    let mut results = Vec::new();
    let mut preferred: Option<Value> = None;
    for candidate in rows(&boards) {
        let board = arg(candidate, "id")?;
        let mut snap = snapshot(&ctx.state, &ctx.principal, board)
            .await
            .map_err(denied)?;
        if ready {
            results.extend(
                ready_cards(&mut snap.tx, board, limit)
                    .await
                    .map_err(denied)?,
            );
            // Stable ties retain the selected card position and id order.
            results.sort_by(|a, b| {
                priority(a)
                    .cmp(&priority(b))
                    .then_with(|| s(&a["boardId"]).cmp(s(&b["boardId"])))
            });
            results.truncate(limit);
        } else {
            // Both id and issueKey are globally unique. Check the exact
            // target and any remaining text matches on this same snapshot.
            if let Some(target) = target.as_ref().filter(|_| preferred.is_none()) {
                preferred = target
                    .lookup(&mut snap.tx, board, args, !reference.is_null())
                    .await
                    .map_err(denied)?;
                if preferred.is_some() {
                    results.truncate(limit - 1);
                }
            }
            let remaining = limit - results.len() - usize::from(preferred.is_some());
            if reference.is_null() && remaining > 0 {
                let exclude = preferred.as_ref().map(|hit| s(&hit["id"]));
                let ids = keys(&mut snap.tx, board, args, exclude, query, remaining)
                    .await
                    .map_err(denied)?;
                results.extend(
                    faces(&mut snap.tx, board, ids, args["detail"] == "full")
                        .await
                        .map_err(denied)?,
                );
            }
        }
        snap.tx.commit().await.map_err(|e| denied(e.into()))?;
        if !ready
            && (preferred.is_some() || target.is_none())
            && results.len() + usize::from(preferred.is_some()) == limit
        {
            break;
        }
    }
    if let Some(hit) = preferred {
        results.insert(0, hit);
    }
    Ok(render(args, ready, results))
}
