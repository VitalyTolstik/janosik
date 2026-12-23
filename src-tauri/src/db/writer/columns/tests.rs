use super::*;
use crate::db::{writer::Actor, MIGRATIONS};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1),('other','Other',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt) VALUES
           ('c','b','To do',0,1,NULL),('done','b','Done',3,1,NULL),
           ('hidden','b','Hidden',0,1,1),('outside','other','Outside',0,1,NULL);
         INSERT INTO Card(id,columnId,title,createdAt,dueDate,priority,position,updatedAt,
                          acceptanceCriteria,definitionOfDone) VALUES
           ('a','c','Banana',3,NULL,NULL,0,9,'[]','[]'),
           ('b','c','apple',2,4,'high',1,9,'[]','[]'),
           ('c','c','APPLE',1,4,NULL,2,9,'[]','[]'),
           ('x','outside','Other',1,NULL,NULL,0,9,'[]','[]');",
    )
    .execute(&mut db)
    .await?;
    Ok(db)
}

async fn run(db: &mut SqliteConnection, action: Value) -> Result<Mutation, WriteError> {
    let mut command = Command {
        actor: Actor {
            token_hash: None,
            user_id: "owner".into(),
            token_id: None,
            session_id: None,
        },
        board_id: "b".into(),
        command_id: "test".into(),
        if_match: None,
        if_match_versions: Default::default(),
        action,
    };
    prepare(&mut command, 20)?;
    apply(db, &command, 21).await
}

#[tokio::test]
async fn stable_sorts_and_permutations_preserve_edit_stamps() -> Test {
    let mut db = setup().await?;
    for (by, expected) in [
        ("title", "bca"),
        ("dueDate", "cba"),
        ("priority", "bca"),
        ("createdAt", "cba"),
    ] {
        // A public caller cannot override sorting with journal-only fields.
        let action = json!({"type":"SORT_COLUMN","columnId":"c","sortBy":by,
                            "resolvedCardIds":["a","b","c"]});
        let result = run(&mut db, action.clone()).await?;
        assert!(!result.noop);
        assert_eq!(result.touches.len(), 3);
        assert_eq!(result.resolved_order.is_some(), by == "title");
        let repeat = run(&mut db, action).await?;
        assert!(repeat.noop);
        assert_eq!(repeat.resolved_order, result.resolved_order);
        let order: String = sqlx::query_scalar(
            "SELECT group_concat(id,'' ORDER BY position) FROM Card WHERE columnId='c' AND updatedAt=9 AND version=0",
        ).fetch_one(&mut db).await?;
        assert_eq!(order, expected);
    }
    for ids in [
        json!(["a", "b", "b"]),
        json!(["a", "b", "x"]),
        json!(["a", "c"]),
    ] {
        let invalid =
            json!({"type":"SET_COLUMN_CARD_ORDER","columnId":"c","cardIds":ids,"inverse":true});
        assert!(matches!(
            run(&mut db, invalid).await,
            Err(WriteError::Invalid)
        ));
    }
    let stale = json!({"type":"MOVE_COLUMN","columnId":"done","fromIndex":0,"toIndex":1});
    assert!(run(&mut db, stale).await?.noop);
    Ok(())
}

