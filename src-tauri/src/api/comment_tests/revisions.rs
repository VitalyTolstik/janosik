use super::{request, send};
use crate::api::{
    access_tests::Site,
    create_tests::{add, with},
};
use axum::http::Method;
use serde_json::{json, Value};
use tempfile::tempdir;

async fn patch(site: &Site, path: &str, data: Value, status: u16) -> Value {
    send(
        site,
        request(site.owner(), Method::PATCH, path, data),
        status,
    )
    .await
}

async fn history(site: &Site, path: &str) -> Value {
    send(
        site,
        request(site.agent(), Method::GET, path, Value::Null),
        200,
    )
    .await
}

#[tokio::test]
async fn only_text_edits_append_revisions_and_trim_their_own_activity(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let db = &site.profile.pool;
    let create_card = add(&site, 0, "k").await;
    send(&site, with(site.owner(), &create_card), 200).await;
    let post = request(
        site.owner(),
        Method::POST,
        "cards/k/comments",
        json!({"text":"v0","commandId":"create-note"}),
    );
    let initial = send(&site, post, 201).await;
    let id = initial["id"].as_str().unwrap();
    let path = format!("comments/{id}");
    let revisions = format!("cards/k/{path}/revisions");
    let unchanged = patch(&site, &path, json!({"text":"v0","kind":"note"}), 200).await;
    assert_eq!(unchanged, initial);
    let kind = patch(&site, &path, json!({"kind":"question"}), 200).await;
    assert_eq!(kind["kind"], "question");
    assert!(kind.get("editedAt").is_none());
    assert_eq!(
        history(&site, &revisions).await,
        json!({
            "items":[],"nextCursor":null,"historyIncomplete":false,"historyIncompleteReason":null
        })
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Activity WHERE commentId=?")
            .bind(id)
            .fetch_one(db)
            .await?,
        2
    );

    let mut previous = initial["createdAt"].as_i64().unwrap();
    for number in 1..=51 {
        let updated = patch(&site, &path, json!({"text":format!("v{number}")}), 200).await;
        let at = updated["editedAt"].as_i64().unwrap();
        assert!(at > previous);
        previous = at;
        if matches!(number, 1 | 50) {
            let first = history(&site, &format!("{revisions}?limit=1")).await;
            assert_eq!(first["historyIncomplete"], false);
            assert_eq!(first["items"][0]["revisionNumber"], number);
            assert_eq!(first["items"][0]["createdAt"], at);
            assert_eq!(first["items"][0]["cause"], "author_edit");
        }
    }

    // The kind-only event survives. Every retained text event resolves to
    // exactly one revision, and the trimmed revision has no stale activity.
    let linked: bool = sqlx::query_scalar(
        "SELECT count(*)=52 AND sum(a.type='comment_added')=1 AND sum(a.type='comment_updated')=51
            AND count(json_extract(a.details,'$.revisionId'))=50 AND count(DISTINCT r.revisionNumber)=50
            AND min(r.revisionNumber)=2 AND max(r.revisionNumber)=51
         FROM Activity a LEFT JOIN CommentRevision r
           ON r.id=json_extract(a.details,'$.revisionId') AND r.commentId=a.commentId
         WHERE a.commentId=?",
    ).bind(id).fetch_one(db).await?;
    assert!(linked);
    let mut url = format!("{revisions}?limit=10");
    for page in 0..5 {
        let data = history(&site, &url).await;
        assert_eq!(data["historyIncomplete"], true);
        assert_eq!(data["historyIncompleteReason"], "revision_limit");
        let rows = data["items"].as_array().unwrap();
        assert_eq!(rows.len(), 10);
        for (index, row) in rows.iter().enumerate() {
            let number = 51 - page * 10 - index;
            assert_eq!(row["revisionNumber"], number);
            assert_eq!(row["beforeText"], format!("v{}", number - 1));
            assert_eq!(row["afterText"], format!("v{number}"));
        }
        if page < 4 {
            let cursor = data["nextCursor"].as_str().unwrap();
            url = format!("{revisions}?limit=10&cursor={cursor}");
        } else {
            assert_eq!(data.get("nextCursor"), Some(&Value::Null));
        }
    }

    // A broken verified pair blocks both changes but persists the stronger
    // history marker, even when the previous reason was revision_limit.
    sqlx::query("UPDATE Comment SET historyVerifiedEditedAt=editedAt-1 WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    let denied = patch(&site, &path, json!({"text":"blocked","kind":"note"}), 409).await;
    assert_eq!(denied["code"], "comment_history_gap");
    let preserved: bool = sqlx::query_scalar(
        "SELECT text='v51' AND kind='question' AND editedAt=?2 AND lastRevisionNumber=51
           AND historyIncompleteReason='writer_gap'
           AND (SELECT count(*) FROM CommentRevision WHERE commentId=?1)=50
           AND (SELECT count(*) FROM Activity WHERE commentId=?1)=52
         FROM Comment WHERE id=?1",
    )
    .bind(id)
    .bind(previous)
    .fetch_one(db)
    .await?;
    assert!(preserved);
    assert_eq!(
        history(&site, &revisions).await,
        json!({
            "items":[],"nextCursor":null,"historyIncomplete":true,"historyIncompleteReason":"writer_gap"
        })
    );
    site.close().await;
    Ok(())
}
