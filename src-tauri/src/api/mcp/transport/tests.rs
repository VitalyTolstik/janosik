use super::*;
use crate::api::access_tests::{value, Site};
use axum::body::{to_bytes, Body, Bytes};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{stream, TryStreamExt};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tempfile::tempdir;
use tokio::time::timeout;
use tower::ServiceExt;

mod queued;

type Test = Result<(), Box<dyn std::error::Error>>;
const CURRENT: &str = "2025-06-18";

fn request(mut req: Request, method: Method, sid: Option<&HeaderValue>) -> Request {
    *req.uri_mut() = "/mcp".parse().unwrap();
    *req.method_mut() = method;
    *req.body_mut() = Body::empty();
    req.headers_mut().insert(
        header::ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );
    if let Some(sid) = sid {
        req.headers_mut().insert(SESSION, sid.clone());
        req.headers_mut()
            .insert(VERSION, HeaderValue::from_static(CURRENT));
    }
    req
}

fn post(site: &Site, sid: Option<&HeaderValue>, data: Value) -> Request {
    let mut req = request(site.agent(), Method::POST, sid);
    *req.body_mut() = Body::from(data.to_string());
    req
}

fn init(version: &str) -> Value {
    json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
        "protocolVersion": version, "capabilities":{}, "clientInfo":{"name":"client","version":"1"}
    }})
}

fn ping() -> Value {
    json!({"jsonrpc":"2.0","id":"0","method":"ping"})
}

async fn ready(site: &Site) -> HeaderValue {
    let result = site.send(post(site, None, init(CURRENT))).await;
    assert_eq!(result.status(), 200);
    let sid = result.headers()[SESSION].clone();
    let notify = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
    let res = site.send(post(site, Some(&sid), notify)).await;
    assert_eq!(res.status(), 202);
    assert!(to_bytes(res.into_body(), 1).await.unwrap().is_empty());
    sid
}

