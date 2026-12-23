use super::*;

// Each list or detail is a single snapshot, including the pause overlay
// and the card preview. A stale card pointer cannot disclose another board.
macro_rules! select_sessions {
    ($tail:literal) => {
        concat!(
            "SELECT s.id,s.userId,s.apiTokenId,t.name AS tokenName,s.boardId,s.name,s.clientName,s.model,
            s.status,CASE WHEN c.boardId=s.boardId THEN s.currentCardId END AS currentCardId,
            s.currentRunId,s.startedAt,s.lastHeartbeatAt,s.endedAt,s.endReason,
            s.summary,s.pausedAt,s.pausedBy,s.pausedReason,
            t.individualPausedAt IS NOT NULL OR t.stopAllPausedAt IS NOT NULL AS tokenPaused,
            b.agentsPausedAt IS NOT NULL AS boardPaused,
            CASE WHEN c.boardId=s.boardId AND k.deletedAt IS NULL THEN k.issueKey END AS cardIssueKey,
            CASE WHEN c.boardId=s.boardId AND k.deletedAt IS NULL THEN k.title END AS cardTitle
     FROM AgentSession s JOIN Board b ON b.id=s.boardId AND b.deletedAt IS NULL
     LEFT JOIN ApiToken t ON t.id=s.apiTokenId AND t.userId=s.userId
     LEFT JOIN Card k ON k.id=s.currentCardId
     LEFT JOIN [Column] c ON c.id=k.columnId ",
            $tail
        )
    };
}

#[derive(sqlx::FromRow, Serialize)]
#[sqlx(rename_all = "camelCase")]
#[serde(rename_all = "camelCase")]
pub(super) struct Session {
    id: String,
    user_id: String,
    api_token_id: String,
    token_name: Option<String>,
    board_id: String,
    name: Option<String>,
    client_name: Option<String>,
    model: Option<String>,
    status: String,
    current_card_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    card_issue_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    card_title: Option<String>,
    current_run_id: Option<String>,
    started_at: i64,
    last_heartbeat_at: i64,
    pub(super) paused_at: Option<i64>,
    paused_by: Option<String>,
    paused_reason: Option<String>,
    ended_at: Option<i64>,
    end_reason: Option<String>,
    summary: Option<String>,
    #[serde(skip)]
    token_paused: bool,
    #[serde(skip)]
    board_paused: bool,
}

impl Session {
    pub(super) async fn load(
        db: &mut SqliteConnection,
        board: &str,
        id: &str,
    ) -> Result<Self, WriteError> {
        let row: Self = sqlx::query_as(select_sessions!("WHERE s.id=?"))
            .bind(id)
            .fetch_optional(db)
            .await?
            .ok_or(WriteError::NotFound)?;
        if row.board_id != board {
            return Err(WriteError::InvalidSession);
        }
        Ok(row)
    }

    pub(super) fn check_owner(&self, actor: &Actor) -> Result<(), WriteError> {
        if self.user_id != actor.user_id || actor.token_id.as_ref() != Some(&self.api_token_id) {
            return Err(WriteError::InvalidSession);
        }
        Ok(())
    }

    pub(super) fn closed(&self) -> bool {
        self.ended_at.is_some()
            || !matches!(self.status.as_str(), "active" | "idle" | "waiting_approval")
    }

    pub(super) fn dto(mut self, now: i64) -> Value {
        let closed = self.closed();
        let pause = if closed {
            self.paused_at = None;
            self.paused_by = None;
            self.paused_reason = None;
            None
        } else if self.token_paused {
            Some("token")
        } else if self.board_paused {
            Some("board")
        } else {
            self.paused_at.map(|_| "session")
        };
        let mut dto = json!(self);
        dto["paused"] = json!(pause.is_some());
        dto["pauseScope"] = json!(pause);
        dto["stale"] = json!(!closed && self.last_heartbeat_at <= now - STALE);
        dto
    }
}

pub(crate) async fn read(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    id: Option<&str>,
    active: bool,
    limit: Option<i64>,
) -> Result<Value, WriteError> {
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    PolicyGate::check(db, actor, Some(board), Operation::ReadBoard, now).await?;
    if let Some(id) = id {
        return Ok(Session::load(db, board, id).await?.dto(now));
    }
    let rows = sqlx::query_as::<_, Session>(select_sessions!(
        "WHERE s.boardId=? AND (?=0 OR
            (s.endedAt IS NULL AND s.status IN ('active','idle','waiting_approval')))
         ORDER BY s.startedAt DESC, s.id DESC LIMIT ?"
    ))
    .bind(board)
    .bind(active)
    .bind(limit.unwrap_or(-1))
    .fetch_all(db)
    .await?;
    Ok(Value::Array(
        rows.into_iter().map(|row| row.dto(now)).collect(),
    ))
}
