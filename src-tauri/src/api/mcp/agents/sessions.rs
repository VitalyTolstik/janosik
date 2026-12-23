use super::*;
use crate::api::mcp::reads::card_path;
use std::collections::HashMap;

pub(super) type Bindings = HashMap<String, String>;

impl Connection {
    fn bindings(&self) -> std::sync::MutexGuard<'_, Bindings> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Context {
    // Capture once, including for multi-request tools and conflict retries.
    // The HTTP registry already binds this connection to an exact PAT hash,
    // owner and scope. No caller-supplied session header enters this lookup.
    pub(in crate::api::mcp) async fn for_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Result<Self, Value> {
        let mut ctx = self.clone();
        if super::super::writes::NAMES.contains(&name) || name == "apply_plan" {
            ctx.approval = args["approvalId"]
                .as_str()
                .map(id)
                .transpose()?
                .map(str::to_owned);
        }
        let Principal::Pat { session_id, .. } = &mut ctx.principal else {
            return Err(error("forbidden", "Agent credentials required."));
        };
        *session_id = None;
        if name == "reattach_session" || self.connection.bindings().is_empty() {
            return Ok(ctx);
        }
        let board = if let Some(board) = args["boardId"].as_str() {
            Some(board.to_owned())
        } else if matches!(name, "add_comment" | "delete_comment" | "delete_attachment") {
            self.resource_board(name, args).await?
        } else {
            None
        };
        if let Some(board) = board {
            *session_id = self.connection.bindings().get(&board).cloned();
        }
        Ok(ctx)
    }

    // Resource routes do not carry boardId. Resolve attribution only, the REST
    // policy gate still validates access to the actual resource in its writer.
    async fn resource_board(&self, name: &str, args: &Value) -> Result<Option<String>, Value> {
        if let Some(board) = self.principal.board_filter() {
            return Ok(Some(board.to_owned()));
        }
        let query = match name {
            "add_comment" => sqlx::query_scalar("SELECT c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId WHERE k.id=?")
                .bind(id(s(&args["cardId"]))?),
            "delete_comment" => sqlx::query_scalar(
                "SELECT p.boardId FROM Comment c JOIN Card k ON c.cardId=k.id JOIN [Column] p ON p.id=k.columnId WHERE c.id=?",
            )
            .bind(id(s(&args["commentId"]))?),
            _ => sqlx::query_scalar("SELECT boardId FROM Attachment WHERE id=?")
                .bind(id(s(&args["attachmentId"]))?),
        };
        query
            .fetch_optional(&self.state.profile.pool)
            .await
            .map_err(|_| error("service_unavailable", "Cannot read resource attribution."))
    }
}

fn path(board: &str, session: &Value) -> Option<String> {
    (session["cardTitle"].is_string() && session["currentCardId"].is_string()).then(|| {
        card_path(
            board,
            &json!({"id":session["currentCardId"],"issueKey":session["cardIssueKey"]}),
        )
    })
}

fn describe(row: &Value) -> String {
    let mut text = format!(
        "# Agent session `{}`\n- board: `{}`\n- status: {}{}\n- started: {}\n- last heartbeat: {}",
        s(&row["id"]),
        s(&row["boardId"]),
        s(&row["status"]),
        if row["stale"] == true { " (stale)" } else { "" },
        stamp(&row["startedAt"]),
        stamp(&row["lastHeartbeatAt"])
    );
    if row["paused"] == true {
        text.push_str(&format!("\n- paused: {}", s(&row["pauseScope"])));
    }
    for (field, label) in [
        ("name", "name"),
        ("clientName", "client"),
        ("model", "model"),
        ("cardTitle", "card"),
        ("endReason", "ended"),
    ] {
        if let Some(value) = row[field].as_str() {
            text.push_str(&format!("\n- {label}: {value}"));
        }
    }
    text
}