#[tokio::test]
async fn negotiate_once_then_exchange_json_and_single_event_replies() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let res = site.send(post(&site, None, init("2025-11-25"))).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
    let sid = res.headers()[SESSION].clone();
    assert_eq!(URL_SAFE_NO_PAD.decode(sid.as_bytes())?.len(), 32);
    let response = value(res).await;
    assert_eq!(response["id"], 0);
    assert_eq!(response["result"]["protocolVersion"], CURRENT);
    assert_eq!(response["result"]["capabilities"], json!({"tools":{}}));
    let rpc = |data| post(&site, Some(&sid), data);
    assert_eq!(site.send(rpc(init(CURRENT))).await.status(), 400);
    let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
    assert_eq!(
        value(site.send(rpc(list.clone())).await).await["error"]["code"],
        -32002
    );
    let notify = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
    assert_eq!(site.send(rpc(notify)).await.status(), 202);
    let res = site.send(rpc(list)).await;
    let data: Value = serde_json::from_slice(&to_bytes(res.into_body(), 1024 * 1024).await?)?;
    assert!(!data["result"]["tools"].as_array().unwrap().is_empty());
    let mut req = rpc(ping());
    req.headers_mut().insert(
        header::ACCEPT,
        "text/event-stream, application/json;q=0.1".parse()?,
    );
    let res = site.send(req).await;
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let frame = to_bytes(res.into_body(), 1024).await?;
    let json = std::str::from_utf8(&frame)?
        .strip_prefix("data: ")
        .unwrap()
        .strip_suffix("\n\n")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(json)?,
        json!({"jsonrpc":"2.0","id":"0","result":{}})
    );
    let unknown = json!({"jsonrpc":"2.0","id":"bad","method":"secret-value"});
    let error = value(site.send(rpc(unknown)).await).await;
    assert_eq!(error["error"]["code"], -32601);
    assert!(!error.to_string().contains("secret-value"));
    assert_eq!(
        site.send(request(site.agent(), Method::DELETE, Some(&sid)))
            .await
            .status(),
        204
    );
    assert_eq!(site.send(rpc(ping())).await.status(), 404);
    assert_ne!(ready(&site).await, sid);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn reversing_a_blocker_via_mcp_keeps_the_graph_and_command_history_intact() -> Test {
    use crate::api::create_tests::{add, with};
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker' WHERE id='token'")
        .execute(&site.profile.pool)
        .await?;
    for id in ["a", "b"] {
        let body = add(&site, 0, id).await;
        assert_eq!(site.send(with(site.owner(), &body)).await.status(), 200);
    }
    let sid = ready(&site).await;
    for (id, from, to) in [(1, "a", "b"), (2, "b", "a"), (3, "b", "a")] {
        let data = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{
            "name":"janosik_add_card_link","arguments":{
                "boardId":site.board,"cardId":from,"targetCardId":to,"linkType":"blocks"
            }
        }});
        let reply = site.send(post(&site, Some(&sid), data)).await;
        assert_eq!(reply.status(), 200);
        let result = &value(reply).await["result"];
        if id > 1 {
            assert_eq!(result["isError"], true);
            assert_eq!(result["structuredContent"]["status"], 409);
            assert_eq!(result["structuredContent"]["code"], "link_cycle");
        }
        let state: (i64, i64, i64, i64) = sqlx::query_as(
            "SELECT commandSeq, (SELECT count(*) FROM Command),
              (SELECT count(*) FROM CardLink WHERE deletedAt IS NULL),
              (SELECT count(*) FROM CardLink WHERE fromCardId='a' AND toCardId='b')
             FROM DesktopProfile",
        )
        .fetch_one(&site.profile.pool)
        .await?;
        assert_eq!(state, (3, 3, 1, 1));
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn every_request_uses_the_same_valid_bearer_and_negotiated_version() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let sid = ready(&site).await;
    for method in [Method::POST, Method::GET, Method::DELETE] {
        let owner = request(site.owner(), method.clone(), Some(&sid));
        assert_eq!(site.send(owner).await.status(), 403);
        let mut req = request(site.agent(), method.clone(), Some(&sid));
        req.headers_mut().remove(header::AUTHORIZATION);
        assert_eq!(site.send(req).await.status(), 401);
        let mut req = request(site.agent(), method.clone(), Some(&sid));
        req.headers_mut()
            .insert(header::ORIGIN, "https://outside.invalid".parse()?);
        assert_eq!(site.send(req).await.status(), 403);
    }
    let rpc = || post(&site, Some(&sid), ping());
    for field in [SESSION, VERSION, "content-type"] {
        let mut req = rpc();
        let duplicate = req.headers()[field].clone();
        req.headers_mut().append(field, duplicate);
        assert_eq!(site.send(req).await.status(), 400);
    }
    for field in [SESSION, VERSION] {
        let mut req = rpc();
        req.headers_mut().remove(field);
        assert_eq!(site.send(req).await.status(), 400);
    }
    let mut req = rpc();
    req.headers_mut().insert(VERSION, "2025-03-26".parse()?);
    assert_eq!(site.send(req).await.status(), 400);
    let legacy = site.send(post(&site, None, init("2025-03-26"))).await;
    let sid_legacy = legacy.headers()[SESSION].clone();
    assert_eq!(
        value(legacy).await["result"]["protocolVersion"],
        "2025-03-26"
    );
    let mut req = post(&site, Some(&sid_legacy), ping());
    req.headers_mut().remove(VERSION);
    assert_eq!(site.send(req).await.status(), 200);
    let mut req = request(site.agent(), Method::GET, Some(&sid));
    req.headers_mut().insert("x-agent-session", sid.clone());
    assert_eq!(site.send(req).await.status(), 403);
    sqlx::query("UPDATE ApiToken SET boardId=NULL")
        .execute(&site.profile.pool)
        .await?;
    assert_eq!(site.send(rpc()).await.status(), 403);
    sqlx::query("UPDATE ApiToken SET boardId=?")
        .bind(&site.board)
        .execute(&site.profile.pool)
        .await?;
    assert_eq!(site.send(rpc()).await.status(), 200);
    // Rotation in place must be as effective as issuing a new key.
    let token = format!("jnk_{}", URL_SAFE_NO_PAD.encode([9u8; 32]));
    sqlx::query("UPDATE ApiToken SET tokenHash=?")
        .bind(hex::encode(Sha256::digest(token.as_bytes())))
        .execute(&site.profile.pool)
        .await?;
    assert_eq!(site.send(rpc()).await.status(), 401);
    for method in [Method::POST, Method::GET, Method::DELETE] {
        let mut req = request(site.agent(), method, Some(&sid));
        req.headers_mut()
            .insert(header::AUTHORIZATION, format!("Bearer {token}").parse()?);
        assert_eq!(site.send(req).await.status(), 403);
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn rotation_releases_all_four_slots_even_without_open_event_streams() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    for _ in 0..4 {
        let _ = ready(&site).await;
    }
    assert_eq!(
        site.send(post(&site, None, init(CURRENT))).await.status(),
        503
    );
    let fresh = format!("jnk_{}", URL_SAFE_NO_PAD.encode([14u8; 32]));
    sqlx::query("UPDATE ApiToken SET tokenHash=? WHERE id='token'")
        .bind(hex::encode(Sha256::digest(fresh.as_bytes())))
        .execute(&site.profile.pool)
        .await?;
    for status in [200, 200, 200, 200, 503] {
        let mut req = post(&site, None, init(CURRENT));
        req.headers_mut()
            .insert(header::AUTHORIZATION, format!("Bearer {fresh}").parse()?);
        assert_eq!(site.send(req).await.status(), status);
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn validate_http_and_single_json_rpc_messages_before_dispatch() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let sid = ready(&site).await;
    let rpc = |data| post(&site, Some(&sid), data);
    for method in [Method::HEAD, Method::PUT] {
        let res = site.send(request(site.agent(), method, Some(&sid))).await;
        assert_eq!(res.status(), 405);
        assert_eq!(res.headers()[header::ALLOW], "POST, GET, DELETE");
    }
    let mut req = rpc(ping());
    *req.uri_mut() = "/mcp?token=forbidden".parse()?;
    assert_eq!(site.send(req).await.status(), 400);
    for (field, val, code) in [
        (header::ACCEPT, "application/json", 406),
        (
            header::ACCEPT,
            "text/event-stream, application/json;q=0",
            406,
        ),
        (
            header::ACCEPT,
            "application/json, text/event-stream;q=2",
            406,
        ),
        (header::CONTENT_TYPE, "text/plain", 415),
        (header::CONTENT_ENCODING, "gzip", 415),
    ] {
        let mut req = rpc(ping());
        req.headers_mut().insert(field, val.parse()?);
        assert_eq!(site.send(req).await.status(), code);
    }
    let mut req = rpc(ping());
    *req.body_mut() = Body::from("{");
    assert_eq!(value(site.send(req).await).await["error"]["code"], -32700);
    for data in [
        json!([ping()]),
        json!({"method":"ping","id":1}),
        json!({"jsonrpc":"2.0","method":"ping","id":null}),
        json!({"jsonrpc":"2.0","method":"ping","id":1,"params":[]}),
        json!({"jsonrpc":"2.0","method":"tools/call"}),
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","id":1}),
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":null}}),
    ] {
        assert_eq!(site.send(rpc(data)).await.status(), 400);
    }
    let mut boundary = ping().to_string().into_bytes();
    boundary.resize(256 * 1024, b' ');
    for (suffix, code) in [("", 200), (" ", 413)] {
        let mut req = rpc(ping());
        let chunks = [
            Bytes::from(boundary.clone()),
            Bytes::from_static(suffix.as_bytes()),
        ];
        *req.body_mut() = Body::from_stream(stream::iter(chunks.map(Ok::<_, std::io::Error>)));
        assert_eq!(site.send(req).await.status(), code);
    }
    // The guard ran before the body, but the credential can be revoked while reading it.
    let pool = site.profile.pool.clone();
    let mut req = rpc(ping());
    *req.body_mut() = Body::from_stream(stream::once(async move {
        sqlx::query("UPDATE ApiToken SET revokedAt=1")
            .execute(&pool)
            .await?;
        Ok::<_, sqlx::Error>(Bytes::from(ping().to_string()))
    }));
    assert_eq!(site.send(req).await.status(), 403);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn standalone_stream_stops_on_delete_revocation_or_pause() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    for (scoped, mutation, expected) in [
        (true, None, 404),
        (true, Some("UPDATE Board SET agentsPausedAt=1"), 404),
        (true, Some("UPDATE ApiToken SET revokedAt=1"), 401),
        (
            true,
            Some("UPDATE ApiToken SET expiresAt=CAST(unixepoch('subsec')*1000 AS INTEGER)+100"),
            401,
        ),
        (false, Some("UPDATE ApiToken SET individualPausedAt=1"), 404),
    ] {
        sqlx::query("UPDATE Board SET agentsPausedAt=NULL")
            .execute(&site.profile.pool)
            .await?;
        sqlx::query(
            "UPDATE ApiToken SET revokedAt=NULL,expiresAt=NULL,individualPausedAt=NULL,boardId=?",
        )
        .bind(scoped.then_some(&site.board))
        .execute(&site.profile.pool)
        .await?;
        let sid = ready(&site).await;
        let get = || request(site.agent(), Method::GET, Some(&sid));
        let mut req = get();
        req.headers_mut()
            .insert(header::ACCEPT, "application/json".parse()?);
        assert_eq!(site.send(req).await.status(), 406);
        let res = site.send(get()).await;
        assert_eq!(res.status(), 200);
        let mut stream = res.into_body().into_data_stream();
        let frame = timeout(Duration::from_secs(2), stream.try_next())
            .await??
            .unwrap();
        assert_eq!(frame, ": connected\n\n");
        assert_eq!(site.send(get()).await.status(), 409);
        if let Some(sql) = mutation {
            sqlx::query(sql).execute(&site.profile.pool).await?;
            site.profile.writer().events().access_changed();
        } else {
            assert_eq!(
                site.send(request(site.agent(), Method::DELETE, Some(&sid)))
                    .await
                    .status(),
                204
            );
        }
        assert!(timeout(Duration::from_secs(2), stream.try_next())
            .await??
            .is_none());
        assert_eq!(site.send(get()).await.status(), expected);
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn full_session_still_accepts_cancellation_and_releases_slots_on_drop() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let sid = ready(&site).await;
    let rpc = |data| post(&site, Some(&sid), data);
    let mut blocked = Vec::new();
    for _ in 0..4 {
        let mut req = rpc(ping());
        let (entered, started) = tokio::sync::oneshot::channel();
        *req.body_mut() = Body::from_stream(stream::once(async move {
            let _ = entered.send(());
            std::future::pending::<Result<Bytes, std::io::Error>>().await
        }));
        let mut pending = Box::pin(site.send(req));
        tokio::select! {
            signal=started=>signal?,
            res=&mut pending=>panic!("request finished early: {}", res.status()),
        }
        blocked.push(pending);
    }
    let busy = site.send(rpc(ping())).await;
    assert_eq!(busy.status(), 503);
    assert_eq!(busy.headers()[header::RETRY_AFTER], "1");
    let cancel =
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}});
    assert_eq!(site.send(rpc(cancel)).await.status(), 202);
    drop(blocked);
    let mut held = Vec::new();
    for _ in 0..4 {
        let response = site.send(rpc(ping())).await;
        assert_eq!(response.status(), 200);
        held.push(
            response
                .into_body()
                .into_data_stream()
                .try_next()
                .await?
                .unwrap(),
        );
    }
    assert_eq!(site.send(rpc(ping())).await.status(), 503);
    drop(held);
    assert_eq!(site.send(rpc(ping())).await.status(), 200);
    for _ in 0..3 {
        ready(&site).await;
    }
    assert_eq!(
        site.send(post(&site, None, init(CURRENT))).await.status(),
        503
    );
    assert_eq!(
        site.send(request(site.agent(), Method::DELETE, Some(&sid)))
            .await
            .status(),
        204
    );
    ready(&site).await;
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn cancellation_reaches_the_active_tool_even_after_http_disconnect() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let (started, mut waits) = tokio::sync::mpsc::channel(1);
    // The test route signals both entry and drop of a pending REST call.
    let boards = axum::routing::get(move || {
        let started = started.clone();
        async move {
            let (held, dropped) = tokio::sync::oneshot::channel::<()>();
            started.send(dropped).await.unwrap();
            std::future::pending::<()>().await;
            drop(held);
        }
    });
    let app = crate::api::protect(
        site.profile.clone(),
        &site.session,
        Router::new().route("/api/v1/boards", boards),
    );
    let send = |req| app.clone().oneshot(req);
    let init = send(post(&site, None, init(CURRENT))).await?;
    let sid = &init.headers()[SESSION];
    let rpc = |data| send(post(&site, Some(sid), data));
    let notify = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
    assert_eq!(rpc(notify).await?.status(), 202);
    for (id, disconnect) in [(23, false), (24, true)] {
        let tool = json!({"jsonrpc":"2.0","id":id,"method":"tools/call",
                       "params":{"name":"janosik_list_boards","arguments":{}}});
        let mut pending = Box::pin(rpc(tool.clone()));
        let dropped = tokio::select! {
            res=&mut pending=>panic!("tool finished early: {}", res?.status()),
            rx=waits.recv()=>rx.unwrap(),
        };
        let remaining = (!disconnect).then_some(pending);
        assert_eq!(rpc(tool).await?.status(), 409);
        let cancel =
            json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}});
        assert_eq!(rpc(cancel).await?.status(), 202);
        assert!(timeout(Duration::from_secs(2), dropped).await?.is_err());
        if let Some(response) = remaining {
            assert_eq!(response.await?.status(), 202);
        }
    }
    drop(app);
    site.close().await;
    Ok(())
}
