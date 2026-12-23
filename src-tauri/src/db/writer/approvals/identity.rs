use super::{Command, WriteError, MAX_BATCH, MAX_VERSIONS};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub(crate) struct Plan {
    pub(crate) board: String,
    pub(crate) hash: String,
    pub(crate) value: Value,
    pub(super) target: Option<String>,
}

impl Plan {
    pub(super) fn attachment(
        board: &str,
        card: &str,
        id: &str,
        unused: bool,
    ) -> Result<Self, WriteError> {
        let body = if unused {
            json!({"unused":true})
        } else {
            json!({})
        };
        let value = json!({"schemaVersion":1,"boardId":board,"operations":[
            {"op":"attachment.delete","target":{"boardId":board,"attachmentId":id},"body":body}
        ]});
        let mut input = String::new();
        canonical(&value, &mut input)?;
        Ok(Self {
            board: board.to_owned(),
            hash: hex::encode(Sha256::digest(input.as_bytes())),
            value,
            target: Some(card.to_owned()),
        })
    }

    pub(super) fn new(commands: &[Command]) -> Result<Self, WriteError> {
        if !(1..=MAX_BATCH).contains(&commands.len()) {
            return Err(WriteError::Invalid);
        }
        let first = &commands[0];
        let mut ids = HashSet::new();
        let mut cards = HashSet::new();
        let mut rows = Vec::with_capacity(commands.len());
        for cmd in commands {
            if cmd.actor != first.actor
                || cmd.board_id != first.board_id
                || cmd.command_id.trim().is_empty()
                || cmd.command_id.encode_utf16().count() > 64
                || cmd.if_match.is_some_and(|n| n < 0)
                || cmd.if_match_versions.len() > MAX_VERSIONS
                || cmd.if_match_versions.values().any(|n| *n < 0)
            {
                return Err(WriteError::Invalid);
            }
            if !ids.insert(&cmd.command_id) {
                return Err(WriteError::DuplicateCommand);
            }
            let mut action = cmd.action.as_object().cloned().ok_or(WriteError::Invalid)?;
            if action
                .remove("boardId")
                .is_some_and(|v| v.as_str() != Some(&cmd.board_id))
            {
                return Err(WriteError::InvalidField("action.boardId"));
            }
            action.remove("at");
            // Transport flags have no authority over the plan fingerprint.
            // In particular, keep the exact source and destination indices.
            action.remove("targetedMove");
            action.remove("targetedPosition");
            if let Some(id) = action.get("cardId").and_then(Value::as_str) {
                cards.insert(id.to_owned());
            }
            let mut row = json!({"commandId":cmd.command_id,"action":action});
            if let Some(version) = cmd.if_match {
                row["ifMatch"] = json!(version);
            }
            if !cmd.if_match_versions.is_empty() {
                row["ifMatchVersions"] = json!(cmd.if_match_versions);
            }
            rows.push(row);
        }
        let value = json!({"schemaVersion":1,"boardId":first.board_id,"commands":rows});
        let mut input = String::new();
        canonical(&value, &mut input)?;
        Ok(Self {
            board: first.board_id.clone(),
            hash: hex::encode(Sha256::digest(input.as_bytes())),
            value,
            target: (cards.len() == 1)
                .then(|| cards.into_iter().next())
                .flatten(),
        })
    }
}

/// Match JSON.stringify after recursively sorting JS object keys. Numeric
/// array-index keys come first even when their insertion order is lexical.
fn canonical(value: &Value, out: &mut String) -> Result<(), WriteError> {
    match value {
        Value::Array(values) => {
            out.push('[');
            for (i, value) in values.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(value, out)?;
            }
            out.push(']');
        }
        Value::Object(object) => {
            let index = |s: &str| {
                s.parse::<u32>()
                    .ok()
                    .filter(|n| *n != u32::MAX && n.to_string() == s)
            };
            let mut keys: Vec<_> = object.keys().collect();
            keys.sort_unstable_by(|a, b| {
                index(a)
                    .unwrap_or(u32::MAX)
                    .cmp(&index(b).unwrap_or(u32::MAX))
                    .then_with(|| a.encode_utf16().cmp(b.encode_utf16()))
            });
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).map_err(|_| WriteError::Invalid)?);
                out.push(':');
                canonical(&object[key], out)?;
            }
            out.push('}');
        }
        _ => out.push_str(&serde_json::to_string(value).map_err(|_| WriteError::Invalid)?),
    }
    Ok(())
}
