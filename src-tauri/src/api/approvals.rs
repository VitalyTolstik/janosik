//! Separate human decisions from authenticated agent submissions.
#[cfg(test)]
mod tests;
use super::{access::Principal, commands, AppState};
use crate::db::writer::{
    approvals::{self, Filter, Submission, Update},
    batch::Batch,
    known_action, valid_client_run_id, Command, WriteError,
};
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

type Reply = Result<Response, WriteError>;
const APPROVAL: &str = "x-approval-id";

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/boards/{board}/plans", post(preview))
        .route("/api/v1/boards/{board}/plans/apply", post(apply))
        .route("/api/v1/boards/{board}/approvals", get(list).post(create))
        .route("/api/v1/boards/{board}/approvals/{id}", get(detail))
        .route(
            "/api/v1/boards/{board}/approvals/{id}/decision",
            post(decide),
        )
        .route("/api/v1/boards/{board}/approvals/{id}/cancel", post(cancel))
        .route(
            "/api/v1/boards/{board}/agent-policy",
            get(settings).patch(set_settings),
        )
        .layer(DefaultBodyLimit::max(commands::BODY_LIMIT))
}

pub(crate) fn header(headers: &HeaderMap) -> Result<Option<String>, WriteError> {
    let mut values = headers.get_all(APPROVAL).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(WriteError::InvalidField("X-Approval-Id"));
    }
    let id = value
        .to_str()
        .map_err(|_| WriteError::InvalidField("X-Approval-Id"))?;
    valid_id(id)?;
    Ok(Some(id.to_owned()))
}

