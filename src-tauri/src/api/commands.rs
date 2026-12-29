use super::{access::Principal, problem, AppState};
use crate::db::writer::{
    approvals::Submission, batch::Batch, known_action, valid_client_run_id, Command, Receipt,
    WriteError, MAX_BATCH, MAX_VERSIONS,
};
use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{header::RETRY_AFTER, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::{
    de::{self, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

/// Size of the entire HTTP envelope, including whitespace. The writer also
/// measures every action after binding the board selected by the route.
pub(super) const BODY_LIMIT: usize = 10 * 1024 * 1024;

/// Only accept public CommandRequest fields. The principal and the board
/// always come from the authenticated request and the matched path.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Input {
    pub(super) command_id: String,
    pub(super) action: Value,
    if_match: Option<i64>,
    #[serde(default)]
    if_match_versions: BTreeMap<String, i64>,
    client_run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct BatchInput {
    #[serde(deserialize_with = "read_commands")]
    commands: Vec<Input>,
    client_run_id: Option<String>,
}

// Stop as soon as the batch is full. A 10 MiB JSON array of miniature
// objects must not become an unbounded Vec of decoded commands.
pub(super) fn read_commands<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<Input>, D::Error> {
    struct Commands;
    impl<'de> Visitor<'de> for Commands {
        type Value = Vec<Input>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "between one and {MAX_BATCH} commands")
        }
        fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> Result<Self::Value, S::Error> {
            let mut rows = Vec::new();
            while let Some(row) = seq.next_element()? {
                if rows.len() == MAX_BATCH {
                    return Err(de::Error::invalid_length(rows.len() + 1, &self));
                }
                rows.push(row);
            }
            if rows.is_empty() {
                return Err(de::Error::invalid_length(0, &self));
            }
            Ok(rows)
        }
    }
    deserializer.deserialize_seq(Commands)
}

impl Input {
    pub(super) fn bind(self, principal: &Principal, board_id: &str) -> Result<Command, WriteError> {
        if self
            .client_run_id
            .as_deref()
            .is_some_and(|id| !valid_client_run_id(id))
            || self.if_match_versions.len() > MAX_VERSIONS
        {
            return Err(WriteError::Invalid);
        }
        Ok(Command {
            actor: principal.actor(),
            board_id: board_id.to_owned(),
            command_id: self.command_id,
            action: self.action,
            if_match: self.if_match,
            if_match_versions: self.if_match_versions,
        })
    }
}

impl IntoResponse for WriteError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = match self {
            Self::AttachmentLimit => (
                status, Json(json!({"code":"attachment_limit","field":"file","limit":crate::db::writer::attachments::LIMIT})),
            ).into_response(),
            Self::InvalidField(field) => (
                status, Json(json!({"code":"validation_failed","field":field})),
            ).into_response(),
            Self::UnknownMention(ref ids) => (
                status, Json(json!({"code":"mention_not_member","field":"text","userIds":ids})),
            ).into_response(),
            Self::DuplicateCommand => (
                status,
                Json(json!({
                    "code":"idempotency_conflict",
                    "field":"commandIds",
                    "message":"duplicate commandId in one batch"
                })),
            ).into_response(),
            Self::RunLimit(limit, current) => (
                status,
                Json(json!({
                    "code":"limit_exceeded","limit":limit,"current":current,"retryable":false
                })),
            ).into_response(),
            Self::StaleEntities(current, ref versions) => (
                status,
                Json(json!({
                    "conflict":"version","code":"version_conflict",
                    "currentVersion":current,"versions":versions
                })),
            ).into_response(),
            Self::DescriptionConflict(ref body)
            | Self::CommentEditConflict(ref body)
            | Self::PendingApproval(ref body)
            | Self::RevertConflict(ref body)
            | Self::Workflow(ref body)
            | Self::InvalidWorkflow(ref body) => (status,Json(body)).into_response(),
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
            Self::LinkCycle => (
                status,
                Json(json!({"code":"link_cycle","field":"action.targetCardId"})),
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

pub(super) fn read<T>(
    principal: &Principal,
    board: &str,
    body: Result<Json<T>, JsonRejection>,
) -> Result<T, WriteError> {
    if principal.board_filter().is_some_and(|id| id != board) {
        return Err(WriteError::ScopeDenied);
    }
    match body {
        Ok(Json(value)) => Ok(value),
        Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => Err(WriteError::TooLarge),
        Err(_) => Err(WriteError::Invalid),
    }
}

pub(super) fn response(receipt: Receipt) -> Response {
    let run = receipt.response["runId"]
        .as_str()
        .and_then(|id| HeaderValue::from_str(id).ok());
    let mut res = Json(receipt.response).into_response();
    if let Some(id) = run {
        res.headers_mut().insert("x-run-id", id);
    }
    res
}

pub(super) async fn apply(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    headers: HeaderMap,
    body: Result<Json<Input>, JsonRejection>,
) -> Result<Response, WriteError> {
    let input = read(&principal, &board, body)?;
    let run = input.client_run_id.clone();
    let command = input.bind(&principal, &board)?;
    state
        .profile
        .writer()
        .submit_authorized(Submission {
            batch: Batch {
                commands: vec![command],
                client_run_id: run,
            },
            single: true,
            approval_id: super::approvals::header(&headers)?,
            plan_hash: None,
        })
        .await
        .map(response)
}

pub(super) async fn batch(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    headers: HeaderMap,
    body: Result<Json<BatchInput>, JsonRejection>,
) -> Result<Response, WriteError> {
    let input = read(&principal, &board, body)?;
    // Authentication already charged one unit. Match the server's cost for
    // recognized batches before binding individual fields or queueing writes.
    if input.commands.len() > 1
        && input
            .commands
            .iter()
            .all(|row| !row.command_id.is_empty() && known_action(&row.action))
    {
        if let Some(rejection) = principal.charge_batch(input.commands.len()) {
            return Ok(rejection);
        }
    }
    let commands = input
        .commands
        .into_iter()
        .map(|row| row.bind(&principal, &board))
        .collect::<Result<Vec<_>, _>>()?;
    state
        .profile
        .writer()
        .submit_authorized(Submission {
            batch: Batch {
                commands,
                client_run_id: input.client_run_id,
            },
            single: false,
            approval_id: super::approvals::header(&headers)?,
            plan_hash: None,
        })
        .await
        .map(response)
}
