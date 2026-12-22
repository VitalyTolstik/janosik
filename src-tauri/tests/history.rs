//! Exercise the real bundled SQLite engine on one connection so PRAGMAs and
//! transaction boundaries cover the same statements as the triggers.
use janosik_desktop::db;
use sqlx::{Connection, Row, SqliteConnection};
use tempfile::tempdir;

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

async fn fixture(conn: &mut SqliteConnection) -> Result {
    sqlx::raw_sql(
        "PRAGMA recursive_triggers=ON;
         INSERT INTO User(id,email) VALUES('u','test@janosik.invalid');
         INSERT INTO DesktopProfile(id,ownerId,commandSeq) VALUES(1,'u',1);
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1),('other','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt)
           VALUES('a','b','A',0,1),('b2','b','B',1,1),('x','other','X',0,1);
         INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
           VALUES('q','b','u',1,'TEST','{}','{}',
             json_array('card:k','card:k','column:k','board:b','Card:case','card:z'),100);
         INSERT INTO CommandDetail(commandId,boardId,data,createdAt) VALUES('q','b','{}',100);
         INSERT INTO CommandPreimage(commandId,boardId,data,createdAt) VALUES('q','b','{}',100);",
    )
    .execute(&mut *conn)
    .await?;
    assert!(
        sqlx::query_scalar::<_, bool>("PRAGMA recursive_triggers")
            .fetch_one(conn)
            .await?
    );
    Ok(())
}

async fn touches(conn: &mut SqliteConnection) -> Vec<String> {
    sqlx::query_scalar("SELECT touch FROM CommandCardTouch WHERE boardId='b' AND seq=1 AND createdAt=100 ORDER BY touch")
        .fetch_all(conn).await.unwrap()
}

#[tokio::test]
async fn finalize_a_command_atomically_without_changing_its_identity() -> Result {
    let dir = tempdir()?;
    let pool = db::open(&dir.path().join("history.db")).await?;
    let mut conn = pool.acquire().await?;
    fixture(&mut conn).await?;
    assert_eq!(touches(&mut conn).await, ["card:k", "card:z"]);
    for update in [
        "UPDATE Command SET id='other'",
        "UPDATE Command SET boardId='other'",
        "UPDATE Command SET createdAt=101",
        "UPDATE Command SET seq=2",
        "UPDATE Command SET actorId='other'",
        "UPDATE Command SET actorType='agent'",
        "UPDATE Command SET apiTokenId='token'",
    ] {
        let err = sqlx::query(update).execute(&mut *conn).await.unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().message(),
            "Immutable command identity"
        );
    }
    let finalize = "UPDATE Command SET payload=json_object('id','k'), result=json_object('ok',1),
                  touches=json_array('card:new','label:skip','card:new') WHERE id='q'";
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(finalize).execute(&mut *tx).await?;
    assert_eq!(touches(&mut tx).await, ["card:new"]);
    assert!(
        sqlx::query("UPDATE Command SET touches=json_array('card:k',42)")
            .execute(&mut *tx)
            .await
            .is_err()
    );
    assert_eq!(touches(&mut tx).await, ["card:new"]);
    tx.rollback().await?;
    assert_eq!(touches(&mut conn).await, ["card:k", "card:z"]);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT payload='{}' AND result='{}' FROM Command")
            .fetch_one(&mut *conn)
            .await?
    );

    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(finalize).execute(&mut *tx).await?;
    sqlx::query("UPDATE Command SET touches=touches")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    assert_eq!(touches(&mut conn).await, ["card:new"]);
    assert!(sqlx::query_scalar::<_,bool>("SELECT json_extract(payload,'$.id')='k' AND json_extract(result,'$.ok')=1 FROM Command").fetch_one(&mut *conn).await?);
    sqlx::query("UPDATE Command SET touches='[]'")
        .execute(&mut *conn)
        .await?;
    assert!(touches(&mut conn).await.is_empty());
    Ok(())
}

#[tokio::test]
async fn deleting_or_rolling_back_a_command_keeps_dependent_tables_in_sync() -> Result {
    let dir = tempdir()?;
    let pool = db::open(&dir.path().join("history.db")).await?;
    let mut conn = pool.acquire().await?;
    fixture(&mut conn).await?;
    sqlx::raw_sql(
        "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
           VALUES('other','other','u',2,'TEST','{}','{}',json_array('card:k'),100);
         INSERT INTO CommandDetail(commandId,boardId,data,createdAt) VALUES('other','other','{}',100);
         INSERT INTO CommandPreimage(commandId,boardId,data,createdAt) VALUES('other','other','{}',100);
         UPDATE DesktopProfile SET commandSeq=2"
    ).execute(&mut *conn).await?;
    let counts = "SELECT (SELECT count(*) FROM Command),(SELECT count(*) FROM CommandKey),
                 (SELECT count(*) FROM CommandDetail),(SELECT count(*) FROM CommandPreimage),
                 (SELECT count(*) FROM CommandCardTouch)";
    type Counts = (i64, i64, i64, i64, i64);
    for commit in [false, true] {
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
        assert_eq!(
            sqlx::query_as::<_, Counts>(counts)
                .fetch_one(&mut *tx)
                .await?,
            (2, 2, 2, 2, 3)
        );
        sqlx::query("DELETE FROM Command WHERE id='q'")
            .execute(&mut *tx)
            .await?;
        assert_eq!(
            sqlx::query_as::<_, Counts>(counts)
                .fetch_one(&mut *tx)
                .await?,
            (1, 1, 1, 1, 1)
        );
        if commit {
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }
    }
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT c.id='other' AND t.touch='card:k' AND t.boardId='other'
           FROM Command c JOIN CommandKey k ON k.id=c.id
           JOIN CommandDetail d ON d.commandId=c.id JOIN CommandPreimage p ON p.commandId=c.id
           JOIN CommandCardTouch t ON t.seq=c.seq"
        )
        .fetch_one(&mut *conn)
        .await?
    );
    assert!(sqlx::query("PRAGMA foreign_key_check")
        .fetch_optional(&mut *conn)
        .await?
        .is_none());
    Ok(())
}

