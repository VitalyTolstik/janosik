use super::*;
use crate::api::{
    access_tests::Site,
    create_tests::{add, with},
};
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request},
};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn route(mut request: Request<Body>, method: Method, path: &str) -> Request<Body> {
    *request.uri_mut() = format!("/api/v1/{path}").parse().unwrap();
    *request.method_mut() = method;
    *request.body_mut() = Body::empty();
    request
}

async fn checked(s: &Site, request: Request<Body>, expected: u16) -> Value {
    let response = s.send(request).await;
    let status = response.status();
    let data = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(status, expected, "{value}");
    value
}

async fn upload_text(s: &Site, query: &str) -> String {
    let mut upload = route(
        s.owner(),
        Method::POST,
        &format!("cards/a/attachments{query}"),
    );
    upload.headers_mut().insert(
        header::CONTENT_TYPE,
        "multipart/form-data; boundary=TEST".parse().unwrap(),
    );
    *upload.body_mut() = Body::from(concat!(
        "--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\n",
        "Content-Type: text/plain\r\n\r\nlocal notes\r\n--TEST--\r\n"
    ));
    checked(s, upload, 201).await["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn board_creation_uses_shared_plans_local_dates_and_a_scoped_retry_key() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let create = |body: Value| {
        let mut req = with(route(s.owner(), Method::POST, "boards"), &body);
        req.headers_mut()
            .insert("idempotency-key", "create-1".parse().unwrap());
        req
    };
    let body = json!({"title":"  New  ","template":"sprint","templateLocale":"ru",
        "templateDate":"2028-02-29","templateUtcOffsetMinutes":180});
    checked(
        &s,
        with(route(s.agent(), Method::POST, "boards"), &body),
        403,
    )
    .await;
    checked(
        &s,
        create(json!({"title":"A","template":"sprint","templateDate":"2027-02-29"})),
        400,
    )
    .await;
    checked(&s, create(json!({"title":"A","templateLocale":"ru"})), 400).await;
    checked(&s, create(json!({"title":"A","actor":"spoof"})), 400).await;
    let board = checked(&s, create(body.clone()), 201).await;
    assert_eq!(board["title"], "New");
    assert_eq!(checked(&s, create(body), 201).await, board);
    checked(&s, create(json!({"title":"Another"})), 409).await;
    let id = board["id"].as_str().unwrap();
    let cards = board["cards"].as_object().unwrap();
    assert!(cards.values().all(|c| c["issueKey"].is_string()));
    assert!(cards.values().any(|c| c["dueDate"]
        .as_i64()
        .is_some_and(|at| at % 86_400_000 == 9 * 3_600_000)));
    let card = cards
        .values()
        .find(|c| c["labelIds"][0].is_string())
        .unwrap();
    let label = card["labelIds"][0].as_str().unwrap();
    let path = format!("boards/{id}/labels/{label}/assignments");
    let rows = checked(&s, route(s.owner(), Method::GET, &path), 200).await;
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["cardId"] == card["id"]
            && x["index"] == 0
            && x["updatedAt"] == card["updatedAt"]));
    let foreign = format!("boards/{}/labels/{label}/assignments", s.board);
    checked(&s, route(s.agent(), Method::GET, &foreign), 404).await;
    let empty = checked(
        &s,
        with(
            route(s.owner(), Method::POST, "boards"),
            &json!({"title":"Empty"}),
        ),
        201,
    )
    .await;
    assert_eq!(empty["columns"], json!([]));
    let starter = checked(
        &s,
        with(
            route(s.owner(), Method::POST, "boards"),
            &json!({"title":"Starter","template":"starter"}),
        ),
        201,
    )
    .await;
    assert_eq!(starter["columns"].as_array().unwrap().len(), 3);
    assert_eq!(starter["cards"].as_object().unwrap().len(), 1);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn restore_uses_real_preimages_and_soft_delete_is_owner_only() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let base = format!("boards/{}", s.board);
    let list = format!("{base}/deleted");
    let restore = format!("{list}/cards/a/restore");
    let add = add(&s, 0, "a").await;
    let column = add["action"]["columnId"].as_str().unwrap();
    let column_restore = format!("{list}/columns/{column}/restore");
    let remove =
        |key: &str, action: Value| with(s.owner(), &json!({"commandId":key,"action":action}));
    checked(&s, with(s.owner(), &add), 200).await;
    checked(
        &s,
        remove("del", json!({"type":"DELETE_CARD","cardId":"a","at":1})),
        200,
    )
    .await;
    checked(&s, route(s.agent(), Method::GET, &list), 403).await;
    checked(&s, route(s.agent(), Method::POST, &restore), 403).await;
    let deleted = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    assert_eq!(deleted["items"][0]["id"], "a");
    assert_eq!(deleted["items"][0]["type"], "cards");
    for _ in 0..2 {
        checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Command WHERE type='RESTORE_CARD'")
            .fetch_one(db)
            .await?,
        1
    );
    checked(
        &s,
        remove(
            "remove-column",
            json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        ),
        200,
    )
    .await;
    let deleted = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    assert_eq!(deleted["items"].as_array().unwrap().len(), 1);
    assert_eq!(deleted["items"][0]["type"], "columns");
    checked(&s, route(s.owner(), Method::POST, &restore), 409).await;
    checked(&s, route(s.owner(), Method::POST, &column_restore), 200).await;
    assert_eq!(
        checked(&s, route(s.owner(), Method::GET, &list), 200).await["items"],
        json!([])
    );
    sqlx::query("UPDATE Card SET deletedAt=1 WHERE id='a'")
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 410).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin' WHERE id='token'")
        .execute(db)
        .await?;
    checked(&s, route(s.agent(), Method::DELETE, &base), 403).await;
    checked(&s, route(s.owner(), Method::DELETE, &base), 200).await;
    checked(&s, route(s.owner(), Method::GET, &base), 404).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT deletedAt FROM Card WHERE id='a'")
            .fetch_one(db)
            .await?,
        1
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT revokedAt IS NOT NULL FROM ApiToken WHERE id='token'"
        )
        .fetch_one(db)
        .await?
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn owner_can_delete_an_archived_board_without_reopening_it() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let start = add(&s, 0, "archive-card").await;
    checked(&s, with(s.owner(), &start), 200).await;

    let archive = json!({"commandId":"archive","action":{"type":"ARCHIVE_BOARD","at":1}});
    checked(&s, with(s.owner(), &archive), 200).await;
    let edit =
        json!({"commandId":"edit","action":{"type":"RENAME_BOARD","title":"Changed","at":2}});
    assert_eq!(
        checked(&s, with(s.owner(), &edit), 409).await["code"],
        "board_archived"
    );

    let path = format!("boards/{}", s.board);
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1 WHERE id='token'")
        .execute(&s.profile.pool)
        .await?;
    checked(&s, route(s.agent(), Method::DELETE, &path), 403).await;
    checked(&s, route(s.owner(), Method::DELETE, &path), 200).await;
    checked(&s, route(s.owner(), Method::GET, &path), 404).await;
    let state: (bool, bool) = sqlx::query_as(
        "SELECT Board.archivedAt IS NOT NULL, Board.deletedAt=Card.deletedAt
         FROM Board CROSS JOIN Card WHERE Board.id=? AND Card.id='archive-card'",
    )
    .bind(&s.board)
    .fetch_one(&s.profile.pool)
    .await?;
    assert_eq!(state, (true, true));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn comment_and_file_restore_require_matching_deletions_and_available_bytes() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    checked(&s, with(s.owner(), &add(&s, 0, "a").await), 200).await;
    let create = with(
        route(s.owner(), Method::POST, "cards/a/comments"),
        &json!({"text":"First\n   second","commandId":"comment-1"}),
    );
    checked(&s, create, 201).await;
    checked(
        &s,
        route(s.owner(), Method::DELETE, "comments/comment-1"),
        200,
    )
    .await;
    let file = upload_text(&s, "").await;
    let id = file.as_str();
    checked(
        &s,
        route(s.owner(), Method::DELETE, &format!("attachments/{id}")),
        200,
    )
    .await;
    let list = format!("boards/{}/deleted", s.board);
    let deleted = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    let items = deleted["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items
        .iter()
        .any(|row| row["title"] == "First second" && row["type"] == "comments"));
    assert!(items
        .iter()
        .any(|row| row["title"] == "note.txt" && row["sizeBytes"] == 11));
    let restore = format!("{list}/comments/comment-1/restore");
    sqlx::query("UPDATE Comment SET deletedAt=deletedAt-1 WHERE id='comment-1'")
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 404).await;
    sqlx::query("UPDATE Comment SET deletedAt=deletedAt+1 WHERE id='comment-1'")
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    let restore = format!("{list}/attachments/{id}/restore");
    sqlx::query("UPDATE Attachment SET sizeBytes=sizeBytes+1 WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 404).await;
    sqlx::query("UPDATE Attachment SET sizeBytes=sizeBytes-1 WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT attachmentCount FROM Card WHERE id='a'")
            .fetch_one(db)
            .await?,
        1
    );
    let restored = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM Activity WHERE type IN ('comment_restored','attachment_restored')",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(restored, 2);
    assert_eq!(
        checked(&s, route(s.owner(), Method::GET, &list), 200).await["items"],
        json!([])
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn expired_tombstones_block_raw_commands_and_run_preview() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1")
        .execute(db)
        .await?;
    let create = add(&s, 0, "a").await;
    let column = create["action"]["columnId"].as_str().unwrap();
    checked(&s, with(s.owner(), &create), 200).await;
    let batch = route(
        s.agent(),
        Method::POST,
        &format!("boards/{}/commands/batch", s.board),
    );
    let delete = json!({"commandId":"delete","action":{"type":"DELETE_CARD","cardId":"a","at":1}});
    let run = checked(
        &s,
        with(
            batch,
            &json!({"clientRunId":"card-delete","commands":[delete]}),
        ),
        200,
    )
    .await;
    let preview = || {
        with(
            route(
                s.owner(),
                Method::POST,
                &format!(
                    "boards/{}/runs/{}/revert",
                    s.board,
                    run["runId"].as_str().unwrap()
                ),
            ),
            &json!({"dryRun":true}),
        )
    };
    assert_eq!(checked(&s, preview(), 200).await["canRevert"], true);
    sqlx::query("UPDATE Card SET deletedAt=1 WHERE id='a'")
        .execute(db)
        .await?;
    let blocked = checked(&s, preview(), 200).await;
    assert_eq!(blocked["canRevert"], false);
    assert_eq!(blocked["conflicts"][0]["reason"], "retention_expired");
    let command =
        |key: &str, action: Value| with(s.owner(), &json!({"commandId":key,"action":action}));
    checked(
        &s,
        command(
            "restore-card",
            json!({"type":"RESTORE_CARD","card":{"id":"a"},"at":1}),
        ),
        410,
    )
    .await;
    checked(
        &s,
        command(
            "delete-column",
            json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        ),
        200,
    )
    .await;
    sqlx::query("UPDATE [Column] SET deletedAt=1 WHERE id=?")
        .bind(column)
        .execute(db)
        .await?;
    checked(
        &s,
        command(
            "restore-column",
            json!({"type":"RESTORE_COLUMN","column":{"id":column},"at":1}),
        ),
        410,
    )
    .await;
    let count =
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Command WHERE type LIKE 'RESTORE_%'")
            .fetch_one(db)
            .await?;
    assert_eq!(count, 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn deleting_an_archived_card_parked_after_column_deletion_is_reversible() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let create = add(&s, 0, "a").await;
    let column = create["action"]["columnId"].as_str().unwrap();
    checked(&s, with(s.owner(), &create), 200).await;
    for action in [
        json!({"type":"ARCHIVE_CARD","cardId":"a","at":1}),
        json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        json!({"type":"DELETE_CARD","cardId":"a","at":1}),
    ] {
        let body = json!({"commandId":action["type"],"action":action});
        checked(&s, with(s.owner(), &body), 200).await;
    }
    let list = format!("boards/{}/deleted", s.board);
    let items = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    let rows = items["items"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .any(|r| r["type"] == "cards" && r["id"] == "a" && r.get("columnTitle").is_none()));
    assert!(rows
        .iter()
        .any(|r| r["type"] == "columns" && r["id"] == column));
    checked(
        &s,
        route(s.owner(), Method::POST, &format!("{list}/cards/a/restore")),
        200,
    )
    .await;
    let parked = sqlx::query_scalar::<_,bool>(
        "SELECT deletedAt IS NULL AND archivedAt IS NOT NULL AND columnId='orphan:'||? FROM Card WHERE id='a'"
    ).bind(&s.board).fetch_one(db).await?;
    assert!(parked);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn restoring_retains_comment_text_but_never_revives_retired_inline_media() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    checked(&s, with(s.owner(), &add(&s, 0, "a").await), 200).await;
    let file = upload_text(&s, "?inline=1").await;
    let live = upload_text(&s, "").await;
    let text=format!("Notes [inline](/api/v1/attachments/{file}/content) [live](/api/v1/attachments/{live}/content)");
    let post = with(
        route(s.owner(), Method::POST, "cards/a/comments"),
        &json!({"text":text,"commandId":"linked"}),
    );
    checked(&s, post, 201).await;
    let before =
        sqlx::query_as::<_, (String, i64)>("SELECT text,createdAt FROM Comment WHERE id='linked'")
            .fetch_one(db)
            .await?;
    checked(&s, route(s.owner(), Method::DELETE, "comments/linked"), 200).await;
    let restore = format!("boards/{}/deleted/comments/linked/restore", s.board);
    let response = checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    assert_eq!(
        response,
        json!({"status":"ok","unavailableAttachmentIds":[file]})
    );
    let after = sqlx::query_as::<_, (String, i64)>(
        "SELECT text,createdAt FROM Comment WHERE id='linked' AND deletedAt IS NULL",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(after, before);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT deletedAt IS NOT NULL FROM Attachment WHERE id=?")
            .bind(file)
            .fetch_one(db)
            .await?
    );
    s.close().await;
    Ok(())
}
