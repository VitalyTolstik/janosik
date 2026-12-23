mod cache;
#[cfg(test)]
mod tests;

use super::*;

fn section(data: &Value, args: &Value) -> Reply {
    let name = s(&args["section"]);
    let list = if name == "commands" {
        rows(&data["plan"]["commands"])
    } else {
        rows(&data[name])
    };
    let offset = args["offset"].as_u64().unwrap_or_default() as usize;
    let mut limit = list
        .len()
        .checked_sub(offset)
        .ok_or_else(|| invalid("Offset is beyond the end of this preview section."))?
        .min(40);
    let mut page = json!({"previewId":args["previewId"],"planHash":data["planHash"],"section":name,
        "offset":offset,"total":list.len()});
    if args.get("itemOffset").is_none() {
        loop {
            let next = offset + limit;
            let items = &list[offset..next];
            page["items"] = json!(items);
            page["nextOffset"] = json!((next < list.len()).then_some(next));
            let mut text = format!(
                "# Plan preview · {name}\n\n{}",
                serde_json::to_string_pretty(items).unwrap()
            );
            if next < list.len() {
                text.push_str(&format!("\n\nRead the next page with offset {next}."));
            }
            if fits(&page, &text) {
                return Ok(respond(args, page, text));
            }
            if limit <= 1 {
                break;
            }
            limit /= 2;
        }
    }

    let item = list
        .get(offset)
        .ok_or_else(|| invalid("There is no preview item at that offset."))?;
    let json = item.to_string();
    let from = args["itemOffset"].as_u64().unwrap_or_default() as usize;
    // JS offsets count UTF-16 code units. Stop before a surrogate pair if it
    // straddles the boundary. The remainder is fetched with nextItemOffset.
    let mut units = 0;
    let mut part = String::new();
    for ch in json.chars() {
        if units >= from {
            if units + ch.len_utf16() > from + 3125 {
                break;
            }
            part.push(ch);
        } else if units + ch.len_utf16() > from {
            return Err(invalid("itemOffset splits a character."));
        }
        units += ch.len_utf16();
    }
    if part.is_empty() {
        return Err(invalid("itemOffset is beyond the end of this item."));
    }
    let more = units < json.encode_utf16().count();
    let next = if more {
        Some(offset)
    } else {
        (offset + 1 < list.len()).then_some(offset + 1)
    };
    page["items"] = json!([]);
    page["itemJson"] = json!(part);
    page["itemOffset"] = json!(from);
    page["nextItemOffset"] = json!(more.then_some(units));
    page["nextOffset"] = json!(next);
    let hint = if more {
        format!("Continue with offset {offset} and itemOffset {units}.")
    } else if let Some(next) = next {
        format!("Continue with offset {next}.")
    } else {
        "End of section.".to_owned()
    };
    Ok(respond(
        args,
        page,
        format!(
            "# Plan preview · {name} item {}\n\n{part}\n\n{hint}",
            offset + 1
        ),
    ))
}

