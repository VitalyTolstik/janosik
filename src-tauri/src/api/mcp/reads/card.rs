use super::*;

pub(in crate::api::mcp) fn path(board: &str, card: &Value) -> String {
    let (param, value) = if let Some(key) = card["issueKey"].as_str() {
        ("cardKey", key)
    } else {
        ("card", s(&card["id"]))
    };
    format!(
        "/board/{board}?{}",
        form_urlencoded::Serializer::new(String::new())
            .append_pair(param, value)
            .finish()
    )
}

fn markdown(c: &Value, summary: &Value, path: &str) -> String {
    let title = s(&c["title"]);
    let key = c["issueKey"]
        .as_str()
        .map(|v| format!(" · {v}"))
        .unwrap_or_default();
    let claim = c["claimedBy"]
        .as_str()
        .map(|who| format!("@{who} until {}", stamp(&c["leaseUntil"])))
        .unwrap_or_else(|| "—".into());
    let labels = rows(&c["labelIds"])
        .iter()
        .map(|key| {
            by_id(&summary["labels"], key)
                .map(|l| s(&l["name"]))
                .unwrap_or(s(key))
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut lines=format!("# {title}\n\n`{}`{key}\n- priority: {}\n- due: {}\n- assignee: {}\n- claimed: {claim}\n- labels: {}\n- created: {}\n- updated: {}",
        s(&c["id"]),c["priority"].as_str().unwrap_or("medium"),stamp(&c["dueDate"]),c["assigneeId"].as_str().unwrap_or("—"),
        if labels.is_empty(){"—"}else{&labels},stamp(&c["createdAt"]),stamp(&c["updatedAt"]));
    if let Some(epic) = by_id(&summary["epics"], &c["epicId"]) {
        lines.push_str(&format!(
            "\n- epic: {} (`{}`)",
            s(&epic["title"]),
            s(&epic["id"])
        ));
    }
    if c.get("archivedAt").is_some() {
        lines.push_str("\n- archived: yes");
    }
    if let Some(description) = c["description"].as_str().filter(|t| !t.is_empty()) {
        lines.push_str("\n\n## Description\n\n");
        lines.push_str(description);
    }
    for (field, title) in [
        ("acceptanceCriteria", "Acceptance criteria"),
        ("definitionOfDone", "Definition of done"),
    ] {
        let items = rows(&c[field]);
        if !items.is_empty() {
            lines.push_str(&format!("\n\n## {title}"));
            for item in items {
                lines.push_str("\n- ");
                lines.push_str(s(item));
            }
        }
    }
    if !rows(&c["checklists"]).is_empty() {
        lines.push_str("\n\n## Checklists");
        for list in rows(&c["checklists"]) {
            lines.push_str(&format!(
                "\n\n### {} — `{}`",
                s(&list["title"]),
                s(&list["id"])
            ));
            if rows(&list["items"]).is_empty() {
                lines.push_str("\n_(no items)_");
            }
            for item in rows(&list["items"]) {
                lines.push_str(&format!(
                    "\n- [{}] {} — `{}`",
                    if item["done"] == true { "x" } else { " " },
                    s(&item["text"]),
                    s(&item["id"])
                ));
            }
        }
    }
    if !rows(&c["links"]).is_empty() {
        lines.push_str("\n\n## Links");
        for link in rows(&c["links"]) {
            lines.push_str(&format!(
                "\n- {} → `{}` — `{}`",
                s(&link["type"]),
                s(&link["targetCardId"]),
                s(&link["id"])
            ));
        }
    }
    lines.push_str(&format!("\n\nApp path: {}", json!(path)));
    lines
}

pub(super) async fn get(ctx: &Context, args: &Value) -> Result<Value, Value> {
    let board = arg(args, "boardId")?;
    let card = arg(args, "cardId")?;
    let info = summary(ctx, board).await?;
    let detail = match ctx.get(&format!("/boards/{board}/cards/{card}")).await {
        Err(e) if e["structuredContent"]["status"] == 404 => {
            let mut absent=error("not_found",format!("Error: card {card} is not on board {board}. The id may be deleted or belong to another board; check the id before retrying."));
            absent["structuredContent"]["resource"] = json!("card");
            return Err(absent);
        }
        other => other?,
    };
    if info["aggregateRevision"] != detail["aggregateRevision"] {
        return Err(stale());
    }
    let mut data = json!({"card":detail["card"],"cardPath":path(board,&detail["card"]),"columnId":null,"columnTitle":null});
    if data["card"]["archivedAt"].is_null() {
        if let Some(c) = by_id(&info["columns"], &detail["columnId"]) {
            data["columnId"] = c["id"].clone();
            data["columnTitle"] = c["title"].clone();
        }
    }
    let text = markdown(&data["card"], &info, s(&data["cardPath"]));
    Ok(respond(args, data, text))
}
