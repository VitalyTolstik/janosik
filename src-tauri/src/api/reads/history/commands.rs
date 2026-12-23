//! Both feeds seek to the cursor before reading display snapshots. The card
//! index identifies membership, even when the command touched several cards.
use super::*;

// Keep the filters inside the ordered query, before LIMIT. The board and card
// variants need different leading indexes for the same (time, sequence) seek.
macro_rules! page_sql {
    (board) => {
        page_sql!(
            "Command c INDEXED BY Command_boardId_createdAt_seq_idx",
            "c.boardId=?1 AND (c.createdAt,c.seq)<(?2,?3) AND c.createdAt>=?4
             AND json_array_length(c.touches)>0",
            "c.createdAt DESC,c.seq DESC"
        )
    };
    (card) => {
        page_sql!(
            "CommandCardTouch t CROSS JOIN Command c INDEXED BY Command_seq
             ON c.seq=t.seq AND c.boardId=t.boardId AND c.createdAt=t.createdAt",
            "t.boardId=?1 AND t.touch=?11 AND (t.createdAt,t.seq)<(?2,?3) AND t.createdAt>=?4",
            "t.createdAt DESC,t.seq DESC"
        )
    };
    ($source:literal, $scope:literal, $order:literal) => {
        concat!(
            include_str!("commands/projection.sql"),
            " FROM ", $source,
            " LEFT JOIN User u ON u.id=c.actorId
              LEFT JOIN CommandDetail d ON d.commandId=c.id AND d.createdAt=c.createdAt AND d.boardId=c.boardId
              WHERE ", $scope,
            " AND (?5 IS NULL OR c.actorType=?5)
              AND (?6 IS NULL OR c.apiTokenId=?6)
              AND (?7 IS NULL OR c.agentSessionId=?7)
              AND (?8 IS NULL OR c.runId=?8)
              AND (?9 IS NULL OR c.type=?9)
              ORDER BY ", $order, " LIMIT ?10"
        )
    };
}

#[cfg(test)]
const PLANS: [&str; 2] = [
    concat!("EXPLAIN QUERY PLAN ", page_sql!(board)),
    concat!("EXPLAIN QUERY PLAN ", page_sql!(card)),
];

#[cfg(test)]
mod tests;

/// A malformed legacy snapshot must not hide a command or expose extra keys.
fn entry((SqlJson(mut item), changes): (SqlJson<Value>, Option<String>)) -> Value {
    if let Some(changes) = changes.and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok()) {
        let lines: Vec<_> = changes
            .iter()
            .filter_map(|line| {
                let field = line["field"].as_str()?;
                Some(json!({"field":field,"from":line["from"].as_str(),"to":line["to"].as_str()}))
            })
            .collect();
        if !lines.is_empty() {
            item["changes"] = Value::Array(lines);
        }
    }
    super::super::omit_nulls(item)
}

pub(super) async fn page(
    db: &mut SqliteConnection,
    board: &str,
    card: Option<&str>,
    query: &Filters,
    cursor: Option<&Cursor>,
    take: i64,
) -> Result<Vec<Value>, WriteError> {
    // At a shared timestamp all commands precede activities. Sequence numbers
    // start at one, so zero excludes that whole millisecond after an activity.
    let bound = match cursor {
        Some(Cursor::Command(at, seq)) => (*at, *seq),
        Some(Cursor::Activity(at, _)) => (*at, 0),
        None => (i64::MAX, i64::MAX),
    };
    let (at, seq) = bound.min((query.to.unwrap_or(i64::MAX), i64::MAX));
    let sql = if card.is_some() {
        page_sql!(card)
    } else {
        page_sql!(board)
    };
    let mut statement = sqlx::query_as::<_, (SqlJson<Value>, Option<String>)>(sql)
        .bind(board)
        .bind(at)
        .bind(seq)
        .bind(query.from.unwrap_or(i64::MIN))
        .bind(query.actor_type.as_deref())
        .bind(query.api_token_id.as_deref())
        .bind(query.agent_session_id.as_deref())
        .bind(query.run_id.as_deref())
        .bind(query.kind.as_deref())
        .bind(take);
    if let Some(card) = card {
        statement = statement.bind(format!("card:{card}"));
    }
    let rows = statement.fetch_all(db).await?;
    Ok(rows.into_iter().map(entry).collect())
}
