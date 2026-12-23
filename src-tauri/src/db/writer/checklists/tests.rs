use super::*;
use crate::db::{writer::Actor, MIGRATIONS};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1),('z','Other',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('c','b','To do',0,1),('x','z','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('a','c','First',0,5,'[]','[]'),('b','c','Second',1,5,'[]','[]'),('z','x','Foreign',0,1,'[]','[]');
         INSERT INTO Checklist(id,cardId,title,position)
           VALUES('list','a','Steps',4),('other','b','Other',9),('foreign','z','Foreign',1);
         INSERT INTO ChecklistItem(id,checklistId,text,done,position)
           VALUES('first','list','First',1,5),('last','list','Last',0,8),('foreign','foreign','Foreign',0,2);"
    ).execute(&mut db).await?;
    Ok(db)
}

fn command(mut action: Value) -> Command {
    if action.get("cardId").is_none() {
        action["cardId"] = json!("a");
    }
    if action.get("checklistId").is_none() {
        action["checklistId"] = json!("list");
    }
    Command {
        actor: Actor {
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

async fn run(db: &mut SqliteConnection, action: Value, at: i64) -> Result<Mutation, WriteError> {
    let mut cmd = command(action);
    prepare(&mut cmd, at)?;
    let mut tx = db.begin().await?;
    let result = apply(&mut tx, &cmd, 100).await;
    if result.is_ok() {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    result
}

#[test]
fn validate_wire_lengths_and_rebuild_nested_snapshots() {
    let item = json!({"id":"item","text":"First","done":true,"version":55,"checklistId":"foreign"});
    let list = json!({"id":"list","title":"Steps","items":[item],"version":80,"cardId":"foreign"});
    let mut restore = command(
        json!({"type":"RESTORE_CHECKLIST","index":0,"checklist":list,
        "inverse":true,"cardUpdatedAt":2,"lastActorId":"foreign"}),
    );
    prepare(&mut restore, 5).unwrap();
    assert_eq!(
        restore.action,
        json!({"type":"RESTORE_CHECKLIST","boardId":"b","cardId":"a","at":5,
        "index":0,"checklist":{"id":"list","title":"Steps","items":[{"id":"item","text":"First","done":true}]}})
    );
    for action in [
        json!({"type":"ADD_CHECKLIST","newChecklistId":"new","title":"😀".repeat(51)}),
        json!({"type":"RENAME_CHECKLIST_ITEM","itemId":"x","text":"😀".repeat(251)}),
        json!({"type":"SET_CHECKLIST_ITEM_DONE","itemId":"x","done":"false"}),
        json!({"type":"RESTORE_CHECKLIST","index":0,"checklist":{"id":"x","title":"Steps","items":[item,item]}}),
        json!({"type":"RESTORE_CHECKLIST_ITEM","index":-1,"item":item}),
    ] {
        assert!(matches!(
            prepare(&mut command(action), 10),
            Err(WriteError::Invalid)
        ));
    }
}

#[tokio::test]
async fn writes_change_only_the_scoped_rows_and_stamp_the_card_once() -> Test {
    let mut db = setup().await?;
    let add = json!({"type":"ADD_CHECKLIST","title":" New ","newChecklistId":"new"});
    assert_eq!(
        run(&mut db, add.clone(), 10).await?.versions,
        [("card:a".into(), 1), ("checklist:new".into(), 0)]
    );
    assert!(run(&mut db, add, 11).await?.noop);
    run(
        &mut db,
        json!({"type":"RENAME_CHECKLIST","title":" Plan "}),
        12,
    )
    .await?;
    let create = json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"next","text":" Next "});
    assert_eq!(
        run(&mut db, create, 13).await?.versions,
        [
            ("card:a".into(), 3),
            ("checklist:list".into(), 1),
            ("checklistItem:next".into(), 0)
        ]
    );
    run(
        &mut db,
        json!({"type":"RENAME_CHECKLIST_ITEM","itemId":"next","text":" Release "}),
        14,
    )
    .await?;
    let check =
        json!({"type":"SET_CHECKLIST_ITEM_DONE","itemId":"next","done":true,"actorId":"fake"});
    let update = run(&mut db, check.clone(), 15).await?;
    assert_eq!(
        update.versions,
        [
            ("card:a".into(), 5),
            ("checklist:list".into(), 1),
            ("checklistItem:next".into(), 2)
        ]
    );
    assert_eq!(
        update.detail,
        Some(
            json!({"detail":"Release","changes":[{"field":"checklistItemDone","from":"false","to":"true"}]})
        )
    );
    assert!(run(&mut db, check, 16).await?.noop);
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT updatedAt=15 AND version=5 AND lastActorId='owner' FROM Card WHERE id='a')
         AND (SELECT title='Plan' AND position=0 FROM Checklist WHERE id='list')
         AND (SELECT title='New' AND position=1 FROM Checklist WHERE id='new')
         AND (SELECT text='Release' AND position=2 AND done FROM ChecklistItem WHERE id='next')"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn restore_requires_retained_children_and_never_reparents_a_row() -> Test {
    let mut db = setup().await?;
    let first = json!({"id":"first","text":"First","done":true});
    let last = json!({"id":"last","text":"Last","done":false});
    let list = json!({"id":"list","title":"Steps","items":[last]});
    let restore = json!({"type":"RESTORE_CHECKLIST","checklist":list,"index":0});
    let restore_first = json!({"type":"RESTORE_CHECKLIST_ITEM","index":0,"item":first});
    assert!(matches!(
        run(&mut db, restore.clone(), 9).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    run(
        &mut db,
        json!({"type":"DELETE_CHECKLIST_ITEM","itemId":"first"}),
        10,
    )
    .await?;
    let deleted = run(&mut db, json!({"type":"DELETE_CHECKLIST"}), 11).await?;
    assert_eq!(
        deleted.versions,
        [
            ("card:a".into(), 2),
            ("checklist:list".into(), 1),
            ("checklistItem:last".into(), 1)
        ]
    );
    let mut missing = restore.clone();
    missing["checklist"]["items"] = json!([last,{"id":"purged","text":"Missing","done":false}]);
    for bad in [
        missing,
        json!({"type":"RESTORE_CHECKLIST","cardId":"b","checklist":list,"index":0}),
        json!({"type":"RESTORE_CHECKLIST","checklist":{"id":"list","title":"Steps","items":[first]},"index":0}),
        restore_first.clone(),
    ] {
        assert!(matches!(
            run(&mut db, bad, 12).await,
            Err(WriteError::RestoreTargetMissing)
        ));
    }
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT (SELECT deletedAt=10 FROM ChecklistItem WHERE id='first')
         AND (SELECT deletedAt=11 AND version=1 FROM ChecklistItem WHERE id='last')
         AND (SELECT deletedAt=11 FROM Checklist WHERE id='list')"
        )
        .fetch_one(&mut db)
        .await?
    );
    run(&mut db, restore, 13).await?;
    let mut wrong = restore_first.clone();
    wrong["cardId"] = json!("b");
    wrong["checklistId"] = json!("other");
    assert!(matches!(
        run(&mut db, wrong, 14).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    let result = run(&mut db, restore_first, 15).await?;
    assert_eq!(
        result.versions,
        [
            ("card:a".into(), 4),
            ("checklist:list".into(), 3),
            ("checklistItem:first".into(), 2),
            ("checklistItem:last".into(), 3)
        ]
    );
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT done AND position=0 AND deletedAt IS NULL FROM ChecklistItem WHERE id='first')
         AND (SELECT position=1 AND deletedAt IS NULL FROM ChecklistItem WHERE id='last')"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn enforce_limits_and_id_ownership_before_writing() -> Test {
    let mut db = setup().await?;
    for bad in [
        json!({"type":"ADD_CHECKLIST","newChecklistId":"foreign","title":"X"}),
        json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"foreign","text":"X"}),
        json!({"type":"ADD_CHECKLIST","newChecklistId":"other","title":"X"}),
    ] {
        assert!(matches!(
            run(&mut db, bad, 5).await,
            Err(WriteError::IdConflict(0))
        ));
    }
    assert!(
        run(
            &mut db,
            json!({"type":"DELETE_CHECKLIST","cardId":"z","checklistId":"foreign"}),
            6
        )
        .await?
        .noop
    );
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<19)
         INSERT INTO Checklist(id,cardId,title,position) SELECT 'l'||i,'a','Steps',i FROM n;
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<98)
         INSERT INTO ChecklistItem(id,checklistId,text,position) SELECT 'i'||i,'list','Step',i FROM n;"
    ).execute(&mut db).await?;
    for action in [
        json!({"type":"ADD_CHECKLIST","newChecklistId":"x","title":"Extra","inverse":true}),
        json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"x","text":"Extra","inverse":true}),
    ] {
        assert!(matches!(
            run(&mut db, action, 7).await,
            Err(WriteError::Wip(_, 0))
        ));
    }
    Ok(())
}

