use super::*;
use std::fmt::Write;

pub(super) fn compact(c: &Value, paged: bool) -> Value {
    let archived = !c["archivedAt"].is_null();
    let mut out = json!({
        "id":c["id"],"title":c["title"],"columnId":c["columnId"],
        "priority":c["priority"].as_str().unwrap_or("medium"),"assigneeId":c["assigneeId"],
        "dueDate":c["dueDate"],"claimedBy":c["claimedBy"],"leaseUntil":c["leaseUntil"],
        "labelIds":c["labelIds"],"archived":archived,
        "hasDescription":c["descriptionChars"].as_i64().unwrap_or_default()>0,
        "descriptionChars":c["descriptionChars"],
        "checklist":{"done":c["checklistDoneCount"],"total":c["checklistItemCount"]},
        "blocked":c["blocked"]
    });
    for name in ["issueKey", "epicId"] {
        if !c[name].is_null() {
            out[name] = c[name].clone();
        }
    }
    if paged {
        out["linkCount"] = c["linkCount"].clone();
    } else if archived {
        out["columnId"] = json!("");
    }
    out
}

pub(super) fn metadata(info: &Value, req: &Selection<'_>, keys: &[&str]) -> Value {
    let paged = req.limit.is_some();
    let mut board = info["board"].clone();
    board.as_object_mut().unwrap().retain(|k, _| {
        k != "role"
            && (paged
                || req.full
                || matches!(
                    k.as_str(),
                    "id" | "title" | "createdAt" | "updatedAt" | "archivedAt"
                ))
    });
    board["labels"] = info["labels"].clone();
    let epics: Vec<_> = rows(&info["epics"])
        .iter()
        .filter(|e| req.scope["epicId"].is_null() || req.scope["epicId"] == e["id"])
        .cloned()
        .collect();
    if paged || !epics.is_empty() {
        board["epics"] = Value::Array(epics);
    }
    let mut wip = json!({});
    let mut columns = Vec::new();
    let ids: HashSet<_> = if paged {
        HashSet::new()
    } else {
        keys.iter().copied().collect()
    };
    for c in rows(&info["columns"]) {
        if !paged && !req.scope["columnId"].is_null() && req.scope["columnId"] != c["id"] {
            continue;
        }
        let mut col = json!({"id":c["id"],"title":c["title"]});
        if paged {
            for key in ["count", "archivedCount", "wipLimit"] {
                col[key] = c[key].clone();
            }
        } else {
            col["cardIds"] = Value::Array(
                rows(&c["cardIds"])
                    .iter()
                    .filter(|v| ids.contains(s(v)))
                    .cloned()
                    .collect(),
            );
            if req.full {
                col["createdAt"] = c["createdAt"].clone();
                if !c["accent"].is_null() {
                    col["accent"] = c["accent"].clone();
                }
            }
        }
        if !c["wipLimit"].is_null() {
            col["wipLimit"] = c["wipLimit"].clone();
            wip[s(&c["id"])] = json!({"current":c["count"],"limit":c["wipLimit"]});
        }
        columns.push(col);
    }
    board["columns"] = Value::Array(columns);
    let mut data = json!({"board":board,"seq":info["seq"]});
    if paged {
        data["read_model"] = json!("v1");
    }
    if wip != json!({}) {
        data["columnWip"] = wip;
    }
    data
}

pub(super) async fn descriptions(
    db: &mut SqliteConnection,
    board: &str,
    epics: &mut Value,
) -> Result<(), Value> {
    let Some(list) = epics.as_array_mut() else {
        return Ok(());
    };
    let mut budget = 25_000usize;
    for group in list.chunks_mut(8) {
        let ids: Vec<_> = group.iter().map(|e| s(&e["id"])).collect();
        let entries = sqlx::query_scalar::<_, Option<String>>(
            "SELECT e.description FROM json_each(?1) i JOIN Epic e ON e.id=i.value
             WHERE e.boardId=?2 AND e.deletedAt IS NULL ORDER BY i.key",
        )
        .bind(sqlx::types::Json(ids))
        .bind(board)
        .fetch_all(&mut *db)
        .await
        .map_err(|e| denied(e.into()))?;
        if entries.len() != group.len() {
            return Err(stale());
        }
        for (epic, text) in group.iter_mut().zip(entries) {
            epic.as_object_mut().unwrap().remove("progress");
            if let Some(text) = text {
                budget = budget
                    .checked_sub(text.encode_utf16().count())
                    .ok_or_else(too_large)?;
                epic["description"] = json!(text);
            }
        }
    }
    Ok(())
}

pub(super) fn omissions(info: &Value) -> Value {
    json!({"labels":rows(&info["labels"]).len(),"epics":rows(&info["epics"]).len(),"workflow":info["board"].get("workflow").is_some()})
}

pub(super) fn render(data: &Value, cards: &[Value]) -> String {
    let board = &data["board"];
    let mut text = format!(
        "# {}\n\n`{}` · {} column(s), {} card(s)",
        s(&board["title"]),
        s(&board["id"]),
        rows(&board["columns"]).len(),
        cards.len()
    );
    let line = |text: &mut String, c: &Value| {
        let key = c["issueKey"]
            .as_str()
            .map(|x| format!("{x} · "))
            .unwrap_or_default();
        let badge = if c["blocked"] == true {
            " [blocked]"
        } else {
            ""
        };
        let _ = write!(
            text,
            "\n- {key}{}{badge} — `{}`",
            s(&c["title"]),
            s(&c["id"])
        );
    };
    for col in rows(&board["columns"]) {
        let key = s(&col["id"]);
        let wip = &data["columnWip"][key];
        let limit = if wip.is_null() {
            String::new()
        } else {
            format!(" — WIP {}/{}", wip["current"], wip["limit"])
        };
        let _ = write!(text, "\n\n## {}{limit}\n`{key}`\n", s(&col["title"]));
        let before = text.len();
        for c in cards
            .iter()
            .filter(|c| c["columnId"] == key && c["archivedAt"].is_null())
        {
            line(&mut text, c);
        }
        if text.len() == before && data["page"].is_null() {
            text.push_str("\n_(empty)_");
        }
    }
    let mut archived = cards
        .iter()
        .filter(|c| !c["archivedAt"].is_null())
        .peekable();
    if archived.peek().is_some() {
        text.push_str("\n\n## Archived\n");
        for card in archived {
            line(&mut text, card);
        }
    }
    for (field, title, name) in [("labels", "Labels", "name"), ("epics", "Epics", "title")] {
        if !rows(&board[field]).is_empty() {
            let _ = write!(text, "\n\n## {title}\n");
            for item in rows(&board[field]) {
                let _ = write!(text, "\n- {} — `{}`", s(&item[name]), s(&item["id"]));
            }
        }
    }
    if let Some(page) = data.get("page") {
        let _ = write!(
            text,
            "\n\nPage: {} of {}. Detail: {}.",
            page["count"],
            page["total"],
            s(&page["detail"])
        );
        if let Some(cursor) = page["next_cursor"].as_str() {
            let _ = write!(text, "\nNext cursor: `{cursor}`");
        }
        if !rows(&page["reduced_card_ids"]).is_empty() {
            text.push_str("\nLarge card summarized. Use janosik_get_card for details.");
        }
        if page.get("omitted_metadata").is_some() {
            text.push_str("\nBoard metadata omitted to fit the response limit.");
        }
    }
    text
}