async fn list(ctx: &Context, board: &str, base: &str, args: &Value) -> Reply {
    let limit = args["limit"].as_u64().unwrap_or(20) as usize;
    let active = if args["activeOnly"] == true {
        "&active=1"
    } else {
        ""
    };
    let result = ctx
        .get(&format!("{base}?limit={}{active}", limit + 1))
        .await?;
    let all = rows(&result);
    let mut sessions = Vec::new();
    for row in all.iter().take(limit) {
        let mut item = select(
            row,
            &[
                "id",
                "userId",
                "boardId",
                "name",
                "status",
                "stale",
                "paused",
                "pauseScope",
                "startedAt",
                "lastHeartbeatAt",
                "currentCardId",
                "cardIssueKey",
            ],
        );
        if let Some(link) = path(board, row) {
            item["cardTitle"] = row["cardTitle"].clone();
            item["cardPath"] = json!(link);
        }
        sessions.push(item);
    }
    loop {
        let count = sessions.len();
        let data =
            json!({"sessions":sessions,"count":count,"limit":limit,"has_more":all.len()>count});
        let mut text = format!("# Agent sessions ({count} shown)");
        for item in &sessions {
            text.push_str(&format!(
                "\n- {} `{}` · {}{}{} · heartbeat {} {}",
                s(&item["name"]),
                s(&item["id"]),
                s(&item["status"]),
                if item["stale"] == true {
                    " · stale"
                } else {
                    ""
                },
                if item["paused"] == true {
                    " · paused"
                } else {
                    ""
                },
                stamp(&item["lastHeartbeatAt"]),
                s(&item["cardTitle"])
            ));
        }
        if all.len() > count {
            text.push_str(
                "\nMore sessions exist. Filter with activeOnly or read a known session by id.",
            );
        }
        if count <= 1 || fits(&data, &text) {
            return Ok(respond(args, data, text));
        }
        sessions.pop();
    }
}

pub(super) async fn call(ctx: &Context, board: &str, name: &str, args: &Value) -> Reply {
    let base = format!("/boards/{board}/agent-sessions");
    let previous = ctx.connection.bindings().get(board).cloned();
    let expected = args["sessionId"].as_str().map(id).transpose()?;
    let target = format!("{base}/{}", expected.unwrap_or_default());
    let session = match name {
        "list_agent_sessions" => return list(ctx, board, &base, args).await,
        "get_agent_session" => {
            let item = ctx.get(&target).await?;
            return Ok(respond(
                args,
                json!({"session":item, "cardPath":path(board,&item)}),
                describe(&item),
            ));
        }
        "start_session" => {
            let key = args["idempotencyKey"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(cuid2::create_id);
            let started = ctx
                .send(
                    Method::POST,
                    &base,
                    select(args, &["name", "clientName", "model"]),
                    Some(&key),
                )
                .await?;
            if args.get("idempotencyKey").is_some() {
                // A replay returns the original receipt. It may now describe
                // a paused or completed session, so consult its current state
                // before replacing this connection's working binding.
                let sid = id(s(&started["id"]))?;
                let current = ctx.get(&format!("{base}/{sid}")).await?;
                if current["id"] != sid {
                    return Err(error("invalid_response", "The agent session id changed."));
                }
                current
            } else {
                started
            }
        }
        "end_session" => {
            ctx.send(
                Method::POST,
                &format!("{target}/end"),
                select(args, &["status", "summary"]),
                None,
            )
            .await?
        }
        _ => {
            ctx.send(
                Method::POST,
                &format!("{target}/heartbeat"),
                select(args, &["status", "summary", "currentCardId"]),
                None,
            )
            .await?
        }
    };
    let sid = id(s(&session["id"]))?;
    let actor = ctx.principal.actor();
    if session["boardId"] != board
        || expected.is_some_and(|expected| expected != sid)
        || session["apiTokenId"].as_str() != actor.token_id.as_deref()
        || session["userId"] != actor.user_id
    {
        return Err(error(
            "forbidden",
            "The response belongs to a different agent session.",
        ));
    }
    let mut bindings = ctx.connection.bindings();
    match name {
        "start_session" | "reattach_session" => {
            if session["paused"] == true {
                let mut result = error("agent_paused", "The agent session is paused.");
                result["structuredContent"]["pauseScope"] = session["pauseScope"].clone();
                result["structuredContent"]["sessionId"] = json!(sid);
                return Err(result);
            }
            if !session["endedAt"].is_null()
                || !matches!(
                    s(&session["status"]),
                    "active" | "idle" | "waiting_approval"
                )
            {
                return Err(error(
                    "agent_session_closed",
                    "The agent session is closed.",
                ));
            }
            let current = bindings.get(board).map(String::as_str);
            if name == "reattach_session" && current != previous.as_deref() && current != Some(sid)
            {
                return Err(error("conflict", "This connection attached another session. Inspect the active session before retrying."));
            }
            bindings.insert(board.to_owned(), sid.to_owned());
        }
        "end_session" if bindings.get(board).is_some_and(|active| active == sid) => {
            bindings.remove(board);
        }
        _ => {}
    }
    drop(bindings);
    Ok(respond(
        args,
        json!({"session":session, "ok":true, "resourceId":sid}),
        describe(&session),
    ))
}
