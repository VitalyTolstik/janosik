use super::*;
use crate::db::{
    writer::{command::apply_at, Actor},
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

async fn submit(db: &mut SqliteConnection, action: Value, at: i64) -> Result<Value, WriteError> {
    let mut cmd = command(action);
    cmd.command_id = format!("request-{at}");
    cmd.action["at"] = json!(at);
    let mut tx = db.begin().await?;
    let result = apply_at(&mut tx, cmd, 100, None).await;
    if result.is_ok() {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    Ok(result?.response)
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
        json!({"type":"ADD_CHECKLIST","newChecklistId":"new","title":"New","redo":"true"}),
        json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"next","text":"Next","redo":1}),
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
    let first = json!({"id":"first","text":"Outdated","done":false});
    let list = json!({"id":"list","title":"Outdated","items":[]});
    let restore = json!({"type":"RESTORE_CHECKLIST","checklist":list,"index":20});
    let restore_first = json!({"type":"RESTORE_CHECKLIST_ITEM","index":20,"item":first});
    assert!(matches!(
        run(&mut db, restore.clone(), 9).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    submit(
        &mut db,
        json!({"type":"DELETE_CHECKLIST_ITEM","itemId":"first"}),
        10,
    )
    .await?;
    let deleted = submit(&mut db, json!({"type":"DELETE_CHECKLIST"}), 11).await?;
    assert_eq!(
        deleted["versions"],
        json!({"board:b":2,"card:a":2,"checklist:list":1,"checklistItem:last":1})
    );
    for bad in [
        json!({"type":"RESTORE_CHECKLIST","cardId":"b","checklist":list,"index":0}),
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
    let revived = submit(&mut db, restore, 13).await?;
    assert_eq!(
        revived["versions"],
        json!({"board:b":3,"card:a":3,"checklist:list":2,"checklistItem:last":2})
    );
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT title='Steps' AND position=0 AND deletedAt IS NULL FROM Checklist WHERE id='list')
           AND (SELECT deletedAt IS NOT NULL AND version=1 FROM ChecklistItem WHERE id='first')
           AND (SELECT text='Last' AND deletedAt IS NULL AND version=2 FROM ChecklistItem WHERE id='last')"
    ).fetch_one(&mut db).await?);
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
        "SELECT (SELECT text='First' AND done AND position=0 AND deletedAt IS NULL FROM ChecklistItem WHERE id='first')
         AND (SELECT position=1 AND deletedAt IS NULL FROM ChecklistItem WHERE id='last')"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn partial_or_changed_cascades_are_never_committed() -> Test {
    let mut db = setup().await?;
    submit(&mut db, json!({"type":"DELETE_CHECKLIST"}), 10).await?;
    let restore = json!({"type":"RESTORE_CHECKLIST","index":0,"checklist":{"id":"list","title":"Steps","items":[]}});
    sqlx::query("UPDATE ChecklistItem SET version=version+1 WHERE id='last'")
        .execute(&mut db)
        .await?;
    assert!(matches!(
        submit(&mut db, restore.clone(), 11).await,
        Err(WriteError::VersionConflict(1))
    ));
    sqlx::query("DELETE FROM ChecklistItem WHERE id='last'")
        .execute(&mut db)
        .await?;
    assert!(matches!(
        submit(&mut db, restore, 12).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT commandSeq=1 AND (SELECT count(*)=1 FROM Command)
            AND (SELECT version=1 AND deletedAt=10 FROM Checklist WHERE id='list')
            AND (SELECT version=1 AND deletedAt=10 FROM ChecklistItem WHERE id='first')
            AND (SELECT version=1 FROM Card WHERE id='a') FROM DesktopProfile"
        )
        .fetch_one(&mut db)
        .await?
    );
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
        "INSERT INTO ApiToken(id,userId,name,tokenHash,boardId,scopePreset,trustedCi)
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
        let mut redo = add.clone();
        redo["redo"] = json!(true);
        for (request, key) in [(restore, "restore"), (add, "add"), (redo, "redo")] {
            let mut agent = command(request);
            agent.command_id = format!("{key}-{i}");
            agent.actor.token_id = Some("token".into());
            agent.actor.token_hash = Some("test".into());
            agent.action["at"] = json!(5);
            agent.action["inverse"] = json!(true);
            let error = execute(&mut db, &Write::Single(agent, None).encode()?)
                .await
                .unwrap_err();
            if key != "add" {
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

#[tokio::test]
async fn redo_reclaims_a_slot_without_overwriting_a_later_addition() -> Test {
    let mut db = setup().await?;
    for (add, undo, append) in [
        (
            json!({"type":"ADD_CHECKLIST","newChecklistId":"new","title":"New"}),
            json!({"type":"DELETE_CHECKLIST","checklistId":"new"}),
            json!({"type":"ADD_CHECKLIST","newChecklistId":"another","title":"Another"}),
        ),
        (
            json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"next","text":"Next"}),
            json!({"type":"DELETE_CHECKLIST_ITEM","itemId":"next"}),
            json!({"type":"ADD_CHECKLIST_ITEM","newItemId":"another","text":"Another"}),
        ),
    ] {
        let start = if add["type"] == "ADD_CHECKLIST" {
            10
        } else {
            20
        };
        let mut redo = add.clone();
        redo["redo"] = json!(true);
        for (i, action) in [add, undo, append, redo].into_iter().enumerate() {
            submit(&mut db, action, start + i as i64).await?;
        }
    }
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT group_concat(id,',' ORDER BY position,id)='list,new,another' FROM Checklist WHERE cardId='a' AND deletedAt IS NULL)
            AND (SELECT group_concat(id,',' ORDER BY position,id)='first,last,next,another' FROM ChecklistItem WHERE checklistId='list' AND deletedAt IS NULL)
            AND (SELECT version=0 AND position=2 FROM Checklist WHERE id='another')
            AND (SELECT version=0 AND position=3 FROM ChecklistItem WHERE id='another')"
    ).fetch_one(&mut db).await?);
    Ok(())
}

