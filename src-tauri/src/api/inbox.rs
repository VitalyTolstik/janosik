//! Personal notifications belong to the desktop owner session, never its PATs.
#[cfg(test)]
mod tests;

use super::{access::Principal, problem, AppState};
use crate::db::writer::{
    inbox::{self, Category, Page, Update},
    Actor, WriteError,
};
use axum::{
    body::Bytes,
    extract::{
        rejection::{BytesRejection, QueryRejection},
        Path, Query, State,
    },
    http::{header::CACHE_CONTROL, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde::{de::IntoDeserializer, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::sync::Arc;

type Reply = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/users/me/notifications", get(list))
        .route("/api/v1/users/me/notifications/read-all", post(read_all))
        .route("/api/v1/users/me/notifications/{id}/read", post(read))
        .route("/api/v1/users/me/notifications/{id}/unread", post(unread))
}

fn owner(principal: &Principal) -> Result<Actor, WriteError> {
    match principal {
        Principal::Owner { .. } => Ok(principal.actor()),
        Principal::Pat { .. } => Err(WriteError::ScopeDenied),
    }
}

fn response(body: Value) -> Response {
    ([(CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    board_id: Option<String>,
    #[serde(default)]
    category: Category,
    unread_only: Option<String>,
    cursor: Option<String>,
    limit: Option<String>,
}

impl Params {
    fn parse(self) -> Option<Page> {
        let unread_only = match self.unread_only.as_deref() {
            None | Some("false" | "0" | "no") => false,
            Some("true" | "1" | "yes") => true,
            _ => return None,
        };
        let limit = match self.limit.as_deref() {
            None | Some("") => 50,
            Some(s) => s.parse::<usize>().ok().filter(|n| *n > 0)?.min(100),
        };
        let cursor = match self.cursor.as_deref() {
            None | Some("") => None,
            Some(s) => {
                let (stamp, id) = s.split_once(':')?;
                let at = stamp.parse::<i64>().ok()?;
                // The server caps notification timestamps at the end of 9999 UTC.
                if !stamp.bytes().all(|b| b.is_ascii_digit())
                    || at > 253_402_300_799_999
                    || id.is_empty()
                    || id.contains(['\r', '\n'])
                {
                    return None;
                }
                Some((at, id.to_owned()))
            }
        };
        Some(Page {
            board: self.board_id.filter(|s| !s.is_empty()),
            category: self.category,
            unread_only,
            cursor,
            limit,
        })
    }
}

async fn list(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    query: Result<Query<Params>, QueryRejection>,
) -> Reply {
    let actor = owner(&principal)?;
    let Some(page) = query.ok().and_then(|Query(p)| p.parse()) else {
        return Ok(problem(StatusCode::BAD_REQUEST, "invalid_query"));
    };
    let mut tx = state.profile.pool.begin().await?;
    let result = inbox::list(&mut tx, &actor, page).await?;
    tx.commit().await?;
    Ok(response(result))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct ReadAll {
    board_id: String,
    #[serde(deserialize_with = "category_name")]
    category: Category,
}

// Accept the wire string only. A JSON map such as {"all":null} is also a
// valid Serde enum representation, but must never trigger a bulk change.
fn category_name<'de, D: Deserializer<'de>>(input: D) -> Result<Category, D::Error> {
    Category::deserialize(String::deserialize(input)?.into_deserializer())
}

async fn read_all(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    body: Result<Bytes, BytesRejection>,
) -> Reply {
    let actor = owner(&principal)?;
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => return Err(WriteError::TooLarge),
        Err(_) => return Ok(problem(StatusCode::BAD_REQUEST, "invalid_body")),
    };
    let scope = if bytes.is_empty() {
        ReadAll::default()
    } else if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
        let Ok(scope) = serde_json::from_slice::<ReadAll>(&bytes) else {
            return Ok(problem(StatusCode::BAD_REQUEST, "invalid_body"));
        };
        scope
    } else {
        return Ok(problem(StatusCode::BAD_REQUEST, "invalid_body"));
    };
    let update = Update::All {
        actor,
        board: (!scope.board_id.is_empty()).then_some(scope.board_id),
        category: scope.category,
    };
    let result = state.profile.writer().submit_inbox(update).await?;
    Ok(response(result.response))
}

async fn read(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<Principal>,
    Path(id): Path<String>,
) -> Reply {
    mark(&state, &user, id, true).await
}

async fn unread(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<Principal>,
    Path(id): Path<String>,
) -> Reply {
    mark(&state, &user, id, false).await
}

async fn mark(state: &AppState, user: &Principal, id: String, read: bool) -> Reply {
    let update = Update::Single {
        actor: owner(user)?,
        id: id.clone(),
        read,
    };
    match state.profile.writer().submit_inbox(update).await {
        Ok(result) => Ok(response(result.response)),
        Err(WriteError::NotFound) => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({
                "message":"Notification not found","code":"not_found",
                "resource":"notification","notificationId":id,"retryable":false
            })),
        )
            .into_response()),
        Err(error) => Err(error),
    }
}
