use crate::api::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{
    body::Body,
    http::{Method, Request},
    response::Response,
};
use serde_json::{json, Value};
use tempfile::tempdir;

async fn call(
    site: &Site,
    agent: bool,
    path: &str,
    body: &Value,
    id: Option<&str>,
    status: u16,
) -> Value {
    let mut request: Request<Body> = if agent { site.agent() } else { site.owner() };
    *request.uri_mut() = format!("/api/v1/boards/{}/{}", site.board, path)
        .parse()
        .unwrap();
    if let Some(id) = id {
        request
            .headers_mut()
            .insert("x-approval-id", id.parse().unwrap());
    }
    if body.is_null() {
        *request.method_mut() = Method::GET;
        *request.body_mut() = Body::empty();
    } else {
        request = with(request, body);
    }
    let response: Response = site.send(request).await;
    let actual = response.status();
    let data = value(response).await;
    assert_eq!(actual, status, "{path}: {data}");
    data
}

#[tokio::test]
async fn done_approval_is_bound_to_actor_plan_and_current_scope(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let create = add(&site, 0, "task").await;
    let done = add(&site, 2, "other").await;
    assert_eq!(site.send(with(site.owner(), &create)).await.status(), 200);
    sqlx::raw_sql(r#"UPDATE Board SET agentPolicy='{"schemaVersion":1,"destructive":"approval","requireApprovalFor":["move_to_done"]}';
        UPDATE ApiToken SET scopePreset='reviewer';"#).execute(&site.profile.pool).await?;
    let action = json!({"commandId":"move","ifMatchVersions":{"card:task":1},
        "action":{"type":"MOVE_CARD","cardId":"task","fromColumnId":create["action"]["columnId"],
        "toColumnId":done["action"]["columnId"],"fromIndex":0,"toIndex":0,"at":2}});
    let pending = call(&site, true, "commands", &action, None, 409).await;
    assert_eq!(pending["code"], "approval_required");
    let id = pending["approvalId"].as_str().unwrap();
    let path = format!("approvals/{id}/decision");
    let decision = json!({"decision":"approve","planHash":pending["planHash"]});
    assert_eq!(
        call(&site, true, &path, &decision, None, 403).await["code"],
        "pat_forbidden"
    );
    assert_eq!(
        call(&site, false, &path, &decision, None, 200).await["status"],
        "approved"
    );
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&site.profile.pool)
        .await?;
    assert_eq!(
        call(&site, true, "commands", &action, Some(id), 403).await["code"],
        "scope_denied"
    );
    sqlx::query("UPDATE ApiToken SET scopePreset='reviewer'")
        .execute(&site.profile.pool)
        .await?;
    let mut altered = action.clone();
    altered["action"]["toIndex"] = json!(1);
    assert_eq!(
        call(&site, true, "commands", &altered, Some(id), 409).await["code"],
        "approval_mismatch"
    );
    let receipt = call(&site, true, "commands", &action, Some(id), 200).await;
    assert!(receipt["runId"].is_string());
    assert_eq!(
        receipt,
        call(&site, true, "commands", &action, Some(id), 200).await
    );
    let status = call(
        &site,
        false,
        &format!("approvals/{id}"),
        &Value::Null,
        None,
        200,
    )
    .await;
    assert_eq!(status["status"], "consumed");
    assert_eq!(status["runId"], receipt["runId"]);
    let state: (i64,i64,i64) = sqlx::query_as(
        "SELECT commandSeq,(SELECT count(*) FROM Command),(SELECT count(*) FROM AgentRun) FROM DesktopProfile",
    ).fetch_one(&site.profile.pool).await?;
    assert_eq!(state, (2, 2, 1));
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn preview_never_allocates_and_hash_pins_plan_apply() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&site.profile.pool)
        .await?;
    let mut card = add(&site, 0, "planned").await;
    card["action"].as_object_mut().unwrap().remove("at");
    card["action"].as_object_mut().unwrap().remove("boardId");
    let plan = json!({"commands":[card]});
    let preview = call(&site, true, "plans", &plan, None, 200).await;
    assert_eq!(preview["dryRun"], true);
    assert_eq!(preview["canApply"], true);
    assert_eq!(preview["cardCreates"], 1);
    assert!(preview["diff"]
        .as_array()
        .unwrap()
        .iter()
        .any(|change| change["touch"] == "card:planned" && change["kind"] == "create"));
    let counts: (i64,i64,i64) = sqlx::query_as(
        "SELECT commandSeq,(SELECT count(*) FROM Card),(SELECT count(*) FROM AgentRun) FROM DesktopProfile",
    ).fetch_one(&site.profile.pool).await?;
    assert_eq!(counts, (0, 0, 0));
    let mut apply = plan.clone();
    apply["planHash"] = preview["planHash"].clone();
    apply["clientRunId"] = json!("one-plan");
    let mut changed = apply.clone();
    changed["commands"][0]["action"]["title"] = json!("different");
    assert_eq!(
        call(&site, true, "plans/apply", &changed, None, 409).await["code"],
        "approval_mismatch"
    );
    let applied = call(&site, true, "plans/apply", &apply, None, 200).await;
    assert_eq!(applied["planHash"], preview["planHash"]);
    assert_eq!(applied["results"][0]["issueKeys"]["planned"], "JAN-001");
    assert_eq!(
        applied,
        call(&site, true, "plans/apply", &apply, None, 200).await
    );
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn replay_cannot_attach_a_plan_hash_to_different_committed_work(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&site.profile.pool)
        .await?;
    let rename =
        |id, title| json!({"commandId":id,"action":{"type":"RENAME_BOARD","title":title,"at":1}});
    let a = rename("a", "First");
    let b = rename("b", "Second");
    let first = call(
        &site,
        true,
        "commands/batch",
        &json!({"commands":[a,b]}),
        None,
        200,
    )
    .await;
    for mut proposal in [json!({"commands":[b,a]}), json!({"commands":[a]})] {
        let preview = call(&site, true, "plans", &proposal, None, 200).await;
        assert_eq!(preview["canApply"], false);
        proposal["planHash"] = preview["planHash"].clone();
        assert_eq!(
            call(&site, true, "plans/apply", &proposal, None, 409).await["code"],
            "run_conflict"
        );
    }
    let stored: (String, Option<String>) =
        sqlx::query_as("SELECT kind,planHash FROM AgentRun WHERE id=?")
            .bind(first["runId"].as_str())
            .fetch_one(&site.profile.pool)
            .await?;
    assert_eq!(stored, ("batch".into(), None));
    site.close().await;
    Ok(())
}
