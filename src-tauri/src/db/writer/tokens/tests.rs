use super::*;
use crate::{
    db::{
        writer::{execute, Write},
        MIGRATIONS,
    },
    profile::Profile,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};

type Test = Result<(), Box<dyn std::error::Error>>;

fn owner() -> Actor {
    Actor {
        user_id: "owner".into(),
        token_id: None,
        session_id: None,
        token_hash: None,
    }
}

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@local.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1),('z','Unrelated',1);",
    )
    .execute(&mut db)
    .await?;
    Ok(db)
}

async fn send(
    db: &mut SqliteConnection,
    actor: Actor,
    change: Change,
) -> Result<Value, WriteError> {
    let encoded = Write::Token(Update { actor, change }).encode()?;
    Ok(execute(db, &encoded).await?.response)
}

#[test]
fn rejects_unsafe_combinations_and_out_of_contract_expirations() {
    let mut token = Token::new(&json!({"name":" Test "}), 0).unwrap();
    assert_eq!(token.scope_preset, "worker");
    assert_eq!(token.name, "Test");
    assert_eq!(token.expires_at, Some(90 * 86_400_000));
    for input in [
        json!({}),
        json!({"name":"  "}),
        json!({"name":"x".repeat(51)}),
        json!({"name":"a","scopePreset":"observer","trustedCi":true}),
        json!({"name":"a","scopePreset":"admin","readOnly":true,"trustedCi":true}),
        json!({"name":"a","scopePreset":"root"}),
        json!({"name":"a","read_only":true}),
        json!({"name":"a","readOnly":null}),
        json!({"name":"a","trustedCi":"false"}),
        json!({"name":"a","journalRead":true}),
        json!({"name":"a","tokenHash":"hash"}),
        json!({"name":"a","boardId":" "}),
        json!({"name":"a","rateLimitPerMinute":0}),
        json!({"name":"a","rateLimitPerMinute":1.5}),
        json!({"name":"a","rateLimitPerMinute":100001}),
    ] {
        assert!(Token::new(&input, 0).is_err());
    }
    for date in [
        "bad",
        "1970-02-31T02:00:00Z",
        "1970-01-01T00:00:00Z",
        "1970-01-01T01:00:00",
        "1979-12-30T00:00:00.001Z",
    ] {
        assert!(Token::new(&json!({"name":"a","expiresAt":date}), 0).is_err());
    }
    for (date, ms) in [
        ("1970-01-01T01:00:00.001+01:00", 1),
        ("1979-12-30T00:00:00Z", 3650_i64 * 86_400_000),
    ] {
        let issued = Token::new(&json!({"name":"a","expiresAt":date}), 0).unwrap();
        assert_eq!(issued.expires_at, Some(ms));
    }
    assert!(token.configure(&json!({"expiresAt":null}), false).is_err());
    assert!(token
        .configure(&json!({"journalRead":true}), false)
        .is_err());
    assert!(settings::reason(Some("x".repeat(501))).is_err());
}

#[tokio::test]
async fn only_the_owner_can_manage_keys_and_only_issuance_exposes_plaintext() -> Test {
    let mut db = setup().await?;
    let issued = send(
        &mut db,
        owner(),
        Change::Create(json!({
            "name":"Test","scopePreset":"admin","rateLimitPerMinute":100000,"expiresAt":null
        })),
    )
    .await?;
    let raw = issued["token"].as_str().unwrap();
    assert_eq!(
        URL_SAFE_NO_PAD
            .decode(raw.strip_prefix("jnk_").unwrap())?
            .len(),
        32
    );
    let id = issued["apiToken"]["id"].as_str().unwrap().to_owned();
    let hash: String = sqlx::query_scalar("SELECT tokenHash FROM ApiToken WHERE id=?")
        .bind(&id)
        .fetch_one(&mut db)
        .await?;
    assert_eq!(hash, hex::encode(Sha256::digest(raw.as_bytes())));
    let listed = list(&mut db, &owner(), 1).await?;
    assert_eq!(listed, json!([issued["apiToken"]]));
    assert!(!listed.to_string().contains(raw));
    assert!(!listed.to_string().contains(&hash));
    assert!(listed[0]["expiresAt"].is_null());
    let agent = Actor {
        token_id: Some(id.clone()),
        token_hash: Some(hash),
        ..owner()
    };
    assert!(matches!(
        list(&mut db, &agent, 1).await,
        Err(WriteError::ScopeDenied)
    ));
    for change in [
        Change::Create(json!({"name":"Forbidden"})),
        Change::Patch(id.clone(), json!({"readOnly":true})),
        Change::Replace(id.clone()),
        Change::Revoke(id.clone()),
        Change::Pause(id.clone(), None),
        Change::Resume(id.clone()),
        Change::PauseAll(None),
        Change::ResumeAll,
    ] {
        assert!(matches!(
            send(&mut db, agent.clone(), change).await,
            Err(WriteError::ScopeDenied)
        ));
    }
    assert!(matches!(
        send(&mut db, owner(), Change::Revoke("foreign".into())).await,
        Err(WriteError::TokenNotFound)
    ));
    let updated = send(
        &mut db,
        owner(),
        Change::Patch(
            id.clone(),
            json!({
                "name":" Scoped ","boardId":"b","readOnly":true,"rateLimitPerMinute":1
            }),
        ),
    )
    .await?;
    assert_eq!(updated["effectiveTokenScope"], "observer");
    assert_eq!(updated["scopePreset"], "admin");
    assert_eq!(updated["name"], "Scoped");
    assert_eq!(updated["rateLimitPerMinute"], 1);
    assert!(updated.get("token").is_none() && updated.get("tokenHash").is_none());
    for patch in [
        json!({"trustedCi":true}),
        json!({"boardId":"missing"}),
        json!({"token":"secret"}),
    ] {
        assert!(matches!(
            send(&mut db, owner(), Change::Patch(id.clone(), patch)).await,
            Err(WriteError::InvalidField(_))
        ));
    }
    let changed = send(
        &mut db,
        owner(),
        Change::Patch(
            id.clone(),
            json!({
                "boardId":null,"rateLimitPerMinute":null,"journalRead":false
            }),
        ),
    )
    .await?;
    assert!(changed["boardId"].is_null() && changed["rateLimitPerMinute"].is_null());
    assert_eq!(changed["readOnly"], true);
    sqlx::query("UPDATE User SET disabledAt=2 WHERE id='owner'")
        .execute(&mut db)
        .await?;
    assert!(matches!(
        send(&mut db, owner(), Change::Revoke(id)).await,
        Err(WriteError::Forbidden)
    ));
    Ok(())
}

