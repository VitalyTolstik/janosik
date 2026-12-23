use super::{Actor, Command, Stored, WriteError, MAX_BATCH};
use crate::policy::{Operation, PolicyGate};
use serde_json::Value;
use sqlx::{types::Json, SqliteConnection};

const MAX_CARDS: usize = 50;

pub(super) struct Run {
    pub(super) actor: Actor,
    pub(super) board: String,
    pub(super) client_run_id: Option<String>,
    pub(super) kind: &'static str,
}

pub(super) async fn limits(
    db: &mut SqliteConnection,
    board: &str,
    commands: usize,
    cards: usize,
) -> Result<(), WriteError> {
    let (command_limit, card_limit) = read_limits(db, board).await?;
    for (limit, current) in [(command_limit, commands), (card_limit, cards)] {
        if current > limit {
            return Err(WriteError::RunLimit(limit, current));
        }
    }
    Ok(())
}

pub(super) async fn read_limits(
    db: &mut SqliteConnection,
    board: &str,
) -> Result<(usize, usize), WriteError> {
    let Json(policy): Json<Value> = sqlx::query_scalar(
        "SELECT coalesce(agentPolicy,'{}') FROM Board WHERE id=? AND deletedAt IS NULL",
    )
    .bind(board)
    .fetch_optional(db)
    .await?
    .ok_or(WriteError::NotFound)?;
    let read = |field: &str, maximum: usize| -> Result<usize, WriteError> {
        Ok(match policy.get(field) {
            None => maximum,
            Some(value) => value
                .as_u64()
                .filter(|n| (1..=maximum as u64).contains(n))
                .ok_or(WriteError::Forbidden)? as usize,
        })
    };
    Ok((
        read("maxCommandsPerRun", MAX_BATCH)?,
        read("maxCardsPerRun", MAX_CARDS)?,
    ))
}

impl Run {
    pub(super) async fn preflight(
        &self,
        db: &mut SqliteConnection,
        fresh: &[(usize, Command)],
        now: i64,
    ) -> Result<(), WriteError> {
        // Check the grant before revealing whether a key is in use. Each
        // command still enforces its own operation against the running board.
        let op = match fresh[0].1.action["type"].as_str() {
            Some("UNARCHIVE_BOARD") => Operation::UnarchiveBoard,
            Some("ARCHIVE_BOARD") => Operation::ArchiveBoard,
            _ => Operation::Edit,
        };
        PolicyGate::check(db, &self.actor, Some(&self.board), op, now).await?;
        if let Some(key) = &self.client_run_id {
            let taken: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM AgentRun WHERE boardId=? AND clientRunId=?)",
            )
            .bind(&self.board)
            .bind(key)
            .fetch_one(&mut *db)
            .await?;
            if taken {
                return Err(WriteError::RunConflict);
            }
        }
        // These writers either create exactly the requested cards or fail.
        // DUPLICATE_COLUMN validates the number against the live source at
        // its position in the batch, including any earlier creates or moves.
        let cards = fresh
            .iter()
            .map(|(_, cmd)| match cmd.action["type"].as_str() {
                Some("ADD_CARD" | "DUPLICATE_CARD") => 1,
                Some("DUPLICATE_COLUMN") => cmd.action["newCardIds"].as_array().map_or(0, Vec::len),
                _ => 0,
            })
            .sum();
        limits(db, &self.board, fresh.len(), cards).await
    }

    pub(super) async fn replay(
        &self,
        db: &mut SqliteConnection,
        stored: &Stored,
    ) -> Result<Option<String>, WriteError> {
        let mut ids = stored.values().flatten();
        if let Some(id) = ids.next() {
            if ids.any(|other| other != id) {
                return Err(WriteError::RunConflict);
            }
            // Every requested key is distinct and has already passed the
            // single-command replay checks. Matching counts therefore prove
            // set equality, even if the request changed order.
            if stored.values().all(Option::is_some) {
                let complete: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM AgentRun
                     WHERE id=?1 AND boardId=?2 AND actorId=?3 AND apiTokenId=?4
                     AND agentSessionId IS ?5 AND (?6 IS NULL OR clientRunId=?6)
                     AND commandCount=?7 AND (SELECT count(*) FROM Command WHERE runId=?1)=?7)",
                )
                .bind(id)
                .bind(&self.board)
                .bind(&self.actor.user_id)
                .bind(&self.actor.token_id)
                .bind(&self.actor.session_id)
                .bind(&self.client_run_id)
                .bind(stored.len() as i64)
                .fetch_one(db)
                .await?;
                if complete {
                    return Ok(Some(id.clone()));
                }
            }
        }
        if self.client_run_id.is_some() {
            return Err(WriteError::RunConflict);
        }
        // A subset retains per-command attribution but cannot claim the run.
        Ok(None)
    }

    pub(super) async fn finish(
        &self,
        db: &mut SqliteConnection,
        results: &mut [Value],
        now: i64,
    ) -> Result<String, WriteError> {
        let id = cuid2::create_id();
        let seqs = results
            .iter()
            .map(|v| v["seq"].as_i64().ok_or(WriteError::Corrupt))
            .collect::<Result<Vec<_>, _>>()?;
        sqlx::query(
            "INSERT INTO AgentRun(id,boardId,actorId,apiTokenId,agentSessionId,kind,clientRunId,
                                  commandCount,firstSeq,lastSeq,createdAt,appliedAt)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&id)
        .bind(&self.board)
        .bind(&self.actor.user_id)
        .bind(&self.actor.token_id)
        .bind(&self.actor.session_id)
        .bind(self.kind)
        .bind(&self.client_run_id)
        .bind(seqs.len() as i64)
        .bind(seqs.first().copied())
        .bind(seqs.last().copied())
        .bind(now)
        .bind(now)
        .execute(&mut *db)
        .await?;

        // Persist the same run in the indexed attribution and the receipt.
        // The ordinary single-command replay path can then return it verbatim.
        let stamped = sqlx::query(
            "UPDATE Command SET runId=?1,result=json_set(result,'$.runId',?1)
             WHERE seq IN (SELECT value FROM json_each(?2)) AND runId IS NULL
             AND boardId=?3 AND actorId=?4 AND actorType='agent' AND apiTokenId=?5
             AND agentSessionId IS ?6 AND createdAt=?7",
        )
        .bind(&id)
        .bind(Json(&seqs))
        .bind(&self.board)
        .bind(&self.actor.user_id)
        .bind(&self.actor.token_id)
        .bind(&self.actor.session_id)
        .bind(now)
        .execute(&mut *db)
        .await?;
        if stamped.rows_affected() != results.len() as u64 {
            return Err(WriteError::Corrupt);
        }
        sqlx::query(
            "UPDATE CommandPreimage SET runId=?1 WHERE boardId=?2 AND createdAt=?3
             AND commandId IN (SELECT id FROM Command WHERE runId=?1)",
        )
        .bind(&id)
        .bind(&self.board)
        .bind(now)
        .execute(&mut *db)
        .await?;
        if let Some(session) = &self.actor.session_id {
            let updated = sqlx::query(
                "UPDATE AgentSession SET currentRunId=?
                 WHERE id=? AND boardId=? AND userId=? AND apiTokenId=?",
            )
            .bind(&id)
            .bind(session)
            .bind(&self.board)
            .bind(&self.actor.user_id)
            .bind(&self.actor.token_id)
            .execute(db)
            .await?;
            if updated.rows_affected() != 1 {
                return Err(WriteError::InvalidSession);
            }
        }
        for result in results {
            result["runId"] = Value::String(id.clone());
        }
        Ok(id)
    }
}
