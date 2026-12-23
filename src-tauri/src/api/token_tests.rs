//! Exercise owner controls through the guarded router, then use the exact
//! credentials returned by that router against the normal REST and MCP APIs.
use super::access_tests::{value, Site};
use axum::{
    body::Body,
    http::{header::*, HeaderValue, Method, Request},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::tempdir;

mod budget;
mod live;
mod management;
mod pauses;
mod recovery;

type Test = Result<(), Box<dyn std::error::Error>>;
const TOKENS: &str = "/api/v1/users/me/tokens";
const PAUSE_ALL: &str = "/api/v1/agents/pause-all";
const RESUME_ALL: &str = "/api/v1/agents/resume-all";

fn request(mut req: Request<Body>, method: Method, path: &str, data: Value) -> Request<Body> {
    *req.uri_mut() = path.parse().unwrap();
    *req.method_mut() = method;
    *req.body_mut() = if data.is_null() {
        req.headers_mut().remove(CONTENT_TYPE);
        Body::empty()
    } else {
        Body::from(data.to_string())
    };
    req
}

// Keep credentials out of assertion diffs, including for a failing projection.
fn public(data: &Value) {
    let text = data.to_string();
    assert!(!text.contains("jnk_") && !text.contains("tokenHash"));
    assert_ne!(data["journalRead"], true);
}

async fn send(s: &Site, req: Request<Body>, status: u16) -> Value {
    let res = s.send(req).await;
    assert_eq!(res.status(), status);
    let data = value(res).await;
    public(&data);
    data
}

async fn owner(s: &Site, method: Method, path: &str, data: Value, status: u16) -> Value {
    send(s, request(s.owner(), method, path, data), status).await
}

async fn list(s: &Site) -> Value {
    owner(s, Method::GET, TOKENS, Value::Null, 200).await
}

struct Key {
    secret: String,
    info: Value,
}

impl Key {
    async fn issue(s: &Site, path: &str, data: Value) -> Self {
        let res = s.send(request(s.owner(), Method::POST, path, data)).await;
        assert_eq!(res.status(), 201);
        assert!(res.headers()[CACHE_CONTROL]
            .to_str()
            .unwrap()
            .contains("no-store"));
        let mut reply = value(res).await;
        assert_eq!(reply.as_object().unwrap().len(), 2);
        let info = reply["apiToken"].take();
        public(&info);
        let secret = reply["token"].as_str().unwrap().to_owned();
        let raw = secret.strip_prefix("jnk_").unwrap();
        assert_eq!(raw.len(), 43);
        assert_eq!(URL_SAFE_NO_PAD.decode(raw).unwrap().len(), 32);
        let hash = hex::encode(Sha256::digest(secret.as_bytes()));
        assert!(!info.to_string().contains(&hash));
        assert!(sqlx::query_scalar::<_, bool>(
            "SELECT tokenHash=? FROM ApiToken WHERE id=? AND userId=?"
        )
        .bind(hash)
        .bind(info["id"].as_str().unwrap())
        .bind(s.profile.owner_id())
        .fetch_one(&s.profile.pool)
        .await
        .unwrap());
        Self { secret, info }
    }

    async fn worker(s: &Site, name: &str) -> Self {
        Self::issue(
            s,
            TOKENS,
            json!({"name":name,"boardId":s.board,"scopePreset":"worker"}),
        )
        .await
    }

    fn id(&self) -> &str {
        self.info["id"].as_str().unwrap()
    }

    fn path(&self, suffix: &str) -> String {
        format!("{TOKENS}/{}{suffix}", self.id())
    }

    fn bearer(&self, s: &Site) -> Request<Body> {
        let mut req = s.agent();
        let mut auth = HeaderValue::try_from(format!("Bearer {}", self.secret)).unwrap();
        auth.set_sensitive(true);
        req.headers_mut().insert(AUTHORIZATION, auth);
        req
    }

    fn get(&self, s: &Site, path: &str) -> Request<Body> {
        request(self.bearer(s), Method::GET, path, Value::Null)
    }

    async fn replace(&self, s: &Site) -> Self {
        let next = Self::issue(s, &self.path("/replace"), Value::Null).await;
        assert_ne!(self.id(), next.id());
        assert!(self.secret != next.secret);
        next
    }

    async fn revoke(&self, s: &Site) {
        let res = owner(s, Method::DELETE, &self.path(""), Value::Null, 200).await;
        assert_eq!(res, json!({"status":"ok"}));
    }
}

#[tokio::test]
async fn credentials_are_shown_once_and_scope_edits_take_effect_on_the_same_key() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    assert_eq!(list(&site).await, json!([]));
    let key = Key::issue(&site, TOKENS, json!({"name":"Assistant"})).await;
    let dto = &key.info;
    assert_eq!(dto["scopePreset"], "worker");
    assert_eq!(dto["effectiveTokenScope"], "worker");
    assert_eq!(dto["trustedCi"], false);
    assert_eq!(dto["paused"], false);
    assert_eq!(dto["lastUsedAt"], Value::Null);
    assert_eq!(dto["revokedAt"], Value::Null);
    let ttl = dto["expiresAt"].as_i64().unwrap() - dto["createdAt"].as_i64().unwrap();
    assert!((ttl - 90 * 86_400_000).abs() < 60_000);
    assert_eq!(list(&site).await, json!([dto]));
    let path = key.path("");
    let info = owner(
        &site,
        Method::PATCH,
        &path,
        json!({
            "name":"  Local worker  ","scopePreset":"reviewer","readOnly":true,
            "boardId":site.board,"rateLimitPerMinute":60
        }),
        200,
    )
    .await;
    assert_eq!(info["name"], "Local worker");
    assert_eq!(info["scopePreset"], "reviewer");
    assert_eq!(info["effectiveTokenScope"], "observer");
    assert_eq!(info["expiresAt"], dto["expiresAt"]);
    assert_eq!(site.send(key.bearer(&site)).await.status(), 403);
    let identity = send(&site, key.get(&site, "/api/v1/auth/me"), 200).await;
    for field in [
        "id",
        "name",
        "boardId",
        "scopePreset",
        "effectiveTokenScope",
        "readOnly",
        "rateLimitPerMinute",
    ] {
        assert_eq!(identity["token"][field], info[field]);
    }
    assert_eq!(identity["token"]["journalRead"], false);
    drop(site.profile.writer().pause().await?);
    let after_use = list(&site).await;
    assert!(after_use[0]["lastUsedAt"].is_i64());
    let editable = owner(
        &site,
        Method::PATCH,
        &path,
        json!({
            "scopePreset":"worker","readOnly":false,"boardId":null,"rateLimitPerMinute":null
        }),
        200,
    )
    .await;
    assert_eq!(editable["effectiveTokenScope"], "worker");
    assert!(editable["boardId"].is_null() && editable["rateLimitPerMinute"].is_null());
    assert_eq!(site.send(key.bearer(&site)).await.status(), 200);
    let replacement = key.replace(&site).await;
    assert_eq!(replacement.info["expiresAt"], dto["expiresAt"]);
    assert_eq!(replacement.info["name"], "Local worker");
    assert_eq!(site.send(key.bearer(&site)).await.status(), 401);
    assert_eq!(
        site.send(replacement.get(&site, "/api/v1/auth/me"))
            .await
            .status(),
        200
    );
    assert_eq!(
        owner(&site, Method::PATCH, &path, json!({"name":"Again"}), 409).await["code"],
        "token_revoked"
    );
    assert_eq!(
        owner(&site, Method::POST, &key.path("/replace"), Value::Null, 409).await["code"],
        "token_inactive"
    );
    replacement.revoke(&site).await;
    let revoked = list(&site).await;
    assert_eq!(revoked.as_array().unwrap().len(), 2);
    assert!(revoked
        .as_array()
        .unwrap()
        .iter()
        .all(|dto| dto["revokedAt"].is_i64()));
    replacement.revoke(&site).await;
    assert_eq!(list(&site).await, revoked);
    site.close().await;
    Ok(())
}
