use super::*;
use crate::db::{
    writer::{command::apply_at, Actor, Receipt},
    MIGRATIONS,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};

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
         INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt)
            VALUES('c','b','To do',0,1,NULL),('h','b','Hidden',1,1,1),('x','z','Other',0,1,NULL);
         INSERT INTO Card(id,columnId,title,position,updatedAt,archivedAt,deletedAt,acceptanceCriteria,definitionOfDone)
           VALUES('live','c','Live',0,5,NULL,NULL,'[]','[]'),('archive','h','Archive',0,7,5,NULL,'[]','[]'),
                 ('deleted','c','Deleted',1,6,NULL,3,'[]','[]'),('foreign','x','Other',0,8,NULL,NULL,'[]','[]');
         INSERT INTO Label(id,boardId,name,color,position)
           VALUES('left','b','Left','blue',2),('right','b','Right','pink',8),('foreign','z','Other','red',0);
         INSERT INTO CardLabel(cardId,labelId,position) VALUES('live','left',5),('live','right',7);"
    ).execute(&mut db).await?;
    Ok(db)
}

fn command(action: Value) -> Command {
    Command {
        actor: Actor {
            token_hash: None,
            user_id: "owner".into(),
            token_id: None,
            session_id: None,
        },
        board_id: "b".into(),
        command_id: "test".into(),
        action,
        if_match: None,
        if_match_versions: Default::default(),
    }
}

async fn run(db: &mut SqliteConnection, action: Value) -> Result<Mutation, WriteError> {
    let mut cmd = command(action);
    prepare(&mut cmd, 20)?;
    apply(db, &cmd, 21).await
}

async fn submit(db: &mut SqliteConnection, id: &str, action: Value) -> Result<Receipt, WriteError> {
    let mut cmd = command(action);
    cmd.command_id = id.into();
    if cmd.action["at"].is_null() {
        cmd.action["at"] = json!(20);
    }
    let mut tx = db.begin().await?;
    let result = apply_at(&mut tx, cmd, 21, None).await;
    if result.is_ok() {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    result
}

#[test]
fn validate_labels_and_drop_inverse_only_card_stamps() {
    for action in [
        json!({"type":"ADD_LABEL","label":{"id":"a","name":"A","color":"purple"}}),
        json!({"type":"ADD_LABEL","label":{"id":"a","name":"A","color":"red"},"redo":"true"}),
        json!({"type":"RENAME_LABEL","labelId":"a","name":"😀".repeat(26)}),
        json!({"type":"SET_CARD_LABEL","cardId":"live","labelId":"a","on":1}),
        json!({"type":"SET_CARD_LABEL","cardId":"live","labelId":"a","on":true,"index":-1}),
    ] {
        assert!(matches!(
            prepare(&mut command(action), 10),
            Err(WriteError::Invalid)
        ));
    }
    let mut cmd = command(json!({"type":"DELETE_LABEL","labelId":"a","inverse":true,
        "cardStamps":[{"cardId":"live","updatedAt":1}],"actorId":"fake"}));
    prepare(&mut cmd, 10).unwrap();
    assert_eq!(
        cmd.action,
        json!({"type":"DELETE_LABEL","labelId":"a","boardId":"b","at":10})
    );
}

#[tokio::test]
async fn ordered_assignments_and_label_edits_have_separate_versions() -> Test {
    let mut db = setup().await?;
    let add = json!({"type":"ADD_LABEL","label":{"id":"tag","name":" New ","color":"amber"}});
    assert_eq!(
        run(&mut db, add.clone()).await?.versions,
        [("label:tag".into(), 0)]
    );
    assert!(run(&mut db, add).await?.noop);
    let attach =
        json!({"type":"SET_CARD_LABEL","cardId":"live","labelId":"tag","on":true,"index":1});
    assert_eq!(
        run(&mut db, attach.clone()).await?.versions,
        [("card:live".into(), 1)]
    );
    assert!(run(&mut db, attach.clone()).await?.noop);
    for (action, version) in [
        (
            json!({"type":"RENAME_LABEL","labelId":"tag","name":" Next "}),
            1,
        ),
        (
            json!({"type":"SET_LABEL_COLOR","labelId":"tag","color":"plain"}),
            2,
        ),
    ] {
        assert_eq!(
            run(&mut db, action.clone()).await?.versions,
            [("label:tag".into(), version)]
        );
        assert!(run(&mut db, action).await?.noop);
    }
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT version=1 FROM Card WHERE id='live')
           AND (SELECT group_concat(labelId,',' ORDER BY position)='left,tag,right' FROM CardLabel WHERE cardId='live')
           AND (SELECT name='Next' AND color='plain' AND position=2 FROM Label WHERE id='tag')"
    ).fetch_one(&mut db).await?);
    let mut detach = attach;
    detach["on"] = json!(false);
    assert_eq!(
        run(&mut db, detach).await?.versions,
        [("card:live".into(), 2)]
    );
    assert!(
        run(
            &mut db,
            json!({"type":"SET_CARD_LABEL","cardId":"foreign","labelId":"left","on":true})
        )
        .await?
        .noop
    );
    Ok(())
}

