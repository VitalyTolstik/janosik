//! Validate the destination and webview origin before reading credentials.
//! No cookies, proxy headers, URL tokens or browser-controlled identity.
use super::{problem, AppState};
use crate::{db::writer::Actor, profile::Profile, window::DesktopSession};
use axum::{
    extract::{Request, State},
    http::{header::*, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

pub(super) const EXPOSED: &str = concat!(
    "ETag, Accept-Ranges, Content-Range, Content-Disposition, Content-Length, Retry-After, ",
    "X-API-Version, X-Board-Seq, X-Janosik-Aggregate-Revision, X-Attachment-Count, ",
    "X-Request-Id, X-Delta-Resync, X-Janosik-Intent-API, X-Run-Id"
);
const METHODS: &str = "GET, HEAD, POST, PUT, PATCH, DELETE";
const HEADERS:&str="Authorization, Content-Type, Idempotency-Key, If-Match, If-None-Match, Range, X-Request-Id, X-Janosik-Read-Model, X-Agent-Session, X-Approval-Id, Last-Event-ID";
const MINUTE: Duration = Duration::from_secs(60);
const TOKEN_CEILING: u32 = 600;

#[derive(Clone)]
pub(crate) enum Principal {
    Owner {
        user_id: String,
    },
    Pat {
        user_id: String,
        token_id: String,
        token_hash: String,
        board: Option<String>,
        session_id: Option<String>,
    },
}

impl Principal {
    // Long-lived streams are bound to the exact credential that opened
    // them, even if a key is replaced in place and retains its row ID.
    pub(crate) async fn check_credential(
        &self,
        db: &mut sqlx::SqliteConnection,
    ) -> Result<(), crate::db::writer::WriteError> {
        if let Self::Pat {
            token_id,
            token_hash,
            user_id,
            board,
            ..
        } = self
        {
            let current: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM ApiToken t
                 JOIN DesktopProfile p ON p.id=1 AND p.ownerId=t.userId
                 JOIN User u ON u.id=p.ownerId
                 WHERE t.id=? AND t.tokenHash=? AND t.userId=? AND t.boardId IS ?
                   AND t.revokedAt IS NULL AND u.disabledAt IS NULL
                   AND t.scopePreset IN ('observer','worker','reviewer','admin')
                   AND (t.expiresAt IS NULL OR t.expiresAt>CAST(unixepoch('subsec')*1000 AS INTEGER)))",
            )
            .bind(token_id)
            .bind(token_hash)
            .bind(user_id)
            .bind(board)
            .fetch_one(db)
            .await?;
            if !current {
                return Err(crate::db::writer::WriteError::Forbidden);
            }
        }
        Ok(())
    }

    pub(crate) fn actor(&self) -> Actor {
        match self {
            Self::Owner { user_id } => Actor {
                user_id: user_id.clone(),
                token_id: None,
                token_hash: None,
                session_id: None,
            },
            Self::Pat {
                user_id,
                token_id,
                token_hash,
                session_id,
                ..
            } => Actor {
                user_id: user_id.clone(),
                token_id: Some(token_id.clone()),
                token_hash: Some(token_hash.clone()),
                session_id: session_id.clone(),
            },
        }
    }

    pub(crate) fn board_filter(&self) -> Option<&str> {
        match self {
            Self::Owner { .. } => None,
            Self::Pat { board, .. } => board.as_deref(),
        }
    }
}

pub(super) struct Access {
    authority: String,
    owner_hash: [u8; 32],
    // Only IDs authenticated against this profile can allocate a bucket.
    usage: Mutex<HashMap<String, (Instant, u32)>>,
}

#[derive(sqlx::FromRow)]
struct Key {
    id: String,
    board: Option<String>,
    limit: Option<i64>,
}

#[derive(Debug)]
enum Denial {
    Unauthorized,
    Forbidden,
    InvalidSession,
    Rate(u64),
    Storage,
}

