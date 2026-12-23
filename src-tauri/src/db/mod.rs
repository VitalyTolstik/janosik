//! Local, file-backed SQLite. The caller must own the profile lock before opening it.

use sqlx::{
    migrate::{MigrateError, Migrator},
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    ConnectOptions, Connection, SqlitePool,
};
use std::{path::Path, time::Duration};

pub(crate) mod seed;
pub mod writer;

pub(crate) static MIGRATIONS: Migrator = sqlx::migrate!("./migrations");
const MIN_SQLITE: i32 = 3_051_003;
const _: () = assert!(libsqlite3_sys::SQLITE_VERSION_NUMBER >= MIN_SQLITE);

#[derive(Debug, thiserror::Error)]
pub enum OpenError {
    #[error("desktop_storage_unavailable")]
    Storage(#[from] sqlx::Error),
    #[error("desktop_sqlite_unsupported")]
    Unsupported,
    #[error("desktop_unknown_schema")]
    UnknownSchema,
    #[error("desktop_backup_required")]
    BackupRequired,
    #[error("desktop_migration_failed")]
    Migration(#[from] MigrateError),
}

async fn initialize(pool: &SqlitePool) -> Result<(), OpenError> {
    let (version, source, ready): (String, String, bool) = sqlx::query_as(
        "SELECT sqlite_version(), sqlite_source_id(),
                json_valid('[1]') AND journal_mode='wal' AND synchronous=2 AND foreign_keys=1
           FROM pragma_journal_mode, pragma_synchronous, pragma_foreign_keys",
    )
    .fetch_one(pool)
    .await?;
    if version.as_bytes() != libsqlite3_sys::SQLITE_VERSION.to_bytes()
        || source.as_bytes() != libsqlite3_sys::SQLITE_SOURCE_ID.to_bytes()
        || !ready
    {
        return Err(OpenError::Unsupported);
    }
    MIGRATIONS.run(pool).await?;
    Ok(())
}

// Check existing files before setting persistent WAL mode or creating SQLx metadata.
// A future migration of user data must go through the verified backup path.
async fn preflight(options: &SqliteConnectOptions) -> Result<(), OpenError> {
    let mut conn = options.clone().read_only(true).connect().await?;
    let tracked: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='_sqlx_migrations')",
    )
    .fetch_one(&mut conn)
    .await?;
    if !tracked {
        conn.close().await?;
        return Err(OpenError::UnknownSchema);
    }
    let applied =
        sqlx::query_scalar::<_, i64>("SELECT version FROM _sqlx_migrations WHERE success")
            .fetch_all(&mut conn)
            .await?;
    conn.close().await?;
    if MIGRATIONS.iter().any(|m| !applied.contains(&m.version)) {
        return Err(OpenError::BackupRequired);
    }
    Ok(())
}

/// Configure every new connection, including replacements after an idle timeout.
pub async fn open(path: &Path) -> Result<SqlitePool, OpenError> {
    open_inner(path, false, true).await
}

/// A live profile must never silently become a new database.
pub(crate) async fn open_existing(path: &Path) -> Result<SqlitePool, OpenError> {
    open_inner(path, false, false).await
}

/// Only used with a private, validated copy. Never upgrade the live file in place.
pub(crate) async fn open_staged(path: &Path) -> Result<SqlitePool, OpenError> {
    open_inner(path, true, false).await
}

async fn open_inner(
    path: &Path,
    staged: bool,
    allow_create: bool,
) -> Result<SqlitePool, OpenError> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .foreign_keys(true)
        .synchronous(SqliteSynchronous::Full)
        .pragma("trusted_schema", "OFF")
        .busy_timeout(Duration::from_secs(5))
        .disable_statement_logging();

    let exists = path.try_exists().map_err(sqlx::Error::Io)?;
    if !allow_create && !exists {
        return Err(OpenError::UnknownSchema);
    }
    if exists && !staged {
        preflight(&options).await?;
    }
    let options = options
        .create_if_missing(!exists)
        .journal_mode(SqliteJournalMode::Wal);
    let pool = SqlitePoolOptions::new()
        .max_connections(4)
        .connect_with(options)
        .await?;
    if let Err(error) = initialize(&pool).await {
        pool.close().await;
        return Err(error);
    }
    Ok(pool)
}
