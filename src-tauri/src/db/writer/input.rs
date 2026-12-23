//! Build canonical command payloads from shared fields. Discard client-supplied
//! actor, board, inverse and audit overrides before writing or comparing a retry.

use super::{Command, WriteError, MAX_SAFE_INT};
use serde_json::{json, Value};

pub(crate) fn trim(value: &str) -> &str {
    // ECMAScript trims the byte order mark but keeps the next-line character.
    value.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}

pub(super) fn text(value: &Value, max: usize) -> Result<&str, WriteError> {
    value
        .as_str()
        .filter(|s| !trim(s).is_empty() && s.encode_utf16().count() <= max)
        .ok_or(WriteError::Invalid)
}

pub(super) fn id(value: &Value) -> Result<&str, WriteError> {
    let id = text(value, 128)?;
    if id == "__proto__" || id.contains('\0') {
        return Err(WriteError::Invalid);
    }
    Ok(id)
}

pub(super) fn new_card_id(value: &Value) -> Result<&str, WriteError> {
    let key = id(value)?;
    // Detail reads use a single URL path segment and preimage batches use CSV.
    if matches!(key, "." | "..") || key.contains(['/', '\\', ',']) {
        return Err(WriteError::Invalid);
    }
    Ok(key)
}

pub(super) fn index(value: &Value) -> Result<u64, WriteError> {
    value
        .as_u64()
        .filter(|n| *n <= MAX_SAFE_INT as u64)
        .ok_or(WriteError::Invalid)
}

pub(super) fn cover(value: &Value) -> Result<Value, WriteError> {
    let kind = value["type"].as_str().ok_or(WriteError::Invalid)?;
    let name = value["value"].as_str().ok_or(WriteError::Invalid)?;
    let valid = match kind {
        "color" => matches!(
            name,
            "red"
                | "orange"
                | "yellow"
                | "green"
                | "teal"
                | "cyan"
                | "blue"
                | "indigo"
                | "brand"
                | "fuchsia"
                | "pink"
                | "slate"
        ),
        "gradient" => matches!(
            name,
            "sunset" | "ocean" | "forest" | "candy" | "grape" | "steel"
        ),
        _ => false,
    };
    if !valid {
        return Err(WriteError::Invalid);
    }
    Ok(json!({"type":kind,"value":name}))
}

pub(super) fn base(cmd: &Command, at: i64) -> Result<Value, WriteError> {
    let input = &cmd.action;
    let kind = input["type"].as_str().ok_or(WriteError::Invalid)?;
    let mut action = json!({"type":kind,"boardId":cmd.board_id,"at":at});
    if !input["commandId"].is_null() {
        action["commandId"] = json!(id(&input["commandId"])?);
    }
    if let Some(value) = input.get("activityIds") {
        let ids = value
            .as_array()
            .filter(|v| v.len() <= 1_000)
            .ok_or(WriteError::Invalid)?;
        for item in ids {
            id(item)?;
        }
        action["activityIds"] = value.clone();
    }
    Ok(action)
}
