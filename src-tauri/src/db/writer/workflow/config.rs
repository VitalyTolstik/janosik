//! Structural validation and canonicalization follow shared/src/workflow.ts.
//! References are deliberately checked separately against the live board.

use super::{columns::COLUMN_LIMIT, invalid, WriteError};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

const CONDITIONS: [&str; 4] = [
    "requireAssignee",
    "requireDueDate",
    "requireDescription",
    "requireChecklistsDone",
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Config<'a> {
    schema_version: u8,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_column_id: Option<&'a str>,
    pub done_column_ids: Vec<&'a str>,
    pub transitions: Vec<Edge<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edge<'a> {
    id: &'a str,
    pub from_column_id: Option<&'a str>,
    pub to_column_id: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub allowed_roles: Vec<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

fn id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty() && *s != "__proto__" && !s.contains('\0') && s.encode_utf16().count() <= 128
    })
}

impl<'a> Config<'a> {
    pub fn parse(raw: &'a Value) -> Result<Self, WriteError> {
        let fail =
            |field: &str, message: &str| invalid(&format!("action.workflow.{field}"), message);
        if !raw.is_object() {
            return Err(invalid("action.workflow", "must be an object"));
        }
        if raw["schemaVersion"].as_f64() != Some(1.0) {
            return Err(fail("schemaVersion", "must be 1"));
        }
        let enabled = raw["enabled"]
            .as_bool()
            .ok_or_else(|| fail("enabled", "must be a boolean"))?;
        let initial_column_id = raw
            .get("initialColumnId")
            .map(|value| {
                id(value).ok_or_else(|| fail("initialColumnId", "must be a valid column id"))
            })
            .transpose()?;
        let done = raw["doneColumnIds"]
            .as_array()
            .ok_or_else(|| fail("doneColumnIds", "must be an array"))?;
        if done.iter().any(|entry| id(entry).is_none()) {
            return Err(fail("doneColumnIds", "must hold valid column ids"));
        }
        let mut done_column_ids = Vec::new();
        for column in done.iter().filter_map(Value::as_str) {
            if done_column_ids.contains(&column) {
                return Err(fail("doneColumnIds", "must not repeat a column"));
            }
            if done_column_ids.len() == COLUMN_LIMIT {
                return Err(fail(
                    "doneColumnIds",
                    &format!("must hold at most {COLUMN_LIMIT} columns"),
                ));
            }
            done_column_ids.push(column);
        }
        let entries = raw["transitions"]
            .as_array()
            .ok_or_else(|| fail("transitions", "must be an array"))?;
        if entries.len() > 200 {
            return Err(fail("transitions", "must hold at most 200 transitions"));
        }
        let mut transitions = Vec::with_capacity(entries.len());
        let mut ids = HashSet::new();
        let mut pairs = HashSet::new();
        for (i, entry) in entries.iter().enumerate() {
            let at = format!("action.workflow.transitions[{i}]");
            let fail = |field: &str, message: &str| invalid(&format!("{at}.{field}"), message);
            if !entry.is_object() {
                return Err(invalid(&at, "must be an object"));
            }
            let key = id(&entry["id"]).ok_or_else(|| fail("id", "invalid id"))?;
            if !ids.insert(key) {
                return Err(fail("id", "duplicates another transition id"));
            }
            let from = match entry.get("fromColumnId") {
                Some(Value::Null) => None,
                value => Some(
                    value
                        .and_then(id)
                        .ok_or_else(|| fail("fromColumnId", "must be a column id or null"))?,
                ),
            };
            let to = id(&entry["toColumnId"])
                .ok_or_else(|| fail("toColumnId", "must be a column id"))?;
            if from == Some(to) {
                return Err(fail(
                    "toColumnId",
                    "a transition cannot target its own column",
                ));
            }
            if !pairs.insert((from.unwrap_or("*"), to)) {
                return Err(fail("toColumnId", "duplicates another transition pair"));
            }
            let mut allowed_roles = Vec::new();
            if let Some(value) = entry.get("allowedRoles") {
                let roles = value
                    .as_array()
                    .filter(|roles| !roles.is_empty())
                    .ok_or_else(|| fail("allowedRoles", "must be a non-empty array"))?;
                for role in roles {
                    let Some(role @ ("ADMIN" | "MEMBER")) = role.as_str() else {
                        return Err(fail("allowedRoles", "may only name ADMIN or MEMBER"));
                    };
                    if !allowed_roles.contains(&role) {
                        allowed_roles.push(role);
                    }
                }
            }
            let mut conditions = Vec::new();
            if let Some(value) = entry.get("conditions") {
                let items = value
                    .as_array()
                    .ok_or_else(|| fail("conditions", "must be an array"))?;
                if !items
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| CONDITIONS.contains(&s)))
                {
                    return Err(fail("conditions", "contains an unknown condition"));
                }
                // Role order is preserved. Condition order is defined by the evaluator.
                conditions.extend(
                    CONDITIONS
                        .into_iter()
                        .filter(|key| items.iter().any(|v| v == key)),
                );
            }
            let label = entry
                .get("label")
                .map(|v| {
                    v.as_str()
                        .filter(|s| s.encode_utf16().count() <= 100)
                        .ok_or_else(|| fail("label", "must be a string of at most 100 characters"))
                })
                .transpose()?;
            let enabled = entry
                .get("enabled")
                .map(|v| {
                    v.as_bool()
                        .ok_or_else(|| fail("enabled", "must be a boolean"))
                })
                .transpose()?;
            transitions.push(Edge {
                id: key,
                from_column_id: from,
                to_column_id: to,
                allowed_roles,
                conditions,
                label,
                enabled,
            });
        }
        if enabled && !transitions.iter().any(|edge| edge.enabled != Some(false)) {
            return Err(fail(
                "transitions",
                "an enabled workflow needs at least one active transition",
            ));
        }
        Ok(Self {
            schema_version: 1,
            enabled,
            initial_column_id,
            done_column_ids,
            transitions,
        })
    }

    /// The aggregate represents an unreadable stored workflow with a closed
    /// graph. Only an explicit replacement or clear can remove that guard.
    pub fn stored(raw: &'a Value) -> Self {
        Self::parse(raw).unwrap_or(Self {
            schema_version: 1,
            enabled: true,
            initial_column_id: None,
            done_column_ids: Vec::new(),
            transitions: Vec::new(),
        })
    }

    pub fn check_references(&self, columns: &[String]) -> Result<(), WriteError> {
        let exists = |id: &str| columns.iter().any(|column| column == id);
        let missing = |field: &str| {
            super::invalid_reference(field, "references a column that does not exist")
        };
        if self.initial_column_id.is_some_and(|id| !exists(id)) {
            return Err(missing("initialColumnId"));
        }
        for (i, id) in self.done_column_ids.iter().enumerate() {
            if !exists(id) {
                return Err(missing(&format!("doneColumnIds[{i}]")));
            }
        }
        for (i, edge) in self.transitions.iter().enumerate() {
            if edge.from_column_id.is_some_and(|id| !exists(id)) {
                return Err(missing(&format!("transitions[{i}].fromColumnId")));
            }
            if !exists(edge.to_column_id) {
                return Err(missing(&format!("transitions[{i}].toColumnId")));
            }
        }
        if self.enabled && columns.len() < 2 {
            return Err(super::invalid_reference(
                "enabled",
                "an enabled workflow needs at least two columns",
            ));
        }
        Ok(())
    }
}