#[tokio::test]
async fn replay_uses_the_recorded_title_order_across_locales() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "UPDATE Card SET title='Zulu' WHERE id='a';
         UPDATE Card SET title='Älg' WHERE id='b';
         UPDATE Card SET archivedAt=5 WHERE id='c';",
    )
    .execute(&mut db)
    .await?;
    let column = Column {
        id: "c".into(),
        title: "To do".into(),
        accent: None,
    };
    let mut action = json!({"type":"SORT_COLUMN","columnId":"c","sortBy":"title"});
    let english = order::reorder_cards(&mut db, &column, &action, || Some("en-US".into())).await?;
    assert_eq!(json!(english.resolved_order), json!(["b", "a"]));
    let swedish = order::reorder_cards(&mut db, &column, &action, || Some("sv-SE".into())).await?;
    assert_eq!(json!(swedish.resolved_order), json!(["a", "b"]));

    let no_locale =
        || -> Option<String> { panic!("journal replay must not consult the system locale") };
    for bad in [
        Value::Null,
        json!(["b"]),
        json!(["b", "b"]),
        json!(["b", "x"]),
        json!(["b", "c"]),
    ] {
        action["resolvedCardIds"] = bad;
        assert!(matches!(
            order::reorder_cards(&mut db, &column, &action, no_locale).await,
            Err(WriteError::Invalid)
        ));
    }
    action["resolvedCardIds"] = json!(english.resolved_order);
    let replay = order::reorder_cards(&mut db, &column, &action, no_locale).await?;
    assert_eq!(replay.versions, [("column:c".to_owned(), 3)]);
    assert_eq!(replay.resolved_order, english.resolved_order);
    let repeat = order::reorder_cards(&mut db, &column, &action, no_locale).await?;
    assert!(repeat.noop);
    assert_eq!(repeat.resolved_order, replay.resolved_order);
    Ok(())
}

#[tokio::test]
async fn only_live_cards_of_the_requested_board_are_archived_or_deleted() -> Test {
    let mut db = setup().await?;
    for column in ["outside", "hidden", "orphan:b"] {
        for kind in ["DELETE_COLUMN", "ARCHIVE_COLUMN_CARDS"] {
            let action = json!({"type":kind,"columnId":column});
            assert!(matches!(
                run(&mut db, action).await,
                Err(WriteError::Invalid)
            ));
        }
    }
    sqlx::raw_sql(
        "UPDATE Card SET archivedAt=5 WHERE id='b';
         UPDATE Card SET deletedAt=6 WHERE id='c';
         INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt)
           VALUES('orphan:b','other','Foreign orphan',0,1,1);",
    )
    .execute(&mut db)
    .await?;
    let archive = json!({"type":"ARCHIVE_COLUMN_CARDS","columnId":"c","actorId":"fake"});
    let result = run(&mut db, archive.clone()).await?;
    assert_eq!(
        result.versions,
        [("column:c".to_owned(), 1), ("card:a".to_owned(), 1)]
    );
    assert!(run(&mut db, archive).await?.noop);
    let delete = json!({"type":"DELETE_COLUMN","columnId":"c"});
    assert!(matches!(
        run(&mut db, delete.clone()).await,
        Err(WriteError::IdConflict(0))
    ));
    sqlx::raw_sql(
        "DELETE FROM [Column] WHERE id='orphan:b';
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('live','c','Delete me',0,3,'[]','[]');
         INSERT INTO Checklist(id,cardId,title,position) VALUES ('list','live','List',0);
         INSERT INTO ChecklistItem(id,checklistId,text,position) VALUES('item','list','Item',0);",
    )
    .execute(&mut db)
    .await?;
    run(&mut db, delete).await?;
    assert_eq!(column_ids(&mut db, "b").await?, ["done"]);
    assert!(sqlx::query_scalar::<_, bool>(
        "SELECT (SELECT boardId='b' AND deletedAt IS NOT NULL FROM [Column] WHERE id='orphan:b')
         AND (SELECT columnId='orphan:b' AND archivedFromColumnId='c' AND lastActorId='owner'
              AND updatedAt=20 AND version=1 FROM Card WHERE id='a')
         AND (SELECT columnId='orphan:b' AND archivedAt=5 AND updatedAt=9 AND version=0 FROM Card WHERE id='b')
         AND (SELECT deletedAt=6 AND updatedAt=9 FROM Card WHERE id='c')
         AND (SELECT archivedAt IS NULL AND deletedAt IS NULL AND lastActorId IS NULL FROM Card WHERE id='x')
         AND (SELECT deletedAt=20 FROM Card WHERE id='live')
         AND (SELECT deletedAt=20 AND version=1 FROM Checklist WHERE id='list')
         AND (SELECT deletedAt=20 AND version=1 FROM ChecklistItem WHERE id='item')",
    ).fetch_one(&mut db).await?);
    Ok(())
}
