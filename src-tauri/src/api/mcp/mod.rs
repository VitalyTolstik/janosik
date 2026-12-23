//! The MCP server is a local HTTP entry point into the same authenticated
//! operations as the window. No loopback self-requests, file paths or child
//! processes are part of a tool call.
mod agents;
mod bridge;
mod format;
mod reads;
mod schema;
#[cfg(test)]
mod testing;
pub(super) mod transport;
mod writes;

use super::{access::Principal, AppState};
use axum::Router;
use format::{error, respond, success};
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock};

#[derive(Clone)]
struct Context {
    state: Arc<AppState>,
    principal: Principal,
    rest: Router,
    readers: Arc<tokio::sync::Semaphore>,
    connection: Arc<agents::Connection>,
    approval: Option<String>,
}

// Four database connections, of which one belongs to the writer. Leave a
// reader for the window and credential checks, including explicit cancellation.
fn read_slots() -> Arc<tokio::sync::Semaphore> {
    Arc::new(tokio::sync::Semaphore::new(2))
}

// Generated from our TypeScript HTTP server. The closed catalog doubles as
// the allowlist. It is not downloaded or interpreted as executable code.
static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("catalog.json")).expect("checked desktop MCP catalog")
});

fn id(value: &str) -> Result<&str, Value> {
    if (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        Ok(value)
    } else {
        Err(error(
            "validation_failed",
            "Error: expected a Janosik identifier.",
        ))
    }
}

fn list() -> Value {
    json!({"tools": &*TOOLS})
}

type RpcError = (i64, &'static str);
const INVALID_PARAMS: RpcError = (-32602, "Invalid tool parameters");
const UNKNOWN_TOOL: RpcError = (-32602, "Tool not found");

async fn call(ctx: &Context, params: &Value) -> Result<Value, RpcError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or(INVALID_PARAMS)?;
    let spec = TOOLS
        .iter()
        .find(|t| t["name"] == name)
        .ok_or(UNKNOWN_TOOL)?;
    let name = name.strip_prefix("janosik_").ok_or(UNKNOWN_TOOL)?;
    let mut args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if params.get("task").is_some() || !schema::validate(&spec["inputSchema"], &mut args) {
        return Err(INVALID_PARAMS);
    }
    if !matches!(ctx.principal, Principal::Pat { .. }) {
        return Err((-32600, "Agent credentials required"));
    }
    let scoped = match ctx.for_tool(name, &args).await {
        Ok(scoped) => scoped,
        Err(reply) => return Ok(reply),
    };
    let ctx = &scoped;
    let result = if agents::READS.contains(&name) || agents::WRITES.contains(&name) {
        agents::call(ctx, name, &args).await
    } else if reads::NAMES.contains(&name) {
        let _slot = ctx
            .readers
            .acquire()
            .await
            .map_err(|_| (-32603, "Server stopping"))?;
        reads::call(ctx, name, &args).await
    } else if writes::NAMES.contains(&name) {
        writes::call(ctx, name, &args).await
    } else {
        return Err(UNKNOWN_TOOL);
    };
    // Domain errors belong in the tool result. Protocol errors belong in
    // JSON-RPC, so SDK clients can distinguish a rejected action from bad RPC.
    Ok(match result {
        Ok(value) | Err(value) => value,
    })
}
