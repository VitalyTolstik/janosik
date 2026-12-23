use super::{changed, Column, Mutation, WriteError};
use icu_collator::{
    options::{CollatorOptions, Strength},
    Collator,
};
use icu_locale_core::Locale;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::HashMap;

pub(in crate::db::writer) async fn column_ids(
    db: &mut SqliteConnection,
    board: &str,
) -> Result<Vec<String>, WriteError> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM [Column] WHERE boardId=? AND deletedAt IS NULL ORDER BY position,id",
    )
    .bind(board)
    .fetch_all(db)
    .await?)
}

pub(in crate::db::writer) async fn write_columns(
    db: &mut SqliteConnection,
    board: &str,
    ids: &[String],
) -> Result<(), WriteError> {
    sqlx::query(
        "UPDATE [Column] AS c SET position=j.key FROM json_each(?) j
         WHERE c.boardId=? AND c.deletedAt IS NULL AND c.id=j.value AND c.position<>j.key",
    )
    .bind(Json(ids))
    .bind(board)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn move_column(
    db: &mut SqliteConnection,
    board: &str,
    column: &Column,
    action: &Value,
) -> Result<Mutation, WriteError> {
    let mut ids = column_ids(db, board).await?;
    let from = action["fromIndex"].as_u64().ok_or(WriteError::Invalid)?;
    let to = action["toIndex"].as_u64().ok_or(WriteError::Invalid)?;
    if from >= ids.len() as u64 || ids[from as usize] != column.id {
        return Ok(Mutation::noop());
    }
    let to = to.min((ids.len() - 1) as u64);
    if from == to {
        return Ok(Mutation::noop());
    }
    let moved = ids.remove(from as usize);
    ids.insert(to as usize, moved);
    write_columns(db, board, &ids).await?;
    Ok(Mutation {
        touches: ids.iter().map(|id| format!("column:{id}")).collect(),
        detail: Some(json!({"detail":column.title})),
        ..Mutation::default()
    })
}

#[derive(sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
struct Card {
    id: String,
    title: String,
    created_at: i64,
    due_date: Option<i64>,
    priority: Option<String>,
}

fn priority(card: &Card) -> u8 {
    match card.priority.as_deref() {
        Some("blocker") => 0,
        Some("highest") => 1,
        Some("high") => 2,
        Some("low") => 4,
        Some("lowest") => 5,
        _ => 3,
    }
}

fn title_sort(action: &Value) -> bool {
    action["type"] == "SORT_COLUMN" && action["sortBy"] == "title"
}

fn ordered<'a>(
    cards: &'a [Card],
    action: &Value,
    locale: impl FnOnce() -> Option<String>,
) -> Result<Vec<&'a Card>, WriteError> {
    let explicit = if action["type"] == "SET_COLUMN_CARD_ORDER" {
        Some(&action["cardIds"])
    } else if title_sort(action) {
        action.get("resolvedCardIds")
    } else {
        None
    };
    if let Some(ids) = explicit {
        // Removing each id while consuming the request enforces an exact permutation.
        let requested = ids.as_array().ok_or(WriteError::Invalid)?;
        if requested.len() != cards.len() {
            return Err(WriteError::Invalid);
        }
        let mut available: HashMap<_, _> =
            cards.iter().map(|card| (card.id.as_str(), card)).collect();
        return requested
            .iter()
            .map(|id| {
                let id = id.as_str().ok_or(WriteError::Invalid)?;
                available.remove(id).ok_or(WriteError::Invalid)
            })
            .collect();
    }

    // Rust stable sorts preserve the manual order of ties, as in boardReducer.
    let mut result: Vec<_> = cards.iter().collect();
    match action["sortBy"].as_str() {
        Some("createdAt") => result.sort_by_key(|card| card.created_at),
        Some("dueDate") => {
            result.sort_by_key(|card| (card.due_date.is_none(), card.due_date, card.created_at))
        }
        Some("priority") => result.sort_by_key(|card| priority(card)),
        Some("title") => {
            let prefs = locale()
                .and_then(|tag| tag.replace('_', "-").parse::<Locale>().ok())
                .map(Into::into)
                .unwrap_or_default();
            let mut options = CollatorOptions::default();
            options.strength = Some(Strength::Primary);
            let collator = Collator::try_new(prefs, options)
                .or_else(|_| Collator::try_new(Default::default(), options))
                .map_err(|_| WriteError::Corrupt)?;
            result.sort_by(|a, b| collator.compare(&a.title, &b.title));
        }
        _ => return Err(WriteError::Invalid),
    }
    Ok(result)
}

// Keep history bounded around the first difference, matching command-details.ts.
fn clip(value: &str, prefix: usize) -> String {
    const LIMIT: usize = 1_024;
    let units: Vec<_> = value.encode_utf16().collect();
    if units.len() <= LIMIT {
        return value.to_owned();
    }
    let start = prefix.saturating_sub((LIMIT - 2) / 2);
    let end = start + LIMIT - usize::from(start > 0);
    let cut = end < units.len();
    let body = &units[start..end.min(units.len()) - usize::from(cut)];
    let mut output = String::new();
    if start > 0 {
        output.push('…');
    }
    output.extend(char::decode_utf16(body.iter().copied()).flatten());
    if cut {
        output.push('…');
    }
    output
}

pub(super) async fn reorder_cards(
    db: &mut SqliteConnection,
    column: &Column,
    action: &Value,
    locale: impl FnOnce() -> Option<String>,
) -> Result<Mutation, WriteError> {
    let cards = sqlx::query_as::<_, Card>(
        "SELECT id,title,createdAt,dueDate,priority FROM Card
         WHERE columnId=? AND deletedAt IS NULL AND archivedAt IS NULL ORDER BY position,id",
    )
    .bind(&column.id)
    .fetch_all(&mut *db)
    .await?;
    let next = ordered(&cards, action, locale)?;
    let ids: Vec<_> = next.iter().map(|card| card.id.as_str()).collect();
    // A sort that is a no-op here might reorder cards under another locale.
    let resolved_order =
        title_sort(action).then(|| next.iter().map(|card| card.id.clone()).collect());
    if ids
        .iter()
        .copied()
        .eq(cards.iter().map(|card| card.id.as_str()))
    {
        return Ok(Mutation {
            resolved_order,
            ..Mutation::noop()
        });
    }
    // Moving neighbors is bookkeeping. Their edit timestamps and versions stay intact.
    sqlx::query(
        "UPDATE Card AS k SET position=j.key FROM json_each(?) j
         WHERE k.columnId=? AND k.deletedAt IS NULL AND k.archivedAt IS NULL
           AND k.id=j.value AND k.position<>j.key",
    )
    .bind(Json(&ids))
    .bind(&column.id)
    .execute(&mut *db)
    .await?;
    let version =
        sqlx::query_scalar("UPDATE [Column] SET version=version+1 WHERE id=? RETURNING version")
            .bind(&column.id)
            .fetch_one(db)
            .await?;
    let mut detail = json!({"detail":column.title});
    let from = cards
        .iter()
        .map(|c| c.title.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let to = next
        .iter()
        .map(|c| c.title.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if from != to {
        let prefix = from
            .encode_utf16()
            .zip(to.encode_utf16())
            .take_while(|(a, b)| a == b)
            .count();
        detail["changes"] =
            json!([{"field":"cardOrder","from":clip(&from,prefix),"to":clip(&to,prefix)}]);
    }
    let mut result = changed(&column.id, version, detail);
    result.resolved_order = resolved_order;
    result.touches = ids.iter().map(|id| format!("card:{id}")).collect();
    Ok(result)
}
