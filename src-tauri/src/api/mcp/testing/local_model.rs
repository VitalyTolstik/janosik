use super::*;
use crate::api::create_tests::{add, with};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a local OpenAI-compatible model at JANOSIK_TEST_MODEL"]
async fn offline_tool_loop() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let card_id = "offline-model-task";
    let card = add(&site, 0, card_id).await;
    assert_eq!(site.send(with(site.owner(), &card)).await.status(), 200);
    let done: String =
        sqlx::query_scalar("SELECT workflow->>'$.doneColumnIds[0]' FROM Board WHERE id=?")
            .bind(&site.board)
            .fetch_one(&site.profile.pool)
            .await?;
    let mut issue = site.owner();
    *issue.uri_mut() = "/api/v1/users/me/tokens".parse()?;
    *issue.body_mut() = axum::body::Body::from(json!({
        "name":"Offline model fixture","boardId":site.board,"scopePreset":"worker","rateLimitPerMinute":60
    }).to_string());
    let issued = site.send(issue).await;
    assert_eq!(issued.status(), 201);
    let key = value(issued).await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/mcp", listener.local_addr()?);
    let server = crate::api::serve(listener, site.profile.clone())?;
    let mut child = Command::new("node")
        .args(["--import", "tsx", "scripts/desktop/local-model-smoke.ts"])
        .current_dir(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap(),
        )
        .stdin(Stdio::piped())
        .spawn()?;
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        json!({
            "url":url,"token":key["token"],"cardId":card_id,"doneColumn":done
        })
    )?;
    let finished = timeout(Duration::from_secs(240), async {
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok::<_, std::io::Error>(status);
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    if finished.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    server.shutdown().await;
    assert!(
        finished??.success(),
        "Local model did not complete the tools"
    );
    let stored: (String, bool, i64, bool) = sqlx::query_as(
        "SELECT title,claimedByTokenId IS NOT NULL,
            (SELECT count(*) FROM Comment WHERE cardId=Card.id AND text='Local model completed the checklist.'),
            columnId<>?2 FROM Card WHERE id=?1"
    ).bind(card_id).bind(&done).fetch_one(&site.profile.pool).await?;
    assert_eq!(stored, ("Offline check complete".into(), true, 1, true));
    site.close().await;
    Ok(())
}