#[tokio::test]
async fn even_a_trusted_admin_token_cannot_use_add_to_revive_deleted_metadata() -> Test {
    use crate::db::writer::{execute, Write};

    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@example.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO ApiToken(id,userId,name,tokenHash,boardId,scopePreset,trustedCi)
           VALUES('token','owner','Test','test','b','admin',1);
         INSERT INTO Label(id,boardId,name,color) VALUES('tag','b','Tag','red');",
    )
    .execute(&mut db)
    .await?;
    let label = json!({"id":"tag","name":"Tag","color":"red"});
    let first = json!({"id":"first","text":"First","done":true});
    let list =
        json!({"id":"list","title":"Steps","items":[{"id":"last","text":"Last","done":false}]});
    let cases = [
        (
            json!({"type":"DELETE_LABEL","labelId":"tag"}),
            json!({"type":"RESTORE_LABEL","label":label,"index":0}),
            json!({"type":"ADD_LABEL","label":label}),
        ),
        (
            json!({"type":"DELETE_CHECKLIST_ITEM","itemId":"first"}),
            json!({"type":"RESTORE_CHECKLIST_ITEM","item":first,"index":0}),
            json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"first","text":"First"}),
        ),
        (
            json!({"type":"DELETE_CHECKLIST"}),
            json!({"type":"RESTORE_CHECKLIST","checklist":list,"index":0}),
            json!({"type":"ADD_CHECKLIST","newChecklistId":"list","title":"Steps"}),
        ),
    ];
    for (i, (delete, restore, add)) in cases.into_iter().enumerate() {
        let mut owner = command(delete);
        owner.command_id = format!("delete-{i}");
        owner.action["at"] = json!(5);
        execute(&mut db, &Write::Single(owner, None).encode()?).await?;
        for (request, key) in [(restore, "restore"), (add, "add")] {
            let mut agent = command(request);
            agent.command_id = format!("{key}-{i}");
            agent.actor.token_id = Some("token".into());
            agent.action["at"] = json!(5);
            agent.action["inverse"] = json!(true);
            let error = execute(&mut db, &Write::Single(agent, None).encode()?)
                .await
                .unwrap_err();
            if key == "restore" {
                assert!(matches!(error, WriteError::ScopeDenied));
            } else {
                assert!(matches!(error,WriteError::IdConflict(seq) if seq==i as i64+1));
            }
        }
    }
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT commandSeq=3 AND (SELECT count(*)=3 FROM Command)
         AND (SELECT deletedAt IS NOT NULL AND version=1 FROM Label WHERE id='tag')
         AND (SELECT deletedAt IS NOT NULL AND version=1 FROM Checklist WHERE id='list')
         AND (SELECT deletedAt IS NOT NULL AND version=1 FROM ChecklistItem WHERE id='first')
         FROM DesktopProfile",
        )
        .fetch_one(&mut db)
        .await?
    );
    Ok(())
}
