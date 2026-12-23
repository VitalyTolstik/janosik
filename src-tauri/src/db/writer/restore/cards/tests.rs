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
        "INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',0),('foreign','Other',2);
         INSERT INTO BoardCardKeyNamespace(id,prefix,boardId,lastNumber,backfillCompletedAt,updatedAt)
           VALUES('keys','JAN','b',10,1,1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt,version)
           VALUES('todo','b','To do',0,1,NULL,7),('other','foreign','Other',1,1,NULL,0),
           ('orphan:b','b','Parked',1,1,1,0);
         INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt) VALUES('ep','b','Epic',1,1);
         INSERT INTO Card(id,columnId,title,acceptanceCriteria,definitionOfDone,issueKey,
                          updatedAt,lastActorId,deletedAt,version,position,epicId) VALUES
           ('one','todo','Original','[]','[]','JAN-009',100,'owner',100,3,7,'ep'),
           ('left','todo','Left','[]','[]','JAN-001',18,'alice',NULL,2,10,NULL),
           ('right','todo','Right','[]','[]','JAN-002',19,'bob',NULL,5,10,NULL),
           ('outside','other','Outside','[]','[]','OTH-001',100,NULL,100,3,10,NULL);
         INSERT INTO Checklist(id,cardId,title,position,deletedAt,version)
           VALUES('list','one','List',0,100,4),('gone','one','Previously removed',1,100,1);
         INSERT INTO ChecklistItem(id,checklistId,text,position,done,deletedAt,version)
           VALUES('item','list','Keep',0,1,100,5),('old','list','Previously removed',1,0,100,1);
         INSERT INTO Label(id,boardId,name,color,position) VALUES('tag','b','Label','blue',0);
         INSERT INTO CardLabel(cardId,labelId,position) VALUES('one','tag',0);
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type) VALUES('link','b','one','left','blocks');",
    ).execute(&mut db).await?;
    Ok(db)
}

fn snapshot(id: &str) -> SavedCard {
    SavedCard {
        id: id.into(),
        column_id: "todo".into(),
        position: 1,
        updated_at: 11,
        last_actor_id: Some("previous".into()),
        archived_at: None,
        archived_from_column_id: None,
    }
}

fn deleted() -> Saved {
    Saved {
        kind: "DELETE_CARD".into(),
        archive_stamp: None,
        target: "one".into(),
        column: None,
        cards: vec![snapshot("one")],
        versions: [
            ("card:one".into(), 3),
            ("checklist:list".into(), 4),
            ("checklistItem:item".into(), 5),
        ]
        .into(),
    }
}

async fn restore(db: &mut SqliteConnection, saved: &Saved) -> Result<Mutation, WriteError> {
    let cmd = Command {
        actor: Actor {
            token_hash: None,
            user_id: "owner".into(),
            token_id: None,
            session_id: None,
        },
        board_id: "b".into(),
        command_id: "undo".into(),
        action: json!({"inverse":true,"card":{"title":"Replacement","issueKey":"FAKE"}}),
        if_match: None,
        if_match_versions: Default::default(),
    };
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let mut result = Mutation::default();
    if let Err(error) = revive(&mut tx, &cmd, saved, 101, &mut result).await {
        tx.rollback().await?;
        return Err(error);
    }
    tx.commit().await?;
    Ok(result)
}

