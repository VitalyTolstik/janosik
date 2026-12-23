use janosik_desktop::db::{self, OpenError};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqlitePool};
use tempfile::tempdir;

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

async fn integrity(pool: &SqlitePool) -> Result {
    assert!(sqlx::query("PRAGMA foreign_key_check")
        .fetch_optional(pool)
        .await?
        .is_none());
    assert_eq!(
        sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
            .fetch_all(pool)
            .await?,
        ["ok"]
    );
    Ok(())
}

#[tokio::test]
async fn verifies_the_linked_engine_and_every_pool_connection() -> Result {
    let dir = tempdir()?;
    let pool = db::open(&dir.path().join("janosik.db")).await?;
    let (version, source): (String, String) =
        sqlx::query_as("SELECT sqlite_version(), sqlite_source_id()")
            .fetch_one(&pool)
            .await?;
    println!("SQLite {version} ({source})");
    assert_eq!(
        version.as_bytes(),
        libsqlite3_sys::SQLITE_VERSION.to_bytes()
    );
    assert_eq!(
        source.as_bytes(),
        libsqlite3_sys::SQLITE_SOURCE_ID.to_bytes()
    );

    // Hold each lease so four independent connections are actually checked.
    let mut connections = Vec::new();
    for _ in 0..4 {
        let mut connection = pool.acquire().await?;
        let (mode, full, fk, timeout, trusted, json): (String, i32, i32, i32, i32, i32) =
            sqlx::query_as(
                "SELECT journal_mode, synchronous, foreign_keys, timeout, trusted_schema, json_valid('[1]')
                 FROM pragma_journal_mode, pragma_synchronous, pragma_foreign_keys,
                      pragma_busy_timeout, pragma_trusted_schema",
            ).fetch_one(&mut *connection).await?;
        assert_eq!(mode, "wal");
        assert_eq!((full, fk, timeout, trusted, json), (2, 1, 5000, 0, 1));
        connections.push(connection);
    }
    assert!(pool.try_acquire().is_none());
    drop(connections);
    integrity(&pool).await?;
    pool.close().await;
    Ok(())
}

#[tokio::test]
async fn constraints_and_rollback_preserve_the_log() -> Result {
    let dir = tempdir()?;
    let pool = db::open(&dir.path().join("janosik.db")).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('u','owner@janosik.invalid');
         INSERT INTO DesktopProfile(id,ownerId,commandSeq) VALUES(1,'u',1);
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1);
         INSERT INTO BoardCardKeyNamespace(id,prefix,boardId,backfillCompletedAt,updatedAt) VALUES('n','JAN','b',1,1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('c','b','To do',0,1);
         INSERT INTO Card(id,columnId,title,acceptanceCriteria,definitionOfDone,position,updatedAt)
         VALUES('k','c','Task','[]','[]',0,1);
         INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
         VALUES('q','b','u',1,'TEST','{}','{}',json_array('card:k','card:k','column:c'),100);",
    ).execute(&pool).await?;

    for statement in [
        "INSERT INTO User(id,email) VALUES('u2','u2@example.invalid')",
        "UPDATE Card SET acceptanceCriteria='[1]'",
        "UPDATE Card SET columnId='missing'",
        "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches) VALUES('r','b','u',1,'TEST','{}','{}','[]')",
        "INSERT INTO Epic(id,boardId,title,updatedAt) VALUES('e','b','E',1)",
        "UPDATE BoardCardKeyNamespace SET lastNumber=-1",
        "INSERT INTO DataExport(id,userId,userEmail,filename,createdBy,requestedByUserId,expiresAt) VALUES('x','u','a','f','user','unknown',2)",
        "UPDATE Command SET createdAt=101",
        "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches) VALUES('r','b','u',9007199254740992,'TEST','{}','{}','[]')",
        "UPDATE DesktopProfile SET commandSeq=9007199254740992",
        "UPDATE Command SET actorType='agent'",
        "INSERT INTO Epic(id,boardId,title,updatedAt,issueNumber) VALUES('e','b','E',1,0)",
    ] {
        let err = sqlx::query(statement).execute(&pool).await.unwrap_err();
        let code = err.as_database_error().and_then(|e| e.code()).and_then(|c| c.parse::<i32>().ok());
        assert_eq!(code.map(|c| c & 0xff), Some(libsqlite3_sys::SQLITE_CONSTRAINT), "{statement}: {err}");
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::raw_sql(
        "UPDATE DesktopProfile SET commandSeq=commandSeq+1;
         UPDATE Command SET touches=json_array('card:k2');",
    )
    .execute(&mut *tx)
    .await?;
    tx.rollback().await?;
    let row: (i64,String,i64) = sqlx::query_as(
        "SELECT commandSeq, touch, (SELECT count(*) FROM CommandKey) FROM DesktopProfile, CommandCardTouch",
    ).fetch_one(&pool).await?;
    assert_eq!(row, (1, "card:k".into(), 1));
    integrity(&pool).await?;
    pool.close().await;
    Ok(())
}

