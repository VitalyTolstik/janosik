use super::*;

async fn offer(site: &Site, name: &str) -> Value {
    let mut issue = site.owner();
    *issue.uri_mut() = "/api/v1/users/me/tokens".parse().unwrap();
    *issue.body_mut() = axum::body::Body::from(
        json!({
            "name":name,"boardId":site.board,"scopePreset":"worker","rateLimitPerMinute":600
        })
        .to_string(),
    );
    let response = site.send(issue).await;
    assert_eq!(response.status(), 201);
    value(response).await["token"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "manual benchmark, run the release profile with the MCP workspace installed"]
async fn two_clients_200_moves() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let mut tx = site.profile.pool.begin().await?;
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<11)
         INSERT INTO [Column](id,boardId,title,position,updatedAt)
         SELECT printf('bench-col-%d',i),?,'Fixture '||i,3+i,1 FROM n",
    )
    .bind(&site.board)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<9999)
         INSERT INTO Card(id,issueKey,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
         SELECT printf('bench-card-%d',i),printf('JAN-%04d',i+1),
                printf('bench-col-%d',i%12),'Card '||i,cast(i/12 AS INTEGER),1,'[]','[]' FROM n",
    ).execute(&mut *tx).await?;
    tx.commit().await?;

    let keys = [
        offer(&site, "Benchmark A").await,
        offer(&site, "Benchmark B").await,
    ];
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/mcp", listener.local_addr()?);
    let server = crate::api::serve(listener, site.profile.clone())?;
    let mut child = Command::new("node")
        .args(["--import", "tsx", "scripts/desktop/perf-client.ts"])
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
        json!({"url":url,"boardId":site.board,"tokens":keys})
    )?;
    let finished = timeout(Duration::from_secs(90), async {
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok::<_, std::io::Error>(status);
            }
            sleep(Duration::from_millis(40)).await;
        }
    })
    .await;
    if finished.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    server.shutdown().await;
    assert!(finished??.success(), "HTTP benchmark fixture failed");
    let stored: (i64, i64, i64) = sqlx::query_as(
        "SELECT count(*), count(DISTINCT apiTokenId), (SELECT count(*) FROM Card) FROM Command",
    )
    .fetch_one(&site.profile.pool)
    .await?;
    assert_eq!(stored, (200, 2, 10000));
    site.close().await;
    Ok(())
}
