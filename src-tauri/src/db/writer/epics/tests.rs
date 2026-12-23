use super::*;
use crate::db::{
    writer::{command::apply_at, Actor, Receipt},
    MIGRATIONS,
};
use sqlx::{sqlite::SqliteConnectOptions, types::Json, ConnectOptions, Connection};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@example.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1),('z','Other',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('todo','b','To do',0,1);
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('c','todo','Child','JAN-001',0,5,'[]','[]');
         INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId,trustedCi)
           VALUES('agent','owner','Agent','test','admin','b',1)"
    ).execute(&mut db).await?;
    Ok(db)
}

fn command(key: &str, mut action: Value) -> Command {
    if action["at"].is_null() {
        action["at"] = json!(100);
    }
    Command {
        actor: Actor {
            token_hash: None,
            user_id: "owner".into(),
            token_id: None,
            session_id: None,
        },
        board_id: "b".into(),
        command_id: key.into(),
        action,
        if_match: None,
        if_match_versions: Default::default(),
    }
}

fn add(key: &str) -> Value {
    json!({"type":"ADD_EPIC","epic":{"id":key,"title":"  Launch  ","position":88,
        "color":"rose","status":"active","issueNumber":999,"createdAt":0,"updatedAt":1}})
}

fn redo(key: &str) -> Value {
    let mut action = add(key);
    action["redo"] = json!(true);
    action
}

fn restore(key: &str) -> Value {
    let mut action = add(key);
    action["type"] = json!("RESTORE_EPIC");
    action["inverse"] = json!(true);
    action["index"] = json!(0);
    action
}

async fn submit(db: &mut SqliteConnection, cmd: Command) -> Result<Receipt, WriteError> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let result = apply_at(&mut tx, cmd, 100, None).await;
    if result.is_ok() {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    result
}

async fn run(db: &mut SqliteConnection, key: &str, action: Value) -> Result<Value, WriteError> {
    Ok(submit(db, command(key, action)).await?.response)
}

#[test]
fn validate_fields_before_entity_lookup_and_strip_untrusted_overrides() {
    for mut action in [
        add("../other"),
        add("__proto__"),
        json!({"type":"SET_CARD_EPIC","cardId":"c"}),
        json!({"type":"UPDATE_EPIC","epicId":"e","color":"red"}),
        json!({"type":"UPDATE_EPIC","epicId":"e","title":"😀".repeat(101)}),
        json!({"type":"UPDATE_EPIC","epicId":"e","description":"😀".repeat(5_001)}),
        json!({"type":"UPDATE_EPIC","epicId":"e","dueDate":8_640_000_000_000_001_i64}),
        json!({"type":"SET_EPIC_STATUS","epicId":"e","status":"done"}),
        restore("e"),
    ] {
        action["inverse"] = json!(false);
        assert!(matches!(
            prepare(&mut command("k", action), 3),
            Err(WriteError::Invalid)
        ));
    }
    let mut cmd = command("new", add("e"));
    cmd.action["inverse"] = json!(true);
    prepare(&mut cmd, 42).unwrap();
    assert!(cmd.action["epic"].get("issueNumber").is_none());
    assert!(cmd.action.get("inverse").is_none());
    assert_eq!(cmd.action["at"], 42);
}