#[tokio::test]
async fn restore_only_the_deleted_subtree_at_its_original_index() -> Test {
    let mut db = setup().await?;
    let change = restore(&mut db, &deleted()).await?;
    assert_eq!(change.detail, Some(json!({"detail":"Original"})));
    assert_eq!(change.extras["issueKeys"], json!({"one":"JAN-009"}));
    assert_eq!(change.touches, ["epic:ep"]);
    assert_eq!(
        change
            .versions
            .into_iter()
            .collect::<std::collections::BTreeMap<_, _>>(),
        [
            ("card:one".into(), 4),
            ("column:todo".into(), 8),
            ("checklist:list".into(), 5),
            ("checklistItem:item".into(), 6),
        ]
        .into()
    );
    let rows: Vec<(String, i64, i64, String, i64)> = sqlx::query_as(
        "SELECT id,position,updatedAt,lastActorId,version FROM Card WHERE columnId='todo'
         AND deletedAt IS NULL ORDER BY position,id",
    )
    .fetch_all(&mut db)
    .await?;
    assert_eq!(
        rows,
        vec![
            ("left".into(), 0, 18, "alice".into(), 2),
            ("one".into(), 1, 11, "previous".into(), 4),
            ("right".into(), 2, 19, "bob".into(), 5),
        ]
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT (SELECT deletedAt IS NULL FROM Checklist WHERE id='list')
           AND (SELECT deletedAt IS NULL AND done=1 FROM ChecklistItem WHERE id='item')
           AND (SELECT deletedAt=100 AND version=1 FROM Checklist WHERE id='gone')
           AND (SELECT deletedAt=100 AND version=1 FROM ChecklistItem WHERE id='old')
           AND (SELECT lastNumber=10 FROM BoardCardKeyNamespace)
           AND EXISTS(SELECT 1 FROM CardLabel WHERE cardId='one' AND labelId='tag')
           AND EXISTS(SELECT 1 FROM CardLink WHERE id='link' AND deletedAt IS NULL)"
        )
        .fetch_one(&mut db)
        .await?
    );
    assert!(matches!(
        restore(&mut db, &deleted()).await,
        Err(WriteError::VersionConflict(_))
    ));
    Ok(())
}

#[tokio::test]
async fn missing_foreign_and_changed_children_cannot_be_revived() -> Test {
    let mut db = setup().await?;
    for key in ["card:one", "checklist:list", "checklistItem:item"] {
        let mut stale = deleted();
        stale.versions.insert(key.into(), 0);
        assert!(matches!(
            restore(&mut db, &stale).await,
            Err(WriteError::VersionConflict(_))
        ));
    }
    let mut outside = deleted();
    outside.target = "outside".into();
    outside.cards[0].id = outside.target.clone();
    outside.versions.insert("card:outside".into(), 3);
    assert!(matches!(
        restore(&mut db, &outside).await,
        Err(WriteError::RestoreTargetMissing)
    ));
    for change in [
        "UPDATE Checklist SET cardId='outside' WHERE id='list'",
        "UPDATE Checklist SET cardId='one' WHERE id='list'; DELETE FROM ChecklistItem WHERE id='item'",
        "UPDATE [Column] SET deletedAt=99 WHERE id='todo'",
    ] {
        sqlx::raw_sql(change).execute(&mut db).await?;
        assert!(matches!(restore(&mut db,&deleted()).await, Err(WriteError::RestoreTargetMissing)));
    }
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT (SELECT deletedAt=100 AND version=3 FROM Card WHERE id='one')
         AND (SELECT deletedAt=100 AND version=4 FROM Checklist WHERE id='list')
         AND (SELECT deletedAt=100 AND version=3 FROM Card WHERE id='outside')"
        )
        .fetch_one(&mut db)
        .await?
    );
    Ok(())
}

#[tokio::test]
async fn nested_item_limit_rolls_back_every_child_and_allows_the_exact_boundary() -> Test {
    let mut db = setup().await?;
    let mut saved = deleted();
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
         INSERT INTO ChecklistItem(id,checklistId,text,position,deletedAt,version)
         SELECT 'extra-'||i,'list','Extra',i,100,2 FROM n",
    )
    .execute(&mut db)
    .await?;
    for i in 1..=100 {
        saved.versions.insert(format!("checklistItem:extra-{i}"), 2);
    }
    assert!(matches!(restore(&mut db, &saved).await, Err(WriteError::Wip(id,0)) if id.is_empty()));
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT (SELECT deletedAt=100 AND version=4 FROM Checklist WHERE id='list')
           AND NOT EXISTS(SELECT 1 FROM ChecklistItem WHERE deletedAt IS NULL)"
        )
        .fetch_one(&mut db)
        .await?
    );
    saved.versions.remove("checklistItem:extra-100");
    restore(&mut db, &saved).await?;
    let live: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ChecklistItem WHERE deletedAt IS NULL")
            .fetch_one(&mut db)
            .await?;
    assert_eq!(live, 100);
    Ok(())
}

