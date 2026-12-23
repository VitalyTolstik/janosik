use super::*;
use crate::db::MIGRATIONS;
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Row};

type Test = Result<(), Box<dyn std::error::Error>>;

#[tokio::test]
async fn snapshots_are_board_scoped_and_resolve_same_clock_by_sequence() -> Test {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('actor','test@local.invalid');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','One',1),('z','Two',1);
         INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
         SELECT 'id-'||seq,board,'actor',seq,'DELETE_CARD','{}',
            json_object('versions',json_object('card:gone',seq)),'[]',1
         FROM (SELECT 2 seq,'b' board UNION ALL SELECT 1,'b' UNION ALL SELECT 3,'z');
         INSERT INTO CommandPreimage(commandId,boardId,createdAt,data)
         SELECT id,boardId,createdAt,json_object('kind',type,'target','gone','marker',seq) FROM Command"
    ).execute(&mut db).await?;
    let (data, versions) = snapshot::load(&mut db, "b", "DELETE_CARD", "gone")
        .await?
        .unwrap();
    assert_eq!(data["marker"], 2);
    assert_eq!(versions["card:gone"], 2);
    assert!(snapshot::load(&mut db, "b", "DELETE_COLUMN", "gone")
        .await?
        .is_none());
    assert!(snapshot::load(&mut db, "z", "DELETE_CARD", "other")
        .await?
        .is_none());
    let plan = sqlx::query(concat!(
        "EXPLAIN QUERY PLAN ",
        include_str!("../../../../queries/undo_snapshot.sql")
    ))
    .bind("b")
    .bind("DELETE_CARD")
    .bind("gone")
    .fetch_all(&mut db)
    .await?
    .iter()
    .map(|r| r.get::<String, _>(3))
    .collect::<Vec<_>>()
    .join("\n");
    assert!(
        plan.contains("Command_boardId_seq_idx")
            && plan.contains("SEARCH p")
            && !plan.contains("TEMP B-TREE")
            && !plan.contains("SCAN "),
        "{plan}"
    );
    sqlx::query("DELETE FROM Command WHERE boardId='b' AND seq=2")
        .execute(&mut db)
        .await?;
    assert_eq!(
        snapshot::load(&mut db, "b", "DELETE_CARD", "gone")
            .await?
            .unwrap()
            .0["marker"],
        1
    );
    Ok(())
}
