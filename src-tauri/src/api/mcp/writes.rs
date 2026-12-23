//! Translate the public MCP vocabulary into the same authenticated requests
//! as the UI. Never accept a raw action, actor, route or inverse from a tool.
mod cards;
mod commands;
pub(super) use commands::fields as receipt_fields;
mod dates;
mod epics;
mod fields;
mod placement;
#[cfg(test)]
mod tests;

use super::{error, id, respond, success, Context};
use crate::db::writer::trim;
use axum::http::Method;
use serde_json::{json, Value};

pub(super) const NAMES: &[&str] = &[
    "rename_board",
    "archive_board",
    "unarchive_board",
    "create_column",
    "rename_column",
    "move_column",
    "duplicate_column",
    "sort_column",
    "set_column_wip_limit",
    "set_column_accent",
    "clear_column",
    "delete_column",
    "create_card",
    "update_card",
    "move_card",
    "claim_card",
    "release_card",
    "duplicate_card",
    "set_card_priority",
    "set_card_assignee",
    "set_card_task_spec",
    "set_card_due_date",
    "set_card_cover",
    "archive_card",
    "unarchive_card",
    "delete_card",
    "add_checklist",
    "rename_checklist",
    "add_checklist_item",
    "set_checklist_item_done",
    "rename_checklist_item",
    "delete_checklist_item",
    "delete_checklist",
    "create_label",
    "rename_label",
    "set_label_color",
    "delete_label",
    "set_card_label",
    "create_epic",
    "update_epic",
    "delete_epic",
    "add_card_link",
    "remove_card_link",
    "add_comment",
    "delete_comment",
    "delete_attachment",
];

type Reply = Result<Value, Value>;

struct Board<'a> {
    ctx: &'a Context,
    board: &'a str,
    args: &'a Value,
    approved_rows: Value,
}

fn invalid(message: impl Into<String>) -> Value {
    error("validation_failed", message)
}

fn string<'a>(args: &'a Value, key: &str) -> Result<&'a str, Value> {
    args[key]
        .as_str()
        .ok_or_else(|| invalid(format!("Expected {key}.")))
}

fn path_id<'a>(args: &'a Value, key: &str) -> Result<&'a str, Value> {
    id(string(args, key)?)
}

pub(super) fn select(args: &Value, keys: &[&str]) -> Value {
    let mut selected = json!({});
    for &key in keys {
        if let Some(value) = args.get(key) {
            selected[key] = value.clone();
        }
    }
    selected
}

// Zod trims copy and epic titles before checking their minimum length.
// The SDK's JSON Schema export cannot represent that transformation.
fn trimmed_title(args: &Value, target: &mut Value) -> Result<(), Value> {
    if let Some(raw) = args["title"].as_str() {
        let title = trim(raw);
        if title.is_empty() {
            return Err(invalid("The title cannot be blank."));
        }
        target["title"] = json!(title);
    }
    Ok(())
}

async fn by_id(ctx: &Context, name: &str, args: &Value) -> Reply {
    if name == "add_comment" {
        let card = path_id(args, "cardId")?;
        let key = args["idempotencyKey"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(commands::new_key);
        let comment = ctx
            .send(
                Method::POST,
                &format!("/cards/{card}/comments"),
                select(args, &["text", "kind"]),
                Some(&key),
            )
            .await?;
        let kind = args["kind"].as_str().unwrap_or("note");
        let saved = string(&comment, "id")?;
        return Ok(success(
            format!("Added {kind} comment `{saved}` on card {card}."),
            json!({"resourceId":saved}),
        ));
    }
    let (resource, key) = if name == "delete_comment" {
        ("comment", "commentId")
    } else {
        ("attachment", "attachmentId")
    };
    let target = path_id(args, key)?;
    ctx.send(
        Method::DELETE,
        &format!("/{resource}s/{target}"),
        Value::Null,
        None,
    )
    .await?;
    Ok(success(format!("Deleted {resource} {target}."), json!({})))
}

pub(super) async fn call(ctx: &Context, name: &str, args: &Value) -> Result<Value, Value> {
    if !NAMES.contains(&name) {
        return Err(error("unknown_tool", "Unknown write tool."));
    }
    if matches!(name, "add_comment" | "delete_comment" | "delete_attachment") {
        return by_id(ctx, name, args).await;
    }
    let target = path_id(args, "boardId")?;
    // The originating tool call may have generated its ids. Recover just
    // those missing ids on retry. Rebuild the action from the caller's new
    // arguments so the writer can reject even a one-field plan mismatch.
    let mut approved_rows = Value::Null;
    if let Some(approval) = &ctx.approval {
        if args.get("commandId").is_none()
            && args.get("idempotencyKey").is_none()
            && !(name == "create_card" && args.get("cardId").is_some())
        {
            let mut item = ctx
                .get(&format!("/boards/{target}/approvals/{approval}"))
                .await?;
            approved_rows = item["plan"]["commands"].take();
        }
    }
    let board = Board {
        ctx,
        args,
        board: target,
        approved_rows,
    };
    match name {
        "create_card" => return board.create_card().await,
        "duplicate_card" => return board.duplicate_card().await,
        "unarchive_card" => return board.unarchive().await,
        "create_epic" => return board.create_epic().await,
        "update_epic" => return board.update_epic().await,
        "move_column" | "duplicate_column" | "remove_card_link" | "move_card" | "update_card"
        | "claim_card" | "release_card" => {}
        _ => return board.field(name).await,
    }
    let key = args["commandId"]
        .as_str()
        .or_else(|| board.approved_rows[0]["commandId"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(commands::new_key);
    // Retry only fresh-read operations and only a definite version conflict.
    // The same intent key survives every attempt. Explicit pins never move.
    let mut retries = if args.get("expectedVersion").is_some() {
        0
    } else {
        2
    };
    loop {
        let result = match name {
            "claim_card" | "release_card" => board.claim(name == "release_card", &key).await,
            "update_card" | "move_card" => board.intent(name, &key).await,
            _ => board.placement(name, &key).await,
        };
        match &result {
            Err(e) if retries > 0 && e["structuredContent"]["code"] == "version_conflict" => {
                retries -= 1;
            }
            _ => return result,
        }
    }
}
