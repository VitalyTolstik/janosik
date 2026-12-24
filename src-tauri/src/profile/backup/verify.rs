use super::{files, BackupError, Result};
use crate::db::MIGRATIONS;
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqliteConnection};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

#[derive(Debug, PartialEq)]
pub(super) struct Inventory {
    pub schema: i64,
    pub sequence: i64,
    pub commands: i64,
    pub uploads: BTreeMap<String, Option<u64>>,
}

impl Inventory {
    pub fn matches(&self, manifest: &files::Manifest) -> bool {
        self.schema == manifest.schema
            && self.sequence == manifest.sequence
            && self.commands == manifest.commands
            && self.uploads.len() == manifest.uploads.len()
            && self.uploads.iter().all(|(name, size)| {
                manifest
                    .uploads
                    .get(name)
                    .is_some_and(|entry| size.is_none_or(|n| n == entry.bytes))
            })
    }

    pub fn without_missing_thumbnails(&mut self, missing: &[String]) -> Result<()> {
        for name in missing {
            if self.uploads.remove(name) != Some(None) {
                return Err(BackupError::MissingOriginal);
            }
        }
        Ok(())
    }
}

/// Only called on a private copy, after schema, original bytes and optional
/// file identities were verified. Existing backup sources stay untouched.
pub(super) async fn clear_thumbnails(path: &Path, missing: &[String]) -> Result<()> {
    if missing.is_empty() {
        return Ok(());
    }
    let mut conn = SqliteConnectOptions::new()
        .filename(path)
        .foreign_keys(true)
        .pragma("trusted_schema", "OFF")
        .disable_statement_logging()
        .connect()
        .await?;
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    let changed = sqlx::query(
        "UPDATE Attachment SET thumbnailName=NULL
         WHERE thumbnailName COLLATE BINARY IN (SELECT value FROM json_each(?))",
    )
    .bind(sqlx::types::Json(missing))
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() != missing.len() as u64 {
        return Err(BackupError::Invalid);
    }
    tx.commit().await?;
    conn.close().await?;
    Ok(())
}

async fn definitions(conn: &mut SqliteConnection) -> Result<Vec<(String, String, String)>> {
    Ok(sqlx::query_as(
        "SELECT type,name,coalesce(sql,'') FROM sqlite_schema
         WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name",
    )
    .fetch_all(conn)
    .await?)
}

/// Do not trust a snapshot's migration rows alone. Compare definitions, including
/// triggers, with a scratch schema built from the bundled migrations.
async fn schema(conn: &mut SqliteConnection) -> Result<i64> {
    let applied: Vec<(i64, Vec<u8>, bool)> =
        sqlx::query_as("SELECT version,checksum,success FROM _sqlx_migrations ORDER BY version")
            .fetch_all(&mut *conn)
            .await?;
    let mut bundled = MIGRATIONS.iter();
    for (number, checksum, success) in &applied {
        let migration = bundled.next().ok_or(BackupError::Invalid)?;
        if !success
            || *number != migration.version
            || checksum.as_slice() != migration.checksum.as_ref()
        {
            return Err(BackupError::Invalid);
        }
    }
    let version = applied.last().map_or(0, |row| row.0);
    let mut reference = SqliteConnectOptions::new()
        .in_memory(true)
        .disable_statement_logging()
        .connect()
        .await?;
    MIGRATIONS
        .run_direct(Some(version), &mut reference, false)
        .await
        .map_err(|_| BackupError::Invalid)?;
    if definitions(conn).await? != definitions(&mut reference).await? {
        return Err(BackupError::Invalid);
    }
    reference.close().await?;
    Ok(version)
}

/// Older builds could stop after creating SQLx metadata or committing only
/// a prefix of migrations. Only a verified schema with no application rows
/// can be treated as an interrupted first launch.
pub(super) async fn unseeded(conn: &mut SqliteConnection) -> Result<bool> {
    let seeded: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='DesktopProfile')",
    )
    .fetch_one(&mut *conn)
    .await?;
    if seeded
        && sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM DesktopProfile)")
            .fetch_one(&mut *conn)
            .await?
    {
        return Ok(false);
    }
    schema(conn).await?;
    for (kind, name, _) in definitions(conn).await? {
        if kind == "table" && name != "_sqlx_migrations" {
            // The schema comparison above restricts identifiers to bundled tables.
            let sql = format!(r#"SELECT EXISTS(SELECT 1 FROM "{name}")"#);
            if sqlx::query_scalar::<_, bool>(sqlx::AssertSqlSafe(sql))
                .fetch_one(&mut *conn)
                .await?
            {
                return Err(BackupError::Invalid);
            }
        }
    }
    Ok(true)
}

