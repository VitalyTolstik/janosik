use super::*;

pub(super) async fn call(ctx: &Context, board: &str, name: &str, args: &Value) -> Reply {
    let base = format!("/boards/{board}/runs");
    if name == "list_runs" {
        let path = filtered(
            &base,
            args,
            &[
                "status",
                "kind",
                "apiTokenId",
                "agentSessionId",
                "clientRunId",
                "limit",
                "cursor",
            ],
        );
        let runs = ctx.get(&path).await?;
        let count = rows(&runs).len();
        let mut text = format!("# Runs ({count})");
        for row in rows(&runs) {
            text.push_str(&format!(
                "\n- `{}` — **{}** · {} · {} command(s) · {}",
                s(&row["id"]),
                s(&row["status"]),
                s(&row["kind"]),
                row["commandCount"],
                stamp(&row["createdAt"])
            ));
        }
        return Ok(respond(args, json!({"runs":runs,"count":count}), text));
    }
    let run_id = id(s(&args["runId"]))?;
    let path = format!("{base}/{run_id}");
    if name == "preview_run_revert" {
        let preview = ctx
            .send(
                Method::POST,
                &format!("{path}/revert/preview"),
                json!({}),
                None,
            )
            .await?;
        let mut text = format!(
            "# Rollback preview `{run_id}`\n- can revert: {}\n- conflicts: {}",
            preview["canRevert"],
            rows(&preview["conflicts"]).len()
        );
        for item in rows(&preview["conflicts"]) {
            text.push_str(&format!(
                "\n- `{}` — {} (expected {}, current {})",
                s(&item["touch"]),
                s(&item["reason"]),
                item["expectedVersion"],
                item["currentVersion"]
            ));
        }
        text.push_str("\n\nOnly a human can apply a revert.");
        return Ok(respond(
            args,
            select(&preview, &["run", "conflicts", "canRevert"]),
            text,
        ));
    }
    let detail = ctx.get(&path).await?;
    let run = &detail["run"];
    let mut text = format!("# Run `{run_id}`\n- status: **{}** · kind: {}\n- board: `{board}`\n- created: {} · applied: {}",
        s(&run["status"]), s(&run["kind"]), stamp(&run["createdAt"]), stamp(&run["appliedAt"]));
    for field in [
        "apiTokenId",
        "agentSessionId",
        "clientRunId",
        "approvalId",
        "revertsRunId",
    ] {
        if let Some(v) = run[field].as_str() {
            text.push_str(&format!("\n- {field}: `{v}`"));
        }
    }
    text.push_str(&format!(
        "\n## Commands ({})",
        rows(&detail["commands"]).len()
    ));
    for cmd in rows(&detail["commands"]) {
        text.push_str(&format!(
            "\n- {}: {} · `{}`",
            cmd["seq"],
            s(&cmd["action"]["type"]),
            s(&cmd["commandId"])
        ));
    }
    // A PAT never receives the administrative rollback snapshots.
    let data = json!({"run":run,"commands":detail["commands"],"preimages":{}});
    Ok(respond(args, data, text))
}