impl IntoResponse for Denial {
    fn into_response(self) -> Response {
        let mut response = match self {
            Self::Unauthorized => problem(StatusCode::UNAUTHORIZED, "unauthorized"),
            Self::Forbidden => problem(StatusCode::FORBIDDEN, "forbidden"),
            Self::InvalidSession => problem(StatusCode::FORBIDDEN, "agent_session_invalid"),
            Self::Rate(_) => problem(StatusCode::TOO_MANY_REQUESTS, "rate_limit_exceeded"),
            Self::Storage => problem(StatusCode::INTERNAL_SERVER_ERROR, "storage_error"),
        };
        match self {
            Self::Unauthorized => {
                response
                    .headers_mut()
                    .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
            }
            Self::Rate(secs) => {
                response
                    .headers_mut()
                    .insert(RETRY_AFTER, HeaderValue::from(secs));
            }
            _ => {}
        }
        response
    }
}

pub(super) fn origin() -> &'static str {
    if tauri::is_dev() {
        "http://127.0.0.1:1420"
    } else if cfg!(target_os = "windows") {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, Denial> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .map(|v| v.to_str().map_err(|_| Denial::Forbidden))
        .transpose()?;
    if values.next().is_some() {
        return Err(Denial::Forbidden);
    }
    Ok(value)
}

impl Access {
    pub(super) fn new(session: &DesktopSession) -> Self {
        Self {
            authority: format!("127.0.0.1:{}", session.port),
            owner_hash: Sha256::digest(session.access_token.as_bytes()).into(),
            usage: Mutex::default(),
        }
    }

    fn destination(&self, req: &Request) -> Result<bool, Denial> {
        if req.uri().authority().is_some()
            || single(req.headers(), "host")? != Some(self.authority.as_str())
        {
            return Err(Denial::Forbidden);
        }
        match single(req.headers(), "origin")? {
            None => Ok(false),
            Some(value) if value == origin() => Ok(true),
            _ => Err(Denial::Forbidden),
        }
    }

    fn charge(&self, key: &Key) -> Result<(), Denial> {
        let limit = match key.limit {
            None => TOKEN_CEILING,
            Some(n @ 1..=100_000) => (n as u32).min(TOKEN_CEILING),
            _ => return Err(Denial::Forbidden),
        };
        let mut usage = self.usage.lock().map_err(|_| Denial::Storage)?;
        let now = Instant::now();
        if usage.len() >= 1024 && !usage.contains_key(&key.id) {
            usage.retain(|_, (start, _)| now.duration_since(*start) < MINUTE);
            if usage.len() >= 1024 {
                return Err(Denial::Rate(1));
            }
        }
        let entry = usage.entry(key.id.clone()).or_insert((now, 0));
        let elapsed = now.duration_since(entry.0);
        if elapsed >= MINUTE {
            *entry = (now, 0);
        }
        if entry.1 >= limit {
            return Err(Denial::Rate(60 - elapsed.as_secs()));
        }
        entry.1 += 1;
        Ok(())
    }

