//! Public loopback probes. Neither response discloses profile or build data.
use super::AppState;
use axum::{
    extract::State,
    http::{header::CACHE_CONTROL, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::Mutex,
    time::{timeout, Instant},
};

#[derive(Default)]
struct Readiness(Mutex<Option<(Instant, bool)>>);

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/health", get(live))
        .route("/api/v1/health/ready", get(ready))
        .layer(Extension(Arc::new(Readiness::default())))
}

async fn live() -> Response {
    ([(CACHE_CONTROL, "no-store")], Json(json!({"status":"ok"}))).into_response()
}

async fn ready(
    State(state): State<Arc<AppState>>,
    Extension(probe): Extension<Arc<Readiness>>,
) -> Response {
    // At most one probe every two seconds per listener, even under a burst.
    let mut cached = probe.0.lock().await;
    let up =
        if let Some((_, up)) = cached.filter(|(when, _)| when.elapsed() < Duration::from_secs(2)) {
            up
        } else {
            let result = timeout(
                Duration::from_secs(1),
                sqlx::query_scalar::<_, i64>("SELECT id FROM DesktopProfile WHERE id=1")
                    .fetch_one(&state.profile.pool),
            )
            .await;
            let up = matches!(result, Ok(Ok(1)));
            *cached = Some((Instant::now(), up));
            up
        };
    let (status, body) = if up && !state.profile.pool.is_closed() {
        (
            StatusCode::OK,
            json!({"status":"ok","db":"up","redis":"disabled"}),
        )
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"status":"error","db":"down","redis":"disabled"}),
        )
    };
    (status, [(CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::access_tests::{value, Site};
    use axum::{
        body::Body,
        http::{
            header::{AUTHORIZATION, ORIGIN},
            Method,
        },
    };

    #[tokio::test]
    async fn anonymous_probes_report_only_status_and_keep_origin_checks() {
        let dir = tempfile::tempdir().unwrap();
        let site = Site::reopen(dir.path()).await;
        for (path, expected) in [
            ("health", json!({"status":"ok"})),
            (
                "health/ready",
                json!({"status":"ok","db":"up","redis":"disabled"}),
            ),
        ] {
            let request = || {
                let mut request = site.owner();
                *request.method_mut() = Method::GET;
                *request.body_mut() = Body::empty();
                *request.uri_mut() = format!("/api/v1/{path}").parse().unwrap();
                request.headers_mut().remove(AUTHORIZATION);
                request.headers_mut().remove(ORIGIN);
                request
            };
            let mut invalid = request();
            invalid
                .headers_mut()
                .insert(ORIGIN, "null".parse().unwrap());
            assert_eq!(site.send(invalid).await.status(), 403);
            let response = site.send(request()).await;
            assert_eq!(response.status(), 200);
            assert_eq!(value(response).await, expected);
        }
        site.close().await;
    }
}
