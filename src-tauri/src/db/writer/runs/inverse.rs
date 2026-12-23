//! Build compensations from the trusted, board-scoped before-state. There is
//! no public field for a caller to supply an inverse or skip a policy check.
use super::{capture::State, BTreeMap, Command, Value};
use serde_json::json;

pub(super) fn board_level(kind: &str) -> bool {
    matches!(
        kind,
        "RENAME_BOARD"
            | "SET_BOARD_COLUMN_STYLE"
            | "SET_BOARD_WORKFLOW"
            | "ARCHIVE_BOARD"
            | "UNARCHIVE_BOARD"
            | "MOVE_COLUMN"
    )
}

pub(super) fn build(cmd: &Command, before: &BTreeMap<String, State>) -> Option<Value> {
    let a = &cmd.action;
    let kind = a["type"].as_str()?;
    let old = |prefix: &str, field: &str| {
        let id = a[field].as_str()?;
        before
            .get(&format!("{prefix}:{id}"))
            .map(|state| &state.snapshot)
    };
    let card = || old("card", "cardId");
    let column = || old("column", "columnId");
    let board = &before.get(&format!("board:{}", cmd.board_id))?.snapshot;
    let mut undo = match kind {
        "RENAME_BOARD" => json!({"type":kind,"title":board["title"]}),
        "SET_BOARD_WORKFLOW" => json!({"type":kind,"workflow":board["workflow"]}),
        "SET_BOARD_COLUMN_STYLE" => json!({"type":kind,"columnStyle":board["columnStyle"]}),
        "ARCHIVE_BOARD" => json!({"type":"UNARCHIVE_BOARD"}),
        "UNARCHIVE_BOARD" => json!({"type":"ARCHIVE_BOARD"}),
        "ADD_COLUMN" | "DUPLICATE_COLUMN" => {
            json!({"type":"DELETE_COLUMN","columnId":a["newColumnId"]})
        }
        "DELETE_COLUMN" => json!({"type":"RESTORE_COLUMN","column":{"id":a["columnId"]}}),
        "MOVE_COLUMN" => {
            let last = board["columnCount"].as_u64()?.checked_sub(1)?;
            let from = a["toIndex"].as_u64()?.min(last);
            json!({"type":kind,"columnId":a["columnId"],"fromIndex":from,"toIndex":column()?["position"]})
        }
        "RENAME_COLUMN" | "SET_COLUMN_ACCENT" | "SET_COLUMN_WIP_LIMIT" => {
            let field = match kind {
                "RENAME_COLUMN" => "title",
                "SET_COLUMN_ACCENT" => "accent",
                _ => "wipLimit",
            };
            json!({"type":kind,"columnId":a["columnId"],(field):column()?[field]})
        }
        "SORT_COLUMN" | "SET_COLUMN_CARD_ORDER" => json!({"type":"SET_COLUMN_CARD_ORDER",
            "columnId":a["columnId"],"cardIds":column()?["cardIds"]}),
        "ARCHIVE_COLUMN_CARDS" => json!({"type":"RESTORE_COLUMN_CARDS","columnId":a["columnId"],
            "cardIds":column()?["cardIds"]}),
        "ADD_CARD" | "DUPLICATE_CARD" => json!({"type":"DELETE_CARD","cardId":a["newCardId"]}),
        "DELETE_CARD" => {
            let c = card()?;
            let mut action = json!({"type":"RESTORE_CARD","card":{"id":a["cardId"]}});
            if c["archivedAt"].is_null() {
                action["columnId"] = c["columnId"].clone();
            }
            action
        }
        "UPDATE_CARD" => {
            let c = card()?;
            let mut action = json!({"type":kind,"cardId":a["cardId"]});
            if a.get("title").is_some() {
                action["title"] = c["title"].clone();
            }
            if a.get("description").is_some() {
                action["description"] = json!(c["description"].as_str().unwrap_or(""));
            }
            action
        }
        "SET_CARD_DUE_DATE" | "SET_CARD_PRIORITY" | "SET_CARD_ASSIGN" | "SET_CARD_COVER"
        | "SET_CARD_EPIC" => {
            let field = match kind {
                "SET_CARD_DUE_DATE" => "dueDate",
                "SET_CARD_PRIORITY" => "priority",
                "SET_CARD_ASSIGN" => "assigneeId",
                "SET_CARD_COVER" => "cover",
                _ => "epicId",
            };
            json!({"type":kind,"cardId":a["cardId"],(field):card()?[field]})
        }
        "SET_CARD_TASK_SPEC" => json!({"type":kind,"cardId":a["cardId"],
            "acceptanceCriteria":card()?["acceptanceCriteria"],"definitionOfDone":card()?["definitionOfDone"]}),
        "ARCHIVE_CARD" => json!({"type":"UNARCHIVE_CARD","cardId":a["cardId"],
            "columnId":card()?["columnId"],"index":card()?["position"]}),
        "UNARCHIVE_CARD" => {
            let c = card()?;
            // A different original column requires proof belonging to the
            // archiving principal. Never forge that proof for an owner.
            if !c["archivedFromColumnId"].is_null() && c["archivedFromColumnId"] != a["columnId"] {
                return None;
            }
            json!({"type":"ARCHIVE_CARD","cardId":a["cardId"],"archivedAt":c["archivedAt"]})
        }
        "MOVE_CARD" => {
            let c = card()?;
            let mut action = json!({"type":kind,"cardId":a["cardId"],"fromColumnId":a["toColumnId"],
                "toColumnId":c["columnId"],"fromIndex":a["toIndex"],"toIndex":c["position"]});
            if a.get("epicId").is_some() {
                action["epicId"] = c["epicId"].clone();
            }
            action
        }
        "SET_CARD_LABEL" => {
            let pos = card()?["labelIds"]
                .as_array()?
                .iter()
                .position(|label| label == &a["labelId"]);
            json!({"type":kind,"cardId":a["cardId"],"labelId":a["labelId"],"on":pos.is_some(),"index":pos})
        }
        "ADD_LABEL" => json!({"type":"DELETE_LABEL","labelId":a["label"]["id"]}),
        "DELETE_LABEL" => {
            let l = old("label", "labelId")?;
            json!({"type":"RESTORE_LABEL","label":l,"index":l["position"]})
        }
        "RENAME_LABEL" | "SET_LABEL_COLOR" => {
            let field = if kind == "RENAME_LABEL" {
                "name"
            } else {
                "color"
            };
            json!({"type":kind,"labelId":a["labelId"],(field):old("label","labelId")?[field]})
        }
        "ADD_CHECKLIST" => {
            json!({"type":"DELETE_CHECKLIST","cardId":a["cardId"],"checklistId":a["newChecklistId"]})
        }
        "DELETE_CHECKLIST" | "RENAME_CHECKLIST" => {
            let list = old("checklist", "checklistId")?;
            if kind == "DELETE_CHECKLIST" {
                json!({"type":"RESTORE_CHECKLIST","cardId":a["cardId"],"checklist":list,"index":list["position"]})
            } else {
                json!({"type":kind,"cardId":a["cardId"],"checklistId":a["checklistId"],"title":list["title"]})
            }
        }
        "ADD_CHECKLIST_ITEM" => json!({"type":"DELETE_CHECKLIST_ITEM","cardId":a["cardId"],
            "checklistId":a["checklistId"],"itemId":a["newItemId"]}),
        "DELETE_CHECKLIST_ITEM" | "RENAME_CHECKLIST_ITEM" | "SET_CHECKLIST_ITEM_DONE" => {
            let item = old("checklistItem", "itemId")?;
            if kind == "DELETE_CHECKLIST_ITEM" {
                json!({"type":"RESTORE_CHECKLIST_ITEM","cardId":a["cardId"],"checklistId":a["checklistId"],
                    "item":item,"index":item["position"]})
            } else {
                let field = if kind == "RENAME_CHECKLIST_ITEM" {
                    "text"
                } else {
                    "done"
                };
                json!({"type":kind,"cardId":a["cardId"],"checklistId":a["checklistId"],
                    "itemId":a["itemId"],(field):item[field]})
            }
        }
        "ADD_EPIC" => json!({"type":"DELETE_EPIC","epicId":a["epic"]["id"]}),
        "DELETE_EPIC" => {
            let e = old("epic", "epicId")?;
            json!({"type":"RESTORE_EPIC","inverse":true,"epic":e,"index":e["position"]})
        }
        "UPDATE_EPIC" | "SET_EPIC_STATUS" => {
            let epic = old("epic", "epicId")?;
            let mut action = json!({"type":kind,"epicId":a["epicId"]});
            for field in [
                "title",
                "description",
                "ownerId",
                "startDate",
                "dueDate",
                "status",
            ] {
                if a.get(field).is_some() {
                    action[field] = epic[field].clone();
                }
            }
            action
        }
        "ADD_CARD_LINK" | "REMOVE_CARD_LINK" => json!({
            "type":if kind=="ADD_CARD_LINK" {"REMOVE_CARD_LINK"} else {"ADD_CARD_LINK"},
            "cardId":a["cardId"],"linkId":a["linkId"],"targetCardId":a["targetCardId"],"linkType":a["linkType"]
        }),
        _ => return None,
    };
    undo["boardId"] = json!(cmd.board_id);
    undo["at"] = a["at"].clone();
    Some(undo)
}
