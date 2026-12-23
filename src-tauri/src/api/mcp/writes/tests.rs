use super::*;
use crate::api::{
    access_tests::Site,
    create_tests::add,
    mcp::{self, testing::worker},
};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

#[test]
fn utc_dates_require_real_dates_and_a_zone_for_clocks() {
    for (input, expected) in [
        ("2024-02-29", "2024-02-29T00:00:00.000Z"),
        ("2026-01-01T01:02+0230", "2025-12-31T22:32:00.000Z"),
        ("1969-12-31T23:59:59.9998Z", "1969-12-31T23:59:59.999Z"),
        ("2026-12-01t00:00:01.12-01:30", "2026-12-01T01:30:01.120Z"),
    ] {
        assert_eq!(dates::iso(dates::parse(input).unwrap()).unwrap(), expected);
    }
    for bad in [
        "2026-02-29",
        "2024-02-30",
        "2026-01-01T00:00",
        "2026-01-01T01:02:60Z",
        "2026-01-01T00:00+24:00",
    ] {
        assert!(dates::parse(bad).is_err(), "{bad}");
    }
}

#[test]
fn keys_and_batch_receipts_match_the_http_tools() {
    assert_eq!(commands::stable_key("seed", "create"), "seed");
    assert_eq!(
        commands::stable_key("seed", "description"),
        "mcp-dc14547b95af97917caba948d7449a64100b558d5aa40e7a99e693e2fa54"
    );
    assert_eq!(
        commands::entity_id(None, Some("seed"), "create"),
        "mcp-d1eb562035d3a9bd7426c7a2621fea48"
    );
    let reply =
        json!({"results":[{"seq":5,"versions":{"card:c":1}},{"seq":3,"versions":{}}],"runId":"r"});
    assert_eq!(
        commands::fields(&reply, "UPDATE_CARD").unwrap(),
        json!({"seq":5,"runId":"r"})
    );
    let empty = json!({"results":[{"seq":6,"versions":{}},{"seq":7,"versions":{}}]});
    assert_eq!(
        commands::fields(&empty, "UPDATE_EPIC").unwrap_err()["structuredContent"]["code"],
        "no_change"
    );
}

async fn tool(ctx: &Context, name: &str, args: Value) -> Value {
    let params = json!({"name":format!("janosik_{name}"),"arguments":args});
    mcp::call(ctx, &params).await.unwrap()
}

async fn apply(ctx: &Context, name: &str, args: Value) -> Value {
    let mut result = tool(ctx, name, args).await;
    assert_ne!(result["isError"], true, "{name}: {result}");
    result["structuredContent"].take()
}