#[tokio::test]
async fn replacement_preserves_limits_and_both_independent_pause_stamps() -> Test {
    let mut db = setup().await?;
    let issued = send(&mut db,owner(),Change::Create(json!({
        "name":"CI","boardId":"b","scopePreset":"reviewer","trustedCi":true,"rateLimitPerMinute":47
    }))).await?;
    let old = issued["apiToken"]["id"].as_str().unwrap().to_owned();
    let paused = send(
        &mut db,
        owner(),
        Change::Pause(old.clone(), Some(" Check ".into())),
    )
    .await?;
    assert_eq!(paused["individualPausedReason"], "Check");
    assert_eq!(
        send(&mut db, owner(), Change::Pause(old.clone(), None)).await?,
        paused
    );
    let all = send(&mut db, owner(), Change::PauseAll(None)).await?;
    assert_eq!(all["affected"], 1);
    assert_eq!(
        send(&mut db, owner(), Change::PauseAll(None)).await?["affected"],
        0
    );
    let fresh = send(
        &mut db,
        owner(),
        Change::Create(json!({"name":"After pause"})),
    )
    .await?;
    assert_eq!(fresh["apiToken"]["paused"], false);
    let replacement = send(&mut db, owner(), Change::Replace(old.clone())).await?;
    let next = &replacement["apiToken"];
    let new_id = next["id"].as_str().unwrap().to_owned();
    assert_ne!(new_id, old);
    assert_ne!(replacement["token"], issued["token"]);
    for key in [
        "name",
        "boardId",
        "scopePreset",
        "trustedCi",
        "rateLimitPerMinute",
        "expiresAt",
        "individualPausedAt",
        "individualPausedBy",
        "individualPausedReason",
    ] {
        assert_eq!(next[key], paused[key]);
    }
    assert_eq!(next["stopAllPausedAt"], all["pausedAt"]);
    assert_eq!(next["stopAllPausedBy"], "owner");
    assert_eq!(next["paused"], true);
    assert!(matches!(
        send(&mut db, owner(), Change::Replace(old.clone())).await,
        Err(WriteError::TokenInactive)
    ));
    assert!(matches!(
        send(
            &mut db,
            owner(),
            Change::Patch(old, json!({"name":"Changed"}))
        )
        .await,
        Err(WriteError::TokenRevoked)
    ));
    assert_eq!(
        send(&mut db, owner(), Change::ResumeAll).await?["affected"],
        1
    );
    assert!(Token::get(&mut db, "owner", &new_id)
        .await?
        .individual_paused_at
        .is_some());
    let active = send(&mut db, owner(), Change::Resume(new_id.clone())).await?;
    assert_eq!(active["paused"], false);
    assert!(active["individualPausedReason"].is_null());
    sqlx::query("UPDATE ApiToken SET expiresAt=1 WHERE id=?")
        .bind(&new_id)
        .execute(&mut db)
        .await?;
    assert!(matches!(
        send(&mut db, owner(), Change::Replace(new_id)).await,
        Err(WriteError::TokenInactive)
    ));
    Ok(())
}

