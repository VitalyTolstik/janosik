//! Content edits mirror the optional-field semantics of the shared reducer.
//! Keep raw input in the command log and normalize only the stored values.

use super::{input::trim, Card, Mutation, WriteError};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

pub(in crate::db::writer) struct Change<'a> {
    pub(in crate::db::writer) field: &'static str,
    pub(in crate::db::writer) from: Option<&'a str>,
    pub(in crate::db::writer) to: Option<&'a str>,
}

impl Change<'_> {
    pub(in crate::db::writer) fn snapshot(&self, limit: usize) -> Value {
        let prefix = self.from.zip(self.to).map(|(from, to)| {
            from.encode_utf16()
                .zip(to.encode_utf16())
                .take_while(|(a, b)| a == b)
                .count()
        });
        let clip = |text: &str| {
            let units: Vec<_> = text.encode_utf16().collect();
            if units.len() <= limit {
                return text.to_owned();
            }
            // Long edits keep a window around the first difference. For a
            // creation or removal, preserve both ends of the original text.
            let slice = |part: &[u16]| {
                char::decode_utf16(part.iter().copied())
                    .flatten()
                    .collect::<String>()
            };
            if let Some(prefix) = prefix {
                let start = prefix.saturating_sub((limit - 2) / 2);
                let end = (start + limit - usize::from(start > 0)).min(units.len());
                let left = if start > 0 { "…" } else { "" };
                let right = if end < units.len() { "…" } else { "" };
                format!(
                    "{left}{}{right}",
                    slice(&units[start..end - usize::from(!right.is_empty())])
                )
            } else {
                let head = ((limit - 1) * 7).div_ceil(10);
                let tail = limit - 1 - head;
                format!(
                    "{}…{}",
                    slice(&units[..head]),
                    slice(&units[units.len() - tail..])
                )
            }
        };
        json!({"field": self.field, "from": self.from.map(clip), "to": self.to.map(clip)})
    }
}

