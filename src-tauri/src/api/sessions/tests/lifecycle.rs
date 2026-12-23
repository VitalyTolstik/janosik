use super::*;

#[tokio::test]
async fn only_the_same_pat_can_reattach_and_a_heartbeat_never_clears_a_pause() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "task").await), 200).await;
    let user = Agent::worker(&s).await;
    let other = Agent::worker(&s).await;
    let heartbeat = user.path("/heartbeat");
    let owner = |path: &str, data: Value| request(&s, s.owner(), path, data);
    for path in [SESSIONS, &heartbeat] {
        assert_eq!(
            send(&s, owner(path, json!({})), 403).await["code"],
            "pat_required"
        );
    }
    for path in [&heartbeat, &user.path("/end")] {
        assert_eq!(
            send(&s, other.req(&s, path, json!({})), 403).await["code"],
            "agent_session_invalid"
        );
    }
    for invalid in [
        json!({"summary":"x".repeat(2001)}),
        json!({"status":"completed"}),
        json!({"apiTokenId":other.token}),
    ] {
        send(&s, user.req(&s, &heartbeat, invalid), 400).await;
    }
    send(
        &s,
        user.req(&s, &heartbeat, json!({"currentCardId":"missing"})),
        404,
    )
    .await;
    let update = json!({"status":"idle","summary":"Working","currentCardId":"task"});
    let dto = send(&s, user.req(&s, &heartbeat, update), 200).await;
    assert_eq!(dto["cardIssueKey"], "JAN-001");
    assert_eq!(dto["status"], "idle");
    assert_eq!(send(&s, owner(&user.path(""), Value::Null), 200).await, dto);
    sqlx::query("UPDATE AgentSession SET lastHeartbeatAt=1 WHERE id=?")
        .bind(&user.session)
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(
        send(&s, owner(&user.path(""), Value::Null), 200).await["stale"],
        true
    );
    let claim = || user.req(&s, "cards/task/claim", json!({}));
    assert_eq!(
        send(&s, claim(), 403).await["code"],
        "agent_session_invalid"
    );
    let clear = json!({"status":"waiting_approval","currentCardId":null});
    let attached = send(&s, user.req(&s, &heartbeat, clear), 200).await;
    assert_eq!(attached["stale"], false);
    assert_eq!(attached["summary"], "Working");
    assert!(attached["currentCardId"].is_null() && attached.get("cardTitle").is_none());
    let pause = user.path("/pause");
    let paused = send(&s, owner(&pause, json!({"reason":" Quiet "})), 200).await;
    assert_eq!(paused["pausedReason"], "Quiet");
    assert_eq!(paused["pauseScope"], "session");
    assert_eq!(send(&s, owner(&pause, json!({})), 200).await, paused);
    for path in [&user.path("/resume"), "agents/resume", "agents/pause"] {
        assert_eq!(
            send(&s, other.req(&s, path, json!({})), 403).await["code"],
            "pat_forbidden"
        );
    }
    assert_eq!(send(&s, claim(), 403).await["code"], "agent_paused");
    for (path, scope) in [("agents/pause", "board"), ("agents/resume", "session")] {
        send(&s, owner(path, json!({})), 200).await;
        let current = send(&s, user.req(&s, &heartbeat, json!({})), 200).await;
        assert_eq!(current["pauseScope"], scope);
        assert_eq!(send(&s, claim(), 403).await["code"], "agent_paused");
    }
    let end = send(&s, user.req(&s, &user.path("/end"), json!({})), 200).await;
    assert_eq!(end["paused"], false);
    assert_eq!(end["status"], "completed");
    assert_eq!(
        send(&s, user.req(&s, &heartbeat, json!({})), 409).await["code"],
        "agent_session_closed"
    );
    send(&s, owner(&pause, json!({})), 409).await;
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn concurrent_end_releases_only_one_sessions_claims_and_approvals_atomically() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    let db = &s.profile.pool;
    let first = Agent::worker(&s).await;
    let second = Agent::worker(&s).await;
    sqlx::query("UPDATE AgentSession SET lastHeartbeatAt=(unixepoch()-70)*1000,lastHeartbeatPublishedAt=NULL")
        .execute(db).await?;
    for (user, id) in [(&first, "a"), (&second, "b")] {
        send(&s, with(s.owner(), &add(&s, 0, id).await), 200).await;
        let req = user.req(&s, &format!("cards/{id}/claim"), json!({}));
        send(&s, req, 200).await;
    }
    let touched: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM AgentSession WHERE lastHeartbeatAt=lastHeartbeatPublishedAt",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(touched, 2);
    sqlx::query(
      "INSERT INTO ApprovalRequest(id,boardId,cardId,requestedBy,requestedByTokenId,agentSessionId,
        kind,actionType,summary,plan,planHash,expiresAt,status)
       SELECT id||state,boardId,'a',userId,apiTokenId,id,'command','MOVE_CARD','Test','{}','hash',
         (unixepoch()+3600)*1000,state FROM AgentSession,
         (SELECT 'pending' AS state UNION ALL SELECT 'approved')"
    ).execute(db).await?;
    sqlx::query(
        "CREATE TRIGGER reject_end BEFORE INSERT ON Activity WHEN NEW.type='agent_session_ended'
                 BEGIN SELECT RAISE(ABORT,'rollback'); END",
    )
    .execute(db)
    .await?;
    let end = first.path("/end");
    let finish = || first.req(&s, &end, json!({"status":"completed"}));
    send(&s, finish(), 500).await;
    let intact: bool = sqlx::query_scalar(
        "SELECT (SELECT count(*)=2 FROM AgentSession WHERE endedAt IS NULL)
           AND (SELECT count(*)=2 FROM Card WHERE claimedBy IS NOT NULL AND version=2)
           AND (SELECT count(*)=0 FROM ApprovalRequest WHERE status='cancelled')",
    )
    .fetch_one(db)
    .await?;
    assert!(intact);
    sqlx::query("DROP TRIGGER reject_end").execute(db).await?;
    let cancel = request(&s, s.owner(), &end, json!({"status":"cancelled"}));
    let (a, b) = tokio::join!(send(&s, finish(), 200), send(&s, cancel, 200));
    assert_eq!(a, b);
    let changed: bool = sqlx::query_scalar(
        "SELECT (SELECT count(*)=1 FROM Activity WHERE type='agent_session_ended')
           AND (SELECT count(*)=2 FROM ApprovalRequest WHERE agentSessionId=? AND status='cancelled')
           AND (SELECT count(*)=2 FROM ApprovalRequest WHERE status='cancelled')
           AND (SELECT claimedBy IS NULL AND claimedByTokenId IS NULL AND claimedBySessionId IS NULL
                AND leaseUntil IS NULL AND version=3 FROM Card WHERE id='a')
           AND (SELECT claimedBySessionId=? AND version=2 FROM Card WHERE id='b')
           AND (SELECT commandSeq=4 FROM DesktopProfile)"
    ).bind(&first.session).bind(&second.session).fetch_one(db).await?;
    assert!(changed);
    let req = request(
        &s,
        s.owner(),
        "agent-sessions?active=true&limit=101",
        Value::Null,
    );
    let active = send(&s, req, 200).await;
    assert_eq!(active.as_array().unwrap().len(), 1);
    assert_eq!(active[0]["id"], second.session);
    s.close().await;
    Ok(())
}
