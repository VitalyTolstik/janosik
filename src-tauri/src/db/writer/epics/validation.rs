use super::{Command, WriteError};
use crate::db::writer::input::{self, id, index, text};
use serde_json::{json, Value};

fn status(value: &Value) -> Result<Value, WriteError> {
    match value.as_str() {
        Some("active" | "completed") => Ok(value.clone()),
        _ => Err(WriteError::Invalid),
    }
}

fn date(value: &Value) -> Result<Value, WriteError> {
    value
        .as_f64()
        .filter(|n| n.abs() <= 8_640_000_000_000_000.0)
        .map(|n| json!(n.trunc() as i64))
        .ok_or(WriteError::Invalid)
}

/// Update accepts an explicit null to clear a field. An epic snapshot
/// omits absent optional fields and never supplies an issue number.
fn fields(raw: &Value, out: &mut Value, patch: bool) -> Result<(), WriteError> {
    if !patch || raw.get("title").is_some() {
        out["title"] = json!(text(&raw["title"], 200)?);
    }
    for key in ["description", "ownerId", "startDate", "dueDate"] {
        let Some(value) = raw.get(key) else {
            continue;
        };
        if value.is_null() {
            if patch {
                out[key] = Value::Null;
            }
            continue;
        }
        out[key] = match key {
            "description" => json!(value
                .as_str()
                .filter(|text| text.encode_utf16().count() <= 10_000)
                .ok_or(WriteError::Invalid)?),
            "ownerId" => json!(id(value)?),
            _ => date(value)?,
        };
    }
    Ok(())
}

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let source = &cmd.action;
    let mut action = input::base(cmd, at)?;
    match source["type"].as_str() {
        Some("ADD_EPIC" | "RESTORE_EPIC") => {
            let raw = &source["epic"];
            let key = id(&raw["id"])?;
            let position = index(&raw["position"])?;
            if raw["color"] != "rose"
                || position > i32::MAX as u64
                || matches!(key, "." | "..")
                || key.contains(['/', '\\'])
            {
                return Err(WriteError::Invalid);
            }
            let mut epic = json!({
                "id":key,"color":"rose","status":status(&raw["status"])?,
                "position":position,"createdAt":date(&raw["createdAt"])?,
                "updatedAt":date(&raw["updatedAt"])?,
            });
            fields(raw, &mut epic, false)?;
            if !raw["completedAt"].is_null() {
                epic["completedAt"] = date(&raw["completedAt"])?;
            }
            if source["type"] == "RESTORE_EPIC" {
                // A wire requirement for the shared reducer, never authorization.
                if source["inverse"] != true {
                    return Err(WriteError::Invalid);
                }
                action["inverse"] = json!(true);
                action["index"] = json!(index(&source["index"])?);
            } else if let Some(redo) = source.get("redo") {
                action["redo"] = json!(redo.as_bool().ok_or(WriteError::Invalid)?);
            }
            action["epic"] = epic;
        }
        Some("UPDATE_EPIC") => {
            action["epicId"] = json!(id(&source["epicId"])?);
            if ["title", "description", "ownerId", "startDate", "dueDate"]
                .iter()
                .all(|key| source.get(*key).is_none())
            {
                return Err(WriteError::Invalid);
            }
            fields(source, &mut action, true)?;
        }
        Some("SET_EPIC_STATUS") => {
            action["epicId"] = json!(id(&source["epicId"])?);
            action["status"] = status(&source["status"])?;
        }
        Some("SET_CARD_EPIC") => {
            action["cardId"] = json!(id(&source["cardId"])?);
            let epic = source.get("epicId").ok_or(WriteError::Invalid)?;
            if !epic.is_null() {
                id(epic)?;
            }
            action["epicId"] = epic.clone();
        }
        Some("DELETE_EPIC") => action["epicId"] = json!(id(&source["epicId"])?),
        _ => return Err(WriteError::Unsupported),
    }
    cmd.action = action;
    Ok(())
}
