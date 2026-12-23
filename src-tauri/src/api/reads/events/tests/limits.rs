use super::*;

#[tokio::test]
async fn stale_auth_and_ambiguous_session_bindings_must_not_hold_a_slot() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    sqlx::query("INSERT INTO AgentSession(id,userId,apiTokenId,boardId) SELECT 'active',userId,id,boardId FROM ApiToken")
        .execute(&s.profile.pool).await?;
    let mut mismatch = events(&s, s.agent(), "?session=active");
    mismatch
        .headers_mut()
        .insert("x-agent-session", HeaderValue::from_static("other"));
    for req in [
        mismatch,
        events(&s, s.agent(), "?session=other"),
        events(&s, s.agent(), "?session=active%2Fetc"),
        events(&s, s.owner(), "?session=active"),
    ] {
        assert_eq!(s.send(req).await.status(), 403);
    }
    let watch = s.profile.writer().events();
    assert_eq!(watch.count(), 0);
    let mut auth = events(&s, s.agent(), "?session=active");
    auth.headers_mut()
        .insert("x-agent-session", HeaderValue::from_static("active"));
    let mut scoped = stream(s.send(auth).await);
    let mut agent = stream(s.send(events(&s, s.agent(), "")).await);
    let mut owner = stream(s.send(events(&s, s.owner(), "")).await);
    sqlx::query("UPDATE AgentSession SET pausedAt=1")
        .execute(&s.profile.pool)
        .await?;
    watch.access_changed();
    closed(&mut scoped).await;
    assert_eq!(watch.count(), 2);
    assert_eq!(
        s.send(events(&s, s.agent(), "?session=active"))
            .await
            .status(),
        403
    );
    send(&s, with(s.owner(), &rename(1)), 200).await;
    assert_eq!(frame(&mut agent).await["commandId"], "rename-1");
    assert_eq!(frame(&mut owner).await["commandId"], "rename-1");
    sqlx::query("UPDATE ApiToken SET individualPausedAt=2")
        .execute(&s.profile.pool)
        .await?;
    watch.access_changed();
    closed(&mut agent).await;
    assert_eq!(s.send(events(&s, s.agent(), "")).await.status(), 403);
    // Pause disallows following the board, but ordinary authorized reads work.
    assert_eq!(s.send(delta_request(&s, s.agent(), "")).await.status(), 200);
    send(&s, with(s.owner(), &rename(2)), 200).await;
    assert_eq!(frame(&mut owner).await["seq"], 2);
    drop((owner, agent, scoped));
    assert_eq!(watch.count(), 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn access_change_preempts_even_a_buffered_replay_and_the_user_feed() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    send(&s, with(s.owner(), &rename(1)), 200).await;
    send(&s, with(s.owner(), &rename(2)), 200).await;
    let mut feed = stream(s.send(events(&s, s.agent(), "")).await);
    let mut user = stream(s.send(get(s.owner(), "users/me/events")).await);
    assert_eq!(frame(&mut feed).await["seq"], 1);
    let mut pending = Box::pin(user.try_next());
    tokio::select! {
        biased;
        _=&mut pending=>panic!("idle consumer completed before revocation"),
        _=std::future::ready(())=>{}
    }
    sqlx::query("UPDATE ApiToken SET revokedAt=1")
        .execute(&s.profile.pool)
        .await?;
    s.profile.writer().events().access_changed();
    closed(&mut feed).await;
    assert_eq!(s.send(events(&s, s.agent(), "")).await.status(), 401);
    sqlx::query("UPDATE User SET disabledAt=2")
        .execute(&s.profile.pool)
        .await?;
    s.profile.writer().events().access_changed();
    assert!(timeout(Duration::from_secs(3), pending).await??.is_none());
    drop((feed, user));
    assert_eq!(s.profile.writer().events().count(), 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn an_unpolled_stream_does_not_lease_a_reader_block_a_writer_or_hide_lag() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    send(&s, with(s.owner(), &rename(1)), 200).await;
    let mut feed = stream(s.send(events(&s, s.owner(), "")).await);
    let mut user = stream(s.send(get(s.owner(), "users/me/events")).await);
    // All three readers are available while both HTTP bodies are stalled.
    let pool = &s.profile.pool;
    let held = timeout(Duration::from_secs(3), async {
        tokio::try_join!(pool.acquire(), pool.acquire(), pool.acquire())
    })
    .await??;
    let mut direct = crate::db::writer::Command {
        actor: crate::db::writer::Actor {
            token_hash: None,
            user_id: s.profile.owner_id().to_owned(),
            token_id: None,
            session_id: None,
        },
        command_id: "behind-stalled-stream".into(),
        board_id: s.board.clone(),
        action: rename(2)["action"].clone(),
        if_match: None,
        if_match_versions: Default::default(),
    };
    direct.action["boardId"] = json!(s.board);
    let result = timeout(Duration::from_secs(3), s.profile.writer().submit(direct)).await??;
    assert_eq!(result.response["seq"], 2);
    drop(held);
    let hub = s.profile.writer().events();
    for at in 0..513 {
        hub.publish(
            Target::Board(s.board.clone()),
            Message::Json(json!({"type":"agent","op":"heartbeat","at":at})),
        );
        hub.publish(
            Target::User(s.profile.owner_id().to_owned()),
            Message::Json(json!({"type":"notification.read","id":"n","unreadCount":at})),
        );
    }
    assert_eq!(frame(&mut feed).await["seq"], 1);
    assert_eq!(frame(&mut feed).await, json!({"type":"resync"}));
    closed(&mut feed).await;
    closed(&mut user).await;
    assert_eq!(hub.count(), 0);
    drop((feed, user));
    let mut resumed = stream(s.send(events(&s, s.owner(), "?since=1")).await);
    assert_eq!(frame(&mut resumed).await["seq"], 2);
    drop(resumed);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn exhausting_an_admission_limit_returns_retry_after_until_a_body_is_dropped() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let mut feeds = vec![];
    for _ in 0..16 {
        feeds.push(stream(site.send(events(&site, site.owner(), "")).await));
    }
    let denied = site.send(events(&site, site.owner(), "")).await;
    assert_eq!(denied.status(), 503);
    assert_eq!(denied.headers()[RETRY_AFTER], "1");
    feeds.pop();
    feeds.push(stream(site.send(events(&site, site.owner(), "")).await));
    for _ in 0..16 {
        feeds.push(stream(
            site.send(get(site.owner(), "users/me/events")).await,
        ));
    }
    let denied = site.send(get(site.owner(), "users/me/events")).await;
    assert_eq!(denied.status(), 503);
    assert_eq!(denied.headers()[RETRY_AFTER], "1");
    drop(feeds);
    assert_eq!(site.profile.writer().events().count(), 0);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn a_rotated_key_stops_before_the_next_frame_even_when_its_id_is_reused() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    send(&s, with(s.owner(), &rename(1)), 200).await;
    let mut feed = stream(s.send(events(&s, s.agent(), "")).await);
    // Simulate the credential change on the actual writer connection. A
    // pending replay page must notice it before delivering its first event.
    sqlx::raw_sql(
        "CREATE TRIGGER rotate AFTER INSERT ON Command BEGIN
            UPDATE ApiToken SET tokenHash='changed' WHERE id='token'; END;",
    )
    .execute(&s.profile.pool)
    .await?;
    send(&s, with(s.owner(), &rename(2)), 200).await;
    closed(&mut feed).await;
    drop(feed);
    assert_eq!(s.send(events(&s, s.agent(), "")).await.status(), 401);
    s.close().await;
    Ok(())
}