#[tokio::test]
async fn numbers_are_scoped_stable_and_replayed_with_the_original_receipt() -> Test {
    let mut db = setup().await?;
    let first = run(&mut db, "first", add("e")).await?;
    assert_eq!(first["epicIssueNumbers"], json!({"e":1}));
    assert_eq!(first["versions"], json!({"board:b":1,"epic:e":0}));
    let mut retry = add("e");
    retry["epic"]["issueNumber"] = json!(42);
    let replay = submit(&mut db, command("first", retry)).await?;
    assert!(replay.replayed);
    assert_eq!(replay.response, first);
    assert!(matches!(
        run(&mut db, "collision", add("e")).await,
        Err(WriteError::IdConflict(1))
    ));
    let mut foreign = command("foreign", add("z"));
    foreign.board_id = "z".into();
    assert_eq!(
        submit(&mut db, foreign).await?.response["epicIssueNumbers"],
        json!({"z":1})
    );
    assert!(matches!(
        run(&mut db, "foreign-id", add("z")).await,
        Err(WriteError::IdConflict(1))
    ));

    let update = json!({"type":"UPDATE_EPIC","epicId":"e","title":"  Latest  ",
        "description":"Unabridged text","ownerId":"owner","startDate":0,"dueDate":1234,"at":111});
    let changed = run(&mut db, "update", update.clone()).await?;
    assert_eq!(changed["versions"]["epic:e"], 1);
    assert_eq!(
        run(&mut db, "unchanged", update).await?["versions"],
        json!({})
    );
    let Json(detail) = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT data FROM CommandDetail WHERE commandId='update'",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(
        detail["changes"][0],
        json!({"field":"epicTitle","from":"Launch","to":"Latest"})
    );
    assert_eq!(detail["changes"][4]["to"], "1970-01-01T00:00:01.234Z");
    let mut stale = command(
        "stale",
        json!({"type":"UPDATE_EPIC","epicId":"e","title":"old"}),
    );
    stale.if_match_versions.insert("epic:e".into(), 0);
    assert!(matches!(
        submit(&mut db, stale).await,
        Err(WriteError::StaleEntities(_, ref versions)) if versions.get("epic:e")==Some(&1)
    ));
    run(
        &mut db,
        "attach",
        json!({"type":"SET_CARD_EPIC","epicId":"e","cardId":"c"}),
    )
    .await?;
    let removed = run(
        &mut db,
        "delete",
        json!({"type":"DELETE_EPIC","epicId":"e","at":120}),
    )
    .await?;
    assert_eq!(removed["versions"]["epic:e"], 2);
    assert!(removed["versions"].get("card:c").is_none());
    assert_eq!(
        run(&mut db, "next", add("next")).await?["epicIssueNumbers"],
        json!({"next":2})
    );

    // The inverse came from a stale summary, without the edited body or owner.
    let restored = run(&mut db, "restore", restore("e")).await?;
    assert_eq!(restored["epicIssueNumbers"], json!({"e":1}));
    assert_eq!(restored["versions"]["epic:e"], 3);
    let Json(saved) = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_array(e.title,e.description,e.ownerId,e.createdAt,e.updatedAt,
                            e.position,e.startDate,e.dueDate,k.id,k.version,k.issueKey,b.lastEpicNumber)
         FROM Epic e JOIN Board b ON b.id=e.boardId JOIN Card k ON k.epicId=e.id
         WHERE e.id='e' AND e.deletedAt IS NULL",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(
        saved,
        json!([
            "Latest",
            "Unabridged text",
            "owner",
            100,
            111,
            0,
            0,
            1234,
            "c",
            1,
            "JAN-001",
            2
        ])
    );
    Ok(())
}

