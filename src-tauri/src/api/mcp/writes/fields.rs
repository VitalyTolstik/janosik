//! Single commands with no read dependency. Only forward public action fields.
use super::commands::{fields, stable_key};
use super::*;

struct Change {
    action: Value,
    text: String,
    resource: Option<String>,
    key: Option<String>,
}

impl Change {
    fn new(action: Value, text: String) -> Self {
        Self {
            action,
            text,
            resource: None,
            key: None,
        }
    }

    fn created(action: Value, text: String, resource: String, seed: Option<&str>) -> Self {
        Self {
            action,
            text,
            resource: Some(resource),
            key: seed.map(|id| stable_key(id, "create")),
        }
    }
}

fn create(name: &str, a: &Value) -> Result<Change, Value> {
    let source = match name {
        "create_column" => "columnId",
        "create_label" => "labelId",
        "add_checklist" => "checklistId",
        "add_checklist_item" => "itemId",
        _ => return Err(invalid("Unknown creation tool.")),
    };
    let seed = a[source].as_str();
    let resource = seed.map(str::to_owned).unwrap_or_else(cuid2::create_id);
    let (action, text) = match name {
        "create_column" => {
            let title = string(a, "title")?;
            (
                json!({"type":"ADD_COLUMN","title":title,"newColumnId":resource}),
                format!("Created column \"{title}\" — `{resource}`."),
            )
        }
        "create_label" => {
            let label = string(a, "name")?;
            let color = string(a, "color")?;
            (
                json!({"type":"ADD_LABEL","label":{"id":resource,"name":label,"color":color}}),
                format!("Created label \"{label}\" ({color}) — `{resource}`."),
            )
        }
        "add_checklist" => {
            let title = string(a, "title")?;
            (
                json!({"type":"ADD_CHECKLIST","cardId":a["cardId"],"newChecklistId":resource,"title":title}),
                format!("Added checklist \"{title}\" — `{resource}`."),
            )
        }
        _ => {
            let text = string(a, "text")?;
            (
                json!({"type":"ADD_CHECKLIST_ITEM","cardId":a["cardId"],"checklistId":a["checklistId"],"newItemId":resource,"text":text}),
                format!("Added item \"{text}\" — `{resource}`."),
            )
        }
    };
    Ok(Change::created(action, text, resource, seed))
}

fn card_change(name: &str, a: &Value) -> Result<Change, Value> {
    let card = string(a, "cardId")?;
    let mut action = json!({"cardId":card});
    let (kind, text) = match name {
        "set_card_priority" => {
            let priority = string(a, "priority")?;
            action["priority"] = json!(priority);
            (
                "SET_CARD_PRIORITY",
                format!("Set priority {priority} on card {card}."),
            )
        }
        "set_card_assignee" => {
            action["assigneeId"] = a["assigneeId"].clone();
            (
                "SET_CARD_ASSIGN",
                match a["assigneeId"].as_str() {
                    Some(user) => format!("Assigned card {card} to {user}."),
                    None => format!("Unassigned card {card}."),
                },
            )
        }
        "set_card_cover" => {
            let verb = if a["cover"].is_null() {
                "Removed the cover"
            } else {
                action["cover"] = a["cover"].clone();
                "Set cover"
            };
            ("SET_CARD_COVER", format!("{verb} on card {card}."))
        }
        "set_card_due_date" => {
            let text = if let Some(date) = a["dueDate"].as_str() {
                let ms = dates::parse(date)?;
                action["dueDate"] = json!(ms);
                format!("Set due date {} on card {card}.", dates::iso(ms)?)
            } else {
                format!("Cleared the due date on card {card}.")
            };
            ("SET_CARD_DUE_DATE", text)
        }
        "set_card_task_spec" => {
            let mut parts = Vec::new();
            for (field, title) in [
                ("acceptanceCriteria", "acceptance criteria"),
                ("definitionOfDone", "definition-of-done items"),
            ] {
                if let Some(items) = a[field].as_array() {
                    action[field] = a[field].clone();
                    parts.push(format!("{} {title}", items.len()));
                }
            }
            if parts.is_empty() {
                return Err(invalid(
                    "Error: pass acceptanceCriteria and/or definitionOfDone.",
                ));
            }
            (
                "SET_CARD_TASK_SPEC",
                format!("Set {} on card {card}.", parts.join(" and ")),
            )
        }
        "set_card_label" => {
            let label = string(a, "labelId")?;
            action["labelId"] = json!(label);
            action["on"] = a["on"].clone();
            let text = if a["on"] == true {
                format!("Attached label {label} to card {card}.")
            } else {
                format!("Detached label {label} from card {card}.")
            };
            ("SET_CARD_LABEL", text)
        }
        "add_card_link" => {
            let link = cuid2::create_id();
            let kind = string(a, "linkType")?;
            let target = string(a, "targetCardId")?;
            let action = json!({"type":"ADD_CARD_LINK","cardId":card,"linkId":link,"targetCardId":target,"linkType":kind});
            let text = format!("Linked card {card} --{kind}--> {target}.");
            return Ok(Change::created(action, text, link, None));
        }
        "archive_card" => ("ARCHIVE_CARD", format!("Archived card {card}.")),
        "delete_card" => ("DELETE_CARD", format!("Deleted card {card}.")),
        _ => return Err(invalid("Unknown card tool.")),
    };
    action["type"] = json!(kind);
    Ok(Change::new(action, text))
}

