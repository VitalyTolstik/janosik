use super::{access::Principal, problem, AppState};
use crate::db::writer::{Command, WriteError};
use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{header::RETRY_AFTER, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

/// Only accept public CommandRequest fields. The principal and the board
/// always come from the authenticated request and the matched path.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Input {
    command_id: String,
    action: Value,
    if_match: Option<i64>,
    #[serde(default)]
    if_match_versions: BTreeMap<String, i64>,
    // Ignored for non-destructive commands, as in the shared contract.
    #[serde(rename = "clientRunId")]
    _client_run_id: Option<String>,
}

impl IntoResponse for WriteError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = match self {
            Self::Workflow(ref body) | Self::InvalidWorkflow(ref body) => (status,Json(body)).into_response(),
            Self::Wip(ref column, current) => {
                let mut body = json!({"conflict":"wip","code":"wip_limit","currentVersion":current});
                if !column.is_empty() { body["columnId"] = json!(column); }
                (status,Json(body)).into_response()
            },
            Self::InvalidLabel(index) => (
                status,
                Json(json!({"field":format!("action.labelIds[{index}]"),"code":"invalid_label"})),
            )
                .into_response(),
            Self::VersionConflict(current) => (
                status,
                Json(json!({"conflict":"version","code":"version_conflict","currentVersion":current})),
            )
                .into_response(),
            Self::IdConflict(current) => (
                status,
                Json(json!({"conflict":"id","code":"id_conflict","currentVersion":current})),
            )
                .into_response(),
            Self::RestoreTargetMissing => (
                status, Json(json!({"code":self.to_string(),"retryable":false})),
            ).into_response(),
            Self::CardKeysBackfilling => (
                status,
                Json(json!({"code":self.to_string(),"retryable":true})),
            )
                .into_response(),
            _ => problem(status, &self.to_string()),
        };
        if let Some(seconds) = self.retry_after_seconds() {
            response
                .headers_mut()
                .insert(RETRY_AFTER, HeaderValue::from(seconds));
        }
        response
    }
}

pub(super) async fn apply(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board_id): Path<String>,
    body: Result<Json<Input>, JsonRejection>,
) -> Response {
    if principal.board_filter().is_some_and(|b| b != board_id) {
        return WriteError::ScopeDenied.into_response();
    }
    let input = match body {
        Ok(Json(value)) => value,
        Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            return WriteError::TooLarge.into_response()
        }
        Err(_) => return WriteError::Invalid.into_response(),
    };
    let command = Command {
        actor: principal.actor(),
        board_id,
        command_id: input.command_id,
        action: input.action,
        if_match: input.if_match,
        if_match_versions: input.if_match_versions,
    };
    match state.profile.writer().submit(command).await {
        Ok(receipt) => Json(receipt.response).into_response(),
        Err(e) => e.into_response(),
    }
}
