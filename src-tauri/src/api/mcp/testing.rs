use super::*;
use crate::api::{
    access_tests::{value, Site},
    app_state, rest_routes,
};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::Duration;
use tempfile::tempdir;
use tokio::time::{sleep, timeout};

mod local_model;
mod perf;

type Test = Result<(), Box<dyn std::error::Error>>;

pub(super) async fn worker(site: &Site) -> Context {
    sqlx::query("UPDATE ApiToken SET scopePreset='worker' WHERE id='token'")
        .execute(&site.profile.pool)
        .await
        .unwrap();
    let state = app_state(site.profile.clone(), &site.session);
    let principal = Principal::Pat {
        user_id: site.profile.owner_id().to_owned(),
        token_id: "token".into(),
        token_hash: hex::encode(Sha256::digest(site.pat.as_bytes())),
        board: Some(site.board.clone()),
        session_id: None,
        budget: None,
    };
    Context {
        readers: read_slots(),
        connection: Arc::default(),
        approval: None,
        rest: rest_routes().with_state(state.clone()),
        state,
        principal,
    }
}

#[tokio::test]
async fn waiting_search_leaves_control_requests_a_free_connection() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    assert_eq!(ctx.readers.available_permits(), 2);
    {
        let slots = ctx.readers.acquire_many(2).await?;
        let first = site.profile.pool.acquire().await?;
        let second = site.profile.pool.acquire().await?;
        let params = json!({"name":"janosik_search_cards","arguments":{"boardId":site.board,"query":"nothing"}});
        let search = call(&ctx, &params);
        tokio::pin!(search);
        tokio::select! {
            biased;
            _=&mut search=>panic!("a search bypassed the reader gate"),
            _=tokio::task::yield_now()=>{}
        }
        let response = timeout(Duration::from_secs(2), site.send(site.agent())).await?;
        assert_eq!(response.status(), 200);
        drop((slots, first, second));
        let result = timeout(Duration::from_secs(2), search).await?.unwrap();
        assert_ne!(result["isError"], true);
    }
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn forbidden_names_paths_and_raw_identity_never_reach_the_writer() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    for name in [
        "find_own_logs",
        "list_members",
        "create_share",
        "upload_attachment",
        "download_attachment",
        "get_profile",
        "apply_run_revert",
        "decide_approval",
        "pause_session",
        "resume_agents",
        "raw_command",
        "get_board/../users",
    ] {
        assert_eq!(
            call(
                &ctx,
                &json!({"name":format!("janosik_{name}"),"arguments":{}})
            )
            .await
            .unwrap_err(),
            UNKNOWN_TOOL
        );
    }
    for (name, args) in [
        (
            "get_card",
            json!({"boardId":site.board,"cardId":"a","outputPath":"x"}),
        ),
        (
            "add_comment",
            json!({"cardId":"a","text":"body","filePath":"x"}),
        ),
        (
            "create_card",
            json!({"boardId":site.board,"columnId":"a","title":"body","actorId":"someone"}),
        ),
        ("list_boards", json!({"apiTokenId":"other"})),
        (
            "start_session",
            json!({"boardId":site.board,"sessionId":"forged"}),
        ),
        (
            "claim_card",
            json!({"boardId":site.board,"cardId":"a","leaseMs":0}),
        ),
        ("plan_changes", json!({"boardId":site.board,"commands":[]})),
        (
            "plan_changes",
            json!({"boardId":site.board,"commands":[{"commandId":"x","action":{"type":"ADD_CARD","actorId":"forged"}}]}),
        ),
        (
            "plan_changes",
            json!({"boardId":site.board,"commands":[{"commandId":"x","action":{"type":"ADD_CARD"},"ifMatchVersions":{"card:a":-1}}]}),
        ),
        (
            "request_approval",
            json!({"boardId":site.board,"kind":"custom","plan":{"boardId":site.board,"schemaVersion":1,"commands":[{"action":{"nested":{"filePath":"local"}}}]}}),
        ),
        ("list_comments", json!({"cardId":"a/../b"})),
        ("list_comments", json!({"cardId":"a%2fb"})),
    ] {
        assert_eq!(
            call(
                &ctx,
                &json!({"name":format!("janosik_{name}"),"arguments":args})
            )
            .await
            .unwrap_err(),
            INVALID_PARAMS
        );
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM Command")
        .fetch_one(&site.profile.pool)
        .await?;
    assert_eq!(count, 0);
    drop(ctx);
    site.close().await;
    Ok(())
}

// The SDK is a CI peer only. The shipped executable never invokes Node.
// This opt-in test gives the client a short-lived secret over an anonymous
// pipe. Only HTTP carries MCP traffic.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "run with the MCP workspace installed"]
async fn typescript_client() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let mut issue = site.owner();
    *issue.uri_mut() = "/api/v1/users/me/tokens".parse()?;
    *issue.body_mut()=axum::body::Body::from(json!({
        "name":"SDK fixture","boardId":site.board,"scopePreset":"worker","rateLimitPerMinute":120
    }).to_string());
    let issued = site.send(issue).await;
    assert_eq!(issued.status(), 201);
    let key = value(issued).await;
    let token = key["token"].as_str().expect("owner received a new key");
    let column: String =
        sqlx::query_scalar("SELECT id FROM [Column] WHERE boardId=? ORDER BY position,id LIMIT 1")
            .bind(&site.board)
            .fetch_one(&site.profile.pool)
            .await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/mcp", listener.local_addr()?);
    let mut server = crate::api::serve(listener, site.profile.clone())?;
    let mut child = Command::new("node")
        .args(["--import", "tsx", "scripts/desktop/mcp-client.ts"])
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
        json!({"url":url,"token":token,"boardId":site.board,"columnId":column})
    )?;
    let finished = timeout(Duration::from_secs(60), async {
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
    server.task.abort();
    let _ = (&mut server.task).await;
    drop(server);
    timeout(Duration::from_secs(3), async {
        while Arc::strong_count(&site.profile) > 2 {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    site.close().await;
    assert!(finished??.success(), "SDK integration failed");
    Ok(())
}