fn valid_id(id: &str) -> Result<(), WriteError> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(WriteError::InvalidField("approvalId"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PlanInput {
    #[serde(deserialize_with = "commands::read_commands")]
    commands: Vec<commands::Input>,
    client_run_id: Option<String>,
    plan_hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PlanBody {
    schema_version: u32,
    board_id: String,
    #[serde(deserialize_with = "commands::read_commands")]
    commands: Vec<commands::Input>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    kind: String,
    plan: PlanBody,
    ttl_minutes: Option<i64>,
    card_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Decision {
    decision: String,
    plan_hash: String,
    comment: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    policy: Value,
    version: i64,
}

async fn settings(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
) -> Reply {
    let mut tx = state.profile.pool.begin().await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    let data = approvals::settings::get(&mut tx, &principal.actor(), &board, now).await?;
    tx.commit().await?;
    Ok(Json(data).into_response())
}

async fn set_settings(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    body: Result<Json<Settings>, JsonRejection>,
) -> Reply {
    if principal.actor().token_id.is_some() {
        return Err(WriteError::PatForbidden);
    }
    let input = commands::read(&principal, &board, body)?;
    let update = Update::Settings {
        actor: principal.actor(),
        board,
        policy: input.policy,
        version: input.version,
    };
    state
        .profile
        .writer()
        .submit_approval(update)
        .await
        .map(commands::response)
}

fn cost(principal: &Principal, rows: &[commands::Input]) -> Option<Response> {
    if rows.len() > 1
        && rows
            .iter()
            .all(|row| !row.command_id.is_empty() && known_action(&row.action))
    {
        return principal.charge_batch(rows.len());
    }
    None
}

fn bind(
    mut rows: Vec<commands::Input>,
    principal: &Principal,
    board: &str,
) -> Result<Vec<Command>, WriteError> {
    rows.drain(..)
        .map(|mut row| {
            if row
                .action
                .get("boardId")
                .is_some_and(|id| id.as_str() != Some(board))
            {
                return Err(WriteError::InvalidField("action.boardId"));
            }
            if row.action.is_object() && row.action.get("at").is_none() {
                row.action["at"] = Value::from(0);
            }
            row.bind(principal, board)
        })
        .collect()
}

fn run_key(key: Option<&str>) -> Result<(), WriteError> {
    if key.is_some_and(|id| !valid_client_run_id(id)) {
        return Err(WriteError::InvalidField("clientRunId"));
    }
    Ok(())
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn preview(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    body: Result<Json<PlanInput>, JsonRejection>,
) -> Reply {
    let input = commands::read(&principal, &board, body)?;
    run_key(input.client_run_id.as_deref())?;
    if input.plan_hash.is_some() {
        return Err(WriteError::InvalidField("planHash"));
    }
    if let Some(rejection) = cost(&principal, &input.commands) {
        return Ok(rejection);
    }
    let update = Update::Preview(bind(input.commands, &principal, &board)?);
    state
        .profile
        .writer()
        .submit_approval(update)
        .await
        .map(commands::response)
}

async fn apply(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    headers: HeaderMap,
    body: Result<Json<PlanInput>, JsonRejection>,
) -> Reply {
    let input = commands::read(&principal, &board, body)?;
    run_key(input.client_run_id.as_deref())?;
    if !input.plan_hash.as_deref().is_some_and(valid_hash) {
        return Err(WriteError::InvalidField("planHash"));
    }
    if let Some(rejection) = cost(&principal, &input.commands) {
        return Ok(rejection);
    }
    state
        .profile
        .writer()
        .submit_authorized(Submission {
            batch: Batch {
                commands: bind(input.commands, &principal, &board)?,
                client_run_id: input.client_run_id,
            },
            single: false,
            approval_id: header(&headers)?,
            plan_hash: input.plan_hash,
        })
        .await
        .map(commands::response)
}

async fn create(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    body: Result<Json<Request>, JsonRejection>,
) -> Reply {
    let input = commands::read(&principal, &board, body)?;
    if principal.actor().token_id.is_none() {
        return Err(WriteError::PatRequired);
    }
    if input.plan.schema_version != 1
        || input.plan.board_id != board
        || !matches!(input.kind.as_str(), "destructive" | "done" | "custom")
    {
        return Err(WriteError::Invalid);
    }
    if let Some(rejection) = cost(&principal, &input.plan.commands) {
        return Ok(rejection);
    }
    let update = Update::Create(
        bind(input.plan.commands, &principal, &board)?,
        input.card_id,
        input.ttl_minutes.unwrap_or(60),
        input.kind,
    );
    let receipt = state.profile.writer().submit_approval(update).await?;
    Ok((StatusCode::CREATED, Json(receipt.response)).into_response())
}

async fn list(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    query: Result<Query<Filter>, axum::extract::rejection::QueryRejection>,
) -> Reply {
    let Query(filter) = query.map_err(|_| WriteError::Invalid)?;
    let mut tx = state.profile.pool.begin().await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    let rows = approvals::list(&mut tx, &principal.actor(), &board, filter, now).await?;
    tx.commit().await?;
    Ok(Json(rows).into_response())
}

async fn detail(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, id)): Path<(String, String)>,
) -> Reply {
    valid_id(&id)?;
    let mut tx = state.profile.pool.begin().await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    let item = approvals::get(&mut tx, &principal.actor(), &board, &id, now).await?;
    tx.commit().await?;
    Ok(Json(item).into_response())
}

async fn decide(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, id)): Path<(String, String)>,
    body: Result<Json<Decision>, JsonRejection>,
) -> Reply {
    let actor = principal.actor();
    if actor.token_id.is_some() {
        return Err(WriteError::PatForbidden);
    }
    valid_id(&id)?;
    let input = commands::read(&principal, &board, body)?;
    let approve = match input.decision.as_str() {
        "approve" => true,
        "reject" => false,
        _ => return Err(WriteError::InvalidField("decision")),
    };
    if !valid_hash(&input.plan_hash) {
        return Err(WriteError::InvalidField("planHash"));
    }
    if input
        .comment
        .as_ref()
        .is_some_and(|note| note.encode_utf16().count() > 2000 || note.contains('\0'))
    {
        return Err(WriteError::InvalidField("comment"));
    }
    let update = Update::Decide(approvals::Decision {
        actor,
        board,
        id,
        approve,
        hash: input.plan_hash.to_ascii_lowercase(),
        comment: input.comment,
    });
    state
        .profile
        .writer()
        .submit_approval(update)
        .await
        .map(commands::response)
}

async fn cancel(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board, id)): Path<(String, String)>,
) -> Reply {
    valid_id(&id)?;
    let update = Update::Cancel {
        actor: principal.actor(),
        board,
        id,
    };
    state
        .profile
        .writer()
        .submit_approval(update)
        .await
        .map(commands::response)
}
