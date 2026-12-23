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
    let data = load(&mut snap.tx, &id, &card_id).await?;
    finish(snap, &headers, data).await
}

/// Read a full card in the caller's authorized board snapshot.
pub(super) async fn load(
    conn: &mut SqliteConnection,
    board: &str,
    card: &str,
) -> Result<Value, WriteError> {
    let SqlJson(mut full) = sqlx::query_scalar::<_, SqlJson<Value>>(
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
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=c.boardId
         LEFT JOIN [Column] origin ON origin.id=k.archivedFromColumnId
           AND origin.boardId=c.boardId AND k.archivedAt IS NOT NULL
         LEFT JOIN ApiToken t ON t.id=k.claimedByTokenId AND (t.boardId IS NULL OR t.boardId=c.boardId)
         LEFT JOIN AgentSession s ON s.id=k.claimedBySessionId AND s.boardId=c.boardId
         WHERE c.boardId=? AND k.id=? AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    )
    .bind(board)
    .bind(card)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(WriteError::NotFound)?;
    let fields = full.as_object_mut().ok_or(WriteError::Corrupt)?;
    fields.retain(|_, v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty));

    // Keep summary counters and layout metadata out of the full Card model.
    let mut summary = cards::hydrate(conn, board, &[card])
        .await?
        .pop()
        .ok_or(WriteError::Corrupt)?;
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
    for link in links(conn, board, card).await? {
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
    card: &str,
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
         SELECT l.id,l.type AS kind,k.id AS peer,l.fromCardId=?2 AS outgoing,
           k.archivedAt IS NOT NULL AS archived,k.deletedAt IS NOT NULL AS deleted,
           EXISTS(SELECT 1 FROM done_columns WHERE id=c.id) AS done
         FROM CardLink l
         JOIN Card k ON k.id=iif(l.fromCardId=?2,l.toCardId,l.fromCardId)
         JOIN [Column] c ON c.id=k.columnId AND c.boardId=?1
         WHERE (l.fromCardId=?2 OR l.toCardId=?2) AND l.boardId=?1 AND l.deletedAt IS NULL
           AND l.type IN ('blocks','relates_to','duplicates')
           AND (l.fromCardId=?2 OR k.deletedAt IS NULL)
         ORDER BY l.position,l.id",
    )
    .bind(board)
    .bind(card)
    .fetch_all(conn)
    .await?;
    Ok(rows)
}
