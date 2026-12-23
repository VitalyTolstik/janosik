use crate::api::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{
    body::Body,
    http::{header::AUTHORIZATION, HeaderValue, Method, Request},
};
use serde_json::{json, Value};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;
const SESSIONS: &str = "agent-sessions";

mod claims;
mod lifecycle;

fn request(s: &Site, mut req: Request<Body>, path: &str, data: Value) -> Request<Body> {
    *req.uri_mut() = format!("/api/v1/boards/{}/{path}", s.board)
        .parse()
        .unwrap();
    if data.is_null() {
        *req.method_mut() = Method::GET;
        *req.body_mut() = Body::empty();
    } else {
        *req.body_mut() = Body::from(data.to_string());
    }
    req
}

async fn send(s: &Site, req: Request<Body>, status: u16) -> Value {
    let response = s.send(req).await;
    assert_eq!(response.status(), status);
    let dto = value(response).await;
    assert!(!dto.to_string().contains("jnk_"));
    dto
}

#[derive(Clone)]
struct Agent {
    auth: HeaderValue,
    token: String,
    session: String,
}

impl Agent {
    async fn issue(s: &Site, scope: &str) -> Self {
        let mut req = with(
            s.owner(),
            &json!({"name":"API","boardId":s.board,"scopePreset":scope}),
        );
        *req.uri_mut() = "/api/v1/users/me/tokens".parse().unwrap();
        let response = s.send(req).await;
        assert_eq!(response.status(), 201);
        let data = value(response).await;
        let mut auth =
            HeaderValue::try_from(format!("Bearer {}", data["token"].as_str().unwrap())).unwrap();
        auth.set_sensitive(true);
        Self {
            auth,
            token: data["apiToken"]["id"].as_str().unwrap().into(),
            session: String::new(),
        }
    }

    fn req(&self, s: &Site, path: &str, data: Value) -> Request<Body> {
        let mut req = request(s, s.agent(), path, data);
        req.headers_mut().insert(AUTHORIZATION, self.auth.clone());
        if !self.session.is_empty() {
            req.headers_mut()
                .insert("x-agent-session", self.session.parse().unwrap());
        }
        req
    }

    fn path(&self, action: &str) -> String {
        format!("{SESSIONS}/{}{action}", self.session)
    }

    async fn start(&mut self, s: &Site) {
        let data = send(s, self.req(s, SESSIONS, json!({})), 201).await;
        assert_eq!(data["apiTokenId"], self.token);
        self.session = data["id"].as_str().unwrap().into();
    }

    async fn worker(s: &Site) -> Self {
        let mut client = Self::issue(s, "worker").await;
        client.start(s).await;
        client
    }
}

#[tokio::test]
async fn session_start_is_idempotent_per_pat_and_rejects_another_payload() -> Test {
    let dir = tempdir()?;
    let s = Site::reopen(dir.path()).await;
    let first = Agent::issue(&s, "worker").await;
    let other = Agent::issue(&s, "worker").await;
    let keyed = |agent: &Agent, name: &str| {
        let mut req = agent.req(
            &s,
            SESSIONS,
            json!({"name":name,"clientName":" client ","model":" "}),
        );
        req.headers_mut()
            .insert("idempotency-key", HeaderValue::from_static("session-key"));
        req
    };
    let (a, b) = tokio::join!(
        send(&s, keyed(&first, " Test "), 201),
        send(&s, keyed(&first, " Test "), 201)
    );
    assert_eq!(a, b);
    assert_eq!(a["name"], "Test");
    assert_eq!(a["clientName"], "client");
    assert!(a["model"].is_null());
    assert_eq!(a["status"], "active");
    assert_eq!(a["stale"], false);
    assert_eq!(a["paused"], false);
    assert_eq!(
        send(&s, keyed(&first, "Other"), 409).await["code"],
        "idempotency_conflict"
    );
    let second = send(&s, keyed(&other, " Test "), 201).await;
    assert_ne!(a["id"], second["id"]);
    assert_eq!(second["apiTokenId"], other.token);
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM AgentSession), (SELECT count(*) FROM IdempotencyRecord),
             (SELECT count(*) FROM Activity WHERE type='agent_session_started')",
    )
    .fetch_one(&s.profile.pool)
    .await?;
    assert_eq!(counts, (2, 2, 2));
    let rows = send(
        &s,
        first.req(&s, "agent-sessions?active=1&limit=1", Value::Null),
        200,
    )
    .await;
    assert_eq!(rows.as_array().unwrap().len(), 1);
    for query in [
        "limit=0",
        "limit=102",
        "limit=1.5",
        "limit=x",
        "limit=1&limit=2",
    ] {
        let req = request(
            &s,
            s.owner(),
            &format!("agent-sessions?{query}"),
            Value::Null,
        );
        assert_eq!(s.send(req).await.status(), 400);
    }
    s.close().await;
    Ok(())
}
