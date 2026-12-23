use super::{
    add, describe, files, fixture, json_req, multipart, png, send, totals, upload_for_description,
    value, with, Site, Test,
};
use axum::http::Method;
use serde_json::{json, Value};
use tempfile::tempdir;

async fn inline(s: &Site) -> String {
    let post = multipart(
        s.owner(),
        "?inline=1",
        "paste.png",
        "image/png",
        &png(),
        None,
    );
    let dto = send(s, post, 201).await;
    assert_eq!(dto["isInline"], true);
    dto["id"].as_str().unwrap().to_owned()
}

async fn list(s: &Site, detached: bool, total: usize) -> Vec<Value> {
    let route = if detached {
        "cards/c/attachments?detached=1"
    } else {
        "cards/c/attachments"
    };
    let res = s
        .send(json_req(s.owner(), Method::GET, route, Value::Null))
        .await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["x-attachment-count"], total.to_string());
    let Value::Array(items) = value(res).await else {
        panic!("expected an attachment list")
    };
    items
}

async fn remove_unused(s: &Site, id: &str, status: u16) {
    let path = format!("attachments/{id}?unused=1");
    let body = send(
        s,
        json_req(s.owner(), Method::DELETE, &path, Value::Null),
        status,
    )
    .await;
    if status == 409 {
        assert_eq!(body["code"], "attachment_in_use");
    } else {
        assert_eq!(body, json!({"status":"ok"}));
    }
}