const HISTORY: &str = include_str!("../queries/card_history_page.sql");
const ARCHIVE: &str = include_str!("../queries/archive_page.sql");

#[tokio::test]
async fn board_scoped_keyset_pages_use_indexes_without_sorting_the_whole_log() -> Result {
    let dir = tempdir()?;
    let pool = db::open(&dir.path().join("pages.db")).await?;
    let mut conn = pool.acquire().await?;
    fixture(&mut conn).await?;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<600)
         INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
         SELECT 'q'||i, CASE WHEN i%3=0 THEN 'other' ELSE 'b' END, 'u',i,'TEST','{}','{}',
                json_array('card:k','card:k','board:b'),100+i/6 FROM n;
         UPDATE DesktopProfile SET commandSeq=600;
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<600)
         INSERT INTO Card(id,columnId,title,position,updatedAt,archivedAt,deletedAt,acceptanceCriteria,definitionOfDone)
         SELECT printf('k%03d',i),CASE i%3 WHEN 0 THEN 'x' WHEN 1 THEN 'a' ELSE 'b2' END,
           'Title',i,1,CASE WHEN i%5<>0 THEN 100+i/6 END,CASE WHEN i%7=0 THEN 1 END,'[]','[]' FROM n;
         ANALYZE"
    ).execute(&mut *conn).await?;

    let mut page = (i64::MAX, i64::MAX);
    let mut feed = vec![];
    loop {
        let rows: Vec<(String, i64, i64)> = sqlx::query_as(HISTORY)
            .bind("b")
            .bind("card:k")
            .bind(page.0)
            .bind(page.1)
            .bind(17)
            .fetch_all(&mut *conn)
            .await?;
        let Some(last) = rows.last() else {
            break;
        };
        assert!((last.1, last.2) < page);
        page = (last.1, last.2);
        feed.extend(rows.into_iter().map(|(_, _, seq)| seq));
    }
    assert_eq!(
        feed,
        (1..=600).rev().filter(|i| i % 3 != 0).collect::<Vec<i64>>()
    );
    let mut cursor = (i64::MAX, String::new());
    let mut archive = vec![];
    loop {
        let rows: Vec<(String, i64)> = sqlx::query_as(ARCHIVE)
            .bind("b")
            .bind(cursor.0)
            .bind(&cursor.1)
            .bind(13)
            .fetch_all(&mut *conn)
            .await?;
        let Some(last) = rows.last() else {
            break;
        };
        assert!((last.1, &last.0) < (cursor.0, &cursor.1));
        cursor = (last.1, last.0.clone());
        archive.extend(rows.into_iter().map(|(id, _)| id));
    }
    assert_eq!(
        archive,
        (1..=600)
            .rev()
            .filter(|i| i % 3 != 0 && i % 5 != 0 && i % 7 != 0)
            .map(|i| format!("k{i:03}"))
            .collect::<Vec<_>>()
    );

    let h = sqlx::query(concat!(
        "EXPLAIN QUERY PLAN ",
        include_str!("../queries/card_history_page.sql")
    ))
    .bind("b")
    .bind("card:k")
    .bind(180)
    .bind(480)
    .bind(17)
    .fetch_all(&mut *conn)
    .await?;
    let a = sqlx::query(concat!(
        "EXPLAIN QUERY PLAN ",
        include_str!("../queries/archive_page.sql")
    ))
    .bind("b")
    .bind(180)
    .bind("k480")
    .bind(13)
    .fetch_all(&mut *conn)
    .await?;
    for (rows, access) in [
        (h, "SEARCH t USING PRIMARY KEY"),
        (a, "SEARCH k USING INDEX archivePage"),
    ] {
        let plan = rows
            .iter()
            .map(|r| r.get::<String, _>(3))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(plan.replace("COVERING ", "").contains(access), "{plan}");
        assert!(
            !plan.contains("TEMP B-TREE") && !plan.contains("SCAN c"),
            "{plan}"
        );
    }
    Ok(())
}
