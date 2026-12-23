use crate::api::{
    access_tests::Site,
    create_tests::{add, with},
};
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request},
};
use serde_json::{json, Value};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

async fn call(s: &Site, mut req: Request<Body>, route: &str, data: Value, status: u16) -> Value {
    *req.uri_mut() = format!("/api/v1/boards/{}/{route}", s.board)
        .parse()
        .unwrap();
    if data.is_null() {
        *req.method_mut() = Method::GET;
        *req.body_mut() = Body::empty();
    } else {
        req = with(req, &data);
    }
    let response = s.send(req).await;
    let code = response.status();
    let run = response.headers().get("x-run-id").cloned();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let body: Value =
        serde_json::from_slice(&bytes).unwrap_or_else(|_| panic!("{route} {code}: {bytes:?}"));
    assert_eq!(code, status, "{route}: {body}");
    if route.ends_with("/revert") && code.is_success() && body["dryRun"] != true {
        assert_eq!(run.unwrap().to_str().unwrap(), body["run"]["id"]);
    } else if route.starts_with("runs") {
        assert!(run.is_none());
    }
    body
}

async fn batch(s: &Site, key: &str, commands: Vec<Value>) -> String {
    let data = call(
        s,
        s.agent(),
        "commands/batch",
        json!({"clientRunId":key,"commands":commands}),
        200,
    )
    .await;
    data["runId"].as_str().unwrap().to_owned()
}

fn edit(id: &str, title: &str) -> Value {
    json!({"commandId":id,"action":{"type":"UPDATE_CARD","cardId":"a","title":title,"at":1}})
}

