use super::*;

impl Update {
    pub(super) async fn heartbeat(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        now: i64,
    ) -> Result<Value, WriteError> {
        let current = Session::load(db, &self.board, id).await?;
        current.check_owner(&self.actor)?;
        if current.closed() {
            return Err(WriteError::SessionClosed);
        }
        let card = self.data["currentCardId"].as_str();
        if let Some(card) = card {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM Card k JOIN [Column] c ON c.id=k.columnId
                 WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL
                   AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL))",
            )
            .bind(card)
            .bind(&self.board)
            .fetch_one(&mut *db)
            .await?;
            if !exists {
                return Err(WriteError::NotFound);
            }
        }
        // Unlike a write heartbeat, an explicit heartbeat can reattach a
        // stale session. It never removes a pause or revives a closed row.
        sqlx::query(
            "UPDATE AgentSession SET lastHeartbeatAt=?1, status=coalesce(?2,status),
                currentCardId=iif(?3,?4,currentCardId), summary=iif(?5,?6,summary),
                lastHeartbeatPublishedAt=iif(lastHeartbeatPublishedAt IS NULL OR lastHeartbeatPublishedAt<=?7,
                                              ?1,lastHeartbeatPublishedAt)
             WHERE id=?8",
        )
        .bind(now).bind(self.data["status"].as_str())
        .bind(self.data.get("currentCardId").is_some()).bind(card)
        .bind(self.data.get("summary").is_some()).bind(self.data["summary"].as_str())
        .bind(now - MINUTE).bind(id).execute(&mut *db).await?;
        Ok(Session::load(db, &self.board, id).await?.dto(now))
    }

    pub(super) async fn end(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        now: i64,
    ) -> Result<Value, WriteError> {
        let current = Session::load(db, &self.board, id).await?;
        if self.actor.token_id.is_some() {
            current.check_owner(&self.actor)?;
        }
        if current.closed() {
            return Ok(current.dto(now));
        }
        let status = self.data["status"].as_str().unwrap_or("completed");
        sqlx::query(
            "UPDATE AgentSession SET status=?1,endReason=?1,endedAt=?2,summary=iif(?3,?4,summary)
             WHERE id=?5",
        )
        .bind(status)
        .bind(now)
        .bind(self.data.get("summary").is_some())
        .bind(self.data["summary"].as_str())
        .bind(id)
        .execute(&mut *db)
        .await?;
        events::releasing_session_claims(db, id).await?;
        let released = sqlx::query(
            "UPDATE Card SET claimedBy=NULL,claimedByTokenId=NULL,claimedBySessionId=NULL,
                leaseUntil=NULL,
                version=CASE WHEN deletedAt IS NULL THEN min(version+1,2147483647) ELSE version END,
                updatedAt=CASE WHEN deletedAt IS NULL THEN ? ELSE updatedAt END
             WHERE claimedBySessionId=? AND columnId IN (SELECT id FROM [Column] WHERE boardId=?)",
        )
        .bind(now)
        .bind(id)
        .bind(&self.board)
        .execute(&mut *db)
        .await?
        .rows_affected();
        if released > 0 {
            sqlx::query("UPDATE Board SET aggregateRevision=aggregateRevision+1 WHERE id=? AND aggregateRevision<?")
                .bind(&self.board).bind(MAX_SAFE_INT).execute(&mut *db).await?;
        }
        sqlx::query(
            "UPDATE ApprovalRequest SET status='cancelled',decidedAt=?1,decidedBy=?2
             WHERE boardId=?3 AND agentSessionId=?4 AND status IN ('pending','approved')
               AND consumedAt IS NULL AND expiresAt>?1",
        )
        .bind(now)
        .bind(&self.actor.user_id)
        .bind(&self.board)
        .bind(id)
        .execute(&mut *db)
        .await?;
        self.log(
            db,
            "agent_session_ended",
            Some(id),
            json!({
                "sessionId":id, "status":status, "releasedClaims":released
            }),
            now,
        )
        .await?;
        Ok(Session::load(db, &self.board, id).await?.dto(now))
    }

    pub(super) async fn pause(
        &self,
        db: &mut SqliteConnection,
        session: Option<&str>,
        paused: bool,
        now: i64,
    ) -> Result<Value, WriteError> {
        let at = paused.then_some(now);
        let by = paused.then_some(self.actor.user_id.as_str());
        let reason = self.clean("reason");
        let mut details = json!({"reason":reason});
        details[if paused { "pausedAt" } else { "resumedAt" }] = json!(now);
        if let Some(id) = session {
            let current = Session::load(db, &self.board, id).await?;
            if current.closed() {
                return Err(WriteError::SessionClosed);
            }
            if current.paused_at.is_some() == paused {
                return Ok(current.dto(now));
            }
            sqlx::query("UPDATE AgentSession SET pausedAt=?,pausedBy=?,pausedReason=? WHERE id=?")
                .bind(at)
                .bind(by)
                .bind(at.and(reason))
                .bind(id)
                .execute(&mut *db)
                .await?;
            let kind = if paused {
                "agent_session_paused"
            } else {
                "agent_session_resumed"
            };
            details["sessionId"] = json!(id);
            self.log(db, kind, Some(id), details, now).await?;
            return Ok(Session::load(db, &self.board, id).await?.dto(now));
        }
        let changed = sqlx::query(
            "UPDATE Board SET agentsPausedAt=?1,agentsPausedBy=?2,agentsPauseReason=?3
             WHERE id=?4 AND (agentsPausedAt IS NULL)<>(?1 IS NULL)",
        )
        .bind(at)
        .bind(by)
        .bind(at.and(reason))
        .bind(&self.board)
        .execute(&mut *db)
        .await?;
        if changed.rows_affected() != 0 {
            let kind = if paused {
                "agents_paused"
            } else {
                "agents_resumed"
            };
            self.log(db, kind, None, details, now).await?;
        }
        let Json(dto) = sqlx::query_scalar::<_, Json<Value>>(
            "SELECT json_object('scope','board','boardId',id,'paused',json(iif(agentsPausedAt IS NULL,'false','true')),
                'pausedAt',agentsPausedAt,'pausedBy',agentsPausedBy,'reason',agentsPauseReason)
             FROM Board WHERE id=?",
        ).bind(&self.board).fetch_one(db).await?;
        Ok(dto)
    }
}
