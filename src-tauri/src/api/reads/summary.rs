use super::*;
use axum::extract::{rejection::QueryRejection, Path, Query};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Params {
    limit: Option<u16>,
}

#[derive(sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
struct Column {
    id: String,
    title: String,
    wip_limit: Option<i64>,
    accent_type: Option<String>,
    accent_value: Option<String>,
    created_at: i64,
}

type Keys = Vec<(String, i64)>;

async fn window(
    conn: &mut sqlx::SqliteConnection,
    board: &str,
    column: Option<&str>,
    rows: &Keys,
    limit: usize,
) -> Result<(Vec<Value>, Option<String>), WriteError> {
    let keys = rows
        .iter()
        .take(limit)
        .map(|(key, _)| key.as_str())
        .collect::<Vec<_>>();
    let data = cards::hydrate(conn, board, &keys).await?;
    let cursor = if rows.len() > limit {
        let (key, order) = &rows[limit - 1];
        Some(cards::cursor(board, column, key, *order))
    } else {
        None
    };
    Ok((data, cursor))
}

pub(super) async fn summary(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let Ok(Query(params)) = query else {
        return Ok(invalid());
    };
    let limit = params.limit.unwrap_or(50).clamp(1, 100) as usize;
    let mut snap = snapshot(&state, &principal, &id).await?;
    let conn = &mut *snap.tx;
    let SqlJson(board) = sqlx::query_scalar::<_, SqlJson<Value>>(
        "SELECT json_object('id',b.id,'title',b.title,'createdAt',b.createdAt,'updatedAt',b.updatedAt,
            'archivedAt',b.archivedAt,'columnStyle',b.columnStyle,'cardKeyPrefix',n.prefix,'role','ADMIN',
            'workflow',json(b.workflow),'agentPolicy',json(b.agentPolicy),'agentsPausedAt',b.agentsPausedAt,
            'agentsPausedBy',b.agentsPausedBy,'agentsPauseReason',b.agentsPauseReason)
         FROM Board b LEFT JOIN BoardCardKeyNamespace n ON n.boardId=b.id WHERE b.id=?",
    )
    .bind(&id)
    .fetch_one(&mut *conn)
    .await?;
    let columns = sqlx::query_as::<_, Column>(
        "SELECT id,title,wipLimit,accentType,accentValue,createdAt FROM [Column]
         WHERE boardId=? AND deletedAt IS NULL ORDER BY position,id",
    )
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?;

    // The store needs the full order for moves, but only one page of card
    // summaries per column. No card bodies are read on this path.
    let mut by_column: BTreeMap<String, Keys> = BTreeMap::new();
    for (column, key, position) in sqlx::query_as::<_, (String, String, i64)>(
        "SELECT k.columnId,k.id,k.position FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE c.boardId=? AND c.deletedAt IS NULL AND k.deletedAt IS NULL AND k.archivedAt IS NULL
         ORDER BY k.columnId,k.position,k.id",
    )
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?
    {
        by_column.entry(column).or_default().push((key, position));
    }
    let mut archived = Keys::new();
    let mut counts = BTreeMap::new();
    for (column, key, at) in sqlx::query_as::<_, (String, String, i64)>(
        "SELECT k.columnId,k.id,k.archivedAt FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE c.boardId=? AND k.deletedAt IS NULL AND k.archivedAt IS NOT NULL
         ORDER BY k.archivedAt DESC,k.id DESC",
    )
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?
    {
        *counts.entry(column).or_insert(0usize) += 1;
        archived.push((key, at));
    }
    state.counts.put(&id, snap.revision, archived.len());
    let mut views = Vec::with_capacity(columns.len());
    for col in columns {
        let rows = by_column.remove(&col.id).unwrap_or_default();
        let (cards, next) = window(conn, &id, Some(&col.id), &rows, limit).await?;
        let mut view = json!({"id":col.id,"title":col.title,"createdAt":col.created_at,"wipLimit":col.wip_limit,
          "count":rows.len(),"archivedCount":counts.get(&col.id).copied().unwrap_or_default(),
          "cardIds":rows.into_iter().map(|(key,_)|key).collect::<Vec<_>>(),
          "cards":cards,"nextCursor":next,"hasMore":next.is_some()});
        if let (Some(kind), Some(value)) = (col.accent_type, col.accent_value) {
            view["accent"] = json!({"type":kind,"value":value});
        }
        views.push(view);
    }
    let (past, next) = window(conn, &id, None, &archived, limit).await?;
    let labels = sqlx::query_scalar::<_, SqlJson<Value>>(
        "SELECT json_object('id',id,'name',name,'color',color)
         FROM Label WHERE boardId=? AND deletedAt IS NULL ORDER BY position,id",
    )
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?;
    let epics = sqlx::query_scalar::<_, SqlJson<Value>>(
        "WITH progress AS (
          SELECT k.epicId AS id,count(*) AS total,
            sum(EXISTS(SELECT 1 FROM json_each(b.workflow,'$.doneColumnIds') WHERE value=k.columnId)) AS done
          FROM Card k JOIN [Column] c ON c.id=k.columnId JOIN Board b ON b.id=c.boardId
          WHERE b.id=?1 AND k.epicId IS NOT NULL AND k.archivedAt IS NULL AND k.deletedAt IS NULL
            AND c.deletedAt IS NULL GROUP BY k.epicId)
         SELECT json_object('id',e.id,'issueNumber',e.issueNumber,'title',e.title,'color',e.color,'status',e.status,
            'ownerId',e.ownerId,'startDate',e.startDate,'dueDate',e.dueDate,'completedAt',e.completedAt,
            'position',e.position,'createdAt',e.createdAt,'updatedAt',e.updatedAt,
            'progress',json_object('total',coalesce(p.total,0),'done',coalesce(p.done,0),'open',coalesce(p.total-p.done,0)))
         FROM Epic e LEFT JOIN progress p ON p.id=e.id WHERE e.boardId=?1 AND e.deletedAt IS NULL
         ORDER BY e.position,e.id",
    )
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .map(|SqlJson(v)| omit_nulls(v))
    .collect::<Vec<_>>();
    finish(
        snap,
        &headers,
        json!({
            "board":omit_nulls(board),"columns":views,"labels":labels,"epics":epics,
            "limits":{"cardsPerColumn":1000,"columns":12},"firstPageLimit":limit,"readModel":"v1",
            "archivedCardIds":archived.into_iter().map(|(key,_)|key).collect::<Vec<_>>(),
            "archivedCards":past,"archivedNextCursor":next
        }),
    )
    .await
}
