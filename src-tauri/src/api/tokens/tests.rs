use crate::api::access_tests::{value, Site};
use axum::{
    body::Body,
    http::{header::CONTENT_TYPE, Request},
};
use futures_util::future::join_all;
use serde_json::json;
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;
const ROOT: &str = "/api/v1/users/me/tokens";

fn create(site: &Site) -> Request<Body> {
    let mut req = site.owner();
    *req.uri_mut() = ROOT.parse().unwrap();
    *req.body_mut() = Body::from(json!({"name":"Local client","boardId":site.board}).to_string());
    req
}

#[tokio::test]
async fn malformed_management_requests_are_rejected_before_any_issuance() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let mut query = create(&site);
    *query.uri_mut() = format!("{ROOT}?token=unused").parse()?;
    assert_eq!(site.send(query).await.status(), 400);
    let mut plain = create(&site);
    plain
        .headers_mut()
        .insert(CONTENT_TYPE, "text/plain".parse()?);
    assert_eq!(site.send(plain).await.status(), 400);
    let mut huge = create(&site);
    *huge.body_mut() = Body::from(" ".repeat(16385));
    assert_eq!(site.send(huge).await.status(), 413);
    let mut agent = site.agent();
    *agent.uri_mut() = ROOT.parse()?;
    *agent.body_mut() = Body::from(" ".repeat(16385));
    // A real PAT hits the owner gate before the body extractor.
    assert_eq!(site.send(agent).await.status(), 403);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ApiToken")
        .fetch_one(&site.profile.pool)
        .await?;
    assert_eq!(count, 1);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn concurrent_replacements_issue_only_one_successor() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let key = value(site.send(create(&site)).await).await;
    let id = key["apiToken"]["id"].as_str().unwrap();
    let responses = join_all((0..8).map(|_| {
        let mut req = site.owner();
        *req.uri_mut() = format!("{ROOT}/{id}/replace").parse().unwrap();
        *req.body_mut() = Body::empty();
        site.send(req)
    }))
    .await;
    let mut successes = 0;
    for response in responses {
        let status = response.status();
        let data = value(response).await;
        if status == 201 {
            successes += 1;
            assert!(data["token"].is_string() && data["token"] != key["token"]);
        } else {
            assert_eq!(status, 409);
            assert!(data.get("token").is_none());
        }
    }
    assert_eq!(successes, 1);
    let counts: (i64, i64) = sqlx::query_as("SELECT count(*),sum(revokedAt IS NULL) FROM ApiToken")
        .fetch_one(&site.profile.pool)
        .await?;
    assert_eq!(counts, (2, 1));
    site.close().await;
    Ok(())
}
