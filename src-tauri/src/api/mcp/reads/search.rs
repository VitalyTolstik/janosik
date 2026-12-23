//! Scoped search and ready-work projections. Only selected faces reach the
//! result. Description, checklist, comment and file matches reveal no text.
mod reference;
#[cfg(test)]
mod tests;
pub(super) use reference::parse as board_reference;

use super::*;
#[cfg(test)]
use crate::api::overview::faces::snippet;
use crate::api::overview::faces::{faces, keys, Exact};

async fn ready_work(ctx: &Context, args: &Value) -> Result<Value, Value> {
    let limit = args["limit"].as_u64().unwrap_or(30).clamp(1, 100);
    let path = match args["boardId"].as_str() {
        Some(board) => format!("/boards/{}/ready?limit={limit}", id(board)?),
        None => format!("/boards/ready?limit={limit}"),
    };
    let work = ctx.get(&path).await?;
    let hits=rows(&work["cards"]).iter().map(|item|json!({
        "id":item["id"],"title":item["title"],"boardId":item["boardId"],"boardTitle":item["boardTitle"],
        "priority":item["priority"],"column":item["columnTitle"],"descriptionChars":item["descriptionChars"]
    })).collect();
    Ok(render(args, true, hits))
}

fn render(args: &Value, ready: bool, mut hits: Vec<Value>) -> Value {
    if !ready {
        for hit in &mut hits {
            hit["cardPath"] = json!(card::path(s(&hit["boardId"]), hit));
        }
    }
    let mut truncated = false;
    loop {
        let mut text = match (hits.len(), ready) {
            (0, true) => "No cards are ready to work.".into(),
            (0, false) => "No cards matched.".into(),
            (n, true) => format!("# {n} card(s) ready\n"),
            (n, false) => format!("# {n} card(s)\n"),
        };
        for item in &hits {
            let key = item["issueKey"]
                .as_str()
                .map_or_else(String::new, |v| format!("{v} "));
            let rank = if ready {
                format!("{} — ", s(&item["priority"]))
            } else {
                String::new()
            };
            text.push_str(&format!(
                "\n- {key}{} — {} › {} — {rank}`{}`",
                s(&item["title"]),
                s(&item["boardTitle"]),
                s(&item["column"]),
                s(&item["id"])
            ));
        }
        let mut payload = json!({"results":hits});
        if truncated {
            payload["truncated"] = json!(true);
        }
        if ready || hits.len() <= 1 || super::super::format::fits(&payload, &text) {
            if truncated {
                text.push_str(
                    "\n\nSome matches exceed the response limit. Narrow the query or filters.",
                );
            }
            return respond(args, payload, text);
        }
        truncated = true;
        hits.truncate(hits.len() / 2);
    }
}

pub(super) async fn find(ctx: &Context, args: &Value, ready: bool) -> Result<Value, Value> {
    if ready {
        return ready_work(ctx, args).await;
    }
    let query = s(&args["query"]).trim();
    let reference = board_reference(query, "card")?.unwrap_or(Value::Null);
    if !reference.is_null()
        && reference.get("cardId").is_none()
        && reference.get("cardKey").is_none()
    {
        return Err(error(
            "validation_failed",
            "This link does not identify a card.",
        ));
    }
    if !reference.is_null()
        && args
            .get("boardId")
            .is_some_and(|board| *board != reference["boardId"])
    {
        return Err(error(
            "validation_failed",
            "The link names a different board from boardId. Use the same board for both.",
        ));
    }
    let query = if reference.is_null() { query } else { "" };
    let limit = if reference.is_null() {
        args["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize
    } else {
        1
    };
    let boards = if let Some(board) = reference["boardId"].as_str().or(args["boardId"].as_str()) {
        json!([{"id":id(board)?}])
    } else {
        ctx.get("/boards").await?
    };
    let target = Exact::parse(query, &reference);
    // A one-result search can finish with only unique index probes, even
    // when the matching board is last. Never hold a connection per board.
    if limit == 1 && rows(&boards).len() > 1 {
        if let Some(target) = &target {
            for candidate in rows(&boards) {
                let board = arg(candidate, "id")?;
                let mut snap = snapshot(&ctx.state, &ctx.principal, board)
                    .await
                    .map_err(denied)?;
                let hit = target
                    .lookup(&mut snap.tx, board, args, false)
                    .await
                    .map_err(denied)?;
                snap.tx.commit().await.map_err(|e| denied(e.into()))?;
                if let Some(hit) = hit {
                    return Ok(render(args, false, vec![hit]));
                }
            }
        }
    }

    let mut results = Vec::new();
    let mut preferred: Option<Value> = None;
    for candidate in rows(&boards) {
        let board = arg(candidate, "id")?;
        let mut snap = snapshot(&ctx.state, &ctx.principal, board)
            .await
            .map_err(denied)?;
        // Both id and issueKey are globally unique. Check the exact
        // target and any remaining text matches on this same snapshot.
        if let Some(target) = target.as_ref().filter(|_| preferred.is_none()) {
            preferred = target
                .lookup(&mut snap.tx, board, args, !reference.is_null())
                .await
                .map_err(denied)?;
            if preferred.is_some() {
                results.truncate(limit - 1);
            }
        }
        let remaining = limit - results.len() - usize::from(preferred.is_some());
        if reference.is_null() && remaining > 0 {
            let exclude = preferred.as_ref().map(|hit| s(&hit["id"]));
            let ids = keys(&mut snap.tx, board, args, exclude, query, remaining)
                .await
                .map_err(denied)?;
            results.extend(
                faces(&mut snap.tx, board, ids, args["detail"] == "full")
                    .await
                    .map_err(denied)?,
            );
        }
        snap.tx.commit().await.map_err(|e| denied(e.into()))?;
        if (preferred.is_some() || target.is_none())
            && results.len() + usize::from(preferred.is_some()) == limit
        {
            break;
        }
    }
    if let Some(hit) = preferred {
        results.insert(0, hit);
    }
    Ok(render(args, ready, results))
}
