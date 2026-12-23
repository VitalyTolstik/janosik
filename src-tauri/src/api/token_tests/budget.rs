use super::*;
use crate::api::create_tests::add;
use std::time::{SystemTime, UNIX_EPOCH};

async fn worker(s: &Site, units: u32) -> Key {
    Key::issue(
        s,
        TOKENS,
        json!({
            "name":"Limited", "boardId":s.board, "scopePreset":"worker",
            "rateLimitPerMinute":units
        }),
    )
    .await
}

fn rename(index: usize) -> Value {
    json!({"commandId":format!("rename-{index}"),"action":{
        "type":"RENAME_BOARD","title":format!("Version {index}"),"at":1
    }})
}

fn batch(s: &Site, key: &Key, commands: Value) -> Request<Body> {
    request(
        key.bearer(s),
        Method::POST,
        &format!("/api/v1/boards/{}/commands/batch", s.board),
        json!({"commands":commands}),
    )
}

async fn denied(s: &Site, req: Request<Body>, limit: u32) -> Test {
    let before = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let response = s.send(req).await;
    assert_eq!(response.status(), 429);
    let after = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let headers = response.headers();
    let seconds = headers[RETRY_AFTER].to_str()?.parse::<u64>()?;
    assert!((1..=60).contains(&seconds));
    assert_eq!(headers["x-ratelimit-scope"], "token");
    assert_eq!(
        headers["x-ratelimit-limit"].to_str()?.parse::<u32>()?,
        limit
    );
    assert_eq!(headers["x-ratelimit-remaining"], "0");
    assert_eq!(headers["ratelimit-reset"], headers[RETRY_AFTER]);
    // The absolute and relative reset times may round in different seconds.
    let reset = headers["x-ratelimit-reset"].to_str()?.parse::<u64>()?;
    assert!((before + seconds - 1..=after + seconds + 1).contains(&reset));
    let data = value(response).await;
    public(&data);
    assert_eq!(data["code"], "rate_limited");
    assert_eq!(data["retryable"], true);
    assert_eq!(data["retryAfter"], seconds);
    assert_eq!(data["limit"], limit);
    assert_eq!(data["scope"], "token");
    Ok(())
}

async fn committed(s: &Site, expected: i64) -> Test {
    let state: (i64, i64) =
        sqlx::query_as("SELECT commandSeq, (SELECT count(*) FROM Command) FROM DesktopProfile")
            .fetch_one(&s.profile.pool)
            .await?;
    assert_eq!(state, (expected, expected));
    Ok(())
}

#[tokio::test]
async fn batch_charges_each_command_before_applying_any() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    let commands = json!([rename(1), rename(2)]);
    let one = worker(&s, 1).await;
    denied(&s, batch(&s, &one, commands.clone()), 1).await?;
    // Both units count even when the batch is denied. Raising the ceiling
    // to two in the same window cannot buy another request.
    owner(
        &s,
        Method::PATCH,
        &one.path(""),
        json!({"rateLimitPerMinute":2}),
        200,
    )
    .await;
    denied(&s, one.get(&s, "/api/v1/auth/me"), 2).await?;
    committed(&s, 0).await?;

    let two = worker(&s, 2).await;
    let receipt = send(&s, batch(&s, &two, commands), 200).await;
    assert_eq!(receipt["results"][0]["seq"], 1);
    assert_eq!(receipt["results"][1]["seq"], 2);
    denied(&s, two.get(&s, "/api/v1/auth/me"), 2).await?;
    committed(&s, 2).await?;
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn only_well_shaped_known_commands_cost_more_than_one_unit() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    for malformed in [
        json!([rename(1), {"commandId":"x","action":{"type":"UNKNOWN","at":1}}]),
        json!([rename(1), {"commandId":"","action":{"type":"RENAME_BOARD","at":1}}]),
        json!([rename(1), {"commandId":"x","action":null}]),
        json!([rename(1), {"commandId":"x"}]),
        json!([rename(1), null]),
        json!([]),
        json!("invalid"),
        json!((0..101).map(rename).collect::<Vec<_>>()),
    ] {
        let key = worker(&s, 2).await;
        send(&s, batch(&s, &key, malformed), 400).await;
        send(&s, key.get(&s, "/api/v1/auth/me"), 200).await;
        denied(&s, key.get(&s, "/api/v1/auth/me"), 2).await?;
    }

    // A recognized action lacking required fields still counts in full.
    let key = worker(&s, 2).await;
    let known = json!([rename(1), {"commandId":"x","action":{"type":"RENAME_BOARD"}}]);
    send(&s, batch(&s, &key, known), 400).await;
    denied(&s, key.get(&s, "/api/v1/auth/me"), 2).await?;
    committed(&s, 0).await?;
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn mcp_multi_command_tools_spend_the_same_budget_as_rest() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    let column = add(&s, 0, "unused").await["action"]["columnId"].clone();
    let args = json!({
        "boardId":s.board, "columnId":column, "title":"Budget",
        "commandId":"create", "description":"Second command"
    });
    // The handshake spends two units. ADD_CARD and UPDATE_CARD need two more.
    for units in [3, 4] {
        let key = worker(&s, units).await;
        let sid = key.connect(&s).await;
        let response = key.tool(&s, &sid, 1, "create_card", args.clone()).await;
        let data = &response["result"]["structuredContent"];
        if units == 3 {
            assert_eq!(data["code"], "rate_limited");
            assert_eq!(data["status"], 429);
            committed(&s, 0).await?;
        } else {
            assert_eq!(data["seq"], 2);
            assert_eq!(data["issueKey"], "JAN-001");
            committed(&s, 2).await?;
        }
        denied(&s, key.get(&s, "/api/v1/auth/me"), units).await?;
    }
    s.close().await;
    Ok(())
}
