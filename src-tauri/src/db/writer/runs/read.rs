use super::*;
use crate::db::writer::MAX_SAFE_INT;

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Filters {
    status: Option<String>,
    kind: Option<String>,
    api_token_id: Option<String>,
    agent_session_id: Option<String>,
    client_run_id: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
    limit: Option<i64>,
    cursor: Option<String>,
}

impl Filters {
    async fn page(
        self,
        db: &mut SqliteConnection,
        board: &str,
        id: Option<&str>,
    ) -> Result<Vec<Value>, WriteError> {
        let limit = self.limit.unwrap_or(50);
        if !(1..=100).contains(&limit)
            || !matches!(self.status.as_deref(), None | Some("applied" | "reverted"))
            || !matches!(
                self.kind.as_deref(),
                None | Some("plan" | "batch" | "single" | "revert")
            )
            || [self.from, self.to]
                .into_iter()
                .flatten()
                .any(|at| !(0..=MAX_SAFE_INT).contains(&at))
            || self
                .client_run_id
                .as_ref()
                .is_some_and(|id| id.encode_utf16().count() > 64)
            || [&self.api_token_id, &self.agent_session_id, &self.cursor]
                .into_iter()
                .flatten()
                .any(|id| id.encode_utf16().count() > 128)
        {
            return Err(WriteError::InvalidField("query"));
        }
        let cursor = self.cursor.as_deref().filter(|id| !id.is_empty());
        let before = if let Some(key) = cursor {
            Some(
                sqlx::query_scalar::<_, i64>(
                    "SELECT createdAt FROM AgentRun WHERE boardId=? AND id=?",
                )
                .bind(board)
                .bind(key)
                .fetch_optional(&mut *db)
                .await?
                .ok_or(WriteError::RunNotFound)?,
            )
        } else {
            None
        };
        let rows = sqlx::query_scalar::<_, Json<Value>>(include_str!("page.sql"))
            .bind(board)
            .bind(id)
            .bind(self.status)
            .bind(self.kind)
            .bind(self.api_token_id)
            .bind(self.agent_session_id)
            .bind(self.client_run_id)
            .bind(self.from)
            .bind(self.to)
            .bind(before)
            .bind(cursor)
            .bind(limit)
            .fetch_all(db)
            .await?;
        Ok(rows
            .into_iter()
            .map(|Json(mut row)| {
                if row["commandSummary"]["actionTypes"]
                    .as_array()
                    .is_none_or(Vec::is_empty)
                {
                    row.as_object_mut().expect("run").remove("commandSummary");
                }
                row
            })
            .collect())
    }
}

pub(crate) async fn list(
    db: &mut SqliteConnection,
    board: &str,
    query: Filters,
) -> Result<Value, WriteError> {
    Ok(Value::Array(query.page(db, board, None).await?))
}

pub(super) async fn get(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
) -> Result<Value, WriteError> {
    Filters::default()
        .page(db, board, Some(id))
        .await?
        .pop()
        .ok_or(WriteError::RunNotFound)
}

// Delta streaming can request a resync for compact restore commands. History
// still needs the individual committed actions, with no private result fields.
pub(crate) async fn detail(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
    actor: &Actor,
) -> Result<Value, WriteError> {
    let run = get(db, board, id).await?;
    let commands = sqlx::query_scalar::<_,Json<Value>>(
        "SELECT json_patch(json_object('seq',c.seq,'commandId',c.id,'actorId',c.actorId,
            'actorType',c.actorType,'touches',json(c.touches),'action',json(c.payload),'runId',c.runId),
            json_object('apiTokenId',c.apiTokenId,'agentSessionId',c.agentSessionId,
                'agentName',c.agentName,'detail',d.data->>'detail',
                'issueKeys',c.result->'issueKeys','epicIssueNumbers',c.result->'epicIssueNumbers'))
         FROM Command c LEFT JOIN CommandDetail d ON d.commandId=c.id AND d.createdAt=c.createdAt
            AND d.boardId=c.boardId WHERE c.boardId=? AND c.runId=? ORDER BY c.seq"
    ).bind(board).bind(id).fetch_all(&mut *db).await?;
    let mut preimages = json!({});
    if actor.token_id.is_none() {
        for entry in saved(db, board, id).await? {
            if let Some(data) = entry.before {
                preimages[&entry.command_id] = data.public();
            }
        }
    }
    Ok(json!({"run":run,"commands":commands,"preimages":preimages}))
}

pub(super) struct Entry {
    pub command_id: String,
    pub kind: String,
    pub before: Option<Preimage>,
}

pub(super) async fn saved(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
) -> Result<Vec<Entry>, WriteError> {
    let rows = sqlx::query_as::<_, (String, String, Option<Json<Value>>)>(
        "SELECT c.id,c.type,p.data FROM Command c
         LEFT JOIN CommandPreimage p ON p.boardId=c.boardId AND p.runId=c.runId
             AND p.commandId=c.id AND p.createdAt=c.createdAt
         WHERE c.boardId=? AND c.runId=? ORDER BY c.seq",
    )
    .bind(board)
    .bind(id)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(command_id, kind, row)| Entry {
            command_id,
            kind,
            before: row
                .and_then(|Json(v)| serde_json::from_value::<Preimage>(v).ok())
                .filter(|data| data.schema_version == 1),
        })
        .collect())
}
