use super::*;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn new_key() -> String {
    format!("mcp-{}", cuid2::create_id())
}

// Keep the same derivation as mcp/src/ids.ts, including the direct use of
// short creation ids and the operation-specific keys for batch children.
pub(super) fn stable_key(seed: &str, operation: &str) -> String {
    if operation == "create" && seed.encode_utf16().count() <= 64 {
        return seed.to_owned();
    }
    let digest = hex::encode(Sha256::digest(format!("{operation}:{seed}")));
    format!("mcp-{}", &digest[..60])
}

pub(super) fn entity_id(provided: Option<&str>, seed: Option<&str>, operation: &str) -> String {
    if let Some(id) = provided {
        return id.to_owned();
    }
    match seed {
        Some(key) => {
            let digest = hex::encode(Sha256::digest(format!("{operation}:{key}")));
            format!("mcp-{}", &digest[..32])
        }
        None => cuid2::create_id(),
    }
}

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(in crate::api::mcp) fn fields(response: &Value, operation: &str) -> Reply {
    let rows = response["results"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(response));
    let seq = rows
        .iter()
        .filter_map(|row| row["seq"].as_i64())
        .max()
        .ok_or_else(|| error("invalid_response", "Missing command receipt."))?;
    if rows.iter().all(|row| {
        row["versions"]
            .as_object()
            .is_some_and(|versions| versions.is_empty())
    }) {
        let mut result = error(
            "no_change",
            format!(
                "Error: nothing changed ({operation}). The card id may not \
                exist on this board, or the value/position was already set. Re-read \
                only the card with janosik_get_card and check the id; a targeted \
                claim/move/update does not need a full board read."
            ),
        );
        result["structuredContent"]["message"] = json!(format!("{operation} changed nothing"));
        return Err(result);
    }
    Ok(json!({"seq":seq,"runId":response["runId"]}))
}

impl Board<'_> {
    pub(super) fn row(&self, mut action: Value, key: Option<&str>) -> Value {
        action["boardId"] = json!(self.board);
        action["at"] = json!(now());
        json!({"commandId":key.map(str::to_owned).unwrap_or_else(new_key),"action":action})
    }

    pub(super) fn pin(&self, body: &mut Value, snapshot: Option<i64>) {
        if let Some(expected) = self.args["expectedVersion"].as_i64().or(snapshot) {
            body["ifMatch"] = json!(expected);
        }
    }

    pub(super) async fn command(
        &self,
        action: Value,
        key: Option<&str>,
        snapshot: Option<i64>,
    ) -> Reply {
        let command = self.args["commandId"]
            .as_str()
            .or(key)
            .or_else(|| self.approved_rows[0]["commandId"].as_str());
        let mut body = self.row(action, command);
        self.pin(&mut body, snapshot);
        self.ctx
            .send(
                Method::POST,
                &format!("/boards/{}/commands", self.board),
                body,
                self.args["idempotencyKey"].as_str(),
            )
            .await
    }

    pub(super) async fn batch(&self, mut rows: Vec<Value>, snapshot: Option<i64>) -> Reply {
        let first = rows
            .first_mut()
            .ok_or_else(|| invalid("Supply at least one field to update."))?;
        self.pin(first, snapshot);
        self.ctx
            .send(
                Method::POST,
                &format!("/boards/{}/commands/batch", self.board),
                json!({"commands":rows}),
                None,
            )
            .await
    }

    pub(super) async fn summary(&self) -> Reply {
        self.ctx
            .get(&format!("/boards/{}/summary?limit=1", self.board))
            .await
    }

    pub(super) async fn context(&self, card: &str) -> Reply {
        self.ctx
            .get(&format!(
                "/boards/{}/cards/{}/context",
                self.board,
                id(card)?
            ))
            .await
    }
}
