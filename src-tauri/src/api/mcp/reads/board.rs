use super::super::format::fits;
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sqlx::SqliteConnection;
use std::collections::HashSet;

#[cfg(test)]
mod tests;
mod view;

struct Selection<'a> {
    board: &'a str,
    revision: i64,
    scope: Value,
    limit: Option<usize>,
    full: bool,
    offset: usize,
}

fn invalid_cursor() -> Value {
    error(
        "invalid_cursor",
        "Error: reuse the cursor with the same board, column, epic and archive filters.",
    )
}

impl<'a> Selection<'a> {
    fn parse(args: &'a Value, revision: i64) -> Result<Self, Value> {
        let board = arg(args, "boardId")?;
        let scope = json!({"columnId":args["columnId"],"epicId":args["epicId"],"includeArchived":args["include_archived"]==true});
        let mut limit = args["limit"].as_u64().map(|n| n as usize);
        let mut offset = 0;
        if let Some(cursor) = args["cursor"].as_str() {
            let bytes = URL_SAFE_NO_PAD
                .decode(cursor)
                .map_err(|_| invalid_cursor())?;
            let (v, b, r, filters, index): (u8, String, i64, Value, usize) =
                serde_json::from_slice(&bytes).map_err(|_| invalid_cursor())?;
            if v != 1 || b != board || filters != scope || index == 0 {
                return Err(invalid_cursor());
            }
            if r != revision {
                return Err(stale());
            }
            limit.get_or_insert(20);
            offset = index;
        }
        Ok(Self {
            board,
            revision,
            scope,
            offset,
            limit,
            full: args["detail"] != "summary",
        })
    }

    fn cursor(&self, end: usize, total: usize) -> Value {
        if end >= total {
            return Value::Null;
        }
        let data = json!([1, self.board, self.revision, self.scope, end]);
        json!(URL_SAFE_NO_PAD.encode(data.to_string()))
    }

    async fn keys<'b>(
        &self,
        db: &mut SqliteConnection,
        info: &'b Value,
    ) -> Result<Vec<&'b str>, Value> {
        let col = &self.scope["columnId"];
        if !col.is_null() && by_id(&info["columns"], col).is_none() {
            return Err(error("not_found",format!("Error: column {} is not on board {}. Call janosik_get_board without columnId for current ids.",s(col),self.board)));
        }
        let epic = &self.scope["epicId"];
        let members = if !epic.is_null() {
            if by_id(&info["epics"], epic).is_none() {
                return Err(error("not_found",format!("Error: epic {} is not on board {}. Call janosik_get_board for current epic ids.",s(epic),self.board)));
            }
            let ids=sqlx::query_scalar::<_,String>(
                "SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId
                 WHERE c.boardId=? AND k.epicId=? AND k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)"
            ).bind(self.board).bind(s(epic)).fetch_all(db).await.map_err(|e|denied(e.into()))?;
            Some(ids.into_iter().collect::<HashSet<_>>())
        } else {
            None
        };
        let active = rows(&info["columns"])
            .iter()
            .filter(|c| col.is_null() || c["id"] == *col)
            .flat_map(|c| rows(&c["cardIds"]));
        let archived = rows(&info["archivedCardIds"])
            .iter()
            .filter(|_| self.scope["includeArchived"] == true);
        let keys: Vec<_> = active
            .chain(archived)
            .map(s)
            .filter(|key| members.as_ref().is_none_or(|set| set.contains(*key)))
            .collect();
        if self.offset != 0 && self.offset >= keys.len() {
            return Err(invalid_cursor());
        }
        Ok(keys)
    }
}

fn too_large() -> Value {
    error("payload_too_large","Error: the board exceeds the response limit. Use limit, columnId, epicId or detail=summary.")
}

