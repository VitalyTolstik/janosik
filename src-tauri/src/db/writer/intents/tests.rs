use super::*;
use crate::db::MIGRATIONS;
use sqlx::{sqlite::SqlitePoolOptions, types::Json};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqlitePool, Box<dyn std::error::Error>> {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await?;
    let mut db = pool.acquire().await?;
    MIGRATIONS.run_direct(None, &mut *db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@example.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES ('b','Board',1),('outside','Outside',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES
           ('todo','b','To do',2,1),('doing','b','Doing',5,1),('done','b','Done',9,1),
           ('foreign','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,issueKey,acceptanceCriteria,definitionOfDone) VALUES
           ('a','todo','Task',5,1,'JAN-001','[]','[]'),('b','todo','Other',5,1,'JAN-002','[]','[]'),
           ('c','doing','Busy',0,1,'JAN-003','[]','[]');
         INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId) VALUES
           ('pat','owner','Agent','test','reviewer','b'),('other','owner','Other','test2','reviewer','b')",
    ).execute(&mut *db).await?;
    Ok(pool)
}

fn request(operation: Kind, key: &str, mut body: Value) -> Intent {
    body["commandId"] = json!(key);
    Intent {
        actor: Actor {
            token_hash: None,
            user_id: "owner".into(),
            token_id: None,
            session_id: None,
        },
        operation,
        approval_id: None,
        board_id: "b".into(),
        card_id: "a".into(),
        body,
    }
}

async fn submit(pool: &SqlitePool, intent: Intent) -> Reply {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let receipt = apply(&mut tx, intent, 100).await;
    if receipt.is_ok() {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    receipt
}

async fn run(pool: &SqlitePool, mut intent: Intent) -> Reply {
    intent.pin(pool).await?;
    submit(pool, intent).await
}

#[test]
fn matches_backend_fingerprint_vectors() -> Test {
    // JSON.stringify from CardIntentsService, including absent fields.
    let patch = request(
        Kind::Patch,
        "one",
        json!({"description":"mine","expectedDescription":""}),
    );
    let movement = request(Kind::Move, "two", json!({"toColumnId":"doing"}));
    assert_eq!(
        identity::fingerprint(&patch)?,
        "v2:fadd0ebcc54e19f36f648b3bea74828df74b57be81dad991f11049858c3c6703"
    );
    assert_eq!(
        identity::fingerprint(&movement)?,
        "v2:86624f56c2c3b8ff7d31b799366022d04c168bb5b20c3e1197634071e08a833f"
    );
    Ok(())
}

#[tokio::test]
async fn pinning_before_enqueue_protects_partial_and_empty_version_maps() -> Test {
    let pool = setup().await?;
    let mut first = request(
        Kind::Patch,
        "first",
        json!({"title":"Saved","ifMatchVersions":{}}),
    );
    let mut second = request(
        Kind::Move,
        "second",
        json!({"toColumnId":"doing","ifMatchVersions":{"card:c":0}}),
    );
    first.pin(&pool).await?;
    second.pin(&pool).await?;
    assert_eq!(first.body["ifMatchVersions"], json!({"card:a":0}));
    assert_eq!(
        second.body["ifMatchVersions"],
        json!({"card:a":0,"card:c":0})
    );
    let saved = submit(&pool, first).await?.response;
    assert_eq!(saved["versions"]["card:a"], 1);
    assert_eq!(saved["card"]["title"], "Saved");
    let stale = submit(&pool, second).await.unwrap_err();
    assert!(matches!(stale,WriteError::StaleEntities(1,ref versions) if versions["card:a"]==1));
    let explicit = request(
        Kind::Patch,
        "third",
        json!({"title":"Late","ifMatchVersions":{"card:a":0}}),
    );
    assert!(matches!(
        run(&pool, explicit).await,
        Err(WriteError::StaleEntities(1, _))
    ));
    Ok(())
}

#[tokio::test]
async fn compare_and_set_replays_before_stale_guards_and_returns_the_current_card() -> Test {
    let pool = setup().await?;
    let mut patch = request(
        Kind::Patch,
        "patch",
        json!({"description":"mine","expectedDescription":"","ifMatch":0}),
    );
    let saved = run(&pool, patch.clone()).await?.response;
    assert_eq!(saved["columnId"], "todo");
    assert_eq!(saved["card"]["description"], "mine");
    assert_eq!(saved["results"][0]["seq"], 1);
    let (Json(payload),Json(result),Json(detail))=sqlx::query_as::<_,(Json<Value>,Json<Value>,Json<Value>)>(
        "SELECT c.payload,c.result,d.data FROM Command c JOIN CommandDetail d ON c.id=d.commandId WHERE c.id='patch'",
    ).fetch_one(&pool).await?;
    assert_eq!(saved["results"][0], result);
    assert!(payload.get("expectedDescription").is_none());
    assert!(payload.get("intentFingerprint").is_none());
    assert!(result.get("intentFingerprint").is_none());
    assert_eq!(detail["changes"][0]["field"], "description");
    assert_eq!(detail["intentFingerprint"], identity::fingerprint(&patch)?);

    let wrong = request(
        Kind::Patch,
        "wrong",
        json!({"description":"new","expectedDescription":""}),
    );
    let WriteError::DescriptionConflict(conflict) = run(&pool, wrong).await.unwrap_err() else {
        panic!("expected description conflict")
    };
    assert_eq!(conflict["currentVersion"], 1);
    assert_eq!(conflict["versions"]["card:a"], 1);
    assert_eq!(conflict["versions"]["board:b"], 1);
    assert_eq!(conflict["versions"]["column:todo"], 0);
    assert!(conflict["versions"].get("column:foreign").is_none());

    run(
        &pool,
        request(Kind::Patch, "newer", json!({"description":"later"})),
    )
    .await?;
    patch.body["ifMatchVersions"] = json!({"card:a":0});
    let again = run(&pool, patch.clone()).await?;
    assert!(again.replayed);
    assert_eq!(again.response["card"]["description"], "later");
    assert_eq!(again.response["results"], saved["results"]);
    let changed = request(Kind::Patch, "patch", json!({"description":"mine"}));
    assert!(matches!(
        run(&pool, changed).await,
        Err(WriteError::IdentityConflict)
    ));

    sqlx::query("UPDATE Card SET deletedAt=123 WHERE id='a'")
        .execute(&pool)
        .await?;
    patch
        .body
        .as_object_mut()
        .unwrap()
        .remove("ifMatchVersions");
    let deleted = run(&pool, patch).await?.response;
    assert!(deleted.get("card").is_none());
    assert!(deleted["columnId"].is_null());
    assert_eq!(deleted["seq"], 1);
    Ok(())
}

#[tokio::test]
async fn moves_record_resolved_indices_but_identify_the_requested_position() -> Test {
    let pool = setup().await?;
    let append = request(Kind::Move, "append", json!({}));
    let saved = run(&pool, append.clone()).await?.response;
    assert_eq!(saved["toIndex"], 1);
    assert_eq!(saved["columnId"], "todo");
    let noop = request(Kind::Move, "noop", json!({"position":99}));
    assert_eq!(
        run(&pool, noop.clone()).await?.response["versions"],
        json!({})
    );
    assert!(run(&pool, noop).await?.replayed);
    let changed = request(Kind::Move, "noop", json!({"position":100}));
    assert!(matches!(
        run(&pool, changed).await,
        Err(WriteError::IdentityConflict)
    ));

    let movement = request(
        Kind::Move,
        "move",
        json!({"toColumnId":"doing","position":10}),
    );
    let current = run(&pool, movement).await?.response;
    assert_eq!(current["fromColumnId"], "todo");
    assert_eq!(current["toColumnId"], "doing");
    assert_eq!(current["toIndex"], 1);
    let from: i64 = sqlx::query_scalar(
        "SELECT json_extract(payload,'$.fromIndex') FROM Command WHERE id='move'",
    )
    .fetch_one(&pool)
    .await?;
    assert_eq!(from, 1);
    let replay = run(&pool, append).await?;
    assert!(replay.replayed);
    assert_eq!(replay.response["columnTitle"], "To do");
    assert_eq!(replay.response["results"], saved["results"]);
    Ok(())
}

#[tokio::test]
async fn retry_requires_the_same_token_and_current_permission_for_the_saved_move() -> Test {
    let pool = setup().await?;
    let mut movement = request(Kind::Move, "review", json!({"toColumnId":"done"}));
    movement.actor.token_id = Some("pat".into());
    movement.actor.token_hash = Some("test".into());
    run(&pool, movement.clone()).await?;
    let mut other = movement.clone();
    other.actor.token_id = Some("other".into());
    other.actor.token_hash = Some("test2".into());
    assert!(matches!(
        run(&pool, other).await,
        Err(WriteError::IdentityConflict)
    ));
    sqlx::query("UPDATE ApiToken SET scopePreset='worker' WHERE id='pat'")
        .execute(&pool)
        .await?;
    assert!(matches!(
        run(&pool, movement).await,
        Err(WriteError::ScopeDenied)
    ));
    Ok(())
}
