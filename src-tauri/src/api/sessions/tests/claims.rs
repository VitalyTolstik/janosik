use super::*;

const CLAIM: &str = "cards/task/claim";

#[tokio::test]
async fn racing_pats_have_one_winner_and_replay_never_renews_a_released_lease() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    let add = add(&s, 0, "task").await;
    send(&s, with(s.owner(), &add), 200).await;
    let first = Agent::worker(&s).await;
    let second = Agent::worker(&s).await;
    let claim = |id: &str| json!({"commandId":id,"leaseMs":1,"ifMatchVersions":{"card:task":1}});
    let (a, b) = tokio::join!(
        s.send(first.req(&s, CLAIM, claim("first"))),
        s.send(second.req(&s, CLAIM, claim("second"))),
    );
    let (saved, denied, holder, other, key) = if a.status() == 200 {
        (a, b, first, second, "first")
    } else {
        (b, a, second, first, "second")
    };
    assert_eq!(saved.status(), 200);
    assert_eq!(denied.status(), 409);
    assert_eq!(value(denied).await["code"], "version_conflict");
    let saved = value(saved).await;
    assert_eq!(saved["seq"], 2);
    assert_eq!(saved["results"][0]["versions"]["card:task"], 2);
    assert_eq!(saved["claimedBy"], s.profile.owner_id());
    assert_eq!(saved["card"]["claimedByTokenId"], holder.token);
    assert_eq!(saved["card"]["claimedBySessionId"], holder.session);
    assert_eq!(
        saved["leaseUntil"].as_i64().unwrap() - saved["card"]["updatedAt"].as_i64().unwrap(),
        60_000
    );

    // Both clients have the same account. Neither another PAT nor a new
    // session of the winning PAT may take or release this live lease.
    let mut sibling = holder.clone();
    sibling.start(&s).await;
    for outsider in [&other, &sibling] {
        for release in [false, true] {
            let body = json!({"commandId":"foreign","release":release});
            assert_eq!(
                send(&s, outsider.req(&s, CLAIM, body), 400).await["field"],
                "action.claimedBy"
            );
        }
        assert_eq!(
            send(&s, outsider.req(&s, CLAIM, claim(key)), 409).await["code"],
            "idempotency_conflict"
        );
    }
    let mut different = claim(key);
    different["leaseMs"] = json!(2);
    assert_eq!(
        send(&s, holder.req(&s, CLAIM, different), 409).await["code"],
        "idempotency_conflict"
    );
    let release = request(
        &s,
        s.owner(),
        CLAIM,
        json!({"release":true,"commandId":"override"}),
    );
    let cleared = send(&s, release, 200).await;
    assert!(cleared["leaseUntil"].is_null() && cleared["claimedBy"].is_null());
    let replay = send(&s, holder.req(&s, CLAIM, claim(key)), 200).await;
    assert_eq!(replay["seq"], 2);
    assert_eq!(replay["leaseUntil"], saved["leaseUntil"]);
    assert!(replay["card"]["claimedByTokenId"].is_null());
    assert!(replay["card"]["leaseUntil"].is_null());
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT commandSeq,(SELECT count(*) FROM Command WHERE type='CLAIM_CARD'),
         (SELECT version FROM Card WHERE id='task') FROM DesktopProfile",
    )
    .fetch_one(&s.profile.pool)
    .await?;
    assert_eq!(counts, (3, 2, 3));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn commands_bind_the_real_holder_and_an_expired_lease_is_free() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "by-key").await), 200).await;
    let a = Agent::worker(&s).await;
    let b = Agent::worker(&s).await;
    let path = "cards/by-key/claim";
    let at: i64 = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&s.profile.pool)
        .await?;
    let raw = |lease: i64| {
        json!({"commandId":"raw","action":{
            "type":"CLAIM_CARD","cardId":"by-key","at":at,"claimedBy":"fake",
            "claimedByTokenId":b.token,"claimedBySessionId":b.session,"leaseUntil":lease
        }})
    };
    send(&s, a.req(&s, "commands", raw(at + 86_400_001)), 400).await;
    send(&s, a.req(&s, "commands", raw(at + 60_000)), 200).await;
    let stored: (String, String, String) = sqlx::query_as(
        "SELECT claimedBy,claimedByTokenId,claimedBySessionId FROM Card WHERE id='by-key'",
    )
    .fetch_one(&s.profile.pool)
    .await?;
    assert_eq!(stored.0, s.profile.owner_id());
    assert_eq!(stored.1, a.token);
    assert_eq!(stored.2, a.session);
    let mut clear = raw(at);
    clear["commandId"] = json!("foreign-clear");
    clear["action"]["claimedBy"] = Value::Null;
    clear["action"]["leaseUntil"] = Value::Null;
    assert_eq!(
        send(&s, b.req(&s, "commands", clear), 400).await["field"],
        "action.claimedBy"
    );
    sqlx::query("UPDATE Card SET leaseUntil=1 WHERE id='by-key'")
        .execute(&s.profile.pool)
        .await?;
    let renewed = send(&s, b.req(&s, path, json!({"leaseMs":999999999})), 200).await;
    assert_eq!(renewed["card"]["claimedBySessionId"], b.session);
    assert_eq!(
        renewed["leaseUntil"].as_i64().unwrap() - renewed["card"]["updatedAt"].as_i64().unwrap(),
        86_400_000
    );
    let released = send(&s, b.req(&s, path, json!({"release":true})), 200).await;
    assert!(released["card"]["claimedBy"].is_null());
    assert_eq!(
        send(&s, b.req(&s, path, json!({"release":true})), 200).await["versions"],
        json!({})
    );
    let fresh = send(&s, a.req(&s, path, json!({})), 200).await;
    assert_eq!(
        fresh["leaseUntil"].as_i64().unwrap() - fresh["card"]["updatedAt"].as_i64().unwrap(),
        900_000
    );
    for invalid in [
        json!({"leaseMs":0}),
        json!({"leaseMs":null}),
        json!({"release":1}),
        json!({"claimedBy":null}),
    ] {
        send(&s, a.req(&s, path, invalid), 400).await;
    }
    s.close().await;
    Ok(())
}
