use super::*;

async fn paused(s: &Site, key: &Key) {
    let board = format!("/api/v1/boards/{}", s.board);
    let summary = key.get(s, &format!("{board}/summary?limit=1"));
    assert_eq!(s.send(summary).await.status(), 200);
    let events = key.get(s, &format!("{board}/events"));
    assert_eq!(s.send(events).await.status(), 403);
    assert_eq!(send(s, key.bearer(s), 403).await["code"], "agent_paused");
}

#[tokio::test]
async fn independent_pauses_survive_replacement_and_block_writes_but_allow_snapshots() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    let first = Key::worker(&s, "Worker").await;
    let second = Key::worker(&s, "Other worker").await;
    let session = first.connect(&s).await;
    let individual = owner(
        &s,
        Method::POST,
        &first.path("/pause"),
        json!({"reason":"  Review  "}),
        200,
    )
    .await;
    assert_eq!(individual["paused"], true);
    assert_eq!(individual["individualPausedReason"], "Review");
    assert_eq!(individual["individualPausedBy"], s.profile.owner_id());
    assert!(individual["individualPausedAt"].is_i64());
    let again = owner(
        &s,
        Method::POST,
        &first.path("/pause"),
        json!({"reason":"Again"}),
        200,
    )
    .await;
    assert_eq!(
        again["individualPausedAt"],
        individual["individualPausedAt"]
    );
    assert_eq!(again["individualPausedReason"], "Review");
    let self_resume = request(
        first.bearer(&s),
        Method::POST,
        &first.path("/resume"),
        json!({}),
    );
    assert_eq!(send(&s, self_resume, 403).await["code"], "pat_forbidden");
    paused(&s, &first).await;
    let denied = first
        .tool(
            &s,
            &session,
            1,
            "rename_board",
            json!({"boardId":s.board,"title":"Denied"}),
        )
        .await;
    assert_eq!(
        denied["result"]["structuredContent"]["code"],
        "agent_paused"
    );
    let snapshot = first.tool(&s, &session, 2, "list_boards", json!({})).await;
    assert_eq!(
        snapshot["result"]["structuredContent"]["boards"][0]["id"],
        s.board
    );
    assert_eq!(
        s.send(second.get(&s, &format!("/api/v1/boards/{}/events", s.board)))
            .await
            .status(),
        200
    );

    let bulk = owner(&s, Method::POST, PAUSE_ALL, json!({}), 200).await;
    assert_eq!(bulk["paused"], true);
    assert_eq!(bulk["affected"], 2);
    assert_eq!(bulk["pausedBy"], s.profile.owner_id());
    assert!(bulk["pausedAt"].is_i64());
    let resume_all = request(second.bearer(&s), Method::POST, RESUME_ALL, json!({}));
    assert_eq!(send(&s, resume_all, 403).await["code"], "pat_forbidden");
    assert_eq!(
        owner(&s, Method::POST, PAUSE_ALL, json!({}), 200).await["affected"],
        0
    );
    let resumed = owner(&s, Method::POST, &second.path("/resume"), json!({}), 200).await;
    assert_eq!(resumed["paused"], true);
    assert_eq!(resumed["stopAllPausedAt"], bulk["pausedAt"]);
    paused(&s, &second).await;
    let replacement = first.replace(&s).await;
    for field in [
        "boardId",
        "scopePreset",
        "individualPausedAt",
        "individualPausedReason",
        "individualPausedBy",
    ] {
        assert_eq!(replacement.info[field], individual[field]);
    }
    assert_eq!(replacement.info["stopAllPausedAt"], bulk["pausedAt"]);
    assert_eq!(replacement.info["stopAllPausedBy"], bulk["pausedBy"]);
    assert_eq!(s.send(first.bearer(&s)).await.status(), 401);
    let resumed = owner(&s, Method::POST, RESUME_ALL, json!({}), 200).await;
    assert_eq!(
        resumed,
        json!({"paused":false,"pausedAt":null,"pausedBy":null,"affected":2})
    );
    paused(&s, &replacement).await;
    assert_eq!(s.send(second.bearer(&s)).await.status(), 200);
    let unpaused = owner(
        &s,
        Method::POST,
        &replacement.path("/resume"),
        json!({}),
        200,
    )
    .await;
    assert_eq!(unpaused["paused"], false);
    for field in [
        "individualPausedAt",
        "individualPausedBy",
        "individualPausedReason",
        "stopAllPausedAt",
        "stopAllPausedBy",
    ] {
        assert!(unpaused[field].is_null());
    }
    let sid = replacement.connect(&s).await;
    let result = replacement
        .tool(
            &s,
            &sid,
            1,
            "rename_board",
            json!({"boardId":s.board,"title":"Allowed"}),
        )
        .await;
    assert_eq!(result["result"]["structuredContent"]["seq"], 2);
    s.close().await;
    Ok(())
}