#[tokio::test]
async fn successive_redos_restore_the_empty_list_before_its_item_once() -> Test {
    use crate::db::writer::{execute, Write};

    let mut db = setup().await?;
    let request = |key: &str, action: Value| {
        let mut cmd = command(action);
        cmd.command_id = key.into();
        cmd.action["at"] = json!(5);
        Write::Single(cmd, None).encode()
    };
    let mut list = json!({"type":"ADD_CHECKLIST","newChecklistId":"new","title":" New "});
    let mut item =
        json!({"type":"ADD_CHECKLIST_ITEM","checklistId":"new","newItemId":"next","text":" Next "});
    for (key, action) in [
        ("list", list.clone()),
        ("item", item.clone()),
        (
            "undo-item",
            json!({"type":"DELETE_CHECKLIST_ITEM","checklistId":"new","itemId":"next"}),
        ),
        (
            "undo-list",
            json!({"type":"DELETE_CHECKLIST","checklistId":"new"}),
        ),
    ] {
        execute(&mut db, &request(key, action)?).await?;
    }
    assert!(matches!(
        execute(&mut db, &request("plain-list", list.clone())?).await,
        Err(WriteError::IdConflict(4))
    ));
    list["redo"] = json!(true);
    let plain = item.clone();
    item["redo"] = json!(true);
    assert!(matches!(
        execute(&mut db, &request("too-soon", item.clone())?).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    let restored = execute(&mut db, &request("redo-list", list)?).await?;
    assert_eq!(
        restored.response["versions"],
        json!({"board:b":5,"card:a":5,"checklist:new":2})
    );
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT l.deletedAt IS NULL AND l.position=1 AND l.cardId='a' AND l.title='New'
           AND i.deletedAt IS NOT NULL AND i.version=1
         FROM Checklist l JOIN ChecklistItem i ON i.checklistId=l.id WHERE l.id='new' AND i.id='next'"
    ).fetch_one(&mut db).await?);
    assert!(matches!(
        execute(&mut db, &request("plain-item", plain.clone())?).await,
        Err(WriteError::IdConflict(5))
    ));
    let mut wrong_parent = item.clone();
    wrong_parent["checklistId"] = json!("list");
    assert!(matches!(
        execute(&mut db, &request("forged", wrong_parent)?).await,
        Err(WriteError::IdConflict(5))
    ));
    let retry = request("redo-item", item)?;
    let added = execute(&mut db, &retry).await?;
    assert_eq!(added.response["seq"], 6);
    assert_eq!(
        added.response["versions"],
        json!({"board:b":6,"card:a":6,"checklist:new":2,"checklistItem:next":2})
    );
    assert!(execute(&mut db, &retry).await?.replayed);
    assert!(matches!(
        execute(&mut db, &request("redo-item", plain)?).await,
        Err(WriteError::IdentityConflict)
    ));
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT deletedAt IS NULL AND checklistId='new' AND position=0 AND text='Next' AND NOT done AND version=2
            AND (SELECT count(*)=6 FROM Command)
            AND (SELECT version=0 FROM ChecklistItem WHERE id='first')
         FROM ChecklistItem WHERE id='next'"
    ).fetch_one(&mut db).await?);
    Ok(())
}