#[tokio::test]
async fn delete_and_restore_preserve_scope_order_and_preimage() -> Test {
    let mut db = setup().await?;
    sqlx::query("INSERT INTO CardLabel(cardId,labelId) VALUES('archive','right'),('deleted','right'),('foreign','right')")
        .execute(&mut db).await?;
    let removed = submit(
        &mut db,
        "delete",
        json!({"type":"DELETE_LABEL","labelId":"right"}),
    )
    .await?
    .response;
    let snapshot = &removed["preimage"]["labelAssignments"];
    assert_eq!(
        *snapshot,
        json!([
            {"cardId":"archive","index":0,"updatedAt":7},
            {"cardId":"live","index":1,"updatedAt":5}
        ])
    );
    assert_eq!(
        removed["versions"],
        json!({"board:b":1,"label:right":1,"card:archive":1,"card:live":1})
    );
    let remaining: Vec<String> =
        sqlx::query_scalar("SELECT cardId FROM CardLabel WHERE labelId='right' ORDER BY cardId")
            .fetch_all(&mut db)
            .await?;
    assert_eq!(remaining, ["deleted", "foreign"]);
    let restore = json!({"type":"RESTORE_LABEL","label":{"id":"right","name":"Outdated","color":"blue","version":900},
        "index":0,"assignments":[{"cardId":"foreign","index":12,"updatedAt":500}],"inverse":true});
    let restored = run(&mut db, restore.clone()).await?;
    assert_eq!(
        restored.versions,
        [
            ("label:right".into(), 2),
            ("card:archive".into(), 2),
            ("card:live".into(), 2)
        ]
    );
    assert!(matches!(
        run(&mut db, restore).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT updatedAt=5 AND lastActorId IS NULL FROM Card WHERE id='live')
           AND (SELECT updatedAt=7 AND lastActorId IS NULL FROM Card WHERE id='archive')
           AND (SELECT count(*)=2 FROM Card WHERE id IN ('foreign','deleted') AND version=0 AND lastActorId IS NULL)
           AND (SELECT count(*)=4 FROM CardLabel WHERE labelId='right')
           AND (SELECT position=1 FROM CardLabel WHERE cardId='live' AND labelId='right')
           AND (SELECT position=1 AND name='Right' AND color='pink' FROM Label WHERE id='right')"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn board_limits_and_unverified_legacy_assignments_cannot_be_bypassed() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<48)
         INSERT INTO Label(id,boardId,name,color,position) SELECT 'tag'||i,'b','More','red',i+10 FROM n;
         INSERT INTO CardLabel(cardId,labelId,position) SELECT 'live',id,position FROM Label WHERE position BETWEEN 11 AND 28;
         INSERT INTO Label(id,boardId,name,color,deletedAt) VALUES('old','b','Old','teal',10);"
    ).execute(&mut db).await?;
    let restore = json!({"type":"RESTORE_LABEL","label":{"id":"old","name":"Old","color":"teal"},
        "index":0,"assignments":[{"cardId":"live","index":1}],"inverse":true});
    for action in [
        json!({"type":"ADD_LABEL","label":{"id":"fresh","name":"Fresh","color":"red"}}),
        json!({"type":"SET_CARD_LABEL","cardId":"live","labelId":"tag19","on":true}),
        restore.clone(),
    ] {
        assert!(matches!(
            run(&mut db, action).await,
            Err(WriteError::Wip(_, 0))
        ));
    }
    sqlx::query("UPDATE Label SET deletedAt=2 WHERE id='tag47'")
        .execute(&mut db)
        .await?;
    assert!(matches!(
        run(&mut db, restore).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    Ok(())
}

#[tokio::test]
async fn undo_requires_the_original_order_and_keeps_newer_card_stamps() -> Test {
    let mut db = setup().await?;
    submit(
        &mut db,
        "delete",
        json!({"type":"DELETE_LABEL","labelId":"right"}),
    )
    .await?;
    let restore = json!({"type":"RESTORE_LABEL","label":{"id":"right","name":"Right","color":"pink"},"index":0});
    let set = |on: bool| json!({"type":"SET_CARD_LABEL","cardId":"live","labelId":"left","on":on});
    submit(&mut db, "detach", set(false)).await?;
    assert!(matches!(
        submit(&mut db, "restore", restore.clone()).await,
        Err(WriteError::VersionConflict(2))
    ));
    let undone = submit(&mut db, "reattach", set(true)).await?;
    assert_eq!(undone.response["seq"], 3);
    let restored = submit(&mut db, "restore", restore).await?;
    assert_eq!(restored.response["versions"]["card:live"], 4);
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT updatedAt=20 AND lastActorId='owner'
           AND (SELECT group_concat(labelId,',' ORDER BY position)='left,right' FROM CardLabel WHERE cardId='live')
         FROM Card WHERE id='live'"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn label_restore_preserves_a_subsequent_touch_without_a_version_bump() -> Test {
    let mut db = setup().await?;
    submit(
        &mut db,
        "delete",
        json!({"type":"DELETE_LABEL","labelId":"right"}),
    )
    .await?;
    let touch = submit(
        &mut db,
        "touch",
        json!({"type":"TOUCH_CARD","cardId":"live","at":30}),
    )
    .await?;
    assert_eq!(touch.response["versions"]["card:live"], 1);
    submit(&mut db,"restore",json!({"type":"RESTORE_LABEL","label":{"id":"right","name":"Right","color":"pink"},"index":0})).await?;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT version=2 AND updatedAt=30 AND lastActorId='owner' FROM Card WHERE id='live'"
        )
        .fetch_one(&mut db)
        .await?
    );
    Ok(())
}

