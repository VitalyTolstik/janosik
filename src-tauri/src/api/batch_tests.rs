use super::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use serde_json::{json, Value};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn batch(s: &Site, mut req: Request<Body>, body: &Value) -> Request<Body> {
    *req.uri_mut() = format!("/api/v1/boards/{}/commands/batch", s.board)
        .parse()
        .unwrap();
    with(req, body)
}

fn rename(index: usize) -> Value {
    json!({"commandId":format!("rename-{index}"),"action":{"type":"RENAME_BOARD","title":format!("Board {index}"),"at":1}})
}

fn edit(id: &str, title: &str) -> Value {
    json!({"commandId":id, "ifMatchVersions":{"card:a":1},
        "action":{"type":"UPDATE_CARD","cardId":"a","title":title,"at":1}})
}

#[tokio::test]
async fn collection_bounds_and_strict_envelope_are_atomic() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    for invalid in [
        json!({"commands":[]}),
        json!({"commands":(0..101).map(rename).collect::<Vec<_>>()}),
        json!({"commands":[rename(0), rename(0)]}),
        json!({"commands":[rename(0)],"clientRunId":"no"}),
        json!({"commands":[rename(0)],"actor":{"userId":"fake"}}),
        json!({"commands":[rename(0),{"commandId":"x","action":{},"tokenId":"token"}]}),
    ] {
        let response = s.send(batch(&s, s.owner(), &invalid)).await;
        assert_eq!(response.status(), 400);
    }
    let body = json!({"commands":(0..100).map(rename).collect::<Vec<_>>()});
    let response = s.send(batch(&s, s.owner(), &body)).await;
    assert_eq!(response.status(), 200);
    assert!(!response.headers().contains_key("x-run-id"));
    let data: Value = serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await?)?;
    assert_eq!(data["results"].as_array().unwrap().len(), 100);
    for (i, result) in data["results"].as_array().unwrap().iter().enumerate() {
        assert_eq!(result["seq"], i + 1);
    }
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT title FROM Board")
            .fetch_one(&s.profile.pool)
            .await?,
        "Board 99"
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn action_bytes_and_raw_envelope_accept_exact_limits_and_reject_one_more() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let mut body = json!({"commands":[rename(1),rename(2)]});
    let action = &mut body["commands"][1]["action"];
    action["boardId"] = json!(s.board);
    action["title"] = json!("Новая доска");
    action["extra"] = json!("");
    let n = 2 * 1024 * 1024 - serde_json::to_vec(action)?.len();
    action["extra"] = json!("a".repeat(n + 1));
    assert_eq!(s.send(batch(&s, s.owner(), &body)).await.status(), 413);
    body["commands"][1]["action"]["extra"] = json!("a".repeat(n));
    let mut bytes = serde_json::to_vec(&body)?;
    for (limit, status) in [(10 * 1024 * 1024 + 1, 413), (10 * 1024 * 1024, 200)] {
        let mut req = batch(&s, s.owner(), &Value::Null);
        bytes.resize(limit, b' ');
        *req.body_mut() = Body::from(bytes.clone());
        let res = s.send(req).await;
        assert_eq!(res.status(), status);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM Command")
            .fetch_one(&s.profile.pool)
            .await?;
        assert_eq!(count, if status == 413 { 0 } else { 2 });
    }
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn stale_tail_rolls_back_even_keys_and_run_then_checks_retry_identity() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(db)
        .await?;
    let mut body =
        json!({"commands":[add(&s,0,"a").await,edit("edit-a","Edited")],"clientRunId":"new-cards"});
    body["commands"][1]["ifMatchVersions"]["card:a"] = json!(0);
    let response = s.send(batch(&s, s.agent(), &body)).await;
    assert_eq!(response.status(), 409);
    let stale = value(response).await;
    assert_eq!(stale["code"], "version_conflict");
    // Conflict data must describe the surviving state, not the rolled-back insert.
    assert_eq!(stale["currentVersion"], 0);
    assert!(stale["versions"]["card:a"].is_null());
    let empty:bool=sqlx::query_scalar(
        "SELECT commandSeq=0 AND lastNumber=0 AND b.version=0 AND b.aggregateRevision=0
           AND NOT EXISTS(SELECT 1 FROM AgentRun) AND NOT EXISTS(SELECT 1 FROM Card)
           AND NOT EXISTS(SELECT 1 FROM Command) AND NOT EXISTS(SELECT 1 FROM CommandKey)
           AND NOT EXISTS(SELECT 1 FROM CommandDetail) AND NOT EXISTS(SELECT 1 FROM CommandCardTouch)
           FROM DesktopProfile,BoardCardKeyNamespace,Board b").fetch_one(db).await?;
    assert!(empty);
    body["commands"][1]["ifMatchVersions"]["card:a"] = json!(1);
    let saved = s.send(batch(&s, s.agent(), &body)).await;
    assert_eq!(saved.status(), 200);
    let run = saved.headers()["x-run-id"].to_str()?.to_owned();
    let expected = value(saved).await;
    assert_eq!(expected["runId"], run);
    assert_eq!(expected["results"][0]["issueKeys"]["a"], "JAN-001");
    assert_eq!(expected["results"][1]["versions"]["card:a"], 2);
    assert_eq!(
        value(s.send(batch(&s, s.agent(), &body)).await).await,
        expected
    );
    let mut partial = body["commands"][0].clone();
    for key in ["new-cards", "another-run"] {
        partial["clientRunId"] = json!(key);
        let denied = s.send(with(s.agent(), &partial)).await;
        assert_eq!(denied.status(), 409);
        assert_eq!(value(denied).await["code"], "run_conflict");
    }
    // The local owner and PAT share a user id but never share command identity.
    assert_eq!(s.send(batch(&s, s.owner(), &body)).await.status(), 409);
    body["commands"][1]["action"]["title"] = json!("Changed");
    assert_eq!(s.send(batch(&s, s.agent(), &body)).await.status(), 409);
    sqlx::query("UPDATE ApiToken SET scopePreset='observer'")
        .execute(db)
        .await?;
    body["commands"][1]["action"]["title"] = json!("Edited");
    assert_eq!(s.send(batch(&s, s.agent(), &body)).await.status(), 403);
    let state: (i64, i64, String) = sqlx::query_as(
        "SELECT commandSeq,(SELECT count(*) FROM AgentRun),title FROM DesktopProfile,Card",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(state, (2, 1, "Edited".into()));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn racing_single_and_batch_share_a_single_card_version() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    assert_eq!(
        s.send(with(s.owner(), &add(&s, 0, "a").await))
            .await
            .status(),
        200
    );
    let one = with(s.owner(), &edit("one", "Single"));
    let many = batch(&s, s.owner(), &json!({"commands":[edit("two","Batch")]}));
    let (a, b) = tokio::join!(s.send(one), s.send(many));
    let (win, loss) = if a.status() == 200 { (a, b) } else { (b, a) };
    assert_eq!(win.status(), 200);
    assert_eq!(loss.status(), 409);
    let conflict = value(loss).await;
    assert_eq!(conflict["code"], "version_conflict");
    assert_eq!(conflict["currentVersion"], 2);
    assert_eq!(conflict["versions"], json!({"card:a":2}));
    let mut other = edit("other", "Attempt");
    other["ifMatchVersions"]["card:hidden"] = json!(1);
    let result = s.send(with(s.owner(), &other)).await;
    assert_eq!(result.status(), 409);
    assert_eq!(value(result).await["versions"], json!({"card:a":2}));
    let state: (i64, i64) = sqlx::query_as("SELECT commandSeq,version FROM DesktopProfile,Card")
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(state, (2, 2));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn archiving_last_does_not_invalidate_earlier_receipts_or_grant_new_writes() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin'")
        .execute(db)
        .await?;
    let plan = json!({"commands":[rename(0),{"commandId":"archive","action":{"type":"ARCHIVE_BOARD","at":1}}]});
    let saved = s.send(batch(&s, s.agent(), &plan)).await;
    assert_eq!(saved.status(), 200);
    let expected = value(saved).await;
    let retry = s.send(batch(&s, s.agent(), &plan)).await;
    assert_eq!(retry.status(), 200);
    assert_eq!(value(retry).await, expected);
    assert_eq!(s.send(with(s.owner(), &rename(1))).await.status(), 409);
    assert_eq!(s.send(with(s.agent(), &rename(1))).await.status(), 409);
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(db)
        .await?;
    assert_eq!(s.send(batch(&s, s.agent(), &plan)).await.status(), 403);
    let state:(i64,i64,bool)=sqlx::query_as("SELECT commandSeq,(SELECT count(*) FROM AgentRun),archivedAt IS NOT NULL FROM DesktopProfile,Board").fetch_one(db).await?;
    assert_eq!(state, (2, 1, true));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn rejected_transition_returns_committed_sequence_after_rolling_back_rename() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let cols: Vec<String> = sqlx::query_scalar("SELECT id FROM [Column] ORDER BY position")
        .fetch_all(&s.profile.pool)
        .await?;
    let workflow = json!({"commandId":"setup","action":{"type":"SET_BOARD_WORKFLOW","at":1,
        "workflow":{"schemaVersion":1,"enabled":true,"doneColumnIds":[cols[2]],
            "transitions":[{"id":"start","fromColumnId":cols[0],"toColumnId":cols[1]}]}}});
    assert_eq!(s.send(with(s.owner(), &workflow)).await.status(), 200);
    assert_eq!(
        s.send(with(s.owner(), &add(&s, 0, "a").await))
            .await
            .status(),
        200
    );
    let movement = json!({"commandId":"denied","action":{"type":"MOVE_CARD","cardId":"a","fromColumnId":cols[0],
        "toColumnId":cols[2],"fromIndex":0,"toIndex":0,"at":2}});
    let response = s
        .send(batch(
            &s,
            s.owner(),
            &json!({"commands":[rename(1),movement]}),
        ))
        .await;
    assert_eq!(response.status(), 409);
    let error = value(response).await;
    assert_eq!(error["code"], "workflow_conflict");
    assert_eq!(error["currentVersion"], 2);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT commandSeq FROM DesktopProfile")
            .fetch_one(&s.profile.pool)
            .await?,
        2
    );
    s.close().await;
    Ok(())
}
