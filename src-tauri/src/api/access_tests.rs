use super::*;
use crate::{
    db::writer::Actor,
    policy::{Operation, PolicyGate},
};
use axum::{
    body::{to_bytes, Body},
    http::{header::*, Request},
    routing::get,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tower::ServiceExt;

type Result = std::result::Result<(), Box<dyn std::error::Error>>;
const HOST_VALUE: &str = "127.0.0.1:3848";

pub(super) struct Site {
    app: Router,
    pub(super) profile: Arc<Profile>,
    pub(super) session: DesktopSession,
    pub(super) board: String,
    pub(super) pat: String,
}

impl Site {
    pub(super) async fn new(root: &std::path::Path) -> Self {
        let site = Self::reopen(root).await;
        sqlx::query(
            "INSERT INTO ApiToken(id,userId,tokenHash,name,scopePreset,boardId)
                       VALUES('token',?,?,'test','observer',?)",
        )
        .bind(site.profile.owner_id())
        .bind(hex::encode(Sha256::digest(site.pat.as_bytes())))
        .bind(&site.board)
        .execute(&site.profile.pool)
        .await
        .unwrap();
        site
    }

    // Opening an existing profile must never repair missing authorization rows.
    pub(super) async fn reopen(root: &std::path::Path) -> Self {
        let profile = Arc::new(Profile::open(root).await.unwrap());
        let board = sqlx::query_scalar("SELECT id FROM Board")
            .fetch_one(&profile.pool)
            .await
            .unwrap();
        let pat = format!("jnk_{}", URL_SAFE_NO_PAD.encode([7u8; 32]));
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).unwrap();
        let session = DesktopSession {
            port: 3848,
            access_token: hex::encode(secret),
        };
        let app = router(profile.clone(), &session);
        Self {
            app,
            profile,
            session,
            board,
            pat,
        }
    }
    fn request(&self) -> Request<Body> {
        Request::builder().method("POST").uri(format!("/api/v1/boards/{}/commands",self.board))
            .header(HOST,HOST_VALUE).header(CONTENT_TYPE,"application/json")
            .body(Body::from(json!({
                "commandId":"id","action":{"type":"RENAME_BOARD","boardId":"ignored","title":"Test","at":1}
            }).to_string())).unwrap()
    }
    pub(super) fn owner(&self) -> Request<Body> {
        let mut r = self.request();
        r.headers_mut()
            .insert(ORIGIN, HeaderValue::from_static(access::origin()));
        r.headers_mut().insert(
            AUTHORIZATION,
            format!("Bearer {}", self.session.access_token)
                .parse()
                .unwrap(),
        );
        r
    }
    pub(super) fn agent(&self) -> Request<Body> {
        let mut r = self.request();
        r.headers_mut().insert(
            AUTHORIZATION,
            format!("Bearer {}", self.pat).parse().unwrap(),
        );
        r
    }
    pub(super) async fn send(&self, r: Request<Body>) -> Response {
        self.app.clone().oneshot(r).await.unwrap()
    }
    pub(super) async fn close(self) {
        drop(self.app);
        Arc::into_inner(self.profile).unwrap().close().await;
    }
}

pub(super) async fn value(res: Response) -> Value {
    serde_json::from_slice(&to_bytes(res.into_body(), 8192).await.unwrap()).unwrap()
}

