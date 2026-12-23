mod board;
mod card;
mod epics;
mod feeds;
mod search;
mod workflow;

pub(super) use card::path as card_path;

use super::{error, format::stamp, id, respond, Context};
use crate::api::reads::{card_details, card_summaries, snapshot};
use crate::db::writer::{done_columns, WriteError};
use serde_json::{json, Value};

fn denied(e: WriteError) -> Value {
    let status = axum::http::StatusCode::from_u16(e.status())
        .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    super::bridge::failure(status, json!({"code":e.to_string()}))
}

fn stale() -> Value {
    error(
        "version_conflict",
        "Error: the board changed during the read. Restart from the first page.",
    )
}

pub(super) const NAMES: &[&str] = &[
    "list_boards",
    "get_board",
    "get_card",
    "whoami",
    "get_epic",
    "get_workflow",
    "list_labels",
    "list_attachments",
    "list_comments",
    "list_comment_revisions",
    "card_activity",
    "board_activity",
    "search_cards",
    "list_ready_cards",
];

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, Value> {
    id(s(&args[key]))
}

async fn summary(ctx: &Context, board: &str) -> Result<Value, Value> {
    // Only one preview per column. Position and count metadata are complete.
    ctx.get(&format!("/boards/{}/summary?limit=1", id(board)?))
        .await
}

fn by_id<'a>(items: &'a Value, key: &Value) -> Option<&'a Value> {
    rows(items).iter().find(|row| &row["id"] == key)
}

fn bullets(title: &str, items: &Value, render: impl Fn(&Value) -> String) -> String {
    let lines = rows(items);
    if lines.is_empty() {
        return format!("No {}.", title.to_ascii_lowercase());
    }
    let mut result = format!("# {title} ({})\n", lines.len());
    for line in lines {
        result.push_str("\n- ");
        result.push_str(&render(line));
    }
    result
}

fn whoami(args: &Value, mut user: Value) -> Value {
    let fields = user.as_object_mut().expect("authenticated user");
    let token = fields.remove("token").unwrap_or(Value::Null);
    let session = fields.remove("session").unwrap_or(Value::Null);
    let server = json!({"version":env!("CARGO_PKG_VERSION"),"apiVersion":"1"});
    let flag = |name: &str| if token[name] == true { "yes" } else { "no" };
    let name = user["displayName"].as_str().unwrap_or(s(&user["email"]));
    let markdown=format!("# {name}\n\n- email: {}\n- id: `{}`\n- member since: {}\n\n## API token\n- id: `{}`\n- name: {}\n- scope: {} (preset {})\n- trusted CI: {}\n- paused: {}\n\nServer {} (API 1)",
        s(&user["email"]),s(&user["id"]),stamp(&user["createdAt"]),s(&token["id"]),s(&token["name"]),
        s(&token["effectiveTokenScope"]),s(&token["scopePreset"]),flag("trustedCi"),flag("paused"),env!("CARGO_PKG_VERSION"));
    respond(
        args,
        json!({"user":user,"token":token,"session":session,"server":server}),
        markdown,
    )
}

pub(super) async fn call(ctx: &Context, name: &str, args: &Value) -> Result<Value, Value> {
    match name {
        "whoami" => Ok(whoami(args, ctx.get("/auth/me").await?)),
        "list_boards" => {
            let boards = ctx.get("/boards").await?;
            let markdown = if rows(&boards).is_empty() {
                "No boards yet.".into()
            } else {
                bullets("Boards", &boards, |b| {
                    let archived = if b["archivedAt"].is_null() {
                        ""
                    } else {
                        " (archived)"
                    };
                    format!(
                        "{}{archived} — `{}` · {} · {} col / {} cards",
                        s(&b["title"]),
                        s(&b["id"]),
                        s(&b["role"]),
                        b["counters"]["columns"],
                        b["counters"]["cards"]
                    )
                })
            };
            Ok(respond(args, json!({"boards":boards}), markdown))
        }
        "list_labels" => {
            let labels = summary(ctx, arg(args, "boardId")?).await?["labels"].take();
            let markdown = bullets("Labels", &labels, |v| {
                format!("{} ({}) — `{}`", s(&v["name"]), s(&v["color"]), s(&v["id"]))
            });
            Ok(respond(args, json!({"labels":labels}), markdown))
        }
        "list_attachments" => {
            let files = ctx
                .get(&format!("/cards/{}/attachments", arg(args, "cardId")?))
                .await?;
            let markdown = bullets("Attachments", &files, |v| {
                let mut file = format!(
                    "{} ({}, {} bytes)",
                    s(&v["fileName"]),
                    s(&v["mimeType"]),
                    v["sizeBytes"]
                );
                if let Some(status) = v["transcodeStatus"].as_str().filter(|v| *v != "none") {
                    file.push_str(&format!(" · {status}"));
                }
                format!("{file} — `{}`", s(&v["id"]))
            });
            Ok(respond(args, json!({"attachments":files}), markdown))
        }
        "get_card" => card::get(ctx, args).await,
        "get_board" => board::get(ctx, args).await,
        "get_epic" => epics::get(ctx, args).await,
        "get_workflow" => workflow::get(ctx, args).await,
        "search_cards" | "list_ready_cards" => {
            search::find(ctx, args, name == "list_ready_cards").await
        }
        _ => feeds::get(ctx, name, args).await,
    }
}
