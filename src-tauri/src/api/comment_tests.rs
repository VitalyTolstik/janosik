mod revisions;
mod validation;

use super::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{
    body::Body,
    http::{Method, Request},
};
use serde_json::{json, Value};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn request(mut req: Request<Body>, method: Method, path: &str, data: Value) -> Request<Body> {
    *req.uri_mut() = format!("/api/v1/{path}").parse().unwrap();
    *req.method_mut() = method;
    *req.body_mut() = if data.is_null() {
        Body::empty()
    } else {
        Body::from(data.to_string())
    };
    req
}

async fn send(site: &Site, req: Request<Body>, status: u16) -> Value {
    let response = site.send(req).await;
    assert_eq!(response.status(), status);
    value(response).await
}

async fn fixture(root: &std::path::Path) -> Site {
    let site = Site::new(root).await;
    let card = add(&site, 0, "c").await;
    send(&site, with(site.owner(), &card), 200).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&site.profile.pool)
        .await
        .unwrap();
    site
}

const POST: &str = "cards/c/comments";
const ITEM: &str = "comments/key";

fn blocker(s: &Site) -> Value {
    json!({"commandId":"key","kind":"blocker","text":format!("Need [@Owner](https://janosik.invalid/mention/{})",s.profile.owner_id())})
}

async fn counts(s: &Site) -> (i64, i64, i64, i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM Comment),(SELECT count(*) FROM Activity),
                (SELECT count(*) FROM AttentionNotification),aggregateRevision,version,
                (SELECT commandSeq FROM DesktopProfile) FROM Board WHERE id=?",
    )
    .bind(&s.board)
    .fetch_one(&s.profile.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn guarded_comment_edits_preserve_newer_fields_and_reject_a_conflicting_write() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await;
    let original = "[Attachment](/api/v1/attachments/file/content)";
    send(
        &site,
        request(
            site.owner(),
            Method::POST,
            POST,
            json!({"text":original,"commandId":"key"}),
        ),
        201,
    )
    .await;
    let patch = |data| request(site.owner(), Method::PATCH, ITEM, data);
    send(&site, patch(json!({"text":"Attachment removed"})), 200).await;
    let kind = send(
        &site,
        patch(json!({"kind":"question","expectedKind":"note"})),
        200,
    )
    .await;
    assert_eq!(kind["text"], "Attachment removed");
    assert_eq!(kind["kind"], "question");
    let before = counts(&site).await;
    let conflict = send(
        &site,
        patch(json!({"text":"My stale draft","expectedText":original})),
        409,
    )
    .await;
    assert_eq!(conflict["code"], "comment_edit_conflict");
    assert_eq!(conflict["text"], "Attachment removed");
    assert_eq!(counts(&site).await, before);
    let text = send(
        &site,
        patch(json!({"text":"A reviewed edit","expectedText":"Attachment removed"})),
        200,
    )
    .await;
    assert_eq!(text["kind"], "question");
    assert_eq!(text["text"], "A reviewed edit");
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn rejected_inbox_or_revision_rolls_back_comment_card_activity_and_key() -> Test {
    for table in ["AttentionNotification", "Board", "IdempotencyRecord"] {
        let dir = tempdir()?;
        let site = fixture(dir.path()).await;
        let db = &site.profile.pool;
        let before = counts(&site).await;
        let initial: i64 = sqlx::query_scalar("SELECT updatedAt FROM Card WHERE id='c'")
            .fetch_one(db)
            .await?;
        let sql=match table {
            "Board"=>"CREATE TRIGGER reject BEFORE UPDATE OF aggregateRevision ON Board BEGIN SELECT raise(ABORT,'test'); END",
            "AttentionNotification"=>"CREATE TRIGGER reject BEFORE INSERT ON AttentionNotification BEGIN SELECT raise(ABORT,'test'); END",
            _=>"CREATE TRIGGER reject BEFORE INSERT ON IdempotencyRecord BEGIN SELECT raise(ABORT,'test'); END",
        };
        sqlx::query(sql).execute(db).await?;
        let post = || {
            let mut r = request(site.agent(), Method::POST, POST, blocker(&site));
            r.headers_mut()
                .insert("idempotency-key", "retry-after-error".parse().unwrap());
            r
        };
        send(&site, post(), 500).await;
        assert_eq!(counts(&site).await, before);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT updatedAt FROM Card WHERE id='c'")
                .fetch_one(db)
                .await?,
            initial
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM IdempotencyRecord")
                .fetch_one(db)
                .await?,
            0
        );
        sqlx::query("DROP TRIGGER reject").execute(db).await?;
        assert_eq!(send(&site, post(), 201).await["id"], "key");
        site.close().await;
    }
    Ok(())
}

fn retry(s: &Site, data: Value) -> Request<Body> {
    let mut r = request(s.agent(), Method::POST, POST, data);
    r.headers_mut()
        .insert("idempotency-key", "stable-id-123".parse().unwrap());
    r
}

