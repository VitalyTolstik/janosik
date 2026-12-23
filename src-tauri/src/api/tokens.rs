//! Owner-only key management. No management method is exposed as an MCP tool.
//! Only the two issuance responses may carry a secret, and neither is cached.
#[cfg(test)]
mod tests;

use super::{access::Principal, problem, AppState};
use crate::db::writer::{
    tokens::{self, Change, Update},
    Actor, WriteError,
};
use axum::{
    body::Bytes,
    extract::{rejection::BytesRejection, DefaultBodyLimit, Path, Request, State},
    http::{
        header::{CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE},
        HeaderMap, StatusCode,
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, on, MethodFilter, MethodRouter},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};

type Reply = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    use Action::*;
    Router::new()
        .route(
            "/api/v1/users/me/tokens",
            get(list).merge(route(MethodFilter::POST, Create)),
        )
        .route(
            "/api/v1/users/me/tokens/{id}",
            route(MethodFilter::PATCH, Patch).merge(route(MethodFilter::DELETE, Revoke)),
        )
        .route(
            "/api/v1/users/me/tokens/{id}/replace",
            route(MethodFilter::POST, Replace),
        )
        .route(
            "/api/v1/users/me/tokens/{id}/pause",
            route(MethodFilter::POST, Pause),
        )
        .route(
            "/api/v1/users/me/tokens/{id}/resume",
            route(MethodFilter::POST, Resume),
        )
        .route(
            "/api/v1/agents/pause-all",
            route(MethodFilter::POST, PauseAll),
        )
        .route(
            "/api/v1/agents/resume-all",
            route(MethodFilter::POST, ResumeAll),
        )
        .route_layer(DefaultBodyLimit::max(16 * 1024))
        .route_layer(middleware::from_fn(owner_only))
}

async fn owner_only(
    Extension(principal): Extension<Principal>,
    mut req: Request,
    next: Next,
) -> Response {
    // Reject even an admin PAT before extracting the body. The writer also
    // checks the current owner inside the transaction that changes the key.
    if !matches!(principal, Principal::Owner { .. }) {
        return problem(StatusCode::FORBIDDEN, "pat_forbidden");
    }
    if req.uri().query().is_some() {
        return problem(StatusCode::BAD_REQUEST, "invalid_query");
    }
    req.extensions_mut().insert(principal.actor());
    next.run(req).await
}

async fn list(State(state): State<Arc<AppState>>, Extension(actor): Extension<Actor>) -> Reply {
    let mut tx = state.profile.pool.begin().await?;
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *tx)
        .await?;
    let response = tokens::list(&mut tx, &actor, now).await?;
    tx.commit().await?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(response)).into_response())
}

#[derive(Clone, Copy)]
enum Action {
    Create,
    Patch,
    Replace,
    Revoke,
    Pause,
    Resume,
    PauseAll,
    ResumeAll,
}

fn route(method: MethodFilter, action: Action) -> MethodRouter<Arc<AppState>> {
    on(method, mutate).layer(Extension(action))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PauseInput {
    reason: Option<String>,
}

fn reason(body: Value) -> Result<Option<String>, WriteError> {
    let input = serde_json::from_value::<PauseInput>(body).map_err(|_| WriteError::Invalid)?;
    if input
        .reason
        .as_ref()
        .is_some_and(|v| v.chars().count() > 500 || v.contains('\0'))
    {
        return Err(WriteError::InvalidField("reason"));
    }
    Ok(input.reason)
}

impl Action {
    fn bind(self, params: &HashMap<String, String>, body: Value) -> Result<Change, WriteError> {
        let id = || {
            params
                .get("id")
                .filter(|id| {
                    !id.is_empty()
                        && id.len() <= 128
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                })
                .cloned()
                .ok_or(WriteError::InvalidField("id"))
        };
        Ok(match self {
            Self::Create => Change::Create(body),
            Self::Patch => Change::Patch(id()?, body),
            Self::Replace if body == json!({}) => Change::Replace(id()?),
            Self::Revoke if body == json!({}) => Change::Revoke(id()?),
            Self::Pause => Change::Pause(id()?, reason(body)?),
            Self::Resume => {
                reason(body)?;
                Change::Resume(id()?)
            }
            Self::PauseAll => Change::PauseAll(reason(body)?),
            Self::ResumeAll => {
                reason(body)?;
                Change::ResumeAll
            }
            _ => return Err(WriteError::Invalid),
        })
    }
}

async fn mutate(
    State(state): State<Arc<AppState>>,
    Extension(actor): Extension<Actor>,
    Extension(action): Extension<Action>,
    Path(params): Path<HashMap<String, String>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Reply {
    let bytes = body.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            WriteError::TooLarge
        } else {
            WriteError::Invalid
        }
    })?;
    let body = if bytes.is_empty() {
        json!({})
    } else {
        if headers.contains_key(CONTENT_ENCODING)
            || headers.get_all(CONTENT_TYPE).iter().count() != 1
            || !headers
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split(';').next())
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
        {
            return Err(WriteError::Invalid);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| WriteError::Invalid)?;
        if !value.is_object() {
            return Err(WriteError::Invalid);
        }
        value
    };
    let status = if matches!(action, Action::Create | Action::Replace) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let change = action.bind(&params, body)?;
    let result = state
        .profile
        .writer()
        .submit_token(Update { actor, change })
        .await?;
    Ok((status, [(CACHE_CONTROL, "no-store")], Json(result.response)).into_response())
}
