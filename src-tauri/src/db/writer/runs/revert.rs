use super::*;

impl Revert {
    fn conflict(&self, conflicts: &[Value], version: i64) -> WriteError {
        WriteError::RevertConflict(json!({
            "code":"run_conflict", "statusCode":409, "retryable":false,
            "runId":self.run_id, "currentVersion":version,
            "conflicts":conflicts, "details":{"conflicts":conflicts}
        }))
    }

    async fn result(&self, db: &mut SqliteConnection, id: &str, replayed: bool) -> Reply {
        let response = detail(db, &self.board_id, id, &self.actor).await?;
        Ok(Receipt { response, replayed })
    }

    async fn finish(&self, db: &mut SqliteConnection, seqs: &[i64], now: i64) -> Reply {
        let id = cuid2::create_id();
        sqlx::query(
            "INSERT INTO AgentRun(id,boardId,actorId,kind,clientRunId,revertsRunId,
                 commandCount,firstSeq,lastSeq,createdAt,appliedAt)
             VALUES(?,?,?,'revert',?,?,?,?,?,?,?)",
        )
        .bind(&id)
        .bind(&self.board_id)
        .bind(&self.actor.user_id)
        .bind(&self.command_id)
        .bind(&self.run_id)
        .bind(seqs.len() as i64)
        .bind(seqs.first().copied())
        .bind(seqs.last().copied())
        .bind(now)
        .bind(now)
        .execute(&mut *db)
        .await?;

        let stamped = sqlx::query(
            "UPDATE Command SET runId=?1,result=json_set(result,'$.runId',?1)
             WHERE seq IN (SELECT value FROM json_each(?2)) AND runId IS NULL
             AND boardId=?3 AND actorId=?4 AND actorType='human' AND apiTokenId IS NULL
             AND agentSessionId IS NULL AND createdAt=?5",
        )
        .bind(&id)
        .bind(Json(seqs))
        .bind(&self.board_id)
        .bind(&self.actor.user_id)
        .bind(now)
        .execute(&mut *db)
        .await?;
        let images = sqlx::query(
            "UPDATE CommandPreimage SET runId=?1 WHERE boardId=?2 AND createdAt=?3
             AND commandId IN (SELECT id FROM Command WHERE runId=?1)",
        )
        .bind(&id)
        .bind(&self.board_id)
        .bind(now)
        .execute(&mut *db)
        .await?;
        let changed = sqlx::query(
            "UPDATE AgentRun SET status='reverted',revertedAt=?
             WHERE id=? AND boardId=? AND status='applied' AND kind<>'revert'",
        )
        .bind(now)
        .bind(&self.run_id)
        .bind(&self.board_id)
        .execute(&mut *db)
        .await?;
        if stamped.rows_affected() != seqs.len() as u64
            || images.rows_affected() != seqs.len() as u64
            || changed.rows_affected() != 1
        {
            return Err(WriteError::Corrupt);
        }
        let info = json!({"originalRunId":self.run_id,"revertRunId":id,"commandCount":seqs.len()});
        sqlx::query(
            "INSERT INTO Activity(id,boardId,type,actorId,runId,details,createdAt)
             VALUES(?,?,'run_reverted',?,?,?,?)",
        )
        .bind(cuid2::create_id())
        .bind(&self.board_id)
        .bind(&self.actor.user_id)
        .bind(&id)
        .bind(Json(info))
        .bind(now)
        .execute(&mut *db)
        .await?;
        self.result(db, &id, false).await
    }
}

pub(in crate::db::writer) async fn apply(
    db: &mut SqliteConnection,
    request: Revert,
    now: i64,
) -> Reply {
    let board = &request.board_id;
    PolicyGate::check(db, &request.actor, Some(board), Operation::ApplyRevert, now).await?;
    if request.command_id.trim().is_empty() || request.command_id.encode_utf16().count() > 64 {
        return Err(WriteError::InvalidField("commandId"));
    }
    let previous = sqlx::query_as::<_, (String, bool)>(
        "SELECT id,kind='revert' AND revertsRunId IS ? AND actorId=? AND apiTokenId IS NULL
         FROM AgentRun WHERE boardId=? AND clientRunId=?",
    )
    .bind(&request.run_id)
    .bind(&request.actor.user_id)
    .bind(board)
    .bind(&request.command_id)
    .fetch_optional(&mut *db)
    .await?;
    let version = command::current_version(db, board).await?;
    if let Some((id, same)) = previous {
        if same {
            return request.result(db, &id, true).await;
        }
        return Err(request.conflict(&[], version));
    }
    let run = read::get(db, board, &request.run_id).await?;
    if run["status"] != "applied" || run["kind"] == "revert" {
        return Err(request.conflict(&[], version));
    }
    let plan = analyze::inspect(db, board, &request.run_id, &run, false).await?;
    if !plan.can_revert(&run) {
        return Err(request.conflict(&plan.conflicts, version));
    }
    let mut seqs = Vec::with_capacity(plan.inverses.len());
    for mut action in plan.inverses {
        action["at"] = json!(now);
        let cmd = Command {
            actor: request.actor.clone(),
            board_id: board.clone(),
            command_id: cuid2::create_id(),
            action,
            if_match: None,
            if_match_versions: BTreeMap::new(),
        };
        // Human commands do not normally create run preimages. A revert
        // retains its own audit trail even though it cannot itself be reverted.
        let seed = capture::seed(db, &cmd).await?;
        let receipt = match command::apply_at(db, cmd, now, None).await {
            Err(e) if matches!(e.status(), 400 | 404 | 409) => {
                return Err(request.conflict(&[], version))
            }
            result => result?,
        };
        if receipt.replayed
            || receipt.response["versions"]
                .as_object()
                .is_none_or(|v| v.is_empty())
        {
            return Err(request.conflict(&[], version));
        }
        seqs.push(
            receipt.response["seq"]
                .as_i64()
                .ok_or(WriteError::Corrupt)?,
        );
        finalize(db, Some(seed), &receipt, now).await?;
    }
    request.finish(db, &seqs, now).await
}