#[tokio::test]
async fn owner_requires_a_single_matching_origin_and_host() -> Result {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let missing = s.send(s.request()).await;
    assert_eq!(missing.status(), 401);
    assert_eq!(missing.headers()[WWW_AUTHENTICATE], "Bearer");
    for (header, wrong) in [
        (ORIGIN, "null"),
        (ORIGIN, "https://outside.invalid"),
        (ORIGIN, "http://tauri.localhost.evil.invalid"),
        (HOST, "localhost:3848"),
        (HOST, "127.0.0.1:3847"),
        (HOST, "127.0.0.1"),
    ] {
        let mut request = s.owner();
        request.headers_mut().insert(header, wrong.parse()?);
        request
            .headers_mut()
            .insert("x-forwarded-host", HOST_VALUE.parse()?);
        let res = s.send(request).await;
        assert_eq!(res.status(), 403);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }
    for header in [HOST, ORIGIN, AUTHORIZATION] {
        let mut req = s.owner();
        let val = req.headers()[&header].clone();
        req.headers_mut().append(header, val);
        assert_eq!(s.send(req).await.status(), 403);
    }
    for header in [HOST, ORIGIN] {
        let mut req = s.owner();
        req.headers_mut().remove(header);
        assert_eq!(s.send(req).await.status(), 403);
    }
    let mut invalid = s.owner();
    invalid
        .headers_mut()
        .insert(AUTHORIZATION, "Bearer jnk_short".parse()?);
    assert_eq!(s.send(invalid).await.status(), 401);
    let response = s.send(s.owner()).await;
    assert_eq!(response.status(), 200);
    let body = value(response).await;
    assert_eq!(body["seq"], 1);
    assert!(!body.to_string().contains(&s.session.access_token));
    assert_eq!(s.send(s.request()).await.status(), 401);
    sqlx::query("UPDATE User SET disabledAt=2")
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(s.send(s.owner()).await.status(), 401);
    assert_eq!(s.send(s.agent()).await.status(), 401);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn observer_revocation_pause_and_replay_are_checked_on_the_real_command_route() -> Result {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let denied = s.send(s.agent()).await;
    assert_eq!(denied.status(), 403);
    assert_eq!(value(denied).await["code"], "scope_denied");
    sqlx::query("UPDATE ApiToken SET scopePreset='worker',readOnly=1")
        .execute(db)
        .await?;
    assert_eq!(s.send(s.agent()).await.status(), 403);
    sqlx::query("UPDATE ApiToken SET readOnly=0")
        .execute(db)
        .await?;
    let mut spoof = s.agent();
    *spoof.body_mut() = Body::from(r#"{"actor":{"userId":"owner"},"action":{},"commandId":"x"}"#);
    assert_eq!(s.send(spoof).await.status(), 400);
    let mut foreign = s.agent();
    *foreign.uri_mut() = "/api/v1/boards/foreign/commands".parse()?;
    assert_eq!(s.send(foreign).await.status(), 403);
    let mut wrong = s.agent();
    wrong
        .headers_mut()
        .insert("x-agent-session", "unknown".parse()?);
    assert_eq!(s.send(wrong).await.status(), 403);
    sqlx::query("INSERT INTO AgentSession(id,userId,apiTokenId,boardId) SELECT 'active',userId,id,boardId FROM ApiToken")
        .execute(db).await?;
    let agent = || {
        let mut request = s.agent();
        request
            .headers_mut()
            .insert("x-agent-session", "active".parse().unwrap());
        request
    };
    assert_eq!(s.send(agent()).await.status(), 200);
    assert_eq!(s.send(agent()).await.status(), 200);
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT count(*)=1 AND actorType='agent' AND apiTokenId='token' AND agentSessionId='active' FROM Command"
    ).fetch_one(db).await?);
    for (pause, resume) in [
        (
            "UPDATE ApiToken SET individualPausedAt=1",
            "UPDATE ApiToken SET individualPausedAt=NULL",
        ),
        (
            "UPDATE ApiToken SET stopAllPausedAt=1",
            "UPDATE ApiToken SET stopAllPausedAt=NULL",
        ),
        (
            "UPDATE AgentSession SET pausedAt=1",
            "UPDATE AgentSession SET pausedAt=NULL",
        ),
        (
            "UPDATE Board SET agentsPausedAt=1",
            "UPDATE Board SET agentsPausedAt=NULL",
        ),
    ] {
        sqlx::query(pause).execute(db).await?;
        let res = s.send(agent()).await;
        assert_eq!(res.status(), 403);
        assert_eq!(value(res).await["code"], "agent_paused");
        sqlx::query(resume).execute(db).await?;
    }
    sqlx::query("UPDATE AgentSession SET lastHeartbeatAt=1")
        .execute(db)
        .await?;
    assert_eq!(s.send(agent()).await.status(), 403);
    sqlx::query("UPDATE ApiToken SET expiresAt=1")
        .execute(db)
        .await?;
    assert_eq!(s.send(s.agent()).await.status(), 401);
    sqlx::query("UPDATE ApiToken SET expiresAt=NULL,revokedAt=1")
        .execute(db)
        .await?;
    assert_eq!(s.send(s.agent()).await.status(), 401);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn cors_preflight_is_strict_and_sync_headers_survive_304() -> Result {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let options = |origin: &'static str, method: &'static str, headers: &'static str| {
        Request::builder()
            .method("OPTIONS")
            .uri("/api/v1/boards/b/commands")
            .header(HOST, HOST_VALUE)
            .header(ORIGIN, origin)
            .header(ACCESS_CONTROL_REQUEST_METHOD, method)
            .header(ACCESS_CONTROL_REQUEST_HEADERS, headers)
            .body(Body::empty())
            .unwrap()
    };
    let allowed = s
        .send(options(
            access::origin(),
            "POST",
            "authorization, Content-Type,If-Match, x-janosik-read-model",
        ))
        .await;
    assert_eq!(allowed.status(), 204);
    assert_eq!(
        allowed.headers()[ACCESS_CONTROL_ALLOW_ORIGIN],
        access::origin()
    );
    assert!(allowed
        .headers()
        .get(ACCESS_CONTROL_ALLOW_CREDENTIALS)
        .is_none());
    for req in [
        options("null", "GET", "Authorization"),
        options(access::origin(), "TRACE", "Authorization"),
        options(access::origin(), "GET", "Authorization, Cookie"),
    ] {
        assert_eq!(s.send(req).await.status(), 403);
    }
    for status in [StatusCode::OK, StatusCode::NOT_MODIFIED] {
        let app = protect(
            s.profile.clone(),
            &s.session,
            Router::new().route(
                "/test",
                get(move || async move {
                    (
                        status,
                        [
                            ("etag", "\"b\""),
                            ("x-board-seq", "42"),
                            ("x-attachment-count", "3"),
                            ("x-delta-resync", "1"),
                        ],
                    )
                }),
            ),
        );
        let req = Request::builder()
            .uri("/test")
            .header(HOST, HOST_VALUE)
            .header(ORIGIN, access::origin())
            .header(AUTHORIZATION, format!("Bearer {}", s.session.access_token))
            .body(Body::empty())?;
        let res = app.oneshot(req).await?;
        assert_eq!(res.status(), status);
        let exposed = res.headers()[ACCESS_CONTROL_EXPOSE_HEADERS]
            .to_str()?
            .to_ascii_lowercase();
        for name in [
            "etag",
            "x-api-version",
            "x-request-id",
            "x-board-seq",
            "x-attachment-count",
            "x-delta-resync",
        ] {
            assert!(exposed.split(", ").any(|v| v == name) && res.headers().contains_key(name));
        }
    }
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn pat_budget_does_not_limit_owner_and_restore_invalidates_the_old_key() -> Result {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    sqlx::query("UPDATE ApiToken SET rateLimitPerMinute=1,scopePreset='worker'")
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(s.send(s.agent()).await.status(), 200);
    let limited = s.send(s.agent()).await;
    assert_eq!(limited.status(), 429);
    assert!(limited.headers().contains_key(RETRY_AFTER));
    let mut owner = s.owner();
    *owner.body_mut() = Body::from(
        json!({
            "commandId":"own","action":{"type":"RENAME_BOARD","title":"Owner","at":1}
        })
        .to_string(),
    );
    assert_eq!(s.send(owner).await.status(), 200);
    let copy = s.profile.backup().await?;
    s.close().await;
    Profile::restore(dir.path(), &copy).await?;
    let restored = Site::reopen(dir.path()).await;
    assert_eq!(restored.send(restored.agent()).await.status(), 401);
    restored.close().await;
    Ok(())
}

#[tokio::test]
async fn policy_enforces_done_approval_destructive_denial_and_owner_only_revert() -> Result {
    use crate::db::writer::WriteError;
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let mut c = s.profile.pool.acquire().await?;
    let actor = Actor {
        token_hash: Some(hex::encode(Sha256::digest(s.pat.as_bytes()))),
        user_id: s.profile.owner_id().into(),
        token_id: Some("token".into()),
        session_id: None,
    };
    let board = Some(s.board.as_str());
    sqlx::query("UPDATE ApiToken SET scopePreset='worker', trustedCi=1")
        .execute(&mut *c)
        .await?;
    PolicyGate::check(&mut c, &actor, board, Operation::Edit, 5).await?;
    assert!(matches!(
        PolicyGate::check(&mut c, &actor, board, Operation::EnterDone, 5).await,
        Err(WriteError::ScopeDenied)
    ));
    sqlx::query("UPDATE Board SET agentPolicy=?")
        .bind(
            json!({"schemaVersion":1,"destructive":"deny","requireApprovalFor":["move_to_done"]})
                .to_string(),
        )
        .execute(&mut *c)
        .await?;
    sqlx::query("UPDATE ApiToken SET scopePreset='reviewer',trustedCi=0")
        .execute(&mut *c)
        .await?;
    assert!(matches!(
        PolicyGate::check(&mut c, &actor, board, Operation::EnterDone, 5).await,
        Err(WriteError::ApprovalRequired)
    ));
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1")
        .execute(&mut *c)
        .await?;
    PolicyGate::check(&mut c, &actor, board, Operation::EnterDone, 5).await?;
    assert!(matches!(
        PolicyGate::check(&mut c, &actor, board, Operation::DeleteBoard, 5).await,
        Err(WriteError::DestructiveDenied)
    ));
    PolicyGate::check(&mut c, &actor, board, Operation::PreviewRevert, 5).await?;
    assert!(matches!(
        PolicyGate::check(&mut c, &actor, board, Operation::ApplyRevert, 5).await,
        Err(WriteError::ScopeDenied)
    ));
    for op in [
        Operation::CreateBoard,
        Operation::ImportBoard,
        Operation::OwnerOnly,
    ] {
        assert!(matches!(
            PolicyGate::check(&mut c, &actor, None, op, 5).await,
            Err(WriteError::ScopeDenied)
        ));
    }
    drop(c);
    s.close().await;
    Ok(())
}
