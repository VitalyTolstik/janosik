mod cleanup;
mod drafts;
mod inline;
mod limits;

use super::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{
    body::Body,
    http::{Method, Request},
};
use serde_json::{json, Value};
use std::path::Path;
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

async fn fixture(base: &Path) -> Site {
    let s = Site::new(base).await;
    let card = add(&s, 0, "c").await;
    assert_eq!(s.send(with(s.owner(), &card)).await.status(), 200);
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&s.profile.pool)
        .await
        .unwrap();
    s
}

fn files(s: &Site) -> Vec<String> {
    let mut entries: Vec<_> = std::fs::read_dir(s.profile.root().join("uploads"))
        .unwrap()
        .map(|r| r.unwrap().file_name().to_str().unwrap().to_owned())
        .collect();
    entries.sort();
    entries
}

fn multipart(
    mut req: Request<Body>,
    flags: &str,
    name: &str,
    mime: &str,
    data: &[u8],
    key: Option<&str>,
) -> Request<Body> {
    *req.uri_mut() = format!("/api/v1/cards/c/attachments{flags}")
        .parse()
        .unwrap();
    *req.method_mut() = Method::POST;
    req.headers_mut().insert(
        "content-type",
        "multipart/form-data; boundary=TEST".parse().unwrap(),
    );
    if let Some(key) = key {
        req.headers_mut()
            .insert("idempotency-key", key.parse().unwrap());
    }
    let mut body=format!("--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n").into_bytes();
    body.extend_from_slice(data);
    body.extend_from_slice(b"\r\n--TEST--\r\n");
    *req.body_mut() = Body::from(body);
    req
}

fn json_req(mut req: Request<Body>, method: Method, path: &str, data: Value) -> Request<Body> {
    *req.uri_mut() = format!("/api/v1/{path}").parse().unwrap();
    *req.method_mut() = method;
    *req.body_mut() = if data.is_null() {
        Body::empty()
    } else {
        Body::from(data.to_string())
    };
    req
}

async fn send(s: &Site, req: Request<Body>, status: u16) -> Value {
    let response = s.send(req).await;
    let code = response.status();
    let data = value(response).await;
    assert_eq!(code, status, "{data}");
    data
}

pub(super) fn png() -> Vec<u8> {
    let mut image = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(7, 3)
        .write_to(&mut image, image::ImageFormat::Png)
        .unwrap();
    image.into_inner()
}

#[tokio::test]
async fn approval_for_another_upload_is_exact_atomic_and_revocable() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin'")
        .execute(&s.profile.pool)
        .await?;
    let data = png();
    let first = send(
        &s,
        multipart(s.owner(), "", "one.png", "image/png", &data, None),
        201,
    )
    .await;
    let second = send(
        &s,
        multipart(s.owner(), "", "two.png", "image/png", &data, None),
        201,
    )
    .await;
    let delete = |file: &Value, id: Option<&str>| {
        let mut req = json_req(
            s.agent(),
            Method::DELETE,
            &format!("attachments/{}", file["id"].as_str().unwrap()),
            Value::Null,
        );
        if let Some(id) = id {
            req.headers_mut()
                .insert("x-approval-id", id.parse().unwrap());
        }
        req
    };
    let pending = send(&s, delete(&first, None), 409).await;
    assert_eq!(
        pending["approval"]["plan"]["operations"][0]["op"],
        "attachment.delete"
    );
    let id = pending["approvalId"].as_str().unwrap();
    let decision = json_req(
        s.owner(),
        Method::POST,
        &format!("boards/{}/approvals/{id}/decision", s.board),
        json!({"decision":"approve","planHash":pending["planHash"]}),
    );
    assert_eq!(send(&s, decision, 200).await["status"], "approved");
    assert_eq!(
        send(&s, delete(&second, Some(id)), 409).await["code"],
        "approval_mismatch"
    );
    sqlx::query("UPDATE ApiToken SET individualPausedAt=1")
        .execute(&s.profile.pool)
        .await?;
    let cancel = json_req(
        s.agent(),
        Method::POST,
        &format!("boards/{}/approvals/{id}/cancel", s.board),
        json!({}),
    );
    assert_eq!(send(&s, cancel, 403).await["code"], "agent_paused");
    assert_eq!(
        send(&s, delete(&first, Some(id)), 403).await["code"],
        "agent_paused"
    );
    sqlx::query("UPDATE ApiToken SET individualPausedAt=NULL")
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(
        send(&s, delete(&first, Some(id)), 200).await["status"],
        "ok"
    );
    assert_eq!(
        send(&s, delete(&first, Some(id)), 200).await["status"],
        "ok"
    );
    let status: String = sqlx::query_scalar("SELECT status FROM ApprovalRequest WHERE id=?")
        .bind(id)
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(status, "consumed");
    assert_eq!(totals(&s).await.0, 1);
    s.close().await;
    Ok(())
}