#[tokio::test]
async fn membership_requires_a_live_active_target_and_touches_both_epics() -> Test {
    let mut db = setup().await?;
    run(&mut db, "first", add("a")).await?;
    run(&mut db, "second", add("b")).await?;
    let set = |target: Option<&str>| json!({"type":"SET_CARD_EPIC","epicId":target,"cardId":"c","inverse":true});
    run(&mut db, "set", set(Some("a"))).await?;
    let moved = run(&mut db, "move", set(Some("b"))).await?;
    assert_eq!(
        moved["versions"],
        json!({"board:b":4,"card:c":2,"epic:a":0,"epic:b":0})
    );
    assert_eq!(
        run(&mut db, "same", set(Some("b"))).await?["versions"],
        json!({})
    );
    let status = |value: &str| {
        json!({"type":"SET_EPIC_STATUS","epicId":"a","status":value,
        "at":130,"inverse":true,"completedAt":1,"epicUpdatedAt":2})
    };
    run(&mut db, "complete", status("completed")).await?;
    let stamps: (i64, i64) = sqlx::query_as("SELECT completedAt,updatedAt FROM Epic WHERE id='a'")
        .fetch_one(&mut db)
        .await?;
    assert_eq!(stamps, (130, 130));
    assert!(matches!(
        run(&mut db, "forged", set(Some("a"))).await,
        Err(WriteError::Invalid)
    ));
    assert!(matches!(
        run(&mut db, "missing", set(Some("missing"))).await,
        Err(WriteError::Invalid)
    ));
    let invalid = json!({"type":"UPDATE_EPIC","epicId":"a","ownerId":"foreign"});
    assert!(matches!(
        run(&mut db, "owner", invalid).await,
        Err(WriteError::Invalid)
    ));
    run(&mut db, "reopen", status("active")).await?;
    run(&mut db, "assign", set(Some("a"))).await?;
    run(&mut db, "detach", set(None)).await?;
    let state: (bool, bool, String) = sqlx::query_as(
        "SELECT completedAt IS NULL,epicId IS NULL,lastActorId
         FROM Epic, Card WHERE Epic.id='a' AND Card.id='c'",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(state, (true, true, "owner".into()));
    Ok(())
}

#[tokio::test]
async fn only_an_authorized_restore_can_exceed_the_live_limit() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
         INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt,deletedAt)
           SELECT 'e'||i,'b','Title',i,1,iif(i=1,2,NULL) FROM n;
         UPDATE Board SET lastEpicNumber=201 WHERE id='b'",
    )
    .execute(&mut db)
    .await?;
    let mut forged = add("extra");
    forged["inverse"] = json!(true);
    assert!(matches!(
        run(&mut db, "full", forged).await,
        Err(WriteError::Wip(..))
    ));
    for action in [restore("e1"), redo("e1")] {
        let mut cmd = command("agent", action);
        cmd.actor.token_id = Some("agent".into());
        cmd.actor.token_hash = Some("test".into());
        assert!(matches!(
            submit(&mut db, cmd).await,
            Err(WriteError::ScopeDenied)
        ));
    }
    assert!(matches!(
        run(&mut db, "gone", restore("purged")).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    let restored = run(&mut db, "restore", restore("e1")).await?;
    assert_eq!(restored["seq"], 1);
    assert_eq!(restored["epicIssueNumbers"], json!({"e1":1}));
    run(
        &mut db,
        "delete",
        json!({"type":"DELETE_EPIC","epicId":"e1"}),
    )
    .await?;
    run(
        &mut db,
        "delete-again",
        json!({"type":"DELETE_EPIC","epicId":"e2"}),
    )
    .await?;
    assert!(matches!(
        run(&mut db, "plain", add("e1")).await,
        Err(WriteError::IdConflict(3))
    ));
    assert!(matches!(
        run(&mut db, "fake", redo("e1")).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT lastEpicNumber FROM Board WHERE id='b'")
            .fetch_one(&mut db)
            .await?,
        201
    );
    Ok(())
}

#[tokio::test]
async fn redo_reuses_number_membership_and_retained_fields_once() -> Test {
    let mut db = setup().await?;
    let mut create = add("launch");
    create["epic"]["description"] = json!("Original body");
    create["epic"]["ownerId"] = json!("owner");
    create["epic"]["dueDate"] = json!(345);
    run(&mut db, "create", create.clone()).await?;
    run(
        &mut db,
        "attach",
        json!({"type":"SET_CARD_EPIC","cardId":"c","epicId":"launch"}),
    )
    .await?;
    run(
        &mut db,
        "delete",
        json!({"type":"DELETE_EPIC","epicId":"launch","at":120}),
    )
    .await?;
    assert!(matches!(
        run(&mut db, "plain", create.clone()).await,
        Err(WriteError::IdConflict(3))
    ));
    assert!(matches!(
        run(&mut db, "wrong", redo("launch")).await,
        Err(WriteError::IdConflict(3))
    ));
    let mut retry = create.clone();
    retry["redo"] = json!(true);
    retry["at"] = json!(250);
    let result = run(&mut db, "redo", retry.clone()).await?;
    assert_eq!(result["seq"], 4);
    assert_eq!(result["versions"], json!({"board:b":4,"epic:launch":2}));
    assert_eq!(result["epicIssueNumbers"], json!({"launch":1}));
    assert!(submit(&mut db, command("redo", retry)).await?.replayed);
    assert!(matches!(
        run(&mut db, "redo", create).await,
        Err(WriteError::IdentityConflict)
    ));
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT e.deletedAt IS NULL AND e.title='Launch' AND e.description='Original body'
           AND e.ownerId='owner' AND e.status='active' AND e.dueDate=345
           AND e.createdAt=100 AND e.updatedAt=100 AND e.position=0 AND e.issueNumber=1
           AND b.lastEpicNumber=1 AND k.id='c' AND k.version=1 AND (SELECT count(*)=4 FROM Command)
         FROM Epic e JOIN Board b ON b.id=e.boardId JOIN Card k ON k.epicId=e.id WHERE e.id='launch'"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn retired_numbers_are_never_reused_and_exhaustion_rolls_back() -> Test {
    let mut db = setup().await?;
    sqlx::query("UPDATE Board SET lastEpicNumber=? WHERE id='b'")
        .bind(MAX_SAFE_INT - 1)
        .execute(&mut db)
        .await?;
    let mut incoming = add("last");
    incoming["epic"]["status"] = json!("completed");
    incoming["epic"]["description"] = json!("Body");
    incoming["epic"]["ownerId"] = json!("owner");
    incoming["epic"]["dueDate"] = json!(0);
    let response = run(&mut db, "last", incoming).await?;
    assert_eq!(response["epicIssueNumbers"]["last"], MAX_SAFE_INT);
    assert!(matches!(
        run(&mut db, "overflow", add("overflow")).await,
        Err(WriteError::Exhausted)
    ));
    let clear = json!({"type":"UPDATE_EPIC","epicId":"last","description":null,
                       "ownerId":null,"dueDate":null});
    assert_eq!(run(&mut db, "clear", clear).await?["seq"], 2);
    let row: (bool, i64, i64) = sqlx::query_as(
        "SELECT description IS NULL AND ownerId IS NULL AND dueDate IS NULL,
                completedAt,(SELECT count(*) FROM Epic)
         FROM Epic WHERE id='last'",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(row, (true, 100, 1));
    Ok(())
}