fn column_change(name: &str, a: &Value) -> Result<Change, Value> {
    let column = string(a, "columnId")?;
    let (kind, field, text) = match name {
        "rename_column" => (
            "RENAME_COLUMN",
            "title",
            format!("Renamed column {column} to \"{}\".", string(a, "title")?),
        ),
        "sort_column" => (
            "SORT_COLUMN",
            "sortBy",
            format!("Sorted column {column} by {}.", string(a, "sortBy")?),
        ),
        "set_column_wip_limit" => (
            "SET_COLUMN_WIP_LIMIT",
            "wipLimit",
            match a.get("wipLimit") {
                Some(limit) => format!("Set WIP limit {limit} on column {column}."),
                None => format!("Removed the WIP limit on column {column}."),
            },
        ),
        "set_column_accent" => (
            "SET_COLUMN_ACCENT",
            "accent",
            match a.get("accent") {
                Some(accent) => format!(
                    "Set {} accent {} on column {column}.",
                    string(accent, "type")?,
                    string(accent, "value")?
                ),
                None => format!("Removed the accent on column {column}."),
            },
        ),
        "clear_column" => (
            "ARCHIVE_COLUMN_CARDS",
            "",
            format!("Archived every card in column {column}."),
        ),
        "delete_column" => ("DELETE_COLUMN", "", format!("Deleted column {column}.")),
        _ => return Err(invalid("Unknown column tool.")),
    };
    let mut action = json!({"type":kind,"columnId":column});
    if !field.is_empty() {
        if let Some(value) = a.get(field) {
            action[field] = value.clone();
        }
    }
    Ok(Change::new(action, text))
}

fn changes(name: &str, a: &Value, board: &str) -> Result<Change, Value> {
    let mut action = json!({});
    let (kind, text) = match name {
        "create_column" | "create_label" | "add_checklist" | "add_checklist_item" => {
            return create(name, a)
        }
        "rename_board" => {
            let title = string(a, "title")?;
            action["title"] = json!(title);
            (
                "RENAME_BOARD",
                format!("Renamed board {board} to \"{title}\"."),
            )
        }
        "archive_board" => ("ARCHIVE_BOARD", format!("Archived board {board}.")),
        "unarchive_board" => ("UNARCHIVE_BOARD", format!("Unarchived board {board}.")),
        "rename_column"
        | "sort_column"
        | "set_column_wip_limit"
        | "set_column_accent"
        | "clear_column"
        | "delete_column" => return column_change(name, a),
        "rename_label" | "set_label_color" | "delete_label" => {
            let label = string(a, "labelId")?;
            action["labelId"] = json!(label);
            match name {
                "rename_label" => {
                    let title = string(a, "name")?;
                    action["name"] = json!(title);
                    (
                        "RENAME_LABEL",
                        format!("Renamed label {label} to \"{title}\"."),
                    )
                }
                "set_label_color" => {
                    let color = string(a, "color")?;
                    action["color"] = json!(color);
                    ("SET_LABEL_COLOR", format!("Set label {label} to {color}."))
                }
                _ => ("DELETE_LABEL", format!("Deleted label {label}.")),
            }
        }
        "rename_checklist" | "delete_checklist" => {
            let list = string(a, "checklistId")?;
            action = select(a, &["cardId", "checklistId"]);
            if name == "rename_checklist" {
                action["title"] = a["title"].clone();
                ("RENAME_CHECKLIST", format!("Renamed checklist {list}."))
            } else {
                ("DELETE_CHECKLIST", format!("Deleted checklist {list}."))
            }
        }
        "rename_checklist_item" | "set_checklist_item_done" | "delete_checklist_item" => {
            let item = string(a, "itemId")?;
            action = select(a, &["cardId", "checklistId", "itemId"]);
            match name {
                "rename_checklist_item" => {
                    action["text"] = a["text"].clone();
                    ("RENAME_CHECKLIST_ITEM", format!("Renamed item {item}."))
                }
                "set_checklist_item_done" => {
                    action["done"] = a["done"].clone();
                    let verb = if a["done"] == true {
                        "Checked"
                    } else {
                        "Unchecked"
                    };
                    ("SET_CHECKLIST_ITEM_DONE", format!("{verb} item {item}."))
                }
                _ => ("DELETE_CHECKLIST_ITEM", format!("Deleted item {item}.")),
            }
        }
        "delete_epic" => {
            let epic = string(a, "epicId")?;
            action["epicId"] = json!(epic);
            (
                "DELETE_EPIC",
                format!("Deleted epic {epic}. Its cards remain on the board."),
            )
        }
        _ => return card_change(name, a),
    };
    action["type"] = json!(kind);
    Ok(Change::new(action, text))
}

impl Board<'_> {
    pub(super) async fn field(&self, name: &str) -> Reply {
        let Change {
            action,
            text,
            resource,
            key,
        } = changes(name, self.args, self.board)?;
        let kind = string(&action, "type")?.to_owned();
        let receipt = self.command(action, key.as_deref(), None).await?;
        let mut data = fields(&receipt, &kind)?;
        if let Some(resource) = resource {
            data["resourceId"] = json!(resource);
        }
        Ok(success(text, data))
    }
}