#[tokio::test]
async fn rollback_never_deletes_comments_added_after_run_created_a_card() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&s.profile.pool)
        .await?;
    let run = batch(&s, "create-card", vec![add(&s, 0, "a").await]).await;
    let route = format!("runs/{run}/revert");
    let dry = json!({"dryRun":true});
    assert_eq!(
        call(&s, s.owner(), &route, dry.clone(), 200).await["canRevert"],
        true
    );
    let mut comment = with(s.owner(), &json!({"text":"Owner work after the run"}));
    *comment.uri_mut() = "/api/v1/cards/a/comments".parse()?;
    assert_eq!(s.send(comment).await.status(), 201);
    let preview = call(&s, s.owner(), &route, dry, 200).await;
    assert_eq!(preview["canRevert"], false);
    assert_eq!(preview["conflicts"][0]["reason"], "dependent_state_changed");
    call(
        &s,
        s.owner(),
        &route,
        json!({"commandId":"leave-comment-alone"}),
        409,
    )
    .await;
    let text: String =
        sqlx::query_scalar("SELECT text FROM Comment WHERE cardId='a' AND deletedAt IS NULL")
            .fetch_one(&s.profile.pool)
            .await?;
    assert_eq!(text, "Owner work after the run");
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn preview_rechecks_the_archive_gate_and_distinguishes_a_missing_version_zero_column() -> Test
{
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1")
        .execute(db)
        .await?;
    let id =
        sqlx::query_scalar::<_, String>("SELECT id FROM [Column] WHERE position=0 AND version=0")
            .fetch_one(db)
            .await?;
    let mv = json!({"commandId":"move","action":{"type":"MOVE_COLUMN","columnId":id,"fromIndex":0,"toIndex":1,"at":1}});
    let run = batch(&s, "column-order", vec![mv]).await;
    let route = format!("runs/{run}/revert");
    let dry = json!({"dryRun":true});
    assert_eq!(
        call(&s, s.owner(), &route, dry.clone(), 200).await["canRevert"],
        true
    );
    sqlx::query("UPDATE Board SET archivedAt=123")
        .execute(db)
        .await?;
    let denied = call(&s, s.owner(), &route, dry.clone(), 200).await;
    assert_eq!(denied["canRevert"], false);
    assert_eq!(denied["conflicts"][0]["reason"], "archived");
    sqlx::query("UPDATE Board SET archivedAt=NULL")
        .execute(db)
        .await?;
    sqlx::query("DELETE FROM [Column] WHERE id=?")
        .bind(&id)
        .execute(db)
        .await?;
    let missing = call(&s, s.owner(), &route, dry, 200).await;
    assert_eq!(missing["canRevert"], false);
    assert_eq!(missing["conflicts"][0]["touch"], format!("column:{id}"));
    assert_eq!(missing["conflicts"][0]["reason"], "missing");
    call(
        &s,
        s.owner(),
        &route,
        json!({"commandId":"change-order"}),
        409,
    )
    .await;
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn expired_snapshots_intervening_edits_and_repeated_timestamps() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(db)
        .await?;
    call(&s, s.owner(), "commands", add(&s, 0, "a").await, 200).await;
    let first = batch(&s, "card-edit-1", vec![edit("first", "First")]).await;
    let second = batch(&s, "card-edit-2", vec![edit("second", "Second")]).await;
    sqlx::query("UPDATE AgentRun SET createdAt=100")
        .execute(db)
        .await?;
    let page = call(
        &s,
        s.agent(),
        "runs?from=100&to=100&limit=1",
        Value::Null,
        200,
    )
    .await;
    let key = page[0]["id"].as_str().unwrap();
    assert_eq!(key, std::cmp::max(&first, &second));
    let next = call(
        &s,
        s.agent(),
        &format!("runs?cursor={key}&limit=1"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(next[0]["id"], *std::cmp::min(&first, &second));
    call(&s, s.agent(), "runs?limit=101", Value::Null, 400).await;
    call(&s, s.agent(), "runs?cursor=unknown", Value::Null, 404).await;
    call(&s, s.agent(), "runs/unknown", Value::Null, 404).await;
    let route = format!("runs/{first}/revert");
    let plan = call(&s, s.agent(), &route, json!({"dryRun":true}), 200).await;
    assert_eq!(plan["canRevert"], false);
    assert_eq!(plan["conflicts"][0]["touch"], "card:a");
    assert_eq!(plan["conflicts"][0]["reason"], "version_changed");
    let declined = call(
        &s,
        s.owner(),
        &route,
        json!({"commandId":"my-revert-1"}),
        409,
    )
    .await;
    assert_eq!(declined["conflicts"], plan["conflicts"]);
    sqlx::query("DELETE FROM CommandPreimage WHERE commandId='second'")
        .execute(db)
        .await?;
    let route = format!("runs/{second}/revert");
    for data in [json!({"dryRun":true}), json!({"commandId":"my-revert-2"})] {
        let failed = call(&s, s.owner(), &route, data, 409).await;
        assert_eq!(failed["code"], "run_expired");
    }
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT title FROM Card WHERE id='a'")
            .fetch_one(db)
            .await?,
        "Second"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM AgentRun")
            .fetch_one(db)
            .await?,
        2
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_destructive_single_retains_the_original_undo_snapshot_and_key() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1")
        .execute(db)
        .await?;
    let saved = call(&s, s.owner(), "commands", add(&s, 0, "a").await, 200).await;
    let delete = json!({"commandId":"remove","action":{"type":"DELETE_CARD","cardId":"a","at":1}});
    let receipt = call(&s, s.agent(), "commands", delete, 200).await;
    let route = format!("runs/{}/revert", receipt["runId"].as_str().unwrap());
    let result = call(&s, s.owner(), &route, json!({"commandId":"restore-1"}), 200).await;
    assert_eq!(result["commands"][0]["action"]["type"], "RESTORE_CARD");
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT issueKey FROM Card WHERE id='a' AND deletedAt IS NULL"
        )
        .fetch_one(db)
        .await?,
        saved["issueKeys"]["a"]
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn reverse_in_sequence_owner_only_and_retry_the_same_receipt() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin'")
        .execute(db)
        .await?;
    call(&s, s.owner(), "commands", add(&s, 0, "a").await, 200).await;
    call(&s, s.owner(), "commands", edit("setup", "Before"), 200).await;
    let id = batch(
        &s,
        "card-edit-1",
        vec![edit("first", "First"), edit("second", "Second")],
    )
    .await;
    let route = format!("runs/{id}");
    let list = call(
        &s,
        s.agent(),
        "runs?kind=batch&apiTokenId=token&status=applied&clientRunId=card-edit-1",
        Value::Null,
        200,
    )
    .await;
    assert_eq!(list[0]["id"], id);
    assert_eq!(
        list[0]["commandSummary"]["actionTypes"],
        json!(["UPDATE_CARD"])
    );
    assert!(list[0].get("preimages").is_none());
    let owner = call(&s, s.owner(), &route, Value::Null, 200).await;
    assert_eq!(owner["commands"][1]["action"]["title"], "Second");
    assert!(owner["preimages"]["first"]["entities"].is_array());
    assert!(owner["preimages"]["first"].get("inverse").is_none());
    let pat = call(&s, s.agent(), &route, Value::Null, 200).await;
    assert_eq!(pat["preimages"], json!({}));
    let revert = format!("{route}/revert");
    let preview = format!("{revert}/preview");
    let plan = call(&s, s.owner(), &preview, json!({}), 200).await;
    assert_eq!(plan["canRevert"], true, "{plan}");
    assert_eq!(plan["diff"]["commands"][0]["action"]["title"], "First");
    assert_eq!(plan["diff"]["commands"][1]["action"]["title"], "Before");
    let dry = call(&s, s.agent(), &revert, json!({"dryRun":true}), 200).await;
    assert!(dry.get("diff").is_none());
    assert_eq!(dry["canRevert"], true);
    let request = json!({"commandId":"undo-01"});
    call(&s, s.agent(), &revert, request.clone(), 403).await;
    call(&s, s.owner(), &revert, json!({}), 400).await;
    let result = call(&s, s.owner(), &revert, request.clone(), 200).await;
    assert_eq!(result["run"]["revertsRunId"], id);
    assert_eq!(result["run"]["kind"], "revert");
    assert_eq!(result["commands"][0]["actorType"], "human");
    assert_eq!(result["commands"][1]["action"]["title"], "Before");
    assert_eq!(result, call(&s, s.owner(), &revert, request, 200).await);
    call(&s, s.owner(), &revert, json!({"commandId":"fresh-01"}), 409).await;
    assert_eq!(
        call(&s, s.owner(), &route, Value::Null, 200).await["run"]["status"],
        "reverted"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT title FROM Card WHERE id='a'")
            .fetch_one(db)
            .await?,
        "Before"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Activity WHERE type='run_reverted'")
            .fetch_one(db)
            .await?,
        1
    );
    s.close().await;
    Ok(())
}
