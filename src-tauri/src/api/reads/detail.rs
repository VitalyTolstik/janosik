use super::*;
use axum::extract::Path;
use sqlx::SqliteConnection;

/// Resolve a link target even when it is outside the visible card page.
pub(super) async fn by_key(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((id, key)): Path<(String, String)>,
) -> Read {
    let mut snap = snapshot(&state, &principal, &id).await?;
    let key = key.trim().to_ascii_uppercase();
    let (prefix, digits) = key.split_once('-').ok_or(WriteError::NotFound)?;
    if !(1..=12).contains(&prefix.len())
        || !prefix.bytes().all(|c| c.is_ascii_alphanumeric())
        || !digits.bytes().all(|c| c.is_ascii_digit())
        || !matches!(digits.parse::<u64>(), Ok(1..=9_007_199_254_740_991))
    {
        return Err(WriteError::NotFound);
    }
    let card: String = sqlx::query_scalar(
        "SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.issueKey=? AND c.boardId=? AND k.deletedAt IS NULL
           AND (k.archivedAt IS NOT NULL OR c.deletedAt IS NULL)",
    )
    .bind(key)
    .bind(id)
    .fetch_optional(&mut *snap.tx)
    .await?
    .ok_or(WriteError::NotFound)?;
    snap.tx.commit().await?;
    Ok(Json(json!({"cardId":card})).into_response())
}

