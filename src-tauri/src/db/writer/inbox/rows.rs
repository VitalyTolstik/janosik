use super::*;

// Each query is bound to the same account and optional board. A per-tab
// filter affects the selected rows, never the badges for the other tabs.
macro_rules! page_sql {
    () => {
        concat!(
            "SELECT n.id FROM AttentionNotification n INDEXED BY attentionPage WHERE ",
            include_str!("scope.sql"),
            " AND (?3 IS NULL OR (",
            include_str!("category.sql"),
            ")=?3)
              AND (n.createdAt,n.id)<(?4,?5) AND (NOT ?6 OR n.readAt IS NULL)
              ORDER BY n.createdAt DESC,n.id DESC LIMIT ?7"
        )
    };
}

#[cfg(test)]
pub(super) const PLAN: &str = concat!("EXPLAIN QUERY PLAN ", page_sql!());

pub(in crate::db::writer) async fn counts(
    db: &mut SqliteConnection,
    user: &str,
    board: Option<&str>,
) -> Result<Value, WriteError> {
    let (all, mentions, approvals): (i64, i64, i64) = sqlx::query_as(concat!(
        "WITH unread AS (SELECT ",
        include_str!("category.sql"),
        " AS tab FROM AttentionNotification n WHERE n.readAt IS NULL AND ",
        include_str!("scope.sql"),
        ") SELECT count(*), count(*) FILTER(WHERE tab='mention'),
                  count(*) FILTER(WHERE tab='approval') FROM unread"
    ))
    .bind(user)
    .bind(board)
    .fetch_one(db)
    .await?;
    Ok(json!({"all":all,"mentions":mentions,"approvals":approvals,"system":all-mentions-approvals}))
}

/// Hydrate only the selected keys. A stale card reference may keep its ID,
/// but it must never reveal the title or issue key of another board's card.
pub(in crate::db::writer) async fn items(
    db: &mut SqliteConnection,
    user: &str,
    ids: &[&str],
) -> Result<Vec<Value>, WriteError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query_scalar::<_,Json<Value>>(concat!(
        "WITH selected AS (
           SELECT j.key AS ordinal,n.id,n.type,n.boardId,n.title,n.body,n.data,n.readAt,n.createdAt,",
        include_str!("category.sql"),
        " AS category,coalesce(n.cardId,CASE WHEN json_type(n.data,'$.cardId')='text'
                THEN nullif(n.data->>'cardId','') END) AS cardId
           FROM json_each(?3) j CROSS JOIN AttentionNotification n ON n.id=j.value
           WHERE ",
        include_str!("scope.sql"),
        ") ",
        include_str!("items.sql")
    ))
    .bind(user)
    .bind(None::<&str>)
    .bind(Json(ids))
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(|Json(row)| row).collect())
}

pub(super) async fn list(
    db: &mut SqliteConnection,
    user: &str,
    page: Page,
) -> Result<Value, WriteError> {
    let board = page.board.as_deref();
    let (at, id) = page.cursor.unwrap_or((i64::MAX, String::new()));
    let mut keys: Vec<String> = sqlx::query_scalar(page_sql!())
        .bind(user)
        .bind(board)
        .bind(page.category.tab())
        .bind(at)
        .bind(id)
        .bind(page.unread_only)
        .bind(page.limit as i64 + 1)
        .fetch_all(&mut *db)
        .await?;
    let more = keys.len() > page.limit;
    keys.truncate(page.limit);
    let ids: Vec<_> = keys.iter().map(String::as_str).collect();
    let items = items(db, user, &ids).await?;
    let next = if more {
        let last = items.last().ok_or(WriteError::Corrupt)?;
        Some(format!(
            "{}:{}",
            last["createdAt"].as_i64().ok_or(WriteError::Corrupt)?,
            last["id"].as_str().ok_or(WriteError::Corrupt)?
        ))
    } else {
        None
    };
    let counts = counts(db, user, board).await?;
    let unread = match page.category {
        Category::All => &counts["all"],
        Category::Approvals => &counts["approvals"],
        Category::Mentions => &counts["mentions"],
        Category::System => &counts["system"],
    };
    Ok(json!({"items":items,"nextCursor":next,"unreadCount":unread,"counts":counts}))
}

pub(super) async fn mark(
    db: &mut SqliteConnection,
    user: &str,
    id: &str,
    read_at: Option<i64>,
) -> Result<Value, WriteError> {
    // Repeated reads must return the original persisted timestamp.
    sqlx::query(concat!(
        "UPDATE AttentionNotification AS n SET readAt=?4 WHERE ",
        include_str!("scope.sql"),
        " AND n.id=?3 AND (n.readAt IS NULL)<>(?4 IS NULL)"
    ))
    .bind(user)
    .bind(None::<&str>)
    .bind(id)
    .bind(read_at)
    .execute(&mut *db)
    .await?;
    items(db, user, &[id])
        .await?
        .pop()
        .ok_or(WriteError::NotFound)
}

pub(super) async fn mark_all(
    db: &mut SqliteConnection,
    user: &str,
    board: Option<&str>,
    category: Category,
    now: i64,
) -> Result<Value, WriteError> {
    let updated = sqlx::query(concat!(
        "UPDATE AttentionNotification AS n SET readAt=?4 WHERE ",
        include_str!("scope.sql"),
        " AND n.readAt IS NULL AND (?3 IS NULL OR (",
        include_str!("category.sql"),
        ")=?3)"
    ))
    .bind(user)
    .bind(board)
    .bind(category.tab())
    .bind(now)
    .execute(&mut *db)
    .await?
    .rows_affected();
    let counts = counts(db, user, board).await?;
    Ok(json!({"updated":updated,"counts":counts}))
}
