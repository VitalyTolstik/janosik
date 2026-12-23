//! Agent tools use the in-process REST router. Each negotiated MCP connection
//! owns its own board bindings and retained plans, even for the same PAT.
mod approvals;
mod plans;
mod runs;
mod sessions;

use super::{
    error,
    format::{fits, stamp},
    id, respond, success,
    writes::select,
    Context, Principal,
};
use axum::http::Method;
use serde_json::{json, Value};
use std::sync::Mutex;

pub(super) const READS: &[&str] = &[
    "list_agent_sessions",
    "get_agent_session",
    "list_approvals",
    "get_approval",
    "wait_for_decision",
    "plan_changes",
    "list_runs",
    "get_run",
    "preview_run_revert",
];
pub(super) const WRITES: &[&str] = &[
    "start_session",
    "heartbeat",
    "end_session",
    "reattach_session",
    "request_approval",
    "cancel_approval",
    "apply_plan",
];

#[derive(Default)]
pub(super) struct Connection {
    sessions: Mutex<sessions::Bindings>,
}

type Reply = Result<Value, Value>;

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn invalid(message: &str) -> Value {
    error("validation_failed", message)
}

fn filtered(path: &str, args: &Value, fields: &[&str]) -> String {
    let mut query = form_urlencoded::Serializer::new(String::new());
    for key in fields {
        if let Some(value) = args.get(*key) {
            if let Some(text) = value.as_str() {
                query.append_pair(key, text);
            } else if let Some(n) = value.as_u64() {
                query.append_pair(key, &n.to_string());
            }
        }
    }
    let params = query.finish();
    if params.is_empty() {
        path.to_owned()
    } else {
        format!("{path}?{params}")
    }
}

pub(super) async fn call(ctx: &Context, name: &str, args: &Value) -> Reply {
    let board = id(s(&args["boardId"]))?;
    // A long poll has its own short-lived permits. Never block the window or
    // hold a reader slot while sleeping between checks.
    let _slot = if READS.contains(&name) && name != "wait_for_decision" {
        Some(
            ctx.readers
                .acquire()
                .await
                .map_err(|_| error("service_unavailable", "Server stopping."))?,
        )
    } else {
        None
    };
    match name {
        "list_agent_sessions"
        | "get_agent_session"
        | "start_session"
        | "heartbeat"
        | "end_session"
        | "reattach_session" => sessions::call(ctx, board, name, args).await,
        "request_approval" | "list_approvals" | "get_approval" | "wait_for_decision"
        | "cancel_approval" => approvals::call(ctx, board, name, args).await,
        "plan_changes" | "apply_plan" => plans::call(ctx, board, name, args).await,
        "list_runs" | "get_run" | "preview_run_revert" => runs::call(ctx, board, name, args).await,
        _ => Err(error("unknown_tool", "Unknown agent tool.")),
    }
}
