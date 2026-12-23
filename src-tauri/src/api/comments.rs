//! Public write DTOs carry no identity or board authority. Resolve all
//! parentage and grants again inside the SQLite writer transaction.
use super::{access::Principal, AppState};
use crate::db::writer::{
    comments::{Change, Create, Edit, Update},
    WriteError,
};
use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{patch, post},
    Extension, Json, Router,
};
use serde::{
    de::{value::MapAccessDeserializer, MapAccess, Visitor},
    Deserialize, Deserializer,
};
use std::{fmt, marker::PhantomData, sync::Arc};

// Derived structs also accept positional arrays. Require a JSON object
// without first collecting a Value, which would collapse duplicate fields.
struct Object<T>(T);
impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = Object<T>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }
        d.deserialize_map(ObjectVisitor(PhantomData))
    }
}

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/cards/{card_id}/comments", post(create))
        .route("/api/v1/comments/{comment_id}", patch(edit).delete(remove))
}

fn body<T>(value: Result<Json<Object<T>>, JsonRejection>) -> Result<T, WriteError> {
    match value {
        Ok(Json(Object(v))) => Ok(v),
        Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => Err(WriteError::TooLarge),
        Err(_) => Err(WriteError::InvalidField("body")),
    }
}

pub(super) fn idempotency_key(headers: &HeaderMap) -> Result<Option<String>, WriteError> {
    let mut keys = headers.get_all("idempotency-key").iter();
    let Some(header) = keys.next() else {
        return Ok(None);
    };
    let invalid = || WriteError::InvalidField("Idempotency-Key");
    if keys.next().is_some() {
        return Err(invalid());
    }
    let key = header.to_str().map_err(|_| invalid())?.trim();
    if key.is_empty() {
        return Ok(None);
    }
    if !(8..=128).contains(&key.len())
        || !key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(invalid());
    }
    Ok(Some(key.into()))
}

type Reply = Result<Response, WriteError>;

async fn submit(state: Arc<AppState>, principal: Principal, change: Change) -> Reply {
    let update = Update {
        actor: principal.actor(),
        scope: principal.board_filter().map(str::to_owned),
        change,
    };
    let status = if matches!(update.change, Change::Create { .. }) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let receipt = state.profile.writer().submit_comment(update).await?;
    Ok((status, Json(receipt.response)).into_response())
}

async fn create(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(card): Path<String>,
    headers: HeaderMap,
    input: Result<Json<Object<Create>>, JsonRejection>,
) -> Reply {
    submit(
        state,
        principal,
        Change::Create {
            card,
            data: body(input)?,
            key: idempotency_key(&headers)?,
        },
    )
    .await
}

async fn edit(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    input: Result<Json<Object<Edit>>, JsonRejection>,
) -> Reply {
    submit(
        state,
        principal,
        Change::Edit {
            id,
            data: body(input)?,
        },
    )
    .await
}

async fn remove(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
) -> Reply {
    submit(state, principal, Change::Delete { id }).await
}
