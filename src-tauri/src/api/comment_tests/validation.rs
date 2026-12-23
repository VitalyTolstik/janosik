use super::{blocker, counts, fixture, request, send, Test, ITEM, POST};
use axum::{body::Body, http::Method};
use serde_json::{json, Value};
use tempfile::tempdir;

#[tokio::test]
async fn invalid_comment_fields_and_keys_leave_no_write_or_replay_record() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await;
    let before = counts(&site).await;
    let card: i64 = sqlx::query_scalar("SELECT updatedAt FROM Card WHERE id='c'")
        .fetch_one(&site.profile.pool)
        .await?;
    for (data, field) in [
        (json!(["Help", "blocker", "array-id"]), "body"),
        (json!({"text":"No null","kind":null}), "body"),
        (json!({"text":"No null","commandId":null}), "body"),
        (json!({"text":"","kind":"note"}), "text"),
        (json!({"text":"\u{feff} \n"}), "text"),
        (json!({"text":"a\0b"}), "text"),
        (json!({"text":null}), "body"),
        (json!({"text":"note","kind":"unknown"}), "kind"),
        (json!({"text":"note","actorId":"fake"}), "body"),
        (json!({"text":"note","commandId":"__proto__"}), "commandId"),
        (json!({"text":"note","commandId":"a/b"}), "commandId"),
        (json!({"text":"note","commandId":""}), "commandId"),
        (
            json!({"text":"note","commandId":"a".repeat(65)}),
            "commandId",
        ),
    ] {
        let req = request(site.agent(), Method::POST, POST, data);
        let error = send(&site, req, 400).await;
        assert_eq!(error["code"], "validation_failed");
        assert_eq!(error["field"], field);
    }
    let mut repeated = request(site.agent(), Method::POST, POST, Value::Null);
    *repeated.body_mut() = Body::from(r#"{"text":"first","text":"second"}"#);
    send(&site, repeated, 400).await;
    for keys in [
        vec!["x".repeat(7)],
        vec!["x".repeat(129)],
        vec!["invalid/key".into()],
        vec!["valid-key".into(), "valid-key".into()],
    ] {
        let mut req = request(site.agent(), Method::POST, POST, blocker(&site));
        for key in keys {
            req.headers_mut().append("idempotency-key", key.parse()?);
        }
        let error = send(&site, req, 400).await;
        assert_eq!(error["field"], "Idempotency-Key");
    }
    assert_eq!(counts(&site).await, before);
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT updatedAt=? AND NOT EXISTS(SELECT 1 FROM IdempotencyRecord) FROM Card WHERE id='c'"
    ).bind(card).fetch_one(&site.profile.pool).await?);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn unknown_mentions_report_distinct_ids_and_invalid_edits_preserve_the_original() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await;
    let before = counts(&site).await;
    let one = "[@One](https://janosik.invalid/mention/z-1)";
    let two = "[@Two](https://janosik.invalid/mention/a-2)";
    let owner = format!(
        "[@Owner](https://janosik.invalid/mention/{})",
        site.profile.owner_id()
    );
    let unknown = json!({"text":format!("{one} {owner} {two} {one}")});
    let req = request(site.agent(), Method::POST, POST, unknown.clone());
    let error = send(&site, req, 400).await;
    assert_eq!(error["code"], "mention_not_member");
    assert_eq!(error["field"], "text");
    assert_eq!(error["userIds"], json!(["z-1", "a-2"]));
    assert_eq!(counts(&site).await, before);

    let example = format!("Example `{one} {owner}`");
    let data = json!({"commandId":"key","text":example});
    let posted = send(&site, request(site.agent(), Method::POST, POST, data), 201).await;
    assert_eq!(posted["mentionedUserIds"], json!([]));
    let saved = counts(&site).await;
    assert_eq!(saved.2, before.2);
    for invalid in [
        json!(["Changed", "note"]),
        json!({}),
        json!({"text":null,"kind":"blocker"}),
        json!({"kind":null,"text":"edited"}),
        json!({"kind":"wrong"}),
        json!({"text":" "}),
        json!({"text":"a\0b"}),
        json!({"actorId":"fake","text":"edited"}),
    ] {
        let req = request(site.agent(), Method::PATCH, ITEM, invalid);
        assert_eq!(send(&site, req, 400).await["code"], "validation_failed");
    }
    let edit = request(site.agent(), Method::PATCH, ITEM, unknown);
    assert_eq!(send(&site, edit, 400).await, error);
    assert_eq!(counts(&site).await, saved);
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT text=? AND kind='note' AND editedAt IS NULL AND NOT EXISTS(SELECT 1 FROM CommentRevision)
         FROM Comment WHERE id='key'"
    ).bind(example).fetch_one(&site.profile.pool).await?);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn text_limit_counts_utf16_units_on_create_and_edit() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await;
    for (method, path, text, status) in [
        (Method::POST, POST, "😀".repeat(5000), 201),
        (Method::PATCH, ITEM, "🚀".repeat(5000), 200),
    ] {
        let before = counts(&site).await;
        let mut data = json!({"text":format!("{text}x")});
        if method == Method::POST {
            data["commandId"] = json!("key");
        }
        let large = request(site.owner(), method.clone(), path, data.clone());
        assert_eq!(send(&site, large, 400).await["field"], "text");
        assert_eq!(counts(&site).await, before);
        data["text"] = json!(text);
        let exact = request(site.owner(), method, path, data);
        assert_eq!(site.send(exact).await.status(), status);
        assert!(
            sqlx::query_scalar::<_, bool>("SELECT text=? FROM Comment WHERE id='key'")
                .bind(text)
                .fetch_one(&site.profile.pool)
                .await?
        );
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn padded_valid_json_accepts_exactly_256_kib_before_parsing() -> Test {
    const LIMIT: usize = 256 * 1024;
    let dir = tempdir()?;
    let site = fixture(dir.path()).await;
    let before = counts(&site).await;
    let padded = |size| {
        let mut req = request(site.agent(), Method::POST, POST, Value::Null);
        let mut body = serde_json::to_vec(&blocker(&site)).unwrap();
        body.resize(size, b' ');
        *req.body_mut() = Body::from(body);
        req
    };
    assert_eq!(
        send(&site, padded(LIMIT + 1), 413).await["code"],
        "payload_too_large"
    );
    assert_eq!(counts(&site).await, before);
    assert_eq!(send(&site, padded(LIMIT), 201).await["id"], "key");
    site.close().await;
    Ok(())
}
