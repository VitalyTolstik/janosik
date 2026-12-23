use super::*;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::{sleep, timeout_at, Instant};

fn describe(approval: &Value) -> String {
    let mut text = format!("# Approval `{}`\n- status: **{}**\n- kind: {} · risk: {}\n- action: {}\n- summary: {}\n- board: `{}`\n- token: `{}`\n- expires: {}\n- planHash: `{}`",
        s(&approval["id"]), s(&approval["status"]), s(&approval["kind"]), s(&approval["risk"]),
        s(&approval["actionType"]), s(&approval["summary"]), s(&approval["boardId"]),
        s(&approval["requestedByTokenId"]), stamp(&approval["expiresAt"]), s(&approval["planHash"]));
    for field in ["cardId", "decidedBy", "decisionComment", "runId"] {
        if let Some(value) = approval[field].as_str() {
            text.push_str(&format!("\n- {field}: {value}"));
        }
    }
    for command in rows(&approval["plan"]["commands"]) {
        text.push_str(&format!(
            "\n- `{}`: {}",
            s(&command["commandId"]),
            s(&command["action"]["type"])
        ));
    }
    for operation in rows(&approval["plan"]["operations"]) {
        text.push_str(&format!("\n- {}", s(&operation["op"])));
    }
    text
}

fn receipt(args: &Value, approval: Value, wait: bool) -> Value {
    let mut data = if wait {
        json!({"waited":approval["status"] != "pending"})
    } else {
        json!({"ok":true,"resourceId":approval["id"],"approvalId":approval["id"]})
    };
    let hint = if wait && approval["status"] == "pending" {
        "\n\nStill pending at last check. Call janosik_wait_for_decision again. Do not apply the plan."
    } else {
        ""
    };
    let mut text = describe(&approval) + hint;
    data["approval"] = approval;
    if !fits(&data, &text) {
        let compact = select(
            &data["approval"],
            &["id", "boardId", "status", "planHash", "expiresAt", "runId"],
        );
        text = format!("# Approval `{}`\n- status: **{}**\n- planHash: `{}`\n\nThe full plan exceeds the response limit. Use janosik_get_approval to inspect it.{hint}",
            s(&compact["id"]), s(&compact["status"]), s(&compact["planHash"]));
        data["approval"] = compact;
        data["truncated"] = json!(true);
        data["readTool"] = json!("janosik_get_approval");
    }
    respond(args, data, text)
}

async fn read(ctx: &Context, path: &str) -> Reply {
    let _slot = ctx
        .readers
        .acquire()
        .await
        .map_err(|_| error("service_unavailable", "Server stopping."))?;
    ctx.get(path).await
}

async fn wait(ctx: &Context, path: &str, args: &Value) -> Reply {
    let deadline =
        Instant::now() + Duration::from_secs(args["timeoutSeconds"].as_u64().unwrap_or(60));
    let mut item = timeout_at(deadline, read(ctx, path))
        .await
        .map_err(|_| error("timeout", "The first approval read timed out."))??;
    while item["status"] == "pending" {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let expiry = Duration::from_millis(item["expiresAt"].as_u64().unwrap_or_default());
        let left = deadline
            .saturating_duration_since(Instant::now())
            .min(expiry.saturating_sub(now));
        let pause = left.min(Duration::from_secs(2));
        sleep(pause).await;
        if pause == left || Instant::now() >= deadline {
            break;
        }
        // The MCP request pays for its first read at the outer guard. Each
        // subsequent poll consumes one more unit of the same PAT window.
        if ctx.principal.charge_batch(2).is_some() {
            return Err(super::super::bridge::failure(
                axum::http::StatusCode::TOO_MANY_REQUESTS,
                Value::Null,
            ));
        }
        match timeout_at(deadline, read(ctx, path)).await {
            Ok(next) => item = next?,
            Err(_) => break,
        }
    }
    Ok(receipt(args, item, true))
}

pub(super) async fn call(ctx: &Context, board: &str, name: &str, args: &Value) -> Reply {
    let base = format!("/boards/{board}/approvals");
    if name == "request_approval" {
        if args["plan"]["boardId"] != board {
            return Err(invalid("The approval plan must target this board."));
        }
        let body = select(args, &["kind", "cardId", "ttlMinutes", "plan"]);
        let item = ctx.send(Method::POST, &base, body, None).await?;
        return Ok(receipt(args, item, false));
    }
    if name == "list_approvals" {
        let path = filtered(&base, args, &["status", "kind", "cardId", "limit"]);
        let approvals = ctx.get(&path).await?;
        let count = rows(&approvals).len();
        let mut text = format!("# Approvals ({count})");
        for item in rows(&approvals) {
            text.push_str(&format!(
                "\n- `{}` — **{}** · {} · {} · expires {}",
                s(&item["id"]),
                s(&item["status"]),
                s(&item["kind"]),
                s(&item["summary"]),
                stamp(&item["expiresAt"])
            ));
        }
        return Ok(respond(
            args,
            json!({"approvals":approvals,"count":count}),
            text,
        ));
    }
    let path = format!("{base}/{}", id(s(&args["approvalId"]))?);
    match name {
        "wait_for_decision" => wait(ctx, &path, args).await,
        "cancel_approval" => {
            let item = ctx
                .send(Method::POST, &format!("{path}/cancel"), Value::Null, None)
                .await?;
            Ok(receipt(args, item, false))
        }
        _ => {
            let item = ctx.get(&path).await?;
            let text = describe(&item);
            Ok(respond(args, json!({"approval":item}), text))
        }
    }
}