    async fn authenticate(
        &self,
        profile: &Profile,
        headers: &HeaderMap,
        from_window: bool,
    ) -> Result<Principal, Denial> {
        let (scheme, raw) = single(headers, "authorization")?
            .and_then(|v| v.split_once(' '))
            .ok_or(Denial::Unauthorized)?;
        if !scheme.eq_ignore_ascii_case("bearer") || raw.len() > 64 {
            return Err(Denial::Unauthorized);
        }
        let digest = Sha256::digest(raw.as_bytes());
        let user_id = profile.owner_id().to_owned();
        if bool::from(self.owner_hash.ct_eq(&digest)) {
            if !from_window {
                return Err(Denial::Forbidden);
            }
            let enabled: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM DesktopProfile p JOIN User u ON p.ownerId=u.id
                 WHERE p.id=1 AND u.id=? AND u.disabledAt IS NULL)",
            )
            .bind(&user_id)
            .fetch_one(&profile.pool)
            .await
            .map_err(|_| Denial::Storage)?;
            if !enabled {
                return Err(Denial::Unauthorized);
            }
            return Ok(Principal::Owner { user_id });
        }
        let encoded = raw.strip_prefix("jnk_").ok_or(Denial::Unauthorized)?;
        if encoded.len() != 43 || URL_SAFE_NO_PAD.decode(encoded).is_err() {
            return Err(Denial::Unauthorized);
        }
        let token_hash = hex::encode(digest);
        let key = sqlx::query_as::<_, Key>(
            "SELECT t.id,t.boardId AS board,t.rateLimitPerMinute AS 'limit' FROM ApiToken t
             JOIN DesktopProfile p ON p.ownerId=t.userId AND p.id=1 JOIN User u ON u.id=p.ownerId
             WHERE t.tokenHash=? AND u.id=? AND u.disabledAt IS NULL AND t.revokedAt IS NULL
               AND t.scopePreset IN ('observer','worker','reviewer','admin')
               AND (t.expiresAt IS NULL OR t.expiresAt>CAST(unixepoch('subsec')*1000 AS INTEGER))",
        )
        .bind(&token_hash)
        .bind(&user_id)
        .fetch_optional(&profile.pool)
        .await
        .map_err(|_| Denial::Storage)?
        .ok_or(Denial::Unauthorized)?;
        self.charge(&key)?;
        let session = single(headers, "x-agent-session")?
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if session.is_some_and(|s| {
            s.len() > 128
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        }) {
            return Err(Denial::InvalidSession);
        }
        Ok(Principal::Pat {
            user_id,
            token_id: key.id,
            token_hash,
            board: key.board,
            session_id: session.map(str::to_owned),
        })
    }
}

fn preflight(headers: &HeaderMap, from_window: bool) -> Result<Response, Denial> {
    let method = single(headers, "access-control-request-method")?.ok_or(Denial::Forbidden)?;
    if !from_window || !METHODS.split(", ").any(|m| m == method) {
        return Err(Denial::Forbidden);
    }
    if let Some(requested) = single(headers, "access-control-request-headers")? {
        for name in requested.split(',') {
            if !HEADERS
                .split(", ")
                .any(|h| h.eq_ignore_ascii_case(name.trim()))
            {
                return Err(Denial::Forbidden);
            }
        }
    }
    Ok((
        StatusCode::NO_CONTENT,
        [
            (ACCESS_CONTROL_ALLOW_METHODS, METHODS),
            (ACCESS_CONTROL_ALLOW_HEADERS, HEADERS),
        ],
    )
        .into_response())
}

pub(super) async fn guard(
    State(state): State<Arc<AppState>>,
    mut req: Request,
    next: Next,
) -> Response {
    let from_window = match state.access.destination(&req) {
        Ok(value) => value,
        Err(e) => return e.into_response(),
    };
    let mut response = if req.method() == Method::OPTIONS {
        match preflight(req.headers(), from_window) {
            Ok(response) => response,
            Err(error) => return error.into_response(),
        }
    } else if req.method() == Method::GET
        && req.uri().path() == "/api/v1/auth/config"
        && !req.headers().contains_key(AUTHORIZATION)
    {
        // Public feature flags only. Host and Origin checks still apply.
        next.run(req).await
    } else {
        match state
            .access
            .authenticate(&state.profile, req.headers(), from_window)
            .await
        {
            Ok(principal) => {
                req.headers_mut().remove(AUTHORIZATION);
                req.extensions_mut().insert(principal);
                next.run(req).await
            }
            Err(e) => e.into_response(),
        }
    };
    let headers = response.headers_mut();
    headers.insert("x-api-version", HeaderValue::from_static("1"));
    headers.insert(
        "x-request-id",
        HeaderValue::try_from(cuid2::create_id()).expect("ASCII CUID"),
    );
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.append(VARY, HeaderValue::from_static("Origin"));
    if from_window {
        headers.insert(
            ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static(origin()),
        );
        headers.insert(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(EXPOSED),
        );
    }
    response
}
