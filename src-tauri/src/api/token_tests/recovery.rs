use super::*;
use crate::{
    api::create_tests::{add, with},
    profile::Profile,
};

fn session(mut req: Request<Body>) -> Request<Body> {
    req.headers_mut()
        .insert("x-agent-session", HeaderValue::from_static("active"));
    req
}

async fn active_authority(s: &Site, key: &Key) -> Test {
    // Seed exact grants, including a decision issued before retirement.
    sqlx::query(
        "INSERT INTO AgentSession(id,userId,apiTokenId,boardId,currentCardId)
                 SELECT 'active',userId,id,boardId,'task' FROM ApiToken WHERE id=?",
    )
    .bind(key.id())
    .execute(&s.profile.pool)
    .await?;
    let req = with(session(key.bearer(s)), &add(s, 0, "task").await);
    assert_eq!(send(s, req, 200).await["seq"], 1);
    sqlx::raw_sql(
        "UPDATE Card SET claimedBy=(SELECT userId FROM AgentSession),
            claimedByTokenId=(SELECT apiTokenId FROM AgentSession),claimedBySessionId='active',
            leaseUntil=(unixepoch()+3600)*1000 WHERE id='task';
         INSERT INTO ApprovalRequest(id,boardId,cardId,requestedBy,requestedByTokenId,agentSessionId,
            kind,actionType,summary,plan,planHash,expiresAt,status)
         SELECT state,boardId,'task',userId,apiTokenId,id,'command','DELETE_CARD','Test','{}','hash',
            (unixepoch()+3600)*1000,state FROM AgentSession,
            (SELECT 'pending' AS state UNION ALL SELECT 'approved')"
    ).execute(&s.profile.pool).await?;
    let path = format!("/api/v1/boards/{}/cards/task", s.board);
    let before = send(s, session(key.get(s, &path)), 200).await;
    assert_eq!(before["card"]["claimedByTokenId"], key.id());
    assert_eq!(before["card"]["claimedBySessionId"], "active");
    key.connect(s).await;
    Ok(())
}

async fn check_retired(s: &Site, old: &Key, fresh: &Key) -> Test {
    let path = format!("/api/v1/boards/{}/cards/task", s.board);
    for denied in [old.get(s, &path), old.bearer(s), old.initialize(s)] {
        assert_eq!(s.send(denied).await.status(), 401);
    }
    let closed:bool=sqlx::query_scalar(
        "SELECT (SELECT revokedAt IS NOT NULL FROM ApiToken WHERE id=?)
         AND (SELECT status='cancelled' AND endedAt IS NOT NULL FROM AgentSession WHERE id='active')
         AND (SELECT count(*)=2 FROM ApprovalRequest WHERE status='cancelled' AND consumedAt IS NULL)
         AND (SELECT claimedBy IS NULL AND claimedByTokenId IS NULL AND claimedBySessionId IS NULL
              AND leaseUntil IS NULL FROM Card WHERE id='task')
         AND (SELECT commandSeq=1 FROM DesktopProfile)"
    ).bind(old.id()).fetch_one(&s.profile.pool).await?;
    assert!(closed);
    let card = send(s, fresh.get(s, &path), 200).await;
    assert_eq!(card["card"]["id"], "task");
    assert!(card["card"]["claimedByTokenId"].is_null());
    assert_eq!(s.send(session(fresh.get(s, &path))).await.status(), 403);
    let action =
        json!({"commandId":"delete","action":{"type":"DELETE_CARD","cardId":"task","at":2}});
    let mut req = with(fresh.bearer(s), &action);
    req.headers_mut()
        .insert("x-approval-id", HeaderValue::from_static("approved"));
    assert_eq!(send(s, req, 403).await["code"], "approval_owner_mismatch");
    let sid = fresh.connect(s).await;
    let result = fresh
        .tool(
            s,
            &sid,
            1,
            "delete_card",
            json!({
                "boardId":s.board,"cardId":"task","approvalId":"approved","commandId":"delete"
            }),
        )
        .await;
    assert_eq!(
        result["result"]["structuredContent"]["code"],
        "approval_owner_mismatch"
    );
    assert_eq!(s.send(fresh.get(s, &path)).await.status(), 200);
    Ok(())
}

#[tokio::test]
async fn revoke_and_replace_release_claims_and_cancel_unused_authority() -> Test {
    for replace in [false, true] {
        let dir = tempdir()?;
        let s = Site::reopen(dir.path()).await;
        let key = Key::worker(&s, "Worker").await;
        active_authority(&s, &key).await?;
        let fresh = if replace {
            key.replace(&s).await
        } else {
            key.revoke(&s).await;
            Key::worker(&s, "Replacement").await
        };
        check_retired(&s, &key, &fresh).await?;
        s.close().await;
    }
    Ok(())
}

#[tokio::test]
async fn restoring_a_live_backup_does_not_restore_api_or_mcp_access() -> Test {
    let dir = tempdir()?;
    let site = Site::reopen(dir.path()).await;
    let old = Key::worker(&site, "Backed up").await;
    active_authority(&site, &old).await?;
    let window = request(site.owner(), Method::GET, TOKENS, Value::Null);
    let copy = site.profile.backup().await?;
    let db = std::fs::read(copy.join("janosik.db"))?;
    assert!(!db
        .windows(old.secret.len())
        .any(|part| part == old.secret.as_bytes()));
    assert!(list(&site).await[0]["revokedAt"].is_null());
    site.close().await;
    Profile::restore(dir.path(), &copy).await?;
    let restored = Site::reopen(dir.path()).await;
    assert_eq!(restored.send(window).await.status(), 401);
    let fresh = Key::worker(&restored, "After recovery").await;
    check_retired(&restored, &old, &fresh).await?;
    restored.close().await;
    Ok(())
}

#[tokio::test]
async fn port_changes_revoke_old_keys_before_the_next_session() -> Test {
    use crate::db::writer::{tokens, Actor};
    let dir = tempdir()?;
    let mut site = Site::reopen(dir.path()).await;
    for (port, changed) in [(3847, false), (3848, true), (3849, true), (3847, true)] {
        let current = Key::worker(&site, "Per endpoint").await;
        let actor = Actor {
            user_id: site.profile.owner_id().to_owned(),
            token_id: None,
            token_hash: None,
            session_id: None,
        };
        let updated = site
            .profile
            .writer()
            .submit_token(tokens::Update {
                actor,
                change: tokens::Change::BindPort(port),
            })
            .await?;
        assert_eq!(updated.response["changed"], changed);
        assert_eq!(
            site.send(current.get(&site, "/api/v1/boards"))
                .await
                .status(),
            if changed { 401 } else { 200 }
        );
        let fresh = Key::worker(&site, "New address").await;
        assert_eq!(
            site.send(fresh.get(&site, "/api/v1/boards")).await.status(),
            200
        );
        site.close().await;
        site = Site::reopen(dir.path()).await;
    }
    site.close().await;
    Ok(())
}
