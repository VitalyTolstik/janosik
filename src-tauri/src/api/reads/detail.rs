use super::*;
use axum::extract::Path;
use sqlx::SqliteConnection;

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

/// Hydrate a single card or an ordered preimage batch in three bounded queries.
/// A missing, deleted or foreign card invalidates the entire preimage.
pub(super) async fn load(
    conn: &mut SqliteConnection,
    board: &str,
    ids: &[&str],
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
    let summaries = cards::hydrate(conn, board, ids).await?;
    let mut groups: Vec<Vec<Link>> = (0..ids.len()).map(|_| Vec::new()).collect();
    for row in links(conn, board, ids).await? {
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
        // Keep outgoing rows to soft-deleted targets for undo, without counting them.
        if !link.deleted {
            count += 1;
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
    deleted: bool,
    done: bool,
}

async fn links(
    conn: &mut SqliteConnection,
    board: &str,
    ids: &[&str],
) -> Result<Vec<Link>, WriteError> {
    // Check both endpoints even when the link row itself claims this board.
    // As in workflowDoneColumnIds, fall back to the last live column.
    let rows = sqlx::query_as::<_, Link>(
        "WITH configured AS (
           SELECT c.id FROM Board b, json_each(b.workflow,'$.doneColumnIds') d
           JOIN [Column] c ON c.id=d.value AND c.boardId=b.id AND c.deletedAt IS NULL
           WHERE b.id=?1
         ), done_columns AS (
           SELECT id FROM configured
           UNION ALL
           SELECT (SELECT id FROM [Column] WHERE boardId=?1 AND deletedAt IS NULL
                   ORDER BY position DESC,id DESC LIMIT 1) WHERE NOT EXISTS(SELECT 1 FROM configured)
         )
         SELECT selected.key AS idx,l.id,l.type AS kind,k.id AS peer,l.fromCardId=selected.value AS outgoing,
           k.archivedAt IS NOT NULL AS archived,k.deletedAt IS NOT NULL AS deleted,
           EXISTS(SELECT 1 FROM done_columns WHERE id=c.id) AS done
         FROM json_each(?2) selected
         CROSS JOIN CardLink l ON (l.fromCardId=selected.value OR l.toCardId=selected.value)
         CROSS JOIN Card k ON k.id=iif(l.fromCardId=selected.value,l.toCardId,l.fromCardId)
         CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
         WHERE l.boardId=?1 AND l.deletedAt IS NULL
           AND l.type IN ('blocks','relates_to','duplicates')
           AND (l.fromCardId=selected.value OR k.deletedAt IS NULL)
         ORDER BY l.position,l.id",
    )
    .bind(board)
    .bind(SqlJson(ids))
    .fetch_all(conn)
    .await?;
    Ok(rows)
}
