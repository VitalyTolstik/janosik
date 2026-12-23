use super::*;
use crate::{
    db::writer::{Actor, Receipt},
    profile::Profile,
};
use sqlx::types::Json;
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

fn command(board: &str, user: &str, key: &str, mut action: Value) -> Command {
    if action.get("cardId").is_none() {
        action["cardId"] = json!("c");
    }
    Command {
        actor: Actor {
            token_hash: None,
            user_id: user.into(),
            token_id: None,
            session_id: None,
        },
        board_id: board.into(),
        command_id: key.into(),
        action,
        if_match: None,
        if_match_versions: Default::default(),
    }
}

#[test]
fn validate_wire_fields_before_trimming_or_recording() {
    for action in [
        json!({"type":"UPDATE_CARD","title":"\u{feff}"}),
        json!({"type":"UPDATE_CARD","description":"😀".repeat(32_001)}),
        json!({"type":"UPDATE_CARD","quiet":null}),
        json!({"type":"TOUCH_CARD","cardId":"__proto__"}),
        json!({"type":"SET_CARD_DUE_DATE","dueDate":8_640_000_000_000_001_i64}),
        json!({"type":"SET_CARD_PRIORITY","priority":"urgent"}),
        json!({"type":"SET_CARD_COVER","cover":{"type":"color","value":"ocean"}}),
        json!({"type":"SET_CARD_ASSIGN"}),
        json!({"type":"SET_CARD_TASK_SPEC","acceptanceCriteria":null}),
        json!({"type":"SET_CARD_TASK_SPEC","definitionOfDone":vec!["";51]}),
        json!({"type":"SET_CARD_TASK_SPEC","definitionOfDone":["😀".repeat(251)]}),
        json!({"type":"UNARCHIVE_CARD","index":-1}),
        json!({"type":"MOVE_CARD","fromColumnId":"a","toColumnId":"b","fromIndex":0,"toIndex":0.5}),
    ] {
        assert!(matches!(
            prepare(&mut command("b", "u", "k", action), 3),
            Err(WriteError::Invalid)
        ));
    }
    let mut cmd = command(
        "b",
        "u",
        "k",
        json!({
            "type":"ARCHIVE_CARD","inverse":true,"archivedFromColumnId":"outside",
            "actorId":"other","issueKey":"FAKE","archivedAt":0,"cardUpdatedAt":5
        }),
    );
    prepare(&mut cmd, 3).unwrap();
    assert_eq!(
        cmd.action,
        json!({"type":"ARCHIVE_CARD","cardId":"c","boardId":"b","archivedAt":0,"at":3,
            "archivedFromColumnId":"outside","cardUpdatedAt":5})
    );
}

struct Fixture<'a> {
    profile: &'a Profile,
    board: String,
    clock: i64,
}

impl<'a> Fixture<'a> {
    async fn seed(profile: &'a Profile) -> Result<Self, sqlx::Error> {
        let (board, clock): (String, i64) =
            sqlx::query_as("SELECT id,cast(unixepoch('subsec')*1000 AS INTEGER) FROM Board")
                .fetch_one(&profile.pool)
                .await?;
        sqlx::raw_sql(
            "INSERT INTO [Column](id,boardId,title,position,updatedAt) SELECT 'a',id,'First',-2,1 FROM Board;
             INSERT INTO [Column](id,boardId,title,position,updatedAt) SELECT 'b',id,'Second',-1,1 FROM Board;
             INSERT INTO Card(id,columnId,title,issueKey,updatedAt,position,version,acceptanceCriteria,definitionOfDone)
             VALUES ('c','a','Original','KEPT-123',17,12,2,'[]','[]')",
        ).execute(&profile.pool).await?;
        Ok(Self {
            profile,
            board,
            clock,
        })
    }

    async fn send(&self, key: &str, mut action: Value) -> Result<Receipt, WriteError> {
        action["at"] = json!(self.clock);
        self.profile
            .writer()
            .submit(command(&self.board, self.profile.owner_id(), key, action))
            .await
    }
}

