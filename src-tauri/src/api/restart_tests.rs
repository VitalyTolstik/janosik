use super::access_tests::{value, Site};
use crate::profile::Profile;
use axum::{
    body::Body,
    http::{Method, Request},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::tempdir;

fn summary(mut request: Request<Body>, board: &str) -> Request<Body> {
    *request.uri_mut() = format!("/api/v1/boards/{board}/summary").parse().unwrap();
    *request.method_mut() = Method::GET;
    *request.body_mut() = Body::empty();
    request
}

async fn ok(site: &Site, request: Request<Body>) -> Value {
    let response = site.send(request).await;
    assert_eq!(response.status(), 200);
    value(response).await
}

#[tokio::test]
async fn card_and_pat_across_restart_and_restore() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let board = site.board.clone();
    let initial = ok(&site, summary(site.owner(), &board)).await;
    let add = |mut request: Request<Body>, id: &str, title: &str| {
        *request.body_mut() = Body::from(
            json!({
                "commandId":format!("add-{id}"),
                "action":{"type":"ADD_CARD","newCardId":id,"columnId":initial["columns"][0]["id"],
                    "title":title,"at":1,"activityIds":[format!("event-{id}")]}
            })
            .to_string(),
        );
        request
    };
    let title = "Сверить «план»  и итог — 42 🗂️";
    let first = |request| add(request, "first", title);
    let later = |request| add(request, "later", "After backup");
    let receipt = ok(&site, first(site.owner())).await;
    assert_eq!(receipt["seq"], 1);
    assert_eq!(receipt["issueKeys"]["first"], "JAN-001");
    let denied = site.send(later(site.agent())).await;
    assert_eq!(denied.status(), 403);
    assert_eq!(value(denied).await["code"], "scope_denied");
    let old_owner = summary(site.owner(), &board);
    site.close().await;

    let reopened = Site::reopen(dir.path()).await;
    assert_eq!(reopened.send(old_owner).await.status(), 401);
    let saved = ok(&reopened, summary(reopened.owner(), &board)).await;
    assert_eq!(saved["seq"], receipt["seq"]);
    assert_eq!(saved["columns"][0]["cardIds"], json!(["first"]));
    let card = &saved["columns"][0]["cards"][0];
    assert_eq!(card["id"], "first");
    assert_eq!(card["title"], title);
    assert_eq!(card["issueKey"], receipt["issueKeys"]["first"]);
    let mut open = summary(reopened.owner(), &board);
    *open.uri_mut() = format!("/api/v1/boards/{board}/cards/first").parse()?;
    let detail = ok(&reopened, open).await;
    assert_eq!(detail["card"]["title"], title);
    assert_eq!(detail["card"]["issueKey"], card["issueKey"]);
    assert_eq!(detail["version"], card["version"]);
    assert_eq!(detail["atSeq"], receipt["seq"]);
    assert_eq!(ok(&reopened, first(reopened.owner())).await, receipt);
    let observer = ok(&reopened, summary(reopened.agent(), &board)).await;
    assert_eq!(observer["seq"], 1);
    assert_eq!(observer["columns"][0]["cardIds"], json!(["first"]));
    assert_eq!(observer["columns"][0]["cards"][0]["title"], title);

    let copy = reopened.profile.backup().await?;
    // A real later write distinguishes restoring the snapshot from reopening the live database.
    let second = ok(&reopened, later(reopened.owner())).await;
    assert_eq!(second["seq"], 2);
    assert_eq!(second["issueKeys"]["later"], "JAN-002");
    let old_read = summary(reopened.agent(), &board);
    let old_write = later(reopened.agent());
    reopened.close().await;

    Profile::restore(dir.path(), &copy).await?;
    let restored = Site::reopen(dir.path()).await;
    assert_eq!(restored.send(old_read).await.status(), 401);
    assert_eq!(restored.send(old_write).await.status(), 401);
    assert_eq!(
        ok(&restored, summary(restored.owner(), &board)).await,
        saved
    );
    assert_eq!(ok(&restored, first(restored.owner())).await, receipt);
    assert_eq!(
        ok(&restored, summary(restored.owner(), &board)).await,
        saved
    );
    restored.close().await;
    Ok(())
}

#[tokio::test]
async fn restored_approval_cannot_authorize_a_new_reviewer(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::raw_sql(
        r#"UPDATE Board SET agentPolicy='{"schemaVersion":1,"destructive":"deny","requireApprovalFor":["move_to_done"]}';
           UPDATE ApiToken SET scopePreset='reviewer';
           INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,kind,actionType,summary,plan,planHash,expiresAt,status)
           SELECT 'prior',boardId,userId,id,'move_to_done','ADD_CARD','old','{}','x',(unixepoch()+3600)*1000,'approved' FROM ApiToken;"#
    ).execute(&site.profile.pool).await?;
    let backup = site.profile.backup().await?;
    site.close().await;
    Profile::restore(dir.path(), &backup).await?;
    let site = Site::reopen(dir.path()).await;
    let state: String = sqlx::query_scalar("SELECT status FROM ApprovalRequest WHERE id='prior'")
        .fetch_one(&site.profile.pool)
        .await?;
    assert_eq!(state, "cancelled");
    // A fresh grant proves that rejection of the old key is not a global PAT outage.
    let fresh = format!("jnk_{}", URL_SAFE_NO_PAD.encode([13u8; 32]));
    sqlx::query(
        "INSERT INTO ApiToken(id,userId,tokenHash,name,scopePreset,boardId)
                 SELECT 'fresh',userId,?,'new','reviewer',boardId FROM ApiToken WHERE id='token'",
    )
    .bind(hex::encode(Sha256::digest(fresh.as_bytes())))
    .execute(&site.profile.pool)
    .await?;
    let reviewer = || {
        let mut req = site.agent();
        req.headers_mut()
            .insert("authorization", format!("Bearer {fresh}").parse().unwrap());
        req
    };
    assert_eq!(
        site.send(summary(site.agent(), &site.board)).await.status(),
        401
    );
    let snapshot = ok(&site, summary(reviewer(), &site.board)).await;
    let mut req = reviewer();
    req.headers_mut().insert("x-approval-id", "prior".parse()?);
    *req.body_mut() = Body::from(
        json!({
            "commandId":"denied","action":{"type":"ADD_CARD","newCardId":"new",
                "columnId":snapshot["board"]["workflow"]["doneColumnIds"][0],"title":"Done","at":1}
        })
        .to_string(),
    );
    let denied = site.send(req).await;
    assert_eq!(denied.status(), 403);
    assert_eq!(value(denied).await["code"], "approval_owner_mismatch");
    assert_eq!(ok(&site, summary(reviewer(), &site.board)).await, snapshot);
    site.close().await;
    Ok(())
}
