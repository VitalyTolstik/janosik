use super::*;

fn post(req: Request<Body>, route: &str, data: &Value) -> Request<Body> {
    let mut r = with(req, data);
    *r.uri_mut() = format!("/api/v1/{route}").parse().unwrap();
    *r.method_mut() = Method::POST;
    r
}

#[tokio::test]
async fn rollback_and_retries_are_silent_while_the_committed_run_and_commands_are_attributed(
) -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    sqlx::raw_sql(
        "UPDATE ApiToken SET scopePreset='worker';
         INSERT INTO AgentSession(id,userId,apiTokenId,boardId,lastHeartbeatPublishedAt)
             SELECT 'active',userId,id,boardId,CAST(unixepoch('subsec')*1000 AS INTEGER) FROM ApiToken"
    ).execute(&s.profile.pool).await?;
    let mut feed = stream(s.send(events(&s, s.owner(), "?since=0")).await);
    let mut commands = json!({"commands":[add(&s,0,"a").await,{"commandId":"edit-a","ifMatchVersions":{"card:a":0},
        "action":{"type":"UPDATE_CARD","cardId":"a","title":"Edited","at":1}}],"clientRunId":"new-cards"});
    let route = format!("boards/{}/commands/batch", s.board);
    let batch = |body: &Value| {
        let mut r = post(s.agent(), &route, body);
        r.headers_mut()
            .insert("x-agent-session", HeaderValue::from_static("active"));
        r
    };
    send(&s, batch(&commands), 409).await;
    // A non-command sentinel distinguishes "no notification" from a stale
    // publication that replayed using a later transaction's command number.
    let marker = json!({"type":"agent","op":"heartbeat","at":7});
    s.profile.writer().events().publish(
        Target::Board(s.board.clone()),
        Message::Json(marker.clone()),
    );
    assert_eq!(frame(&mut feed).await, marker);
    commands["commands"][1]["ifMatchVersions"]["card:a"] = json!(1);
    let result = send(&s, batch(&commands), 200).await;
    let run = result["runId"].as_str().unwrap();
    let mut seqs = vec![];
    let mut runs = 0;
    for _ in 0..3 {
        let update = frame(&mut feed).await;
        assert_eq!(update["runId"], run);
        match update["type"].as_str() {
            Some("command") => {
                seqs.push(update["seq"].as_i64().unwrap());
                assert_eq!(update["actorType"], "agent");
                assert_eq!(update["agentName"], "test");
                assert_eq!(update["apiTokenId"], "token");
                assert_eq!(update["agentSessionId"], "active");
                assert!(update.get("detail").is_none());
                assert!(update.get("preimage").is_none());
            }
            Some("run") => {
                runs += 1;
                assert_eq!(update["op"], "created");
            }
            _ => panic!("unexpected batch frame: {update}"),
        }
    }
    assert_eq!(seqs, [1, 2]);
    assert_eq!(runs, 1);
    // A token rename cannot silently rewrite the historical attribution.
    sqlx::query("UPDATE ApiToken SET name='renamed'")
        .execute(&s.profile.pool)
        .await?;
    let filter = format!("?runId={run}&apiTokenId=token&agentSessionId=active");
    let rows = send(&s, delta_request(&s, s.owner(), &filter), 200).await;
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert_eq!(rows[0]["agentName"], "test");
    assert_eq!(rows[1]["runId"], run);
    for f in ["?apiTokenId=other", "?agentSessionId=other", "?runId=other"] {
        assert_eq!(
            send(&s, delta_request(&s, s.agent(), f), 200).await,
            json!([])
        );
    }
    assert_eq!(send(&s, batch(&commands), 200).await, result);
    send(&s, with(s.owner(), &rename(3)), 200).await;
    assert_eq!(frame(&mut feed).await["commandId"], "rename-3");
    drop(feed);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_comment_is_one_board_hint_and_one_owner_notification_only_after_committing() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "c").await), 200).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&s.profile.pool)
        .await?;
    let mut board = stream(s.send(events(&s, s.agent(), "?since=1")).await);
    let mut user = stream(s.send(get(s.owner(), "users/me/events")).await);
    let comment = || {
        let mut q = post(
            s.agent(),
            "cards/c/comments",
            &json!({"commandId":"reply","kind":"blocker","text":"Needs input"}),
        );
        q.headers_mut()
            .insert("idempotency-key", HeaderValue::from_static("retry-comment"));
        q
    };
    sqlx::query("CREATE TRIGGER stop_update BEFORE UPDATE OF aggregateRevision ON Board BEGIN SELECT raise(ABORT,'test'); END")
        .execute(&s.profile.pool).await?;
    send(&s, comment(), 500).await;
    sqlx::query("DROP TRIGGER stop_update")
        .execute(&s.profile.pool)
        .await?;
    let saved = send(&s, comment(), 201).await;
    assert_eq!(send(&s, comment(), 201).await, saved);
    let hint = frame(&mut board).await;
    let id: String = sqlx::query_scalar("SELECT id FROM Activity")
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(hint["type"], "activity");
    assert_eq!(hint["id"], id);
    assert_eq!(hint["kind"], "comment_added");
    assert_eq!(hint["actorId"], s.profile.owner_id());
    assert_eq!(hint["apiTokenId"], "token");
    assert_eq!(hint["cardId"], "c");
    assert_eq!(hint["commentId"], "reply");
    assert!(!hint.to_string().contains("Needs input"));
    assert!(hint.get("details").is_none());
    let created = frame(&mut user).await;
    let inbox = send(&s, get(s.owner(), "users/me/notifications"), 200).await;
    assert_eq!(
        created,
        json!({"type":"notification.created","item":inbox["items"][0]})
    );
    let key = created["item"]["id"].as_str().unwrap();
    let seen = || {
        post(
            s.owner(),
            &format!("users/me/notifications/{key}/read"),
            &json!({}),
        )
    };
    send(&s, seen(), 200).await;
    send(&s, seen(), 200).await;
    assert_eq!(
        frame(&mut user).await,
        json!({"type":"notification.read","id":key,"unreadCount":0})
    );
    send(
        &s,
        post(
            s.owner(),
            &format!("users/me/notifications/{key}/unread"),
            &json!({}),
        ),
        200,
    )
    .await;
    let all = send(
        &s,
        post(s.owner(), "users/me/notifications/read-all", &json!({})),
        200,
    )
    .await;
    assert_eq!(
        frame(&mut user).await,
        json!({"type":"notification.read_all","updated":1,"counts":all["counts"],"category":"all"})
    );
    send(&s, with(s.owner(), &rename(2)), 200).await;
    assert_eq!(frame(&mut board).await["seq"], 2);
    drop((board, user));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn undo_that_needs_a_private_snapshot_terminates_replay_without_exposing_the_preimage() -> Test
{
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "c").await), 200).await;
    let removed = send(
        &s,
        with(
            s.owner(),
            &json!({"commandId":"remove","action":{
        "type":"DELETE_CARD","cardId":"c","at":2}}),
        ),
        200,
    )
    .await;
    let mut feed = stream(s.send(events(&s, s.owner(), "?since=2")).await);
    send(
        &s,
        with(
            s.owner(),
            &json!({"commandId":"undo","ifMatchVersions":removed["versions"],"action":{
        "type":"RESTORE_CARD","inverse":true,"card":{"id":"c"},"at":3}}),
        ),
        200,
    )
    .await;
    assert_eq!(frame(&mut feed).await, json!({"type":"resync"}));
    closed(&mut feed).await;
    drop(feed);
    for baseline in ["?since=1", "?since=2"] {
        let res = s.send(delta_request(&s, s.agent(), baseline)).await;
        assert_eq!(res.headers()["x-delta-resync"], "1");
        assert_eq!(res.headers()["x-board-seq"], "3");
        assert_eq!(value(res).await, json!([]));
    }
    let stale = s.send(events(&s, s.owner(), "?since=1")).await;
    assert_eq!(stale.headers()["x-delta-resync"], "1");
    let mut stale = stream(stale);
    assert_eq!(frame(&mut stale).await, json!({"type":"resync"}));
    closed(&mut stale).await;
    let current = s.send(events(&s, s.owner(), "?since=3")).await;
    assert!(!current.headers().contains_key("x-delta-resync"));
    let mut next = stream(current);
    send(&s, with(s.owner(), &rename(4)), 200).await;
    assert_eq!(frame(&mut next).await["seq"], 4);
    drop(next);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_deferred_commit_failure_never_publishes_already_collected_events() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    sqlx::raw_sql(
        "CREATE TABLE RejectCommit(id TEXT REFERENCES Board(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER reject_commit AFTER INSERT ON Command BEGIN
            INSERT INTO RejectCommit VALUES ('missing'); END;",
    )
    .execute(&s.profile.pool)
    .await?;
    let mut feed = stream(s.send(events(&s, s.owner(), "")).await);
    send(&s, with(s.owner(), &rename(1)), 500).await;
    sqlx::raw_sql("DROP TRIGGER reject_commit; DROP TABLE RejectCommit;")
        .execute(&s.profile.pool)
        .await?;
    let marker = json!({"type":"agent","op":"heartbeat","at":2});
    s.profile.writer().events().publish(
        Target::Board(s.board.clone()),
        Message::Json(marker.clone()),
    );
    assert_eq!(frame(&mut feed).await, marker);
    send(&s, with(s.owner(), &rename(2)), 200).await;
    let cmd = frame(&mut feed).await;
    assert_eq!(cmd["commandId"], "rename-2");
    assert_eq!(cmd["seq"], 1);
    drop(feed);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn embedded_uploads_and_a_cross_card_detach_refresh_the_card_that_owns_the_file() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    for id in ["a", "b"] {
        send(&s, with(s.owner(), &add(&s, 0, id).await), 200).await;
    }
    let mut feed = stream(s.send(events(&s, s.owner(), "?since=2")).await);
    let mut upload = s.owner();
    *upload.uri_mut() = "/api/v1/cards/a/attachments?description=1".parse()?;
    upload.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("multipart/form-data; boundary=TEST"),
    );
    *upload.body_mut()=Body::from("--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"notes.txt\"\r\nContent-Type: text/plain\r\n\r\nprivate body\r\n--TEST--\r\n");
    let file = send(&s, upload, 201).await;
    let hint = frame(&mut feed).await;
    assert_eq!(hint["kind"], "attachment_updated");
    assert_eq!(hint["cardId"], "a");
    assert!(!hint.to_string().contains("private body"));
    let url = format!(
        "/api/v1/attachments/{}/content",
        file["id"].as_str().unwrap()
    );
    for (i,payload) in [
        json!({"commandId":"attach","action":{"type":"UPDATE_CARD","cardId":"b","description":url,"at":3}}),
        json!({"commandId":"delete","action":{"type":"DELETE_CARD","cardId":"b","at":4}})
    ].iter().enumerate(){
        send(&s,with(s.owner(),payload),200).await;
        s.profile.writer().events().publish(Target::Board(s.board.clone()),Message::Json(json!({"type":"agent","op":"heartbeat","at":7})));
        let mut refresh=0;
        let mut commands=0;
        loop {
            let item=frame(&mut feed).await;
            match item["type"].as_str(){
                Some("agent")=>break,
                Some("command")=>{commands+=1;assert_eq!(item["seq"],i+3);}
                Some("activity")=>{
                    assert_eq!(item["kind"],"attachment_updated");
                    if item["cardId"]=="a"{refresh+=1;}
                }
                _=>panic!("unexpected frame: {item}")
            }
        }
        assert_eq!((commands,refresh),(1,1));
        let detached=send(&s,get(s.owner(),"cards/a/attachments?detached=1"),200).await;
        assert_eq!(detached.as_array().unwrap().len(),i);
    }
    drop(feed);
    s.close().await;
    Ok(())
}