pub(super) async fn get(ctx: &Context, args: &Value) -> Result<Value, Value> {
    let board = arg(args, "boardId")?;
    let info = summary(ctx, board).await?;
    let mut snap = snapshot(&ctx.state, &ctx.principal, board)
        .await
        .map_err(denied)?;
    if info["aggregateRevision"] != snap.revision || info["seq"] != snap.seq {
        return Err(stale());
    }
    let selection = Selection::parse(args, snap.revision)?;
    let keys = selection.keys(&mut snap.tx, &info).await?;
    let total = keys.len();
    let paged = selection.limit.is_some();
    // Two hundred entries exceed the structured limit even at minimum field sizes.
    // Avoid expanding an entire archive on an unpaginated request.
    if !paged && total > 200 {
        return Err(too_large());
    }
    let ids =
        &keys[selection.offset..total.min(selection.offset + selection.limit.unwrap_or(total))];
    let done = done_columns(&mut snap.tx, board, false)
        .await
        .map_err(denied)?;
    let summaries = card_summaries(&mut snap.tx, board, ids, &done)
        .await
        .map_err(denied)?;
    let mut cards = Vec::new();
    let mut reduced = Vec::new();
    if selection.full {
        // Check the cheap projection first. Do not fetch a page of large documents
        // only to drop them. Expand a bounded group at a time.
        let mut budget = 25_000;
        for (start, chunk) in ids.chunks(4).enumerate() {
            let base = start * 4;
            let mut count = 0;
            for summary in &summaries[base..base + chunk.len()] {
                let size = summary["descriptionChars"].as_u64().unwrap_or_default() + 100;
                if size > budget {
                    break;
                }
                budget -= size;
                count += 1;
            }
            if count != 0 {
                let details = card_details(&mut snap.tx, board, &chunk[..count], &done)
                    .await
                    .map_err(denied)?;
                for mut detail in details {
                    let mut card = detail["card"].take();
                    if paged {
                        for key in ["columnId", "blocked", "linkCount"] {
                            card[key] = detail[key].take();
                        }
                    }
                    if !fits(&card, "") {
                        break;
                    }
                    cards.push(card);
                }
            }
            if cards.len() != base + chunk.len() {
                break;
            }
        }
        if !paged && cards.len() != ids.len() {
            return Err(too_large());
        }
        if cards.is_empty() && !summaries.is_empty() {
            reduced.push(ids[0]);
            cards.push(view::compact(&summaries[0], true));
        }
    } else {
        cards = summaries.iter().map(|c| view::compact(c, paged)).collect();
    }
    let mut data = view::metadata(&info, &selection, &keys);
    if selection.full && !paged && data["board"].get("epics").is_some() {
        view::descriptions(&mut snap.tx, board, &mut data["board"]["epics"]).await?;
    }
    snap.tx.commit().await.map_err(|e| denied(e.into()))?;
    if !paged {
        let text = view::render(&data, &summaries);
        data["board"]["cards"] =
            Value::Object(ids.iter().map(|id| (*id).to_owned()).zip(cards).collect());
        return Ok(respond(args, data, text));
    }

    let mut stripped = false;
    loop {
        let count = cards.len();
        let end = selection.offset + count;
        let mut page = json!({"count":count,"limit":selection.limit,"total":total,"has_more":end<total,
            "next_cursor":selection.cursor(end,total),"detail":if selection.full{"full"}else{"summary"},
            "scope":selection.scope,"scan_consistency":"revision","reduced_card_ids":reduced});
        if stripped {
            page["omitted_metadata"] = view::omissions(&info);
        }
        data["page"] = page;
        data["cards"] = Value::Array(cards);
        let text = view::render(&data, &summaries[..count]);
        if fits(&data, &text) {
            return Ok(respond(args, data, text));
        }
        let Value::Array(values) = data["cards"].take() else {
            unreachable!()
        };
        cards = values;
        if count > 1 {
            cards.truncate(count / 2);
        } else if count == 1 && selection.full && reduced.is_empty() {
            cards[0] = view::compact(&summaries[0], true);
            reduced.push(ids[0]);
        } else if !stripped {
            stripped = true;
            data["board"]["labels"] = json!([]);
            data["board"]["epics"] = json!([]);
            data["board"].as_object_mut().unwrap().remove("workflow");
        } else {
            return Err(too_large());
        }
    }
}
