use super::*;
use form_urlencoded::Serializer;

fn activity(item: &Value) -> String {
    let mut line = format!(
        "{} · {} · {}",
        stamp(&item["at"]),
        s(&item["actorId"]),
        s(&item["type"])
    );
    if let Some(card) = item["cardId"].as_str() {
        line.push_str(&format!(" card `{card}`"));
    }
    let changes = rows(&item["changes"]);
    if !changes.is_empty() {
        let show = |v: &Value| {
            if v.is_null() {
                "—".into()
            } else {
                v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string())
            }
        };
        let changes = changes
            .iter()
            .map(|c| {
                format!(
                    "{}: {} → {}",
                    s(&c["field"]),
                    show(&c["from"]),
                    show(&c["to"])
                )
            })
            .collect::<Vec<_>>()
            .join("; ");
        line.push_str(&format!(" ({changes})"));
    } else if let Some(detail) = item["detail"].as_str().filter(|s| !s.is_empty()) {
        line.push_str(&format!(" — {detail}"));
    }
    line
}

fn revisions(page: &Value) -> String {
    let entries = rows(&page["revisions"]);
    let mut text = format!("# Comment revisions ({})", entries.len());
    if page["historyIncomplete"] == true {
        text.push_str(&format!(
            "\n\nHistory is incomplete ({}).",
            page["historyIncompleteReason"]
                .as_str()
                .unwrap_or("unknown")
        ));
    }
    for r in entries {
        text.push_str(&format!(
            "\n\n## Revision {} · `{}`\n{} · {} · {} ({})\n\n**Before**\n\n{}\n\n**After**\n\n{}",
            r["revisionNumber"],
            s(&r["id"]),
            stamp(&r["createdAt"]),
            r["editorName"].as_str().unwrap_or("Unknown editor"),
            s(&r["cause"]),
            s(&r["actorType"]),
            s(&r["beforeText"]),
            s(&r["afterText"])
        ));
    }
    text
}

pub(super) async fn get(ctx: &Context, name: &str, args: &Value) -> Result<Value, Value> {
    let card = || arg(args, "cardId");
    let (path, field) = match name {
        "list_comments" => (format!("/cards/{}/comments", card()?), "comments"),
        "list_comment_revisions" => {
            let parent = if args.get("cardId").is_some() {
                format!("/cards/{}", card()?)
            } else {
                String::new()
            };
            (
                format!("{parent}/comments/{}/revisions", arg(args, "commentId")?),
                "revisions",
            )
        }
        "board_activity" => (
            format!("/boards/{}/activity", arg(args, "boardId")?),
            "activity",
        ),
        "card_activity" => (format!("/cards/{}/activity", card()?), "activity"),
        _ => return Err(error("validation_failed", "Unknown feed.")),
    };
    let mut limit = args["limit"].as_u64().unwrap_or(20);
    loop {
        let url = {
            let mut query = Serializer::new(String::new());
            query.append_pair("limit", &limit.to_string());
            for key in ["cursor", "kind"] {
                if let Some(v) = args[key].as_str() {
                    query.append_pair(key, v);
                }
            }
            format!("{path}?{}", query.finish())
        };
        let mut page = ctx.get(&url).await?;
        let map = page.as_object_mut().expect("feed page");
        let items = map.remove("items").unwrap_or_else(|| json!([]));
        let next = map.remove("nextCursor").unwrap_or(Value::Null);
        let more = next
            .as_str()
            .map(|n| format!("\n\n_more: next_cursor = `{n}`_"))
            .unwrap_or_default();
        let count = rows(&items).len();
        map.insert(field.to_owned(), items);
        map.insert("next_cursor".into(), next);
        let markdown = match field {
            "comments" => bullets("Comments", &page[field], |c| {
                let kind = match s(&c["kind"]) {
                    "note" | "" => String::new(),
                    kind => format!(" [{kind}]"),
                };
                format!(
                    "{} · {} · `{}`{kind}\n  {}",
                    stamp(&c["createdAt"]),
                    s(&c["authorId"]),
                    s(&c["id"]),
                    s(&c["text"])
                )
            }),
            "activity" => bullets("Activity", &page[field], activity),
            _ => revisions(&page),
        } + &more;
        if super::super::format::fits(&page, &markdown) {
            return Ok(respond(args, page, markdown));
        }
        if count <= 1 {
            let item = page[field][0]["id"].clone();
            let text = format!(
                "Item `{}` exceeds the response limit. Use the local API to read this item.{more}",
                s(&item)
            );
            page["omitted_item_id"] = item.clone();
            page["truncated"] = json!(true);
            page[field] = if item.is_null() {
                json!([])
            } else {
                json!([{"id":item}])
            };
            return Ok(respond(args, page, text));
        }
        // Obtain the matching cursor from the server for the shorter page.
        limit = count as u64 / 2;
    }
}
