use super::*;
use futures_util::TryStreamExt;
use std::time::Duration;
use tokio::time::timeout;

const SID: &str = "mcp-session-id";
const VERSION: &str = "2025-06-18";
const WAIT: Duration = Duration::from_secs(3);

impl Key {
    fn mcp(&self, s: &Site, sid: Option<&HeaderValue>, data: Value) -> Request<Body> {
        let method = if data.is_null() {
            Method::GET
        } else {
            Method::POST
        };
        let mut req = request(self.bearer(s), method, "/mcp", data);
        req.headers_mut().insert(
            ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        );
        if let Some(sid) = sid {
            req.headers_mut().insert(SID, sid.clone());
            req.headers_mut()
                .insert("mcp-protocol-version", HeaderValue::from_static(VERSION));
        }
        req
    }

    pub(super) fn initialize(&self, s: &Site) -> Request<Body> {
        self.mcp(s,None,json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
            "protocolVersion":VERSION, "capabilities":{}, "clientInfo":{"name":"client","version":"1"}
        }}))
    }

    pub(super) async fn connect(&self, s: &Site) -> HeaderValue {
        let opened = s.send(self.initialize(s)).await;
        assert_eq!(opened.status(), 200);
        let sid = opened.headers()[SID].clone();
        let notify = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
        assert_eq!(s.send(self.mcp(s, Some(&sid), notify)).await.status(), 202);
        sid
    }

    pub(super) async fn tool(
        &self,
        s: &Site,
        sid: &HeaderValue,
        id: usize,
        name: &str,
        args: Value,
    ) -> Value {
        let msg = json!({"jsonrpc":"2.0","id":id,"method":"tools/call",
                       "params":{"name":format!("janosik_{name}"),"arguments":args}});
        send(s, self.mcp(s, Some(sid), msg), 200).await
    }
}

#[tokio::test]
async fn live_pat_streams_stop_on_owner_revocation_or_replacement_before_heartbeat() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let other = Key::worker(&site, "Other client").await;
    let other_session = other.connect(&site).await;
    let path = format!("/api/v1/boards/{}/events?since=0", site.board);
    for rotate in [false, true] {
        let key = Key::worker(&site, "Connected client").await;
        let sid = key.connect(&site).await;
        let open = site.send(key.get(&site, &path)).await;
        assert_eq!(open.status(), 200);
        assert_eq!(open.headers()[CONTENT_TYPE], "text/event-stream");
        let mut board = open.into_body().into_data_stream();
        let open = site.send(key.mcp(&site, Some(&sid), Value::Null)).await;
        assert_eq!(open.status(), 200);
        assert_eq!(open.headers()[CONTENT_TYPE], "text/event-stream");
        let mut mcp = open.into_body().into_data_stream();
        assert!(timeout(WAIT, mcp.try_next())
            .await??
            .unwrap()
            .starts_with(b":"));

        // Both readers are already asleep. No manual publication, command or
        // ping can wake them before we observe the committed access change.
        let mut next_board = Box::pin(board.try_next());
        let mut next_mcp = Box::pin(mcp.try_next());
        tokio::select! {
            biased;
            _ = &mut next_board => panic!("board feed was not idle"),
            _ = &mut next_mcp => panic!("MCP feed was not idle"),
            _ = std::future::ready(()) => {}
        }
        drop(site.profile.writer().pause().await?);
        let mut access = site.profile.writer().events().watch_access();
        if rotate {
            key.replace(&site).await;
        } else {
            key.revoke(&site).await;
        }
        timeout(WAIT, access.changed()).await??;
        let (a, b) = timeout(WAIT, async { tokio::try_join!(next_board, next_mcp) }).await??;
        assert!(a.is_none() && b.is_none());
        assert_eq!(site.send(key.get(&site, &path)).await.status(), 401);
        assert_eq!(site.send(key.initialize(&site)).await.status(), 401);
        let ping = json!({"jsonrpc":"2.0","id":1,"method":"ping"});
        assert_eq!(
            site.send(key.mcp(&site, Some(&sid), ping.clone()))
                .await
                .status(),
            401
        );
        assert_eq!(
            site.send(other.mcp(&site, Some(&other_session), ping))
                .await
                .status(),
            200
        );
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn rest_and_mcp_share_a_per_client_budget() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let limited = Key::issue(
        &site,
        TOKENS,
        json!({"name":"One unit","scopePreset":"observer","rateLimitPerMinute":1}),
    )
    .await;
    let other = Key::worker(&site, "Separate").await;
    assert_eq!(
        site.send(limited.get(&site, "/api/v1/auth/me"))
            .await
            .status(),
        200
    );
    let denied = site.send(limited.initialize(&site)).await;
    assert_eq!(denied.status(), 429);
    assert!(denied.headers()[RETRY_AFTER].to_str()?.parse::<u64>()? > 0);
    assert_eq!(site.send(other.initialize(&site)).await.status(), 200);
    site.close().await;
    Ok(())
}