pub(super) async fn inspect(path: &Path) -> Result<Inventory> {
    let mut conn = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .immutable(true)
        .foreign_keys(true)
        .pragma("trusted_schema", "OFF")
        .disable_statement_logging()
        .connect()
        .await?;
    let result = inspect_connection(&mut conn).await;
    conn.close().await?;
    result
}

pub(super) async fn inspect_connection(conn: &mut SqliteConnection) -> Result<Inventory> {
    let schema = schema(conn).await?;
    if schema == 0
        || sqlx::query_scalar::<_, String>("PRAGMA integrity_check(1)")
            .fetch_one(&mut *conn)
            .await?
            != "ok"
        || sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *conn)
            .await?
            .is_some()
    {
        return Err(BackupError::Invalid);
    }
    let sequence: i64 = sqlx::query_scalar(
        "SELECT commandSeq FROM DesktopProfile p JOIN User u ON p.ownerId=u.id
         WHERE p.id=1 AND u.disabledAt IS NULL AND u.id<>''",
    )
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(BackupError::Invalid)?;
    let (commands, latest, keys): (i64, i64, i64) = sqlx::query_as(
        "SELECT count(*),coalesce(max(seq),0),(SELECT count(*) FROM CommandKey) FROM Command",
    )
    .fetch_one(&mut *conn)
    .await?;
    // Retention can leave sequence gaps, but each retained command must still
    // agree with both its identity record and the per-card feed.
    let inconsistent: bool = sqlx::query_scalar(
        "WITH expected AS (
           SELECT c.boardId, j.value, c.createdAt, c.seq
           FROM Command c, json_each(c.touches) j WHERE j.value GLOB 'card:*'
         )
         SELECT EXISTS(SELECT 1 FROM Command c LEFT JOIN CommandKey k
           ON k.id=c.id AND k.boardId=c.boardId AND k.createdAt=c.createdAt WHERE k.id IS NULL)
           OR EXISTS(SELECT * FROM expected EXCEPT SELECT * FROM CommandCardTouch)
           OR EXISTS(SELECT * FROM CommandCardTouch EXCEPT SELECT * FROM expected)",
    )
    .fetch_one(&mut *conn)
    .await?;
    if latest > sequence || keys != commands || inconsistent {
        return Err(BackupError::Invalid);
    }
    let files: Vec<(String, i64, Option<String>)> =
        sqlx::query_as("SELECT storedName,sizeBytes,thumbnailName FROM Attachment")
            .fetch_all(&mut *conn)
            .await?;
    let mut uploads = BTreeMap::new();
    let mut names = BTreeSet::new();
    for (name, size, thumbnail) in files {
        let size = u64::try_from(size).map_err(|_| BackupError::Invalid)?;
        for (file, bytes) in std::iter::once((name, Some(size))).chain(thumbnail.map(|t| (t, None)))
        {
            files::check_name(&file)?;
            if !names.insert(file.to_ascii_lowercase()) {
                return Err(BackupError::Invalid);
            }
            uploads.insert(file, bytes);
        }
    }
    Ok(Inventory {
        schema,
        sequence,
        commands,
        uploads,
    })
}

pub(super) async fn reset(conn: &mut SqliteConnection) -> Result<()> {
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::raw_sql(include_str!("../../../restore_access.sql"))
        .execute(&mut *tx)
        .await?;
    let active:bool=sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ApiToken WHERE revokedAt IS NULL)
             OR EXISTS(SELECT 1 FROM AgentSession WHERE endedAt IS NULL)
             OR EXISTS(SELECT 1 FROM Card WHERE claimedBy IS NOT NULL OR claimedByTokenId IS NOT NULL
                       OR claimedBySessionId IS NOT NULL OR leaseUntil IS NOT NULL)
             OR EXISTS(SELECT 1 FROM ApprovalRequest WHERE status IN ('pending','approved') AND consumedAt IS NULL)
             OR EXISTS(SELECT 1 FROM IdempotencyRecord) OR EXISTS(SELECT 1 FROM DataExport)"
    ).fetch_one(&mut *tx).await?;
    if active {
        return Err(BackupError::Invalid);
    }
    tx.commit().await?;
    Ok(())
}