fn details(changes: &[Change<'_>]) -> Result<Value, WriteError> {
    // At most two changes per edit. JSON escapes may take six bytes per unit.
    let render = |limit| json!({"changes":changes.iter().map(|change| change.snapshot(limit)).collect::<Vec<_>>()});
    let value = render(1_024);
    if serde_json::to_vec(&value)
        .map_err(|_| WriteError::Corrupt)?
        .len()
        > 16 * 1_024
    {
        return Ok(render(512));
    }
    Ok(value)
}

fn list(value: &Value, current: &[String]) -> Vec<String> {
    match value.as_array() {
        Some(entries) => entries
            .iter()
            .filter_map(Value::as_str)
            .map(trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
            .collect(),
        None => current.to_owned(),
    }
}

fn display(kind: Option<&str>, value: Option<&str>) -> Option<String> {
    kind.zip(value)
        .map(|(kind, value)| format!("{kind}:{value}"))
}

pub(in crate::db::writer) async fn dates(
    db: &mut SqliteConnection,
    from: Option<i64>,
    to: Option<i64>,
) -> Result<Value, WriteError> {
    // SQLite's calendar has a narrower range than JS Date. Preserve the
    // original millisecond count in history outside its formatting range.
    let (from, to): (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',?1 / 1000.0,'unixepoch'),cast(?1 AS TEXT)),
                coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',?2 / 1000.0,'unixepoch'),cast(?2 AS TEXT))",
    )
    .bind(from)
    .bind(to)
    .fetch_one(db)
    .await?;
    Ok(json!({"changes":[{"field":"dueDate","from":from,"to":to}]}))
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    card: &Card,
    action: &Value,
    result: &mut Mutation,
) -> Result<bool, WriteError> {
    let key = &card.id;
    let detail = match action["type"].as_str() {
        Some("UPDATE_CARD") => {
            let old: Option<String> = sqlx::query_scalar("SELECT description FROM Card WHERE id=?")
                .bind(key)
                .fetch_one(&mut *db)
                .await?;
            // A live title retains its trailing space. Description blanks clear the field.
            let title = action["title"].as_str().unwrap_or(&card.title);
            let description = action["description"]
                .as_str()
                .map(trim)
                .or(old.as_deref())
                .filter(|s| !s.is_empty());
            let mut changes = Vec::new();
            if title != card.title {
                changes.push(Change {
                    field: "title",
                    from: Some(&card.title),
                    to: Some(title),
                });
            }
            if description.unwrap_or_default() != old.as_deref().unwrap_or_default() {
                changes.push(Change {
                    field: "description",
                    from: old.as_deref(),
                    to: description,
                });
            }
            if changes.is_empty() {
                return Ok(false);
            }
            // SQLite's description_update trigger counts Unicode characters
            // like PostgreSQL char_length. Only input limits use UTF-16 units.
            sqlx::query("UPDATE Card SET title=?,description=? WHERE id=?")
                .bind(title)
                .bind(description)
                .bind(key)
                .execute(&mut *db)
                .await?;
            details(&changes)?
        }
        Some("SET_CARD_DUE_DATE") => {
            let old: Option<i64> = sqlx::query_scalar("SELECT dueDate FROM Card WHERE id=?")
                .bind(key)
                .fetch_one(&mut *db)
                .await?;
            let next = action["dueDate"].as_i64();
            if next == old {
                return Ok(false);
            }
            sqlx::query("UPDATE Card SET dueDate=? WHERE id=?")
                .bind(next)
                .bind(key)
                .execute(&mut *db)
                .await?;
            dates(db, old, next).await?
        }
        Some("SET_CARD_PRIORITY") => {
            let old: String =
                sqlx::query_scalar("SELECT coalesce(priority,'medium') FROM Card WHERE id=?")
                    .bind(key)
                    .fetch_one(&mut *db)
                    .await?;
            let next = action["priority"].as_str().ok_or(WriteError::Invalid)?;
            if old == next {
                return Ok(false);
            }
            sqlx::query("UPDATE Card SET priority=nullif(?,'medium') WHERE id=?")
                .bind(next)
                .bind(key)
                .execute(&mut *db)
                .await?;
            json!({"changes":[{"field":"priority","from":old,"to":next}]})
        }
        Some("SET_CARD_ASSIGN") => {
            let old: Option<String> = sqlx::query_scalar("SELECT assigneeId FROM Card WHERE id=?")
                .bind(key)
                .fetch_one(&mut *db)
                .await?;
            let next = action["assigneeId"].as_str();
            if old.as_deref() == next {
                return Ok(false);
            }
            sqlx::query("UPDATE Card SET assigneeId=? WHERE id=?")
                .bind(next)
                .bind(key)
                .execute(&mut *db)
                .await?;
            json!({"changes":[{"field":"assignee","from":old,"to":next}]})
        }
        Some("SET_CARD_COVER") => {
            let (kind, name): (Option<String>, Option<String>) =
                sqlx::query_as("SELECT coverType,coverValue FROM Card WHERE id=?")
                    .bind(key)
                    .fetch_one(&mut *db)
                    .await?;
            let old = display(kind.as_deref(), name.as_deref());
            let kind = action["cover"]["type"].as_str();
            let name = action["cover"]["value"].as_str();
            let next = display(kind, name);
            if old == next {
                return Ok(false);
            }
            sqlx::query("UPDATE Card SET coverType=?,coverValue=? WHERE id=?")
                .bind(kind)
                .bind(name)
                .bind(key)
                .execute(&mut *db)
                .await?;
            json!({"changes":[{"field":"cover","from":old,"to":next}]})
        }
        Some("SET_CARD_TASK_SPEC") => {
            let (Json(criteria), Json(done)): (Json<Vec<String>>, Json<Vec<String>>) =
                sqlx::query_as("SELECT acceptanceCriteria,definitionOfDone FROM Card WHERE id=?")
                    .bind(key)
                    .fetch_one(&mut *db)
                    .await?;
            let next_criteria = list(&action["acceptanceCriteria"], &criteria);
            let next_done = list(&action["definitionOfDone"], &done);
            if next_criteria == criteria && next_done == done {
                return Ok(false);
            }
            sqlx::query("UPDATE Card SET acceptanceCriteria=?,definitionOfDone=? WHERE id=?")
                .bind(Json(&next_criteria))
                .bind(Json(&next_done))
                .bind(key)
                .execute(&mut *db)
                .await?;
            let fields = [
                (
                    "acceptanceCriteria",
                    criteria.join("; "),
                    next_criteria.join("; "),
                ),
                ("definitionOfDone", done.join("; "), next_done.join("; ")),
            ];
            let changes: Vec<_> = fields
                .iter()
                .filter(|(_, from, to)| from != to)
                .map(|(field, from, to)| Change {
                    field,
                    from: (!from.is_empty()).then_some(from.as_str()),
                    to: (!to.is_empty()).then_some(to.as_str()),
                })
                .collect();
            // The structure can change without changing the displayed sentence.
            if changes.is_empty() {
                return Ok(true);
            }
            details(&changes)?
        }
        _ => return Err(WriteError::Unsupported),
    };
    result.detail = Some(detail);
    Ok(true)
}
