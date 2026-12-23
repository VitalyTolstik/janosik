use super::*;
use axum::body::Bytes;
use std::{io, task::Poll};

#[tokio::test]
async fn admin_and_trusted_ci_never_grant_owner_controls_or_file_tools() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let key = Key::issue(
        &site,
        TOKENS,
        json!({
            "name":"Administrator", "scopePreset":"admin","trustedCi":true,"expiresAt":null
        }),
    )
    .await;
    assert_eq!(key.info["expiresAt"], Value::Null);
    assert_eq!(key.info["trustedCi"], true);
    assert_eq!(key.info["effectiveTokenScope"], "admin");
    let head = request(key.bearer(&site), Method::HEAD, TOKENS, Value::Null);
    assert_eq!(site.send(head).await.status(), 403);
    for (method, path, data) in [
        (Method::GET, TOKENS.to_owned(), Value::Null),
        (Method::POST, TOKENS.to_owned(), json!({"name":"New"})),
        (Method::PATCH, key.path(""), json!({"name":"Hijacked"})),
        (Method::DELETE, key.path(""), Value::Null),
        (Method::POST, key.path("/replace"), Value::Null),
        (Method::POST, key.path("/pause"), json!({})),
        (Method::POST, key.path("/resume"), json!({})),
        (Method::POST, PAUSE_ALL.to_owned(), json!({})),
        (Method::POST, RESUME_ALL.to_owned(), json!({})),
    ] {
        let req = request(key.bearer(&site), method, &path, data);
        assert_eq!(
            send(&site, req, 403).await["code"],
            "pat_forbidden",
            "{path}"
        );
    }
    let mut unread = request(key.bearer(&site), Method::POST, TOKENS, json!({}));
    *unread.body_mut() = Body::from_stream(futures_util::stream::poll_fn(
        |_| -> Poll<Option<io::Result<Bytes>>> {
            panic!("a PAT must be rejected before the request body is read")
        },
    ));
    assert_eq!(send(&site, unread, 403).await["code"], "pat_forbidden");
    let mut same_origin = request(
        key.bearer(&site),
        Method::POST,
        TOKENS,
        json!({"name":"Window"}),
    );
    same_origin
        .headers_mut()
        .insert(ORIGIN, site.owner().headers()[ORIGIN].clone());
    assert_eq!(send(&site, same_origin, 403).await["code"], "pat_forbidden");

    let base = format!("/api/v1/boards/{}", site.board);
    for (method, path, data) in [
        (
            Method::PATCH,
            "/api/v1/users/me".to_owned(),
            json!({"displayName":"Impostor"}),
        ),
        (Method::DELETE, "/api/v1/users/me".to_owned(), json!({})),
        (
            Method::POST,
            "/api/v1/users/me/export".to_owned(),
            json!({}),
        ),
        (Method::GET, format!("{base}/members"), Value::Null),
        (
            Method::POST,
            format!("{base}/runs/run/revert"),
            json!({"dryRun":false}),
        ),
        (
            Method::POST,
            format!("{base}/approvals/a/decision"),
            json!({"decision":"approve"}),
        ),
    ] {
        let req = request(key.bearer(&site), method, &path, data);
        assert!(
            matches!(site.send(req).await.status().as_u16(), 403..=405),
            "{path}"
        );
    }
    let sid = key.connect(&site).await;
    for (i, (tool, args)) in [
        ("list_members", json!({"boardId":site.board})),
        (
            "apply_run_revert",
            json!({"boardId":site.board,"runId":"run"}),
        ),
        ("approve_request", json!({"approvalId":"a"})),
        ("create_token", json!({"name":"Escalated"})),
        ("upload_attachment", json!({"filePath":"private-test-path"})),
        (
            "get_board",
            json!({"boardId":site.board,"outputPath":"private-test-path"}),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let result = key.tool(&site, &sid, i + 1, tool, args).await;
        assert_eq!(result["error"]["code"], -32602, "{tool}");
        assert!(!result.to_string().contains("private-test-path"));
    }
    let rows = list(&site).await;
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["id"], key.id());
    assert_eq!(rows[0]["name"], "Administrator");
    assert!(rows[0]["revokedAt"].is_null());
    assert_eq!(rows[0]["paused"], false);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn invalid_settings_never_create_or_mutate_a_key() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    sqlx::query("INSERT INTO Board(id,title,updatedAt,deletedAt) VALUES('gone','Removed',1,2)")
        .execute(&site.profile.pool)
        .await?;
    for bad in [
        json!({"name":" "}),
        json!({"name":"a".repeat(51)}),
        json!({"name":"A","scopePreset":"owner"}),
        json!({"name":"A","trustedCi":true,"scopePreset":"observer"}),
        json!({"name":"A","trustedCi":true,"readOnly":true,"scopePreset":"admin"}),
        json!({"name":"A","boardId":"missing"}),
        json!({"name":"A","boardId":"gone"}),
        json!({"name":"A","rateLimitPerMinute":0}),
        json!({"name":"A","rateLimitPerMinute":100001}),
        json!({"name":"A","expiresAt":"2000-01-01T00:00:00Z"}),
        json!({"name":"A","expiresAt":"9999-12-31T23:59:59Z"}),
        json!({"name":"A","expiresAt":"soon"}),
        json!({"name":"A","journalRead":true}),
        json!({"name":"A","userId":"someone"}),
    ] {
        owner(&site, Method::POST, TOKENS, bad, 400).await;
    }
    assert_eq!(list(&site).await, json!([]));
    let key = Key::worker(&site, "Unchanged").await;
    owner(
        &site,
        Method::DELETE,
        &key.path("?dryRun=1"),
        Value::Null,
        400,
    )
    .await;
    owner(
        &site,
        Method::POST,
        &key.path("/replace"),
        json!({"scopePreset":"admin"}),
        400,
    )
    .await;
    for bad in [
        json!({"name":""}),
        json!({"token":"secret"}),
        json!({"tokenHash":"hash"}),
        json!({"journalRead":true}),
        json!({"expiresAt":null}),
        json!({"name":"Bad","boardId":"missing"}),
        json!({"scopePreset":"observer","trustedCi":true}),
    ] {
        let req = request(site.owner(), Method::PATCH, &key.path(""), bad);
        assert_eq!(site.send(req).await.status(), 400);
    }
    owner(
        &site,
        Method::POST,
        &key.path("/pause"),
        json!({"reason":"a".repeat(501)}),
        400,
    )
    .await;
    for (method, suffix, data) in [
        (Method::PATCH, "", json!({"name":"Unknown"})),
        (Method::DELETE, "", Value::Null),
        (Method::POST, "/replace", Value::Null),
        (Method::POST, "/pause", json!({})),
        (Method::POST, "/resume", json!({})),
    ] {
        owner(
            &site,
            method,
            &format!("{TOKENS}/missing{suffix}"),
            data,
            404,
        )
        .await;
    }
    assert_eq!(list(&site).await, json!([key.info]));
    site.close().await;
    Ok(())
}