#[tokio::test]
async fn only_the_final_touch_stamps_a_quiet_edit_and_keeps_its_version() -> Test {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let f = Fixture::seed(&profile).await?;
    let edit = json!({"type":"UPDATE_CARD","title":"Typing ","description":"  💡!  ","quiet":true});
    let saved = f.send("edit", edit.clone()).await?;
    assert_eq!(saved.response["versions"]["card:c"], 3);
    assert!(f.send("edit", edit.clone()).await?.replayed);
    assert_eq!(f.send("same", edit).await?.response["versions"], json!({}));
    let row: (String, String, i64, i64, String) = sqlx::query_as(
        "SELECT title,description,descriptionLength,updatedAt,issueKey FROM Card WHERE id='c'",
    )
    .fetch_one(&profile.pool)
    .await?;
    assert_eq!(
        row,
        ("Typing ".into(), "💡!".into(), 2, 17, "KEPT-123".into())
    );
    let touch = json!({"type":"TOUCH_CARD"});
    assert_eq!(
        f.send("touch", touch.clone()).await?.response["versions"]["card:c"],
        3
    );
    assert_eq!(
        f.send("same-touch", touch).await?.response["versions"],
        json!({})
    );
    let state: (i64,i64,i64,i64) = sqlx::query_as(
        "SELECT k.version,k.updatedAt,b.version,(SELECT count(*) FROM CommandCardTouch WHERE touch='card:c')
         FROM Card k, Board b WHERE k.id='c'",
    ).fetch_one(&profile.pool).await?;
    assert_eq!(state, (3, f.clock, 2, 2));
    f.send("clear", json!({"type":"UPDATE_CARD","description":"  "}))
        .await?;
    let cleared: (bool, i64) =
        sqlx::query_as("SELECT description IS NULL,descriptionLength FROM Card WHERE id='c'")
            .fetch_one(&profile.pool)
            .await?;
    assert_eq!(cleared, (true, 0));
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn setters_distinguish_omission_default_clear_and_denied_assignment() -> Test {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let f = Fixture::seed(&profile).await?;
    assert!(matches!(
        f.send(
            "not-owner",
            json!({"type":"SET_CARD_ASSIGN","assigneeId":"other"})
        )
        .await,
        Err(WriteError::Invalid)
    ));
    for (n, action) in [
        json!({"type":"SET_CARD_PRIORITY","priority":"blocker"}),
        json!({"type":"SET_CARD_DUE_DATE","dueDate":0}),
        json!({"type":"SET_CARD_COVER","cover":{"type":"gradient","value":"ocean","other":1}}),
        json!({"type":"SET_CARD_ASSIGN","assigneeId":profile.owner_id()}),
        json!({"type":"SET_CARD_TASK_SPEC","acceptanceCriteria":[" x ","  ","y"],"definitionOfDone":[" ready "]}),
    ].into_iter().enumerate() {
        let response = f.send(&format!("set{n}"), action.clone()).await?.response;
        assert_eq!(response["versions"]["card:c"],3+n);
        let same = f.send(&format!("noop{n}"),action).await?;
        assert_eq!(same.response["versions"],json!({}));
    }
    let Json(state): Json<Value> = sqlx::query_scalar(
        "SELECT json_array(priority,dueDate,coverType,coverValue,assigneeId,json(acceptanceCriteria),json(definitionOfDone))
         FROM Card WHERE id='c'",
    ).fetch_one(&profile.pool).await?;
    assert_eq!(
        state,
        json!([
            "blocker",
            0,
            "gradient",
            "ocean",
            profile.owner_id(),
            ["x", "y"],
            ["ready"]
        ])
    );
    let Json(detail): Json<Value> =
        sqlx::query_scalar("SELECT data FROM CommandDetail WHERE commandId='set1'")
            .fetch_one(&profile.pool)
            .await?;
    assert_eq!(
        detail,
        json!({"changes":[{"field":"dueDate","from":null,"to":"1970-01-01T00:00:00.000Z"}]})
    );
    for (n, action) in [
        json!({"type":"SET_CARD_PRIORITY","priority":"medium"}),
        json!({"type":"SET_CARD_DUE_DATE","dueDate":null}),
        json!({"type":"SET_CARD_COVER"}),
        json!({"type":"SET_CARD_ASSIGN","assigneeId":null}),
        json!({"type":"SET_CARD_TASK_SPEC","acceptanceCriteria":[]}),
    ]
    .into_iter()
    .enumerate()
    {
        let saved = f.send(&format!("clear{n}"), action).await?;
        assert_eq!(saved.response["versions"]["card:c"], 8 + n);
    }
    let Json(state): Json<Value> = sqlx::query_scalar(
        "SELECT json_array(priority,dueDate,coverType,coverValue,assigneeId,json(acceptanceCriteria),json(definitionOfDone))
         FROM Card WHERE id='c'",
    ).fetch_one(&profile.pool).await?;
    assert_eq!(state, json!([null, null, null, null, null, [], ["ready"]]));
    profile.close().await;
    Ok(())
}

fn movement(from: &str, to: &str, index: i64) -> Value {
    json!({"type":"MOVE_CARD","fromColumnId":from,"toColumnId":to,"fromIndex":99,"toIndex":index})
}

#[tokio::test]
async fn placement_uses_real_rank_and_only_rewrites_affected_entities() -> Test {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let f = Fixture::seed(&profile).await?;
    let db = &profile.pool;
    sqlx::raw_sql(
        "INSERT INTO Card(id,columnId,title,updatedAt,position,version,acceptanceCriteria,definitionOfDone)
           VALUES ('d','a','Sibling',41,12,4,'[]','[]'),('e','b','Other',42,23,5,'[]','[]');
         INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt,version) SELECT 'ep',id,'Epic',1,1,7 FROM Board;
         UPDATE [Column] SET wipLimit=1 WHERE id IN ('a','b')",
    ).execute(db).await?;
    let mut cross = movement("a", "b", 0);
    cross["inverse"] = json!(true);
    assert!(matches!(f.send("cross",cross.clone()).await,Err(WriteError::Wip(id,0)) if id == "b"));
    let same = f.send("same", movement("a", "a", 999)).await?.response;
    assert_eq!(same["versions"]["card:c"], 3);
    assert_eq!(same["versions"]["column:a"], 1);
    let unchanged = f.send("clamped", movement("a", "a", 99)).await?;
    assert_eq!(unchanged.response["versions"], json!({}));
    let order: Vec<(String, i64, i64, i64)> = sqlx::query_as(
        "SELECT id,position,version,updatedAt FROM Card WHERE columnId='a' ORDER BY position,id",
    )
    .fetch_all(db)
    .await?;
    assert_eq!(order, vec![("d".into(), 0, 4, 41), ("c".into(), 1, 3, 17)]);
    sqlx::query("UPDATE [Column] SET wipLimit=2 WHERE id='b'")
        .execute(db)
        .await?;
    let moved = f.send("cross", cross).await?.response;
    assert_eq!(moved["versions"]["column:a"], 2);
    assert_eq!(moved["versions"]["column:b"], 1);
    assert_eq!(
        f.send("stale", movement("a", "a", 0)).await?.response["versions"],
        json!({})
    );
    let order: Vec<(String, i64, i64, i64)> = sqlx::query_as(
        "SELECT id,position,version,updatedAt FROM Card WHERE columnId='b' ORDER BY position,id",
    )
    .fetch_all(db)
    .await?;
    assert_eq!(order, vec![("c".into(), 0, 4, 17), ("e".into(), 1, 5, 42)]);
    let mut epic = movement("b", "b", 0);
    epic["epicId"] = json!("ep");
    let linked = f.send("epic", epic.clone()).await?.response;
    assert_eq!(linked["versions"]["epic:ep"], 7);
    assert_eq!(linked["versions"]["card:c"], 5);
    assert!(linked["versions"].get("column:b").is_none());
    let row: (String, i64) = sqlx::query_as("SELECT epicId,updatedAt FROM Card WHERE id='c'")
        .fetch_one(db)
        .await?;
    assert_eq!(row, ("ep".into(), f.clock));
    epic["epicId"] = Value::Null;
    let removed = f.send("clear", epic).await?.response;
    assert_eq!(removed["versions"]["epic:ep"], 7);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT epicId IS NULL FROM Card WHERE id='c'")
            .fetch_one(db)
            .await?
    );
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn archive_and_recovery_keep_the_key_and_rollback_when_capacity_or_allocation_fails() -> Test
{
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let f = Fixture::seed(&profile).await?;
    let db = &profile.pool;
    sqlx::raw_sql(
        "UPDATE Card SET columnId='b' WHERE id='c';
         INSERT INTO Card(id,columnId,title,updatedAt,position,version,acceptanceCriteria,definitionOfDone)
           VALUES ('d','a','Neighbor',41,12,4,'[]','[]');
         UPDATE [Column] SET wipLimit=1 WHERE id='a'",
    ).execute(db).await?;
    let archive = json!({"type":"ARCHIVE_CARD","archivedAt":42,"archivedFromColumnId":"forged"});
    assert!(matches!(
        f.send("forged", archive).await,
        Err(WriteError::VersionConflict(_))
    ));
    let archive = json!({"type":"ARCHIVE_CARD","archivedAt":42});
    let saved = f.send("archive", archive.clone()).await?;
    assert_eq!(saved.response["versions"]["column:b"], 1);
    assert_eq!(
        f.send("again", archive).await?.response["versions"],
        json!({})
    );
    assert_eq!(
        f.send("in-archive", movement("b", "a", 0)).await?.response["versions"],
        json!({})
    );
    let row: (i64, String, i64) =
        sqlx::query_as("SELECT archivedAt,archivedFromColumnId,updatedAt FROM Card WHERE id='c'")
            .fetch_one(db)
            .await?;
    assert_eq!(row, (42, "b".into(), f.clock));
    sqlx::query("UPDATE [Column] SET deletedAt=1 WHERE id='b'")
        .execute(db)
        .await?;
    let restore = json!({"type":"UNARCHIVE_CARD","index":0,"issueKey":"FAKE","inverse":true});
    assert!(
        matches!(f.send("restore",restore.clone()).await,Err(WriteError::Wip(id,3)) if id == "a")
    );
    assert!(matches!(
        f.send("stale", json!({"type":"UNARCHIVE_CARD","columnId":"b"}))
            .await,
        Err(WriteError::VersionConflict(3))
    ));
    sqlx::query("UPDATE [Column] SET wipLimit=NULL WHERE id='a'")
        .execute(db)
        .await?;
    let restored = f.send("restore", restore.clone()).await?;
    assert!(restored.response.get("issueKeys").is_none());
    let row: (String,String,i64,bool,bool) = sqlx::query_as(
        "SELECT columnId,issueKey,position,archivedAt IS NULL,archivedFromColumnId IS NULL FROM Card WHERE id='c'",
    ).fetch_one(db).await?;
    assert_eq!(row, ("a".into(), "KEPT-123".into(), 0, true, true));
    // A legacy, unnumbered row may only take the normal allocator path.
    f.send("again-archive", json!({"type":"ARCHIVE_CARD"}))
        .await?;
    sqlx::raw_sql(
        "UPDATE Card SET issueKey=NULL WHERE id='c';
         UPDATE BoardCardKeyNamespace SET backfillCompletedAt=NULL",
    )
    .execute(db)
    .await?;
    assert!(matches!(
        f.send("legacy", restore.clone()).await,
        Err(WriteError::CardKeysBackfilling)
    ));
    let rollback: (i64,i64,i64) = sqlx::query_as(
        "SELECT lastNumber,(SELECT position FROM Card WHERE id='d'),(SELECT version FROM [Column] WHERE id='a')
         FROM BoardCardKeyNamespace",
    ).fetch_one(db).await?;
    assert_eq!(rollback, (0, 0, 2));
    sqlx::query("UPDATE BoardCardKeyNamespace SET backfillCompletedAt=1")
        .execute(db)
        .await?;
    let allocated = f.send("legacy", restore.clone()).await?;
    assert_eq!(allocated.response["issueKeys"]["c"], "JAN-001");
    assert!(f.send("legacy", restore).await?.replayed);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT lastNumber FROM BoardCardKeyNamespace")
            .fetch_one(db)
            .await?,
        1
    );
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn deletion_keeps_recovery_records_and_only_tombstones_live_descendants() -> Test {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let f = Fixture::seed(&profile).await?;
    let db = &profile.pool;
    sqlx::raw_sql(
        "INSERT INTO Checklist(id,cardId,title,position,deletedAt) VALUES ('cl','c','Live',0,NULL),('old','c','Old',1,5);
         INSERT INTO ChecklistItem(id,checklistId,text,position,deletedAt)
           VALUES ('live','cl','Live',0,NULL),('past','cl','Old',1,6),('skip','old','Hidden',0,NULL);
         INSERT INTO Label(id,boardId,name,color) SELECT 'label',id,'Label','rose' FROM Board;
         INSERT INTO CardLabel(cardId,labelId) VALUES ('c','label');
         INSERT INTO Card(id,columnId,title,updatedAt,position,acceptanceCriteria,definitionOfDone)
           VALUES ('target','b','Other card',7,0,'[]','[]');
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type) SELECT 'link',id,'c','target','blocks' FROM Board;
         INSERT INTO AttentionNotification(id,userId,boardId,type,cardId,dedupKey,title)
           SELECT 'notice',ownerId,Board.id,'mention','c','key','Notice' FROM Board,DesktopProfile",
    ).execute(db).await?;
    let saved = f.send("remove", json!({"type":"DELETE_CARD"})).await?;
    assert_eq!(
        saved.response["versions"],
        json!({
            (format!("board:{}",f.board)):1,"card:c":3,"column:a":1,"checklist:cl":1,"checklistItem:live":1
        })
    );
    let Json(state): Json<Value> = sqlx::query_scalar(
        "SELECT json_array(deletedAt,updatedAt,issueKey,
           (SELECT deletedAt FROM Checklist WHERE id='cl'),
           (SELECT deletedAt FROM ChecklistItem WHERE id='live'),
           (SELECT deletedAt FROM ChecklistItem WHERE id='past'),
           (SELECT deletedAt FROM ChecklistItem WHERE id='skip'),
           (SELECT count(*) FROM AttentionNotification),(SELECT count(*) FROM CardLabel),
           (SELECT count(*) FROM CardLink WHERE deletedAt IS NULL))
         FROM Card WHERE id='c'",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(
        state,
        json!([f.clock, f.clock, "KEPT-123", f.clock, f.clock, 6, null, 0, 1, 1])
    );
    assert_eq!(
        f.send("removed", json!({"type":"DELETE_CARD"}))
            .await?
            .response["versions"],
        json!({})
    );
    assert_eq!(
        f.send("revive", json!({"type":"UNARCHIVE_CARD"}))
            .await?
            .response["versions"],
        json!({})
    );
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn a_foreign_card_column_or_epic_is_indistinguishable_from_a_missing_one() -> Test {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let f = Fixture::seed(&profile).await?;
    let db = &profile.pool;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('outside','Outside',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('other','outside','Other',0,1);
         INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt) VALUES('other','outside','Outside only',1,1);
         INSERT INTO Card(id,columnId,title,updatedAt,position,acceptanceCriteria,definitionOfDone)
           VALUES ('other','other','Private',3,4,'[]','[]')",
    ).execute(db).await?;
    for id in ["other", "missing"] {
        for kind in ["UPDATE_CARD", "TOUCH_CARD", "ARCHIVE_CARD", "DELETE_CARD"] {
            let action = json!({"type":kind,"cardId":id,"title":"Changed"});
            let response = f.send(&format!("{id}-{kind}"), action).await?;
            assert_eq!(response.response["versions"], json!({}));
        }
        let moved = f.send(&format!("{id}-move"), movement("a", id, 0)).await?;
        assert_eq!(moved.response["versions"], json!({}));
        let mut bad = movement("a", "b", 0);
        bad["epicId"] = json!(id);
        assert!(matches!(
            f.send("epic", bad).await,
            Err(WriteError::Invalid)
        ));
        assert!(matches!(
            f.send("recover", json!({"type":"UNARCHIVE_CARD","cardId":id}))
                .await,
            Err(WriteError::RestoreTargetMissing)
        ));
    }
    let untouched: (String,i64,i64,i64,i64,i64) = sqlx::query_as(
        "SELECT title,updatedAt,position,version,(SELECT count(*) FROM CommandDetail),(SELECT count(*) FROM CommandCardTouch)
         FROM Card WHERE id='other' AND archivedAt IS NULL AND deletedAt IS NULL",
    ).fetch_one(db).await?;
    assert_eq!(untouched, ("Private".into(), 3, 4, 0, 0, 0));
    f.send("archive", json!({"type":"ARCHIVE_CARD"})).await?;
    sqlx::query("UPDATE [Column] SET deletedAt=1 WHERE boardId=?")
        .bind(&f.board)
        .execute(db)
        .await?;
    // The other board's live column is never a fallback for an empty board.
    let restored = f.send("empty", json!({"type":"UNARCHIVE_CARD"})).await?;
    assert_eq!(restored.response["versions"], json!({}));
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT archivedAt IS NOT NULL AND columnId='a' FROM Card WHERE id='c'"
        )
        .fetch_one(db)
        .await?
    );
    profile.close().await;
    Ok(())
}
