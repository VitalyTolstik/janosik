use super::{super::runs, Receipt, WriteError};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::collections::{BTreeMap, BTreeSet};

pub(super) async fn after(
    db: &mut SqliteConnection,
    board: &str,
    receipt: &Receipt,
) -> Result<(BTreeMap<String, runs::PlanState>, usize), WriteError> {
    let keys: BTreeSet<_> = receipt.response["results"]
        .as_array()
        .ok_or(WriteError::Corrupt)?
        .iter()
        .flat_map(|row| {
            row["versions"]
                .as_object()
                .into_iter()
                .flat_map(|values| values.keys().cloned())
        })
        .collect();
    // Bound the amount of copied text even on plans that touch whole columns.
    Ok((
        runs::plan_states(db, board, keys.iter().take(100), true).await?,
        keys.len(),
    ))
}

pub(super) async fn diff(
    db: &mut SqliteConnection,
    board: &str,
    after: BTreeMap<String, runs::PlanState>,
) -> Result<Vec<Value>, WriteError> {
    let mut before = runs::plan_states(db, board, after.keys(), true).await?;
    Ok(after
        .into_iter()
        .filter_map(|(touch, finish)| {
            let start = snapshot(before.remove(&touch));
            let finish = snapshot(Some(finish));
            if start == finish {
                return None;
            }
            let kind = if start.is_null() {
                "create"
            } else if finish.is_null() {
                "delete"
            } else {
                "update"
            };
            let fields = if let (Some(a), Some(b)) = (start.as_object(), finish.as_object()) {
                a.keys()
                    .chain(b.keys())
                    .filter(|key| a.get(*key) != b.get(*key))
                    .collect::<BTreeSet<_>>()
            } else {
                BTreeSet::new()
            };
            Some(json!({"touch":touch,"kind":kind,
            "before":compact(start.clone()),"after":compact(finish.clone()),"fields":fields}))
        })
        .collect())
}

fn snapshot(row: Option<runs::PlanState>) -> Value {
    let Some(row) = row.filter(|state| state.deleted_at.is_none()) else {
        return Value::Null;
    };
    let mut value = row.snapshot;
    if let Some(fields) = value.as_object_mut() {
        fields.remove("updatedAt");
    }
    value
}

fn compact(mut value: Value) -> Value {
    if let Some(fields) = value.as_object_mut() {
        if let Some(desc) = fields.get("description").and_then(Value::as_str) {
            if desc.chars().count() > 512 {
                let text: String = desc.chars().take(512).collect();
                fields.insert("description".into(), json!(text + "…"));
            }
        }
        if let Some(cards) = fields.get_mut("cardIds").and_then(|v| v.as_array_mut()) {
            if cards.len() > 100 {
                let len = cards.len();
                cards.truncate(100);
                fields.insert("cardCount".into(), json!(len));
            }
        }
    }
    value
}

pub(super) fn conflict(error: &WriteError) -> Value {
    let (code, version) = match error {
        WriteError::StaleEntities(version, _) | WriteError::VersionConflict(version) => {
            ("version", Some(version))
        }
        WriteError::IdConflict(version) => ("id", Some(version)),
        WriteError::Wip(_, version) => ("wip", Some(version)),
        WriteError::Workflow(_) => ("workflow", None),
        WriteError::ScopeDenied => ("scope", None),
        WriteError::DestructiveDenied => ("destructive_denied", None),
        _ => ("invalid", None),
    };
    let mut item = json!({"code":code,"message":error.to_string()});
    if let Some(version) = version {
        item["currentVersion"] = json!(version);
    }
    item
}
