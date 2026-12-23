use crate::api::{
    access_tests::Site,
    create_tests::add,
    mcp::{self, testing::worker, Context},
};
use serde_json::{json, Value};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

async fn tool(ctx: &Context, name: &str, mut args: Value) -> Result<Value, Value> {
    if name != "add_comment" {
        args["boardId"] = json!(ctx.principal.board_filter().unwrap());
    }
    let params = json!({"name":format!("janosik_{name}"),"arguments":args});
    let mut reply = mcp::call(ctx, &params).await.unwrap();
    let data = reply["structuredContent"].take();
    if reply["isError"] == true {
        Err(data)
    } else {
        Ok(data)
    }
}

async fn read(ctx: &Context, args: Value) -> Value {
    tool(ctx, "get_board", args).await.unwrap()
}

#[tokio::test]
async fn scoped_reads_keep_board_wide_wip_and_walk_active_cards_before_the_archive() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1 WHERE id='token'")
        .execute(&site.profile.pool)
        .await?;
    let a = add(&site, 0, "unused").await["action"]["columnId"].clone();
    let b = add(&site, 1, "unused").await["action"]["columnId"].clone();
    for (name, args) in [
        ("set_column_wip_limit", json!({"columnId":a,"wipLimit":4})),
        (
            "create_epic",
            json!({"epicId":"ep","title":"Import","description":"Scope"}),
        ),
        (
            "create_card",
            json!({"columnId":a,"cardId":"one","epicId":"ep","title":"First","description":"Notes"}),
        ),
        (
            "add_checklist",
            json!({"cardId":"one","checklistId":"list","title":"Tasks"}),
        ),
        (
            "create_card",
            json!({"columnId":a,"cardId":"two","title":"Second","position":1}),
        ),
        (
            "create_card",
            json!({"columnId":b,"cardId":"three","epicId":"ep","title":"Third"}),
        ),
        (
            "create_card",
            json!({"columnId":b,"cardId":"old","epicId":"ep","title":"Archived"}),
        ),
        ("archive_card", json!({"cardId":"old"})),
    ] {
        tool(&ctx, name, args).await.unwrap();
    }

    let full = read(&ctx, json!({})).await;
    let board = &full["board"];
    assert_eq!(board["cards"].as_object().unwrap().len(), 3);
    assert!(board["cards"].get("old").is_none());
    assert_eq!(board["cards"]["one"]["description"], "Notes");
    assert_eq!(board["cards"]["one"]["checklists"][0]["id"], "list");
    assert_eq!(board["epics"][0]["description"], "Scope");

    let mut scope = json!({"columnId":a,"epicId":"ep","include_archived":true,"detail":"summary"});
    let summary = read(&ctx, scope.clone()).await;
    assert_eq!(summary["seq"], full["seq"]);
    assert_eq!(
        summary["columnWip"][a.as_str().unwrap()],
        json!({"current":2,"limit":4})
    );
    let board = &summary["board"];
    assert_eq!(board["columns"].as_array().unwrap().len(), 1);
    assert_eq!(board["columns"][0]["cardIds"], json!(["one"]));
    assert_eq!(board["cards"].as_object().unwrap().len(), 2);
    assert_eq!(board["cards"]["old"]["archived"], true);
    assert_eq!(board["cards"]["one"]["descriptionChars"], 5);
    assert!(board["cards"]["one"].get("description").is_none());
    assert!(board["cards"]["one"].get("checklists").is_none());
    assert!(board["epics"][0].get("description").is_none());
    assert_eq!(board["epics"][0]["progress"]["total"], 2);

    scope["limit"] = json!(1);
    let first = read(&ctx, scope.clone()).await;
    assert_eq!(first["board"]["columns"][0]["count"], 2);
    assert_eq!(first["board"]["columns"][1]["count"], 1);
    assert_eq!(first["cards"][0]["id"], "one");
    assert_eq!(first["page"]["total"], 2);
    assert_eq!(first["page"]["count"], 1);
    assert_eq!(first["page"]["has_more"], true);
    assert!(first["page"]["next_cursor"].is_string());
    scope["cursor"] = first["page"]["next_cursor"].clone();
    for (key, value) in [("columnId", b), ("include_archived", json!(false))] {
        let mut changed = scope.clone();
        changed[key] = value;
        let err = tool(&ctx, "get_board", changed).await.unwrap_err();
        assert_eq!(err["code"], "invalid_cursor");
        assert_eq!(err["retryable"], false);
    }
    scope["limit"] = json!(3);
    scope["detail"] = json!("full");
    let last = read(&ctx, scope).await;
    assert_eq!(last["cards"][0]["id"], "old");
    assert!(last["cards"][0]["archivedAt"].is_number());
    assert_eq!(last["page"]["detail"], "full");
    assert_eq!(last["page"]["has_more"], false);
    assert_eq!(last["page"].get("next_cursor"), Some(&Value::Null));
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn reduced_page_cursors_track_commands_comments_and_current_credentials() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let col = add(&site, 0, "unused").await["action"]["columnId"].clone();
    tool(
        &ctx,
        "create_card",
        json!({"columnId":col,"cardId":"big","title":"Document","description":"x".repeat(30_000)}),
    )
    .await
    .unwrap();
    tool(
        &ctx,
        "create_card",
        json!({"columnId":col,"cardId":"next","title":"Second","position":1}),
    )
    .await
    .unwrap();
    let args = json!({"limit":1,"response_format":"json"});
    let first = read(&ctx, args.clone()).await;
    assert_eq!(first["page"]["reduced_card_ids"], json!(["big"]));
    assert_eq!(first["cards"][0]["id"], "big");
    assert_eq!(first["cards"][0]["descriptionChars"], 30_000);
    assert!(first["cards"][0].get("description").is_none());
    let next = |page: &Value| json!({"cursor":page["page"]["next_cursor"]});
    assert_eq!(read(&ctx, next(&first)).await["cards"][0]["id"], "next");

    tool(
        &ctx,
        "update_card",
        json!({"cardId":"next","title":"Changed"}),
    )
    .await
    .unwrap();
    let stale = tool(&ctx, "get_board", next(&first)).await.unwrap_err();
    assert_eq!(stale["code"], "version_conflict");
    let second = read(&ctx, args.clone()).await;
    assert_ne!(second["seq"], first["seq"]);
    tool(
        &ctx,
        "add_comment",
        json!({"cardId":"next","text":"Reviewed"}),
    )
    .await
    .unwrap();
    let stale = tool(&ctx, "get_board", next(&second)).await.unwrap_err();
    assert_eq!(stale["code"], "version_conflict");
    let fresh = read(&ctx, args).await;
    assert_eq!(fresh["seq"], second["seq"]);

    sqlx::query("UPDATE ApiToken SET tokenHash=? WHERE id='token'")
        .bind("f".repeat(64))
        .execute(&site.profile.pool)
        .await?;
    let denied = tool(&ctx, "get_board", next(&fresh)).await.unwrap_err();
    assert_eq!(denied["status"], 403);
    drop(ctx);
    site.close().await;
    Ok(())
}
