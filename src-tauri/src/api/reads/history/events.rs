//! Activities are strictly after commands in a timestamp tie. A command
//! cursor therefore includes all activities at its own timestamp.
use super::*;

macro_rules! page_sql {
    (board) => {
        concat!(
            "WITH events AS (SELECT * FROM Activity INDEXED BY Activity_boardId_createdAt_id_idx
     WHERE boardId=?1 AND ?2 IS NULL) ",
            include_str!("../../../../queries/history_activity.sql")
        )
    };
    (card) => {
        concat!(
            "WITH events AS (SELECT * FROM Activity INDEXED BY Activity_cardId_createdAt_id_idx
     WHERE boardId=?1 AND cardId=?2) ",
            include_str!("../../../../queries/history_activity.sql")
        )
    };
}

pub(super) async fn page(
    db: &mut SqliteConnection,
    board: &str,
    card: Option<&str>,
    query: &Filters,
    cursor: Option<&Cursor>,
    take: i64,
) -> Result<Vec<Value>, WriteError> {
    // The exclusive pair bound includes the entire last millisecond of
    // an inclusive "to" filter. Public timestamps are bounded by MAX_DATE.
    let end = query.to.unwrap_or(i64::MAX - 1);
    let (until, key) = match cursor {
        Some(Cursor::Activity(at, id)) if *at <= end => (*at, id.as_str()),
        Some(Cursor::Command(at, _)) => (end.min(*at) + 1, ""),
        _ => (end + 1, ""),
    };
    let rows = sqlx::query_scalar::<_, SqlJson<Value>>(if card.is_some() {
        page_sql!(card)
    } else {
        page_sql!(board)
    })
    .bind(board)
    .bind(card)
    .bind(query.from.unwrap_or(i64::MIN))
    .bind(until)
    .bind(key)
    .bind(&query.actor_type)
    .bind(&query.api_token_id)
    .bind(&query.agent_session_id)
    .bind(&query.run_id)
    .bind(&query.kind)
    .bind(take)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|SqlJson(value)| omit_nulls(value))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::MIGRATIONS;
    use sqlx::{Connection, Row};

    #[tokio::test]
    async fn both_feeds_seek_the_id_inside_a_timestamp_tie_without_sorting(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let mut db = SqliteConnection::connect("sqlite::memory:").await?;
        MIGRATIONS.run_direct(None, &mut db, false).await?;
        for (sql, card, index) in [
            (
                concat!("EXPLAIN QUERY PLAN ", page_sql!(board)),
                None,
                "Activity_boardId_createdAt_id_idx",
            ),
            (
                concat!("EXPLAIN QUERY PLAN ", page_sql!(card)),
                Some("k"),
                "Activity_cardId_createdAt_id_idx",
            ),
        ] {
            let plan = sqlx::query(sql)
                .bind("b")
                .bind(card)
                .bind(0_i64)
                .bind(123_i64)
                .bind("event")
                .bind(None::<String>)
                .bind(None::<String>)
                .bind(None::<String>)
                .bind(None::<String>)
                .bind(None::<String>)
                .bind(11_i64)
                .fetch_all(&mut db)
                .await?
                .iter()
                .map(|row| row.get::<String, _>("detail"))
                .collect::<Vec<_>>()
                .join("\n")
                .replace("COVERING ", "");
            assert!(plan.contains(&format!("USING INDEX {index}")), "{plan}");
            assert!(plan.contains("(createdAt,id)<(?,?)"), "{plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        }
        Ok(())
    }
}
