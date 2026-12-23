use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Filters {
    #[serde(default = "approvals")]
    pub section: String,
    pub board_id: Option<String>,
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub kind: String,
    pub token_id: Option<String>,
    pub session_id: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub cursor: Option<String>,
    #[serde(default = "limit")]
    pub limit: usize,
}

fn approvals() -> String {
    "approvals".into()
}
fn limit() -> usize {
    50
}

fn filter_error(name: &str, values: &[&str]) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"code":"invalid_filter","filter":name,
        "message":format!("Unsupported {name} filter for this section"),"allowed":values,
        "retryable":false})),
    )
        .into_response()
}

impl Filters {
    pub fn validate(&mut self) -> Result<(), Response> {
        let invalid = || problem(StatusCode::BAD_REQUEST, "validation_failed");
        if !(1..=100).contains(&self.limit)
            || self.q.encode_utf16().count() > 200
            || self.q.contains('\0')
            || self.cursor.as_ref().is_some_and(|s| s.len() > 2048)
            || [&self.board_id, &self.token_id, &self.session_id]
                .into_iter()
                .flatten()
                .any(|id| !(1..=128).contains(&id.encode_utf16().count()))
            || [self.from, self.to]
                .into_iter()
                .flatten()
                .any(|at| !(0..=9_007_199_254_740_991).contains(&at))
        {
            return Err(invalid());
        }
        if matches!((self.from,self.to),(Some(a),Some(b)) if a>b) {
            return Err(problem(StatusCode::BAD_REQUEST, "invalid_range"));
        }
        self.q = self.q.trim().to_owned();
        self.status = self.status.trim().to_owned();
        if self.status.is_empty() {
            self.status = "all".into();
        }
        self.kind = self.kind.trim().to_owned();
        let (statuses, kinds): (&[&str], &[&str]) = match self.section.as_str() {
            "approvals" => (
                &[
                    "all",
                    "pending",
                    "decided",
                    "approved",
                    "rejected",
                    "expired",
                    "cancelled",
                    "consumed",
                ],
                &["destructive", "done", "custom"],
            ),
            "sessions" => (
                &[
                    "all",
                    "live",
                    "stale",
                    "paused",
                    "active",
                    "idle",
                    "waiting_approval",
                    "completed",
                    "failed",
                    "cancelled",
                ],
                &[],
            ),
            "runs" => (
                &["all", "applied", "reverted"],
                &["batch", "plan", "single", "revert"],
            ),
            _ => return Err(invalid()),
        };
        if !statuses.contains(&self.status.as_str()) {
            return Err(filter_error("status", statuses));
        }
        if !self.kind.is_empty() && !kinds.contains(&self.kind.as_str()) {
            return Err(filter_error("kind", kinds));
        }
        Ok(())
    }

    pub fn binding(&self, boards: &[SqlJson<Value>]) -> String {
        let mut scope: Vec<_> = boards
            .iter()
            .filter_map(|row| row.0["id"].as_str())
            .filter(|id| {
                self.board_id
                    .as_deref()
                    .is_none_or(|selected| selected == *id)
            })
            .map(|id| format!("{id}:ADMIN"))
            .collect();
        scope.sort_unstable();
        // Keep the property order used by overviewBinding in the HTTP server.
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Binding<'a> {
            v: u8,
            section: &'a str,
            board_id: Option<&'a str>,
            q: Option<&'a str>,
            status: &'a str,
            kind: Option<&'a str>,
            token_id: Option<&'a str>,
            session_id: Option<&'a str>,
            from: Option<i64>,
            to: Option<i64>,
            scope: Vec<String>,
        }
        let data = Binding {
            v: 1,
            section: &self.section,
            board_id: self.board_id.as_deref(),
            q: (!self.q.is_empty()).then_some(self.q.as_str()),
            status: &self.status,
            kind: (!self.kind.is_empty()).then_some(self.kind.as_str()),
            token_id: self.token_id.as_deref(),
            session_id: self.session_id.as_deref(),
            from: self.from,
            to: self.to,
            scope,
        };
        URL_SAFE_NO_PAD.encode(Sha256::digest(
            serde_json::to_vec(&data).expect("serializable filters"),
        ))
    }

    pub fn decode(&self, binding: &str) -> Result<Option<Position>, ()> {
        let Some(encoded) = self.cursor.as_deref().filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        let raw = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| ())?;
        let cursor: Cursor = serde_json::from_slice(&raw).map_err(|_| ())?;
        let group = match self.section.as_str() {
            "approvals"
                if cursor.g == "approval_pending"
                    && matches!(self.status.as_str(), "all" | "pending") =>
            {
                true
            }
            "approvals" if cursor.g == "approval_decided" && self.status != "pending" => false,
            "sessions" if cursor.g == "session" => false,
            "runs" if cursor.g == "run" => false,
            _ => return Err(()),
        };
        if cursor.v != 1
            || cursor.b != binding
            || cursor.i.as_deref() == Some("")
            || (cursor.g != "approval_decided" && (cursor.i.is_none() || cursor.t.is_none()))
            || (cursor.i.is_none() && cursor.t.is_some())
        {
            return Err(());
        }
        Ok(Some(Position {
            pending: group,
            at: cursor.t,
            id: cursor.i.unwrap_or_default(),
        }))
    }
}

#[derive(Deserialize)]
struct Cursor {
    v: u8,
    b: String,
    g: String,
    t: Option<i64>,
    i: Option<String>,
}

#[derive(Eq, PartialEq)]
pub(super) struct Position {
    pub pending: bool,
    pub at: Option<i64>,
    pub id: String,
}

impl Position {
    pub fn encode(&self, section: &str, binding: &str) -> String {
        let group = match section {
            "approvals" if self.pending => "approval_pending",
            "approvals" => "approval_decided",
            "sessions" => "session",
            _ => "run",
        };
        URL_SAFE_NO_PAD.encode(
            json!({"v":1,"b":binding,"g":group,"t":self.at,
            "i":(!self.id.is_empty()).then_some(self.id.as_str())})
            .to_string(),
        )
    }
}

// Pending first, by soonest expiry. Decided rows sort by latest decision
// (nulls last). Sessions and runs use the same descending order by start time.
impl Ord for Position {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .pending
            .cmp(&self.pending)
            .then_with(|| self.id.is_empty().cmp(&other.id.is_empty()).reverse())
            .then_with(|| {
                let order = (self.at, &self.id).cmp(&(other.at, &other.id));
                if self.pending {
                    order
                } else {
                    order.reverse()
                }
            })
    }
}
impl PartialOrd for Position {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