async fn totals(s: &Site) -> (i64, i64, i64, i64, i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM Attachment WHERE deletedAt IS NULL),
        (SELECT count(*) FROM Activity),(SELECT count(*) FROM IdempotencyRecord),
        (SELECT attachmentCount FROM Card WHERE id='c'),
        aggregateRevision,version,(SELECT commandSeq FROM DesktopProfile) FROM Board WHERE id=?",
    )
    .bind(&s.board)
    .fetch_one(&s.profile.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn atomic_files_and_thumbnails_survive_only_one_commit_even_on_replay_and_restart() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let data = png();
    let post = |s: &Site| {
        multipart(
            s.agent(),
            "",
            "Фото.png",
            "image/png",
            &data,
            Some("file-retry"),
        )
    };
    let db = &s.profile.pool;
    let before = totals(&s).await;
    for (sql,drop_trigger) in [
        ("CREATE TRIGGER reject_Attachment BEFORE INSERT ON Attachment BEGIN SELECT raise(ABORT,'test'); END","DROP TRIGGER reject_Attachment"),
        ("CREATE TRIGGER reject_Activity BEFORE INSERT ON Activity BEGIN SELECT raise(ABORT,'test'); END","DROP TRIGGER reject_Activity"),
        ("CREATE TRIGGER reject_IdempotencyRecord BEFORE INSERT ON IdempotencyRecord BEGIN SELECT raise(ABORT,'test'); END","DROP TRIGGER reject_IdempotencyRecord")
    ] {
        sqlx::query(sql)
            .execute(db).await?;
        send(&s,post(&s),500).await;
        assert!(files(&s).is_empty());
        assert_eq!(totals(&s).await,before);
        sqlx::query(drop_trigger).execute(db).await?;
    }
    let one = || send(&s, post(&s), 201);
    let (a, b, c, d) = tokio::join!(one(), one(), one(), one());
    assert_eq!(a, b);
    assert_eq!(a, c);
    assert_eq!(a, d);
    assert_eq!(a["mimeType"], "image/png");
    assert_eq!(a["fileName"], "Фото.png");
    assert_eq!(a["uploadedByTokenId"], "token");
    assert_eq!(a["hasThumbnail"], true);
    assert!(a.get("storedName").is_none());
    assert!(a.get("thumbnailName").is_none());
    let saved = files(&s);
    assert_eq!(saved.len(), 2);
    assert!(saved
        .iter()
        .all(|n| n.starts_with("jd-") && n.ends_with(".png") && !n.contains("Фото")));
    assert_eq!(totals(&s).await, (1, 1, 1, 1, 2, 1, 1));
    let bad = multipart(
        s.agent(),
        "",
        "other.png",
        "image/png",
        &data,
        Some("file-retry"),
    );
    send(&s, bad, 409).await;
    let other = multipart(
        s.agent(),
        "?inline=1",
        "Фото.png",
        "image/png",
        &data,
        Some("file-retry"),
    );
    send(&s, other, 409).await;
    let different = multipart(
        s.agent(),
        "",
        "Фото.png",
        "image/png",
        &{
            let mut bytes = png();
            bytes.push(1);
            bytes
        },
        Some("file-retry"),
    );
    send(&s, different, 409).await;
    assert_eq!(files(&s), saved);
    s.close().await;

    let s = Site::reopen(dir.path()).await;
    assert_eq!(send(&s, post(&s), 201).await, a);
    assert_eq!(files(&s), saved);
    let remove = format!("attachments/{}", a["id"].as_str().unwrap());
    send(
        &s,
        json_req(s.agent(), Method::DELETE, &remove, Value::Null),
        200,
    )
    .await;
    send(
        &s,
        json_req(s.agent(), Method::DELETE, &remove, Value::Null),
        200,
    )
    .await;
    send(&s, post(&s), 409).await;
    assert_eq!(files(&s), saved);
    assert_eq!(totals(&s).await, (0, 2, 1, 0, 3, 1, 1));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn queued_upload_rechecks_scope_and_never_appears_before_authorization() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let pause = s.profile.writer().pause().await?;
    let request = multipart(
        s.agent(),
        "",
        "report.txt",
        "text/plain",
        b"data",
        Some("pending-file"),
    );
    let response = send(&s, request, 403);
    let revoke = async {
        tokio::time::timeout(std::time::Duration::from_secs(8), async {
            while !files(&s).iter().any(|name| name.ends_with(".txt")) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(totals(&s).await, (0, 0, 0, 0, 1, 1, 1));
        sqlx::query("UPDATE ApiToken SET scopePreset='observer'")
            .execute(&s.profile.pool)
            .await
            .unwrap();
        drop(pause);
    };
    tokio::join!(response, revoke);
    assert_eq!(totals(&s).await, (0, 0, 0, 0, 1, 1, 1));
    assert!(files(&s).is_empty());
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn card_undo_backup_and_restore_retain_both_media_files_without_reactivating_tokens() -> Test
{
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let data = png();
    let a = send(
        &s,
        multipart(s.owner(), "", "photo.png", "image/png", &data, None),
        201,
    )
    .await;
    let url = format!("attachments/{}", a["id"].as_str().unwrap());
    let content = format!("{url}/content");
    send(
        &s,
        json_req(s.agent(), Method::DELETE, &url, Value::Null),
        403,
    )
    .await;
    let delete = json!({"commandId":"delete","action":{"type":"DELETE_CARD","cardId":"c","at":2}});
    let removed = send(&s, with(s.owner(), &delete), 200).await;
    send(
        &s,
        json_req(s.owner(), Method::GET, &content, Value::Null),
        404,
    )
    .await;
    let undo = json!({"commandId":"undo","ifMatchVersions":removed["versions"],
        "action":{"type":"RESTORE_CARD","inverse":true,"card":{"id":"c"},"at":3}});
    send(&s, with(s.owner(), &undo), 200).await;
    let saved = files(&s);
    assert_eq!(saved.len(), 2);
    let backup = s.profile.backup().await?;
    s.close().await;
    crate::profile::Profile::restore(dir.path(), &backup).await?;
    let s = Site::reopen(dir.path()).await;
    assert_eq!(files(&s), saved);
    assert_eq!(
        s.send(json_req(s.agent(), Method::GET, &content, Value::Null))
            .await
            .status(),
        401
    );
    let original = s
        .send(json_req(s.owner(), Method::GET, &content, Value::Null))
        .await;
    assert_eq!(original.status(), 200);
    assert_eq!(
        axum::body::to_bytes(original.into_body(), 8192)
            .await?
            .as_ref(),
        data
    );
    assert_eq!(
        s.send(json_req(
            s.owner(),
            Method::GET,
            &format!("{url}/thumbnail"),
            Value::Null
        ))
        .await
        .status(),
        200
    );
    s.close().await;
    Ok(())
}

async fn upload_for_description(s: &Site) -> String {
    let response = send(
        s,
        multipart(
            s.owner(),
            "?description=1",
            "hero.png",
            "image/png",
            &png(),
            None,
        ),
        201,
    )
    .await;
    response["id"].as_str().unwrap().to_string()
}

async fn describe(s: &Site, key: &str, text: &str) {
    let body = json!({"commandId":key,"action":{"type":"UPDATE_CARD","cardId":"c","description":text,"at":2}});
    send(s, with(s.owner(), &body), 200).await;
}

async fn detached(s: &Site) -> bool {
    sqlx::query_scalar("SELECT descriptionDetached FROM Attachment")
        .fetch_one(&s.profile.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn description_references_can_move_between_cards_and_comments_without_losing_the_media(
) -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "other").await), 200).await;
    let id = upload_for_description(&s).await;
    let url = format!("![hero](/api/v1/attachments/{id}/content)");
    assert!(detached(&s).await);
    assert_eq!(totals(&s).await.3, 0);
    describe(&s, "embed", &url).await;
    assert!(!detached(&s).await);
    assert_eq!(totals(&s).await.3, 1);
    let note = json!({"text":url,"commandId":"message"});
    send(
        &s,
        json_req(s.agent(), Method::POST, "cards/other/comments", note),
        201,
    )
    .await;
    describe(&s, "remove", "").await;
    assert!(!detached(&s).await);
    send(
        &s,
        json_req(
            s.agent(),
            Method::PATCH,
            "comments/message",
            json!({"text":"No longer there"}),
        ),
        200,
    )
    .await;
    assert!(detached(&s).await);
    assert_eq!(totals(&s).await.3, 0);
    send(
        &s,
        json_req(
            s.agent(),
            Method::PATCH,
            "comments/message",
            json!({"text":url}),
        ),
        200,
    )
    .await;
    assert!(!detached(&s).await);
    send(
        &s,
        json_req(s.agent(), Method::DELETE, "comments/message", Value::Null),
        200,
    )
    .await;
    assert!(detached(&s).await);
    let content = format!("attachments/{id}/content");
    assert_eq!(
        s.send(json_req(s.owner(), Method::GET, &content, Value::Null))
            .await
            .status(),
        200
    );
    describe(&s, "redo", &url).await;
    assert_eq!(totals(&s).await.3, 1);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn deleting_embedded_media_preflights_every_revision_and_scrubs_text_in_one_commit() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let db = &s.profile.pool;
    let id = upload_for_description(&s).await;
    let text = format!("Start ![photo](/api/v1/attachments/{id}/content) end");
    describe(&s, "embed", &text).await;
    for key in ["one", "two"] {
        send(
            &s,
            json_req(
                s.owner(),
                Method::POST,
                "cards/c/comments",
                json!({"text":text,"commandId":key}),
            ),
            201,
        )
        .await;
    }
    let before = totals(&s).await;
    let remove = || {
        json_req(
            s.owner(),
            Method::DELETE,
            &format!("attachments/{id}"),
            Value::Null,
        )
    };
    sqlx::query("UPDATE Comment SET editedAt=5 WHERE id='two'")
        .execute(db)
        .await?;
    send(&s, remove(), 409).await;
    assert_eq!(before, totals(&s).await);
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT historyIncompleteReason FROM Comment WHERE id='two'"
        )
        .fetch_one(db)
        .await?,
        "writer_gap"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT description FROM Card WHERE id='c'")
            .fetch_one(db)
            .await?,
        text
    );
    sqlx::query("UPDATE Comment SET editedAt=NULL,historyIncompleteReason=NULL WHERE id='two'")
        .execute(db)
        .await?;
    sqlx::query("CREATE TRIGGER stop_delete BEFORE INSERT ON Activity WHEN new.type='attachment_deleted' BEGIN SELECT raise(ABORT,'test'); END").execute(db).await?;
    send(&s, remove(), 500).await;
    assert_eq!(before, totals(&s).await);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM CommentRevision")
            .fetch_one(db)
            .await?,
        0
    );
    sqlx::query("DROP TRIGGER stop_delete").execute(db).await?;
    send(&s, remove(), 200).await;
    assert_eq!(totals(&s).await.3, 0);
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT description FROM Card WHERE id='c'")
            .fetch_one(db)
            .await?,
        "Start end"
    );
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM CommentRevision WHERE cause='attachment_deleted' AND beforeText=? AND afterText='Start end'").bind(&text).fetch_one(db).await?,2);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Comment WHERE text='Start end'")
            .fetch_one(db)
            .await?,
        2
    );
    let rev = send(
        &s,
        json_req(
            s.owner(),
            Method::GET,
            "cards/c/comments/one/revisions",
            Value::Null,
        ),
        200,
    )
    .await;
    assert_eq!(rev["items"][0]["cause"], "attachment_deleted");
    s.close().await;
    Ok(())
}