#[tokio::test]
async fn redo_requires_a_real_create_and_reuses_the_original_slot() -> Test {
    let mut db = setup().await?;
    let add = json!({"type":"ADD_LABEL","label":{"id":"tag","name":" New ","color":"teal"}});
    submit(&mut db, "create", add.clone()).await?;
    let mut collision = add.clone();
    collision["label"]["name"] = json!("No-op");
    let noop = submit(&mut db, "duplicate", collision.clone()).await?;
    assert_eq!(noop.response["versions"], json!({}));
    submit(
        &mut db,
        "delete",
        json!({"type":"DELETE_LABEL","labelId":"tag"}),
    )
    .await?;
    submit(
        &mut db,
        "append",
        json!({"type":"ADD_LABEL","label":{"id":"tail","name":"Tail","color":"pink"}}),
    )
    .await?;
    assert!(matches!(
        submit(&mut db, "plain", add.clone()).await,
        Err(WriteError::IdConflict(4))
    ));
    collision["redo"] = json!(true);
    assert!(matches!(
        submit(&mut db, "forged", collision).await,
        Err(WriteError::IdConflict(4))
    ));
    let mut redo = add.clone();
    redo["redo"] = json!(true);
    let saved = submit(&mut db, "redo", redo.clone()).await?;
    assert_eq!(saved.response["seq"], 5);
    assert_eq!(saved.response["versions"]["label:tag"], 2);
    assert!(submit(&mut db, "redo", redo).await?.replayed);
    assert!(matches!(
        submit(&mut db, "redo", add).await,
        Err(WriteError::IdentityConflict)
    ));
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT name='New' AND color='teal' AND version=2 FROM Label WHERE id='tag')
            AND (SELECT group_concat(id,',' ORDER BY position)='left,right,tag,tail' FROM Label WHERE boardId='b' AND deletedAt IS NULL)
            AND (SELECT count(*)=5 FROM Command)"
    ).fetch_one(&mut db).await?);
    Ok(())
}