#[tokio::test]
async fn revocation_is_atomic_and_releases_only_the_target_keys_live_work() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO ApiToken(id,userId,name,tokenHash,boardId) VALUES('t','owner','Key','hash','b'),
            ('foreign','owner','Sibling','other-hash','b');
         INSERT INTO AgentSession(id,userId,apiTokenId,boardId,currentCardId,currentRunId) VALUES
            ('s','owner','t','b','a','run'),('keep','owner','foreign','b','other','other-run');
         INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,kind,actionType,summary,plan,planHash,expiresAt,status,consumedAt)
            VALUES('pending','b','owner','t','test','test','test','{}','x',9000000000000,'pending',NULL),
                  ('approved','b','owner','t','test','test','test','{}','x',9000000000000,'approved',NULL),
                  ('history','b','owner','t','test','test','test','{}','x',9000000000000,'approved',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('c','b','To do',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,claimedBy,claimedByTokenId,claimedBySessionId,leaseUntil,acceptanceCriteria,definitionOfDone)
           VALUES('a','c','A',0,1,'owner','t','s',123,'[]','[]'),
                 ('b','c','B',1,1,'owner','t','s',123,'[]','[]'),
                 ('other','c','C',2,1,'owner','foreign','keep',123,'[]','[]');
         UPDATE Board SET deletedAt=1 WHERE id='b';"
    ).execute(&mut db).await?;
    // The failed replacement must roll back the revoke and every dependent change.
    assert!(matches!(
        send(&mut db, owner(), Change::Replace("t".into())).await,
        Err(WriteError::InvalidField("boardId"))
    ));
    assert!(Token::get(&mut db, "owner", "t")
        .await?
        .revoked_at
        .is_none());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM AgentSession WHERE endedAt IS NULL")
            .fetch_one(&mut db)
            .await?,
        2
    );
    sqlx::query("UPDATE Board SET deletedAt=NULL WHERE id='b'")
        .execute(&mut db)
        .await?;
    for _ in 0..2 {
        assert_eq!(
            send(&mut db, owner(), Change::Revoke("t".into())).await?,
            json!({"status":"ok"})
        );
    }
    let revoked = Token::get(&mut db, "owner", "t").await?.revoked_at.unwrap();
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT (SELECT endedAt=?1 AND status='cancelled' AND currentRunId IS NULL
                        AND currentCardId IS NULL FROM AgentSession WHERE id='s')
           AND (SELECT endedAt IS NULL AND currentCardId='other' AND currentRunId='other-run'
                  FROM AgentSession WHERE id='keep')
           AND (SELECT count(*)=2 FROM ApprovalRequest WHERE status='cancelled')
           AND (SELECT status='approved' FROM ApprovalRequest WHERE id='history')
           AND (SELECT count(*)=2 FROM Card WHERE claimedBy IS NULL AND claimedByTokenId IS NULL
                AND claimedBySessionId IS NULL AND leaseUntil IS NULL AND version=1 AND updatedAt=?1)
           AND (SELECT claimedByTokenId='foreign' AND version=0 FROM Card WHERE id='other')
           AND (SELECT aggregateRevision=1 AND version=0 FROM Board WHERE id='b')
           AND (SELECT aggregateRevision=0 FROM Board WHERE id='z')
           AND (SELECT commandSeq=0 FROM DesktopProfile)
           AND NOT EXISTS(SELECT 1 FROM Command)"
        )
        .bind(revoked)
        .fetch_one(&mut db)
        .await?
    );
    Ok(())
}

#[tokio::test]
async fn queued_usage_rechecks_the_current_credential_without_waiting_for_the_writer() -> Test {
    let dir = tempfile::tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let writer = profile.writer();
    let mut actor = Actor {
        user_id: profile.owner_id().to_owned(),
        ..owner()
    };
    let issued = writer
        .submit_token(Update {
            actor: actor.clone(),
            change: Change::Create(json!({"name":"Test"})),
        })
        .await?
        .response;
    actor.token_id = Some(issued["apiToken"]["id"].as_str().unwrap().into());
    actor.token_hash = Some(hex::encode(Sha256::digest(
        issued["token"].as_str().unwrap().as_bytes(),
    )));
    let barrier = writer.pause().await?;
    writer.record_token_use(actor.clone());
    assert_eq!(writer.queued(), 1);
    sqlx::query("UPDATE ApiToken SET tokenHash='new'")
        .execute(&profile.pool)
        .await?;
    drop(barrier);
    let barrier = writer.pause().await?;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT lastUsedAt IS NULL FROM ApiToken")
            .fetch_one(&profile.pool)
            .await?
    );
    actor.token_hash = Some("new".into());
    writer.record_token_use(actor.clone());
    drop(barrier);
    let barrier = writer.pause().await?;
    let mut conn = profile.pool.acquire().await?;
    let first: i64 = sqlx::query_scalar("SELECT lastUsedAt FROM ApiToken")
        .fetch_one(&mut *conn)
        .await?;
    let id = actor.token_id.as_deref().unwrap();
    lifecycle::used(&mut conn, &actor, id, first + 59_999).await?;
    assert_eq!(
        Token::get(&mut conn, &actor.user_id, id)
            .await?
            .last_used_at,
        Some(first)
    );
    lifecycle::used(&mut conn, &actor, id, first + 60_000).await?;
    assert_eq!(
        Token::get(&mut conn, &actor.user_id, id)
            .await?
            .last_used_at,
        Some(first + 60_000)
    );
    drop(conn);
    drop(barrier);
    profile.close().await;
    Ok(())
}