fn preview(ctx: &Context, board: &str, data: Value, args: &Value) -> Reply {
    let requirement = &data["requirement"];
    let summary = format!("# Plan preview `{board}`\n- planHash: `{}`\n- commands: {} · card creates: {}\n- required scope: {} · risk: {}\n- can apply: {} · approval required: {}",
        s(&data["planHash"]), data["commandCount"], data["cardCreates"], s(&requirement["requiredScope"]),
        s(&requirement["risk"]), data["canApply"], requirement["requiresApproval"]);
    let mut text = summary.clone();
    text.push_str("\n- dry run: writes nothing and creates no run");
    for name in ["conflicts", "warnings", "diff"] {
        text.push_str(&format!("\n\n## {name} ({})", rows(&data[name]).len()));
        for row in rows(&data[name]) {
            if name == "diff" {
                text.push_str(&format!("\n- `{}` — {}", s(&row["touch"]), s(&row["kind"])));
                if let Some(fields) = row["fields"].as_array() {
                    text.push_str(&format!(
                        ": {}",
                        fields.iter().map(s).collect::<Vec<_>>().join(", ")
                    ));
                }
            } else {
                text.push_str(&format!("\n- {} — {}", s(&row["code"]), s(&row["message"])));
            }
        }
    }
    text.push_str(
        "\n\nApply with janosik_apply_plan using plan.commands and planHash from the JSON preview.",
    );
    if fits(&data, &text) {
        return Ok(respond(args, data, text));
    }

    let preview_id = cache::put(&ctx.connection, board, &data, args["clientRunId"].as_str())?;
    let mut compact = select(
        &data,
        &[
            "dryRun",
            "schemaVersion",
            "boardId",
            "planHash",
            "commandCount",
            "cardCreates",
            "limits",
            "requirement",
            "canApply",
        ],
    );
    if let Some(run) = args.get("clientRunId") {
        compact["clientRunId"] = run.clone();
    }
    compact["previewId"] = json!(preview_id);
    compact["truncated"] = json!(true);
    compact["sections"] = json!({"commands":data["commandCount"],"diff":rows(&data["diff"]).len(),
        "conflicts":rows(&data["conflicts"]).len(),"warnings":rows(&data["warnings"]).len()});
    Ok(respond(args,compact,format!("{summary}\n- previewId: `{preview_id}`\n\nInspect any section with janosik_plan_changes in this connection. Pass previewId and planHash to janosik_apply_plan.")))
}

async fn apply(ctx: &Context, base: &str, board: &str, args: &Value) -> Reply {
    if args.get("commands").is_some() == args.get("previewId").is_some() {
        return Err(invalid("Pass either the preview commands or previewId."));
    }
    let mut body = select(args, &["commands", "planHash", "clientRunId"]);
    if let Some(preview_id) = args["previewId"].as_str() {
        let (mut preview, run) = cache::find(&ctx.connection, board, preview_id)?;
        if !s(&preview["planHash"]).eq_ignore_ascii_case(s(&args["planHash"])) {
            return Err(error(
                "approval_mismatch",
                "The planHash does not match the retained preview.",
            ));
        }
        if args.get("clientRunId").is_some() && args["clientRunId"].as_str() != run.as_deref() {
            return Err(invalid("Use the clientRunId from the preview or omit it."));
        }
        if let Some(run) = run {
            body["clientRunId"] = json!(run);
        }
        body["commands"] = preview["plan"]["commands"].take();
    }
    if rows(&body["commands"]).is_empty() {
        return Err(invalid("The preview has no commands to apply."));
    }
    // Never regenerate command ids, add timestamps or rewrite version pins.
    let mut reply = ctx
        .send(Method::POST, &format!("{base}/apply"), body, None)
        .await?;
    let mut data = super::super::writes::receipt_fields(&reply, "apply_plan")?;
    let count = rows(&reply["results"]).len();
    data["commandCount"] = json!(count);
    data["planHash"] = reply["planHash"].take();
    data["results"] = reply["results"].take();
    Ok(success(
        format!(
            "# Plan applied\n- planHash: `{}`\n- run: `{}`\n- commands: {count}",
            s(&data["planHash"]),
            s(&data["runId"])
        ),
        data,
    ))
}

pub(super) async fn call(ctx: &Context, board: &str, name: &str, args: &Value) -> Reply {
    let base = format!("/boards/{board}/plans");
    if name == "apply_plan" {
        return apply(ctx, &base, board, args).await;
    }
    if let Some(preview_id) = args["previewId"].as_str() {
        if args.get("commands").is_some()
            || args.get("clientRunId").is_some()
            || args.get("section").is_none()
        {
            return Err(invalid(
                "Pass previewId with a section or commands for a new preview.",
            ));
        }
        let (data, _) = cache::find(&ctx.connection, board, preview_id)?;
        ctx.get(&format!("/boards/{board}/summary?limit=1")).await?;
        return section(&data, args);
    }
    if args.get("commands").is_none()
        || ["section", "offset", "itemOffset"]
            .iter()
            .any(|k| args.get(*k).is_some())
    {
        return Err(invalid(
            "Pass commands to create a preview or use previewId to read a retained section.",
        ));
    }
    let data = ctx
        .send(
            Method::POST,
            &base,
            select(args, &["commands", "clientRunId"]),
            None,
        )
        .await?;
    preview(ctx, board, data, args)
}
