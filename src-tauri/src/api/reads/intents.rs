//! Card-targeted reads and writes for clients that do not load a board aggregate.
#[cfg(test)]
mod tests;

use super::*;
use crate::api::commands;
use crate::db::writer::{
    intents::{Intent, Kind},
    workflow::normalize_board,
};
use axum::extract::{rejection::JsonRejection, Path};

const CAPABILITY: &str = "x-janosik-intent-api";
type Payload = Result<Json<Value>, JsonRejection>;

pub(super) async fn context(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((board_id, card_id)): Path<(String, String)>,
) -> Read {
    let mut snap = snapshot(&state, &principal, &board_id).await?;
    let db = &mut *snap.tx;
    let done = done_columns(db, &board_id, false).await?;
    let mut detail = match detail::load_with_done(db, &board_id, &[&card_id], &done).await {
        Ok(mut rows) => rows.pop().ok_or(WriteError::Corrupt)?,
        // A genuine card miss must be distinguishable from a server without
        // this endpoint. Board access was checked before the capability probe.
        Err(WriteError::NotFound) => {
            return Ok((
                [(CAPABILITY, "1")],
                problem(StatusCode::NOT_FOUND, "not_found"),
            )
                .into_response())
        }
        Err(error) => return Err(error),
    };
    let (version, workflow): (i64, Option<SqlJson<Value>>) =
        sqlx::query_as("SELECT version, workflow FROM Board WHERE id=?")
            .bind(&board_id)
            .fetch_one(&mut *db)
            .await?;
    let mut versions = json!({
        (format!("board:{board_id}")): version,
        (format!("card:{card_id}")): detail["version"],
    });
    let mut columns = Vec::new();
    for (id, title, version) in sqlx::query_as::<_, (String, String, i64)>(
        "SELECT id,title,version FROM [Column] WHERE boardId=? AND deletedAt IS NULL ORDER BY position,id"
    ).bind(&board_id).fetch_all(&mut *db).await? {
        versions[format!("column:{id}")] = json!(version);
        columns.push(json!({"id":id,"title":title}));
    }

    // The stored position is a sort key, not an array index. Match the live
    // summary order without reading any neighbouring card bodies.
    let mut data = json!({
        "boardId":board_id, "seq":snap.seq, "versions":versions, "columns":columns,
        "doneColumnIds":done, "columnId":null, "cardIndex":null,
    });
    if detail["card"]["archivedAt"].is_null() {
        let column = detail["columnId"].as_str().ok_or(WriteError::Corrupt)?;
        let index: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM Card
             WHERE columnId=?1 AND deletedAt IS NULL AND archivedAt IS NULL
               AND (position,id)<(SELECT position,id FROM Card WHERE columnId=?1 AND id=?2)",
        )
        .bind(column)
        .bind(&card_id)
        .fetch_one(&mut *db)
        .await?;
        data["columnId"] = json!(column);
        data["cardIndex"] = json!(index);
    }
    if let Some(SqlJson(graph)) = workflow.filter(|v| !v.0.is_null()) {
        let mut board = json!({"workflow":graph});
        normalize_board(&mut board);
        data["workflow"] = board["workflow"].take();
    }
    data["card"] = detail["card"].take();
    snap.tx.commit().await?;
    let mut response = (
        [(CAPABILITY, "1"), ("cache-control", "no-store")],
        Json(data),
    )
        .into_response();
    response
        .headers_mut()
        .insert("x-board-seq", HeaderValue::from(snap.seq));
    Ok(response)
}

pub(super) async fn patch(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
    body: Payload,
) -> Response {
    submit(state, principal, ids, Kind::Patch, headers, body)
        .await
        .unwrap_or_else(rejected)
}

pub(super) async fn move_card(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
    body: Payload,
) -> Response {
    submit(state, principal, ids, Kind::Move, headers, body)
        .await
        .unwrap_or_else(rejected)
}

pub(super) async fn claim(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
    body: Payload,
) -> Response {
    submit(state, principal, ids, Kind::Claim, headers, body)
        .await
        .unwrap_or_else(rejected)
}

fn rejected(error: WriteError) -> Response {
    match error {
        WriteError::Invalid => problem(StatusCode::BAD_REQUEST, "validation_failed"),
        WriteError::NotFound => problem(StatusCode::NOT_FOUND, "not_found"),
        error => error.into_response(),
    }
}

async fn submit(
    state: Arc<AppState>,
    principal: Principal,
    (board_id, card_id): (String, String),
    operation: Kind,
    headers: HeaderMap,
    body: Payload,
) -> Read {
    let body = commands::read(&principal, &board_id, body)?;
    let mut intent = Intent {
        actor: principal.actor(),
        board_id,
        card_id,
        operation,
        approval_id: crate::api::approvals::header(&headers)?,
        body,
    };
    // Read the pin before queuing. The writer validates the DTO and repeats
    // access and version checks inside the transaction that mutates the card.
    intent.pin(&state.profile.pool).await?;
    state
        .profile
        .writer()
        .submit_intent(intent)
        .await
        .map(commands::response)
}