#[tokio::test]
async fn reopened_drafts_can_release_exactly_their_own_slots_at_the_upload_limit() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let paste = inline(&s).await;
    let hero = upload_for_description(&s).await;
    let post = |s: &Site| multipart(s.owner(), "", "note.txt", "text/plain", b"Notes", None);
    for _ in 0..18 {
        send(&s, post(&s), 201).await;
    }
    let drafts = list(&s, true, 20).await;
    assert_eq!(drafts.len(), 2);
    assert!(drafts
        .iter()
        .any(|a| a["id"] == paste && a["isInline"] == true));
    assert!(drafts
        .iter()
        .any(|a| a["id"] == hero && a.get("isInline").is_none()));
    assert_eq!(list(&s, false, 20).await.len(), 18);
    let saved = files(&s);
    s.close().await;

    let s = Site::reopen(dir.path()).await;
    assert_eq!(list(&s, true, 20).await, drafts);
    assert_eq!(send(&s, post(&s), 400).await["code"], "attachment_limit");
    let denied = format!("attachments/{paste}?unused=1");
    send(
        &s,
        json_req(s.agent(), Method::DELETE, &denied, Value::Null),
        403,
    )
    .await;
    remove_unused(&s, &paste, 200).await;
    let once = totals(&s).await;
    remove_unused(&s, &paste, 200).await;
    assert_eq!(totals(&s).await, once);
    let remaining = list(&s, true, 19).await;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["id"], hero);
    remove_unused(&s, &hero, 200).await;
    assert!(list(&s, true, 18).await.is_empty());
    assert_eq!(files(&s), saved);
    for id in [&paste, &hero] {
        let content = format!("attachments/{id}/content");
        send(
            &s,
            json_req(s.owner(), Method::GET, &content, Value::Null),
            404,
        )
        .await;
    }
    send(&s, post(&s), 201).await;
    send(&s, post(&s), 201).await;
    assert_eq!(send(&s, post(&s), 400).await["code"], "attachment_limit");
    assert_eq!(totals(&s).await.3, 20);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_stale_draft_list_cannot_scrub_new_references_on_another_card() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "other").await), 200).await;
    let paste = inline(&s).await;
    let hero = upload_for_description(&s).await;
    assert_eq!(list(&s, true, 2).await.len(), 2);

    let note = format!("Comment ![paste](/api/v1/attachments/{paste}/content)");
    let description = format!("Description ![hero](/api/v1/attachments/{hero}/content)");
    let post = json_req(
        s.agent(),
        Method::POST,
        "cards/other/comments",
        json!({
            "commandId":"published", "text":note
        }),
    );
    send(&s, post, 201).await;
    let edit = json!({"commandId":"embed","action":{
        "type":"UPDATE_CARD","cardId":"other","description":description,"at":3
    }});
    send(&s, with(s.owner(), &edit), 200).await;
    assert!(list(&s, true, 2).await.is_empty());
    let visible = list(&s, false, 2).await;
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0]["id"], hero);

    let before = totals(&s).await;
    for stale_flag in [false, true] {
        if stale_flag {
            // Simulate out-of-date metadata while both durable links still exist.
            sqlx::query("UPDATE Attachment SET descriptionDetached=1")
                .execute(&s.profile.pool)
                .await?;
        }
        remove_unused(&s, &paste, 409).await;
        remove_unused(&s, &hero, 409).await;
        assert_eq!(totals(&s).await, before);
    }
    let persisted: (String, String, i64) = sqlx::query_as(
        "SELECT k.description,m.text,(SELECT count(*) FROM CommentRevision)
         FROM Comment m JOIN Card k ON k.id=m.cardId
         WHERE m.id='published' AND m.deletedAt IS NULL AND k.id='other'",
    )
    .fetch_one(&s.profile.pool)
    .await?;
    assert_eq!(persisted, (description, note, 0));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn invalid_cleanup_flags_never_fall_back_to_destructive_removal() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let hero = upload_for_description(&s).await;
    let text = format!("![attached](/api/v1/attachments/{hero}/content)");
    describe(&s, "embed", &text).await;
    let before = totals(&s).await;
    for query in [
        "&&",
        "unused",
        "unused=",
        "unused=0",
        "unused=true",
        "unused=1&unused=1",
        "unused=1&force=1",
        "unsued=1",
        "detached=1",
    ] {
        let path = format!("attachments/{hero}?{query}");
        let body = send(
            &s,
            json_req(s.owner(), Method::DELETE, &path, Value::Null),
            400,
        )
        .await;
        assert_eq!(body["field"], "query", "{query}");
    }
    assert_eq!(totals(&s).await, before);
    let description: String = sqlx::query_scalar("SELECT description FROM Card WHERE id='c'")
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(description, text);

    let post = multipart(s.owner(), "", "note.txt", "text/plain", b"Normal", None);
    let regular = send(&s, post, 201).await;
    let id = regular["id"].as_str().unwrap();
    remove_unused(&s, id, 409).await;
    sqlx::query("UPDATE Attachment SET descriptionDetached=1 WHERE id=?")
        .bind(id)
        .execute(&s.profile.pool)
        .await?;
    remove_unused(&s, id, 409).await;
    assert_eq!(totals(&s).await.0, 2);
    let rows = send(
        &s,
        json_req(
            s.owner(),
            Method::GET,
            "cards/c/attachments?detached=1",
            Value::Null,
        ),
        200,
    )
    .await;
    assert!(rows.as_array().unwrap().iter().all(|row| row["id"] != id));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn embedded_ids_are_consistent_with_local_links_and_bulk_edits() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let first = inline(&s).await;
    sqlx::query("UPDATE Attachment SET id='clip_1' WHERE id=?")
        .bind(first)
        .execute(&s.profile.pool)
        .await?;
    let second = upload_for_description(&s).await;
    let body = format!(
        "![one](/api/v1/attachments/clip_1/content)\n![two](/api/v1/attachments/{second}/content)"
    );
    describe(&s, "embed", &body).await;
    assert!(list(&s, true, 2).await.is_empty());
    assert_eq!(list(&s, false, 2).await.len(), 1);
    describe(&s, "remove", "Clear both").await;
    assert_eq!(list(&s, true, 2).await.len(), 2);
    assert!(list(&s, false, 2).await.is_empty());
    s.close().await;
    Ok(())
}