#[tokio::test]
async fn parallel_retries_and_restart_share_one_creation_and_one_inbox_flag() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let data = json!({"commandId":"key","kind":"blocker","text":"Needs input"});
    let post = || send(&s, retry(&s, data.clone()), 201);
    let (a, b, c, d, e, f, g, h) = tokio::join!(
        post(),
        post(),
        post(),
        post(),
        post(),
        post(),
        post(),
        post()
    );
    for r in [b, c, d, e, f, g, h] {
        assert_eq!(r, a);
    }
    assert_eq!(a["id"], "key");
    assert_eq!(counts(&s).await, (1, 1, 1, 2, 1, 1));
    s.close().await;

    let s = Site::reopen(dir.path()).await;
    let mut regenerated = data.clone();
    regenerated["commandId"] = json!("another-id");
    assert_eq!(send(&s, retry(&s, regenerated), 201).await, a);
    assert_eq!(
        send(
            &s,
            request(s.agent(), Method::POST, POST, data.clone()),
            201
        )
        .await,
        a
    );
    let other = json!({"commandId":"key","kind":"blocker","text":"Different intent"});
    send(&s, retry(&s, other.clone()), 409).await;
    send(&s, request(s.agent(), Method::POST, POST, other), 409).await;
    send(
        &s,
        request(s.owner(), Method::POST, POST, data.clone()),
        409,
    )
    .await;
    assert_eq!(counts(&s).await, (1, 1, 1, 2, 1, 1));
    let feed = send(
        &s,
        request(s.owner(), Method::GET, "cards/c/activity", Value::Null),
        200,
    )
    .await;
    let events = feed["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["commentId"] == "key")
        .count();
    assert_eq!(events, 1);
    let summary = send(
        &s,
        request(
            s.owner(),
            Method::GET,
            &format!("boards/{}/summary", s.board),
            Value::Null,
        ),
        200,
    )
    .await;
    assert_eq!(summary["aggregateRevision"], 2);
    assert_eq!(summary["boardVersion"], 1);
    let edit = request(s.agent(), Method::PATCH, ITEM, json!({"text":"Updated"}));
    let edited = send(&s, edit, 200).await;
    assert_eq!(send(&s, retry(&s, data.clone()), 201).await, edited);
    assert_eq!(counts(&s).await, (1, 2, 1, 3, 1, 1));
    send(
        &s,
        request(s.owner(), Method::DELETE, ITEM, Value::Null),
        200,
    )
    .await;
    send(&s, retry(&s, data), 409).await;
    assert_eq!(counts(&s).await, (1, 3, 0, 4, 1, 1));
    let hidden = send(
        &s,
        request(s.owner(), Method::GET, "cards/c/activity", Value::Null),
        200,
    )
    .await
    .to_string();
    assert!(!hidden.contains("Needs input") && !hidden.contains("Updated"));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM IdempotencyRecord WHERE responseBody IS NOT NULL"
        )
        .fetch_one(&s.profile.pool)
        .await?,
        0
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn session_change_keeps_the_credited_author_and_does_not_repeat_a_flag() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    sqlx::query("INSERT INTO AgentSession(id,userId,apiTokenId,boardId) SELECT 'active',userId,id,boardId FROM ApiToken")
        .execute(&s.profile.pool).await?;
    let data = json!({"text":"Help","kind":"blocker"});
    let mut r = retry(&s, data.clone());
    r.headers_mut().insert("x-agent-session", "active".parse()?);
    let original = send(&s, r, 201).await;
    assert_eq!(send(&s, retry(&s, data.clone()), 201).await, original);
    let with_id = json!({"text":"Help","kind":"blocker","commandId":original["id"]});
    assert_eq!(
        send(&s, request(s.agent(), Method::POST, POST, with_id), 201).await,
        original
    );
    let author: String = sqlx::query_scalar("SELECT agentSessionId FROM Comment")
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(author, "active");
    assert_eq!(counts(&s).await, (1, 1, 1, 2, 1, 1));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_worker_cannot_edit_the_owner_or_replay_a_comment_after_downgrade() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let human = send(&s, request(s.owner(), Method::POST, POST, blocker(&s)), 201).await;
    assert_eq!(human["mentionedUserIds"], json!([s.profile.owner_id()]));
    assert_eq!(counts(&s).await, (1, 1, 0, 2, 1, 1));
    send(
        &s,
        request(s.agent(), Method::PATCH, ITEM, json!({"text":"agent"})),
        403,
    )
    .await;
    send(
        &s,
        request(s.agent(), Method::DELETE, ITEM, Value::Null),
        403,
    )
    .await;
    let mut agent = blocker(&s);
    agent["commandId"] = json!("agent");
    send(&s, retry(&s, agent.clone()), 201).await;
    assert_eq!(counts(&s).await, (2, 2, 2, 3, 1, 1));
    sqlx::query("UPDATE ApiToken SET scopePreset='observer'")
        .execute(&s.profile.pool)
        .await?;
    send(&s, retry(&s, agent), 403).await;
    send(
        &s,
        request(s.agent(), Method::DELETE, "comments/agent", Value::Null),
        403,
    )
    .await;
    assert_eq!(counts(&s).await, (2, 2, 2, 3, 1, 1));
    s.close().await;
    Ok(())
}