#[tokio::test]
async fn archive_restore_handles_parked_cards_new_neighbors_and_legacy_keys() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO Card(id,columnId,title,acceptanceCriteria,definitionOfDone,issueKey,
                          updatedAt,lastActorId,archivedAt,archivedFromColumnId,version,position) VALUES
          ('parked','orphan:b','Parked','[]','[]',NULL,100,'owner',100,'todo',2,1),
          ('touched','todo','Touched','[]','[]','JAN-010',105,'later',100,'todo',2,10);
         UPDATE [Column] SET wipLimit=3 WHERE id='todo';
         UPDATE BoardCardKeyNamespace SET backfillCompletedAt=NULL;",
    ).execute(&mut db).await?;
    let saved = Saved {
        kind: "ARCHIVE_COLUMN_CARDS".into(),
        archive_stamp: Some(100),
        target: "todo".into(),
        column: None,
        cards: vec![snapshot("touched"), snapshot("parked")],
        versions: [("card:touched".into(), 2), ("card:parked".into(), 2)].into(),
    };
    assert!(matches!(restore(&mut db,&saved).await,Err(WriteError::Wip(id,0)) if id=="todo"));
    sqlx::query("UPDATE [Column] SET wipLimit=4 WHERE id='todo'")
        .execute(&mut db)
        .await?;
    assert!(matches!(
        restore(&mut db, &saved).await,
        Err(WriteError::CardKeysBackfilling)
    ));
    sqlx::query("UPDATE BoardCardKeyNamespace SET backfillCompletedAt=1")
        .execute(&mut db)
        .await?;
    let result = restore(&mut db, &saved).await?;
    assert_eq!(
        result.extras["issueKeys"],
        json!({"parked":"JAN-011","touched":"JAN-010"})
    );
    let rows: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT id,updatedAt,lastActorId FROM Card WHERE columnId='todo' AND deletedAt IS NULL
         AND archivedAt IS NULL AND archivedFromColumnId IS NULL ORDER BY position,id",
    )
    .fetch_all(&mut db)
    .await?;
    assert_eq!(
        rows,
        vec![
            ("touched".into(), 105, "later".into()),
            ("parked".into(), 11, "previous".into()),
            ("left".into(), 18, "alice".into()),
            ("right".into(), 19, "bob".into()),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn archived_single_and_restored_column_do_not_bump_the_parent_again() -> Test {
    for archived in [true, false] {
        let mut db = setup().await?;
        let mut saved = deleted();
        if archived {
            sqlx::query("UPDATE Card SET columnId='orphan:b',archivedAt=8,archivedFromColumnId='todo' WHERE id='one'")
                .execute(&mut db).await?;
            saved.cards[0].column_id = "orphan:b".into();
            saved.cards[0].archived_at = Some(8);
            saved.cards[0].archived_from_column_id = Some("todo".into());
        } else {
            saved.kind = "DELETE_COLUMN".into();
            saved.target = "todo".into();
        }
        let result = restore(&mut db, &saved).await?;
        assert!(!result
            .versions
            .iter()
            .any(|(key, _)| key.starts_with("column:")));
        assert_eq!(result.touches.is_empty(), archived);
        let row: (bool,Option<i64>,Option<String>,i64)=sqlx::query_as(
            "SELECT deletedAt IS NULL,archivedAt,archivedFromColumnId,position FROM Card WHERE id='one'"
        ).fetch_one(&mut db).await?;
        assert_eq!(
            row,
            if archived {
                (true, Some(8), Some("todo".into()), 1)
            } else {
                (true, None, None, 0)
            }
        );
    }
    Ok(())
}

#[tokio::test]
async fn lookup_probes_retained_cards_by_identity() -> Test {
    use sqlx::Row as _;
    let mut db = setup().await?;
    let plan = sqlx::query(concat!(
        "EXPLAIN QUERY PLAN ",
        include_str!("../../../../../queries/restore_cards.sql")
    ))
    .bind(Json(&deleted().cards))
    .bind("b")
    .bind("DELETE_CARD")
    .fetch_all(&mut db)
    .await?;
    let steps = plan
        .iter()
        .map(|row| row.get::<String, _>(3))
        .collect::<Vec<_>>();
    for alias in ["k", "c", "e"] {
        assert!(
            steps
                .iter()
                .any(|s| s.starts_with(&format!("SEARCH {alias} ")) && s.contains("id=?")),
            "{steps:?}"
        );
    }
    Ok(())
}