#[tokio::test]
async fn reopens_without_reapplying_or_copying_and_rejects_drift() -> Result {
    let dir = tempdir()?;
    let path = dir.path().join("janosik.db");
    let pool = db::open(&path).await?;
    sqlx::query("INSERT INTO User(id,email) VALUES('owner','owner@janosik.invalid')")
        .execute(&pool)
        .await?;
    pool.close().await;
    let pool = db::open(&path).await?;
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT id FROM User")
            .fetch_one(&pool)
            .await?,
        "owner"
    );
    let applied = sqlx::query_scalar::<_, i64>(
        "SELECT version FROM _sqlx_migrations WHERE success ORDER BY version",
    )
    .fetch_all(&pool)
    .await?;
    let bundled = sqlx::migrate!("./migrations");
    assert_eq!(
        applied,
        bundled.iter().map(|m| m.version).collect::<Vec<_>>()
    );
    sqlx::query("UPDATE _sqlx_migrations SET checksum=x'00'")
        .execute(&pool)
        .await?;
    pool.close().await;
    assert!(matches!(
        db::open(&path).await,
        Err(OpenError::Migration(_))
    ));
    assert_eq!(dir.path().read_dir()?.count(), 1);
    Ok(())
}

#[tokio::test]
async fn refuses_to_upgrade_existing_data_without_a_snapshot() -> Result {
    let dir = tempdir()?;
    let path = dir.path().join("janosik.db");
    let pool = db::open(&path).await?;
    sqlx::query("DELETE FROM _sqlx_migrations")
        .execute(&pool)
        .await?;
    pool.close().await;
    let original = std::fs::read(&path)?;
    assert!(matches!(
        db::open(&path).await,
        Err(OpenError::BackupRequired)
    ));
    assert_eq!(std::fs::read(&path)?, original);
    Ok(())
}

#[tokio::test]
async fn refuses_untracked_tables_and_broken_files() -> Result {
    let dir = tempdir()?;
    let path = dir.path().join("other.db");
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);
    let mut conn = options.connect().await?;
    sqlx::query("CREATE TABLE unrelated(id INTEGER)")
        .execute(&mut conn)
        .await?;
    conn.close().await?;
    let original = std::fs::read(&path)?;
    assert!(matches!(
        db::open(&path).await,
        Err(OpenError::UnknownSchema)
    ));
    assert_eq!(std::fs::read(&path)?, original);
    let mut conn = options.connect().await?;
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT name FROM sqlite_schema")
            .fetch_all(&mut conn)
            .await?,
        ["unrelated"]
    );
    conn.close().await?;

    let broken = dir.path().join("broken.db");
    std::fs::write(&broken, b"not a database")?;
    assert!(db::open(&broken).await.is_err());
    assert_eq!(std::fs::read(&broken)?, b"not a database");
    Ok(())
}