pub(super) async fn detail(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((id, card_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Read {
    let mut snap = snapshot(&state, &principal, &id).await?;
    let data = load(&mut snap.tx, &id, &[&card_id])
        .await?
        .pop()
        .ok_or(WriteError::NotFound)?;
    finish(snap, &headers, data).await
}

/// Read the post-command card on the writer's existing transaction. A replay
/// after deletion can still return its receipt without a current card.
pub(crate) async fn card_on_connection(
    db: &mut SqliteConnection,
    board_id: &str,
    card_id: &str,
) -> Result<Option<Value>, WriteError> {
    match load(db, board_id, &[card_id]).await {
        Ok(mut rows) => {
            let mut dto = rows.pop().ok_or(WriteError::Corrupt)?;
            Ok(Some(dto["card"].take()))
        }
        Err(WriteError::NotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Hydrate a single card or an ordered preimage batch in bounded queries.
/// A missing, deleted or foreign card invalidates the entire preimage.
pub(super) async fn load(
    conn: &mut SqliteConnection,
    board: &str,
    ids: &[&str],
) -> Result<Vec<Value>, WriteError> {
    let done = done_columns(conn, board, false).await?;
    load_with_done(conn, board, ids, &done).await
}

pub(in crate::api) async fn load_with_done(
    conn: &mut SqliteConnection,
    board: &str,
    ids: &[&str],
    done: &[String],
) -> Result<Vec<Value>, WriteError> {
    let full = sqlx::query_scalar::<_, SqlJson<Value>>(
        "SELECT json_object(
           'description',k.description,'epicId',e.id,'archivedFromColumnId',origin.id,
           'claimedByTokenId',t.id,'claimedBySessionId',s.id,
           'acceptanceCriteria',json(k.acceptanceCriteria),'definitionOfDone',json(k.definitionOfDone),
           'checklists',json((SELECT json_group_array(json_object(
             'id',ch.id,'title',ch.title,
             'items',json((SELECT json_group_array(json_object(
               'id',i.id,'text',i.text,'done',json(iif(i.done,'true','false'))) ORDER BY i.position,i.id)
               FROM ChecklistItem i WHERE i.checklistId=ch.id AND i.deletedAt IS NULL))
             ) ORDER BY ch.position,ch.id)
             FROM Checklist ch WHERE ch.cardId=k.id AND ch.deletedAt IS NULL)))
         FROM json_each(?2) selected
         CROSS JOIN Card k ON k.id=selected.value
         CROSS JOIN [Column] c ON c.id=k.columnId
         LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=c.boardId
         LEFT JOIN [Column] origin ON origin.id=k.archivedFromColumnId
           AND origin.boardId=c.boardId AND k.archivedAt IS NOT NULL
         LEFT JOIN ApiToken t ON t.id=k.claimedByTokenId AND (t.boardId IS NULL OR t.boardId=c.boardId)
         LEFT JOIN AgentSession s ON s.id=k.claimedBySessionId AND s.boardId=c.boardId
         WHERE c.boardId=?1 AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
         ORDER BY selected.key",
    )
    .bind(board)
    .bind(SqlJson(ids))
    .fetch_all(&mut *conn).await?;
    if full.len() != ids.len() {
        return Err(WriteError::NotFound);
    }
    let summaries = cards::hydrate(conn, board, ids, done).await?;
    let mut groups: Vec<Vec<Link>> = (0..ids.len()).map(|_| Vec::new()).collect();
    for row in links(conn, board, ids, done).await? {
        groups
            .get_mut(row.idx as usize)
            .ok_or(WriteError::Corrupt)?
            .push(row);
    }
    full.into_iter()
        .zip(summaries)
        .zip(groups)
        .map(|((SqlJson(full), summary), group)| assemble(board, full, summary, group))
        .collect()
}

fn assemble(
    board: &str,
    mut full: Value,
    mut summary: Value,
    links: Vec<Link>,
) -> Result<Value, WriteError> {
    let fields = full.as_object_mut().ok_or(WriteError::Corrupt)?;
    fields.retain(|_, v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty));

    // Keep summary counters and layout metadata out of the full Card model.
    for key in [
        "id",
        "issueKey",
        "title",
        "dueDate",
        "priority",
        "assigneeId",
        "claimedBy",
        "leaseUntil",
        "cover",
        "labelIds",
        "createdAt",
        "updatedAt",
        "lastActorId",
        "archivedAt",
    ] {
        if let Some(value) = summary.get_mut(key) {
            fields.insert(key.into(), value.take());
        }
    }
    if summary["attachmentCount"].as_i64().is_some_and(|n| n > 0) {
        fields.insert("attachmentCount".into(), summary["attachmentCount"].take());
    }

    let mut incoming = Vec::new();
    let mut outgoing = Vec::new();
    let mut count = 0;
    let mut blocked = false;
    for link in links {
        // A dangling outgoing row survives for undo. Unreadable sources must
        // never appear in the reverse list or block a card.
        if link.visible {
            count += 1;
        } else if !link.outgoing {
            continue;
        }
        if link.outgoing {
            outgoing.push(json!({"id":link.id,"type":link.kind,"targetCardId":link.peer}));
        } else {
            blocked |= link.kind == "blocks" && !link.archived && !link.done;
            let mut row = json!({"id":link.id,"type":link.kind,"fromCardId":link.peer,
                                "fromArchived":link.archived});
            if link.done {
                row["fromDone"] = json!(true);
            }
            incoming.push(row);
        }
    }
    if !outgoing.is_empty() {
        fields.insert("links".into(), Value::Array(outgoing));
    }
    let mut dto = json!({"boardId":board,"columnId":summary["columnId"],"version":summary["version"],
                         "linkCount":count,"blocked":blocked});
    dto["incomingLinks"] = Value::Array(incoming);
    dto["card"] = full;
    Ok(dto)
}

#[derive(sqlx::FromRow)]
struct Link {
    idx: i64,
    id: String,
    kind: String,
    peer: String,
    outgoing: bool,
    archived: bool,
    visible: bool,
    done: bool,
}

async fn links(
    conn: &mut SqliteConnection,
    board: &str,
    ids: &[&str],
    done: &[String],
) -> Result<Vec<Link>, WriteError> {
    // Each direction probes the selected card's own index. An OR between
    // endpoints otherwise scans all links on this board for each requested id.
    let rows = sqlx::query_as::<_, Link>(
        "WITH done_columns(id) AS (SELECT value FROM json_each(?3)),
         edges AS (
            SELECT selected.key AS idx,l.id,l.type AS kind,l.toCardId AS peer,1 AS outgoing,l.position
            FROM json_each(?2) selected
            CROSS JOIN CardLink l INDEXED BY CardLink_fromCardId_position_idx ON l.fromCardId=selected.value
            WHERE l.boardId=?1 AND l.deletedAt IS NULL
            UNION ALL
            SELECT selected.key,l.id,l.type,l.fromCardId,0,l.position
            FROM json_each(?2) selected
            CROSS JOIN CardLink l INDEXED BY CardLink_toCardId_idx ON l.toCardId=selected.value
            WHERE l.boardId=?1 AND l.deletedAt IS NULL AND l.fromCardId<>selected.value
         )
         SELECT e.idx,e.id,e.kind,e.peer,e.outgoing,k.archivedAt IS NOT NULL AS archived,
           k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL) AS visible,
           EXISTS(SELECT 1 FROM done_columns WHERE id=c.id) AS done
         FROM edges e CROSS JOIN Card k ON k.id=e.peer
         CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
         WHERE e.kind IN ('blocks','relates_to','duplicates')
         ORDER BY e.position,e.id",
    )
    .bind(board)
    .bind(SqlJson(ids))
    .bind(SqlJson(done))
    .fetch_all(conn)
    .await?;
    Ok(rows)
}