#[tokio::test]
async fn connections_sharing_a_pat_do_not_share_leases_or_comment_attribution() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let first = worker(&site).await;
    let second = worker(&site).await;
    let col = add(&site, 0, "unused").await["action"]["columnId"].clone();
    let base = json!({"boardId":site.board});
    apply(
        &first,
        "create_card",
        json!({"boardId":site.board,"columnId":col,"cardId":"work","title":"Task"}),
    )
    .await;
    let a = apply(&first, "start_session", base.clone()).await;
    let b = apply(&second, "start_session", base).await;
    assert_ne!(a["resourceId"], b["resourceId"]);
    let card = json!({"boardId":site.board,"cardId":"work"});
    let lease = apply(&first, "claim_card", card.clone()).await;
    for action in ["claim_card", "release_card"] {
        let denied = tool(&second, action, card.clone()).await;
        assert_eq!(denied["isError"], true, "{action}: {denied}");
    }
    let note = apply(
        &second,
        "add_comment",
        json!({"cardId":"work","text":"Follow-up"}),
    )
    .await;
    let author: String = sqlx::query_scalar("SELECT agentSessionId FROM Comment WHERE id=?")
        .bind(note["resourceId"].as_str())
        .fetch_one(&site.profile.pool)
        .await?;
    assert_eq!(b["resourceId"], author);
    let release = json!({"boardId":site.board, "cardId":"work", "expectedVersion":lease["seq"]});
    apply(&first, "release_card", release).await;
    apply(&second, "claim_card", card.clone()).await;
    let current = apply(&second, "get_card", card).await;
    assert_eq!(current["card"]["claimedBySessionId"], b["resourceId"]);
    drop((first, second));
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn move_uses_the_original_generated_id_only_for_the_approved_action() -> Test {
    use crate::api::create_tests::with;
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let create = add(&site, 0, "task").await;
    let done = add(&site, 2, "other").await;
    assert_eq!(site.send(with(site.owner(), &create)).await.status(), 200);
    sqlx::raw_sql(r#"UPDATE Board SET agentPolicy='{"schemaVersion":1,"destructive":"approval","requireApprovalFor":["move_to_done"]}';
        UPDATE ApiToken SET scopePreset='reviewer';"#).execute(&site.profile.pool).await?;
    let mut args =
        json!({"boardId":site.board,"cardId":"task","toColumnId":done["action"]["columnId"]});
    let pending = tool(&ctx, "move_card", args.clone()).await;
    let details = &pending["structuredContent"];
    assert_eq!(details["code"], "approval_required", "{pending}");
    let approval_id = details["approvalId"].as_str().unwrap();
    let mut request = site.owner();
    *request.uri_mut() = format!(
        "/api/v1/boards/{}/approvals/{approval_id}/decision",
        site.board
    )
    .parse()?;
    let decision = json!({"decision":"approve","planHash":details["planHash"]});
    assert_eq!(site.send(with(request, &decision)).await.status(), 200);
    args["approvalId"] = json!(approval_id);
    let mut altered = args.clone();
    altered["expectedVersion"] = json!(1);
    let denied = tool(&ctx, "move_card", altered).await;
    assert_eq!(
        denied["structuredContent"]["code"], "approval_mismatch",
        "{denied}"
    );
    let moved = apply(&ctx, "move_card", args.clone()).await;
    assert_eq!(moved["seq"], 2);
    assert_eq!(moved, apply(&ctx, "move_card", args).await);
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn atomic_creation_replays_the_receipt_and_pins_mixed_edits() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let col = add(&site, 0, "unused").await["action"]["columnId"].clone();
    let mut input = json!({"boardId":site.board,"title":"Fix import","columnId":col,
        "commandId":"seed","expectedVersion":0,"description":"private draft","priority":"high",
        "assigneeId":"another","dueDate":"2026-11-01T09:00+01:00"});
    let denied = tool(&ctx, "create_card", input.clone()).await;
    assert_eq!(denied["isError"], true);
    assert!(!denied.to_string().contains("private draft"));
    input["assigneeId"] = json!(site.profile.owner_id());
    let saved = apply(&ctx, "create_card", input.clone()).await;
    assert_eq!(saved["seq"], 5);
    assert_eq!(saved["issueKey"], "JAN-001");
    assert!(saved["runId"].is_string());
    assert_eq!(apply(&ctx, "create_card", input).await, saved);
    let card = &saved["resourceId"];
    assert_eq!(card, "mcp-d1eb562035d3a9bd7426c7a2621fea48");

    let stale = tool(
        &ctx,
        "update_card",
        json!({"boardId":site.board,"cardId":card,"title":"Overwrite","expectedVersion":0}),
    )
    .await;
    assert_eq!(stale["structuredContent"]["code"], "version_conflict");
    let epic=apply(&ctx,"create_epic",json!({"boardId":site.board,"commandId":"agent-epic","title":"Import","startDate":"2026-11-01"})).await;
    assert_eq!(epic["issueKey"], "EP-1");
    assert_eq!(epic["resourceId"], "mcp-f3f2a33ae6ee79eadd10250bc043259e");
    let patch = json!({"boardId":site.board,"cardId":card,"description":"updated",
        "expectedDescription":"private draft","epicId":epic["resourceId"]});
    let changed = apply(&ctx, "update_card", patch.clone()).await;
    assert_eq!(changed["seq"], 8);
    let rejected = tool(&ctx, "update_card", patch).await;
    assert_eq!(rejected["isError"], true);
    assert!(!rejected.to_string().contains("private draft"));
    let noop = tool(
        &ctx,
        "update_card",
        json!({"boardId":site.board,"cardId":card,"description":"updated"}),
    )
    .await;
    assert_eq!(noop["structuredContent"]["code"], "no_change");
    let (title, epic_id, description): (String, String, String) =
        sqlx::query_as("SELECT title,epicId,description FROM Card")
            .fetch_one(&site.profile.pool)
            .await?;
    assert_eq!(title, "Fix import");
    assert_eq!(epic_id, epic["resourceId"]);
    assert_eq!(description, "updated");
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn done_checks_the_contract_evidence_and_current_token_scope() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let db = &site.profile.pool;
    sqlx::raw_sql("UPDATE Board SET workflow=NULL; UPDATE ApiToken SET trustedCi=1;")
        .execute(db)
        .await?;
    let col = add(&site, 0, "unused").await["action"]["columnId"].clone();
    let done = add(&site, 2, "unused").await["action"]["columnId"].clone();
    apply(
        &ctx,
        "create_card",
        json!({"boardId":site.board,"cardId":"task","columnId":col,"title":"Review"}),
    )
    .await;
    apply(&ctx,"add_checklist",json!({"boardId":site.board,"cardId":"task","checklistId":"list","title":"Definition of Done"})).await;
    apply(&ctx,"add_checklist_item",json!({"boardId":site.board,"cardId":"task","checklistId":"list","itemId":"item","text":"Test"})).await;
    let change = json!({"boardId":site.board,"cardId":"task","toColumnId":done,"commandId":"move"});
    let unchecked = tool(&ctx, "move_card", change.clone()).await;
    assert!(unchecked["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("unchecked"));
    apply(&ctx,"set_checklist_item_done",json!({"boardId":site.board,"cardId":"task","checklistId":"list","itemId":"item","done":true})).await;
    let missing = tool(&ctx, "move_card", change.clone()).await;
    assert!(missing["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("evidence"));
    let evidence = json!({"cardId":"task","kind":"evidence","text":"Tests pass","idempotencyKey":"same-evidence"});
    let comment = apply(&ctx, "add_comment", evidence.clone()).await;
    assert_eq!(apply(&ctx, "add_comment", evidence).await, comment);
    let refused = tool(&ctx, "move_card", change.clone()).await;
    assert_eq!(refused["structuredContent"]["status"], 403);
    sqlx::query("UPDATE ApiToken SET scopePreset='reviewer'")
        .execute(db)
        .await?;
    let receipt = apply(&ctx, "move_card", change.clone()).await;
    assert_eq!(apply(&ctx, "move_card", change).await, receipt);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Command WHERE type='MOVE_CARD'")
            .fetch_one(db)
            .await?,
        1
    );
    apply(
        &ctx,
        "delete_comment",
        json!({"commentId":comment["resourceId"]}),
    )
    .await;
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn copies_use_the_full_order_and_removals_keep_their_authority_checks() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let db = &site.profile.pool;
    let col = add(&site, 0, "unused").await["action"]["columnId"].clone();
    let base = json!({"boardId":site.board,"cardId":"source","columnId":col,"title":"Source"});
    apply(&ctx, "create_card", base).await;
    let duplicate = json!({"boardId":site.board,"cardId":"source","idempotencyKey":"token-123"});
    let saved = apply(&ctx, "duplicate_card", duplicate.clone()).await;
    assert_eq!(saved["resourceId"], "mcp-fdfa1db916f94e4859da9429d67429ce");
    assert_eq!(apply(&ctx, "duplicate_card", duplicate).await, saved);
    let mut link = json!({"boardId":site.board,"cardId":"source","targetCardId":saved["resourceId"],"linkType":"blocks"});
    apply(&ctx, "add_card_link", link.clone()).await;
    link.as_object_mut().unwrap().remove("linkType");
    apply(&ctx, "remove_card_link", link).await;
    let duplicate_col = json!({"boardId":site.board,"columnId":col,"title":"Copy"});
    apply(&ctx, "duplicate_column", duplicate_col).await;
    let copied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM Card k JOIN [Column] c ON k.columnId=c.id WHERE c.title='Copy'",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(copied, 2);
    let deletion = json!({"boardId":site.board,"cardId":"source","commandId":"erase"});
    let denied = tool(&ctx, "delete_card", deletion.clone()).await;
    assert_eq!(denied["isError"], true);
    let mut forged = deletion;
    forged["approvalId"] = json!("fabricated");
    let denied = tool(&ctx, "delete_card", forged).await;
    assert_eq!(denied["isError"], true);
    assert!(matches!(
        denied["structuredContent"]["status"].as_i64(),
        Some(403 | 404 | 409)
    ));
    sqlx::query("UPDATE ApiToken SET scopePreset='observer'")
        .execute(db)
        .await?;
    let denied = tool(
        &ctx,
        "set_card_priority",
        json!({"boardId":site.board,"cardId":"source","priority":"blocker"}),
    )
    .await;
    assert_eq!(denied["structuredContent"]["status"], 403);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Card WHERE deletedAt IS NULL")
            .fetch_one(db)
            .await?,
        4
    );
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn field_tools_round_trip_through_the_catalog_and_real_writer() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let db = &site.profile.pool;
    sqlx::raw_sql(
        "UPDATE Board SET workflow=NULL,agentPolicy=NULL;
         UPDATE ApiToken SET scopePreset='admin',trustedCi=1;",
    )
    .execute(db)
    .await?;
    // A nonempty receipt proves each mapping changed the store. Read back
    // the resulting card before exercising the destructive tools.
    for (name, mut args) in [
        ("rename_board", json!({"title":"Roadmap"})),
        ("create_column", json!({"columnId":"work","title":"Work"})),
        (
            "rename_column",
            json!({"columnId":"work","title":"In progress"}),
        ),
        ("move_column", json!({"columnId":"work","position":1})),
        (
            "set_column_wip_limit",
            json!({"columnId":"work","wipLimit":3}),
        ),
        (
            "set_column_accent",
            json!({"columnId":"work","accent":{"type":"color","value":"blue"}}),
        ),
        (
            "create_label",
            json!({"labelId":"tag","name":"Backend","color":"red"}),
        ),
        ("rename_label", json!({"labelId":"tag","name":"API"})),
        ("set_label_color", json!({"labelId":"tag","color":"green"})),
        ("create_epic", json!({"epicId":"ep","title":"First"})),
        (
            "update_epic",
            json!({"epicId":"ep","title":"Renamed","status":"completed"}),
        ),
        (
            "create_card",
            json!({"columnId":"work","cardId":"one","title":"B"}),
        ),
        (
            "create_card",
            json!({"columnId":"work","cardId":"two","title":"A","position":1}),
        ),
        ("sort_column", json!({"columnId":"work","sortBy":"title"})),
        ("archive_card", json!({"cardId":"one"})),
        ("unarchive_card", json!({"cardId":"one","columnId":"work"})),
        (
            "set_card_label",
            json!({"cardId":"one","labelId":"tag","on":true}),
        ),
        (
            "set_card_assignee",
            json!({"cardId":"one","assigneeId":site.profile.owner_id()}),
        ),
        (
            "set_card_priority",
            json!({"cardId":"one","priority":"blocker"}),
        ),
        (
            "set_card_task_spec",
            json!({"cardId":"one","acceptanceCriteria":["works"]}),
        ),
        (
            "set_card_due_date",
            json!({"cardId":"one","dueDate":"2027-01-01"}),
        ),
        (
            "set_card_cover",
            json!({"cardId":"one","cover":{"type":"color","value":"blue"}}),
        ),
        (
            "add_checklist",
            json!({"cardId":"one","checklistId":"list","title":"Test"}),
        ),
        (
            "rename_checklist",
            json!({"cardId":"one","checklistId":"list","title":"Checks"}),
        ),
        (
            "add_checklist_item",
            json!({"cardId":"one","checklistId":"list","itemId":"step","text":"First"}),
        ),
        (
            "rename_checklist_item",
            json!({"cardId":"one","checklistId":"list","itemId":"step","text":"Verify"}),
        ),
    ] {
        args["boardId"] = json!(site.board);
        assert!(apply(&ctx, name, args).await["seq"].is_number(), "{name}");
    }
    let context = ctx
        .get(&format!("/boards/{}/cards/one/context", site.board))
        .await
        .unwrap();
    let card = &context["card"];
    assert_eq!(card["labelIds"], json!(["tag"]));
    assert_eq!(card["acceptanceCriteria"], json!(["works"]));
    assert_eq!(card["checklists"][0]["items"][0]["text"], "Verify");
    assert_eq!(card["assigneeId"], site.profile.owner_id());
    assert_eq!(card["cover"]["value"], "blue");
    assert_eq!(card["dueDate"], 1_798_761_600_000_i64);
    sqlx::query("INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,uploadedByTokenId)
                 VALUES('file','one',?,'proof.txt','private.txt','text/plain',1,?,'token')")
        .bind(&site.board).bind(site.profile.owner_id()).execute(db).await?;
    apply(&ctx, "delete_attachment", json!({"attachmentId":"file"})).await;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT deletedAt IS NOT NULL FROM Attachment WHERE id='file'"
        )
        .fetch_one(db)
        .await?
    );
    for (name, mut args) in [
        (
            "delete_checklist_item",
            json!({"cardId":"one","checklistId":"list","itemId":"step"}),
        ),
        (
            "delete_checklist",
            json!({"cardId":"one","checklistId":"list"}),
        ),
        ("delete_label", json!({"labelId":"tag"})),
        ("delete_epic", json!({"epicId":"ep"})),
        ("delete_card", json!({"cardId":"one"})),
        ("clear_column", json!({"columnId":"work"})),
        ("delete_column", json!({"columnId":"work"})),
        ("archive_board", json!({})),
        ("unarchive_board", json!({})),
    ] {
        args["boardId"] = json!(site.board);
        assert!(apply(&ctx, name, args).await["seq"].is_number(), "{name}");
    }
    drop(ctx);
    site.close().await;
    Ok(())
}
