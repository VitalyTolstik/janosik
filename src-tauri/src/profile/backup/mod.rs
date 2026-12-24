//! Verified snapshots. Only a closed profile can change the active data directory.
mod files;
#[cfg(test)]
mod tests;
mod verify;

use super::{storage, Profile, ProfileError};
use crate::db;
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqliteConnection};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tempfile::{Builder, TempDir, TempPath};

const ORIGINAL: &str = "initial";
const POINTER: &str = "active.json";
const DATABASE: &str = "janosik.db";
type Result<T> = std::result::Result<T, BackupError>;

#[derive(Debug, thiserror::Error)]
pub enum BackupError {
    #[error("desktop_backup_invalid")]
    Invalid,
    #[error("desktop_backup_missing_original")]
    MissingOriginal,
    #[error("desktop_upgrade_draft_io")]
    DraftIo(#[source] io::Error),
    #[error("desktop_backup_no_space")]
    NoSpace,
    #[error("desktop_backup_io")]
    Io(#[from] io::Error),
    #[error("desktop_backup_manifest")]
    Json(#[from] serde_json::Error),
    #[error("desktop_backup_database")]
    Sql(#[from] sqlx::Error),
    #[error(transparent)]
    Open(#[from] db::OpenError),
    #[error(transparent)]
    Profile(#[from] ProfileError),
    #[error(transparent)]
    Writer(#[from] db::writer::WriteError),
    #[error("desktop_backup_worker")]
    Worker(#[from] tokio::task::JoinError),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    current: String,
    previous: String,
}

fn selection(base: &Path) -> Result<Option<Selection>> {
    let path = base.join(POINTER);
    storage::check_entry(&path, false)?;
    if !path.try_exists()? {
        return Ok(None);
    }
    Ok(Some(files::read_json(&path)?))
}

fn resolve(base: &Path, id: &str) -> Result<PathBuf> {
    let path = if id == ORIGINAL {
        base.to_owned()
    } else {
        if id.len() != 24
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        {
            return Err(BackupError::Invalid);
        }
        let profiles = base.join("profiles");
        storage::check_entry(&profiles, true)?;
        profiles.join(id)
    };
    storage::check_data(&path)?;
    if !path.join(DATABASE).is_file() || !path.join("uploads").is_dir() {
        return Err(BackupError::Invalid);
    }
    Ok(path)
}

pub(super) fn active(base: &Path) -> std::result::Result<PathBuf, ProfileError> {
    match selection(base) {
        Ok(None) => Ok(base.to_owned()),
        Ok(Some(s)) if s.current != ORIGINAL => {
            resolve(base, &s.current).map_err(|_| ProfileError::Recovery)
        }
        _ => Err(ProfileError::Recovery),
    }
}

fn publish(staging: TempDir, parent: &Path, id: &str) -> Result<PathBuf> {
    let path = parent.join(id);
    fs::rename(staging.path(), &path)?;
    files::sync_dir(parent)?;
    Ok(path)
}

async fn snapshot(conn: &mut SqliteConnection, root: &Path, backups: &Path) -> Result<PathBuf> {
    storage::check_entry(backups, true)?;
    let (db_size, uploads): (i64, i64) = sqlx::query_as(
        "SELECT page_count*page_size,coalesce((SELECT sum(sizeBytes) FROM Attachment),0)
         FROM pragma_page_count, pragma_page_size",
    )
    .fetch_one(&mut *conn)
    .await?;
    files::check_space(
        fs2::available_space(backups)?,
        db_size.try_into().map_err(|_| BackupError::Invalid)?,
        uploads.try_into().map_err(|_| BackupError::Invalid)?,
    )?;
    let staging = Builder::new().prefix(".snapshot-").tempdir_in(backups)?;
    storage::private_dir(staging.path())?;
    let db = staging.path().join(DATABASE);
    sqlx::query("VACUUM INTO ?")
        .bind(db.to_str().ok_or(BackupError::Invalid)?)
        .execute(&mut *conn)
        .await?;
    let inventory = verify::inspect(&db).await?;
    let root = root.to_owned();
    let backups = backups.to_owned();
    let (staging, mut inventory, uploads, missing) = tokio::task::spawn_blocking(move || {
        let (uploads, missing) = files::capture_uploads(&root, staging.path(), &inventory)?;
        Ok::<_, BackupError>((staging, inventory, uploads, missing))
    })
    .await??;
    inventory.without_missing_thumbnails(&missing)?;
    verify::clear_thumbnails(&db, &missing).await?;
    tokio::task::spawn_blocking(move || {
        fs::File::options().write(true).open(db)?.sync_all()?;
        files::finish_capture(staging.path(), inventory, uploads)?;
        publish(staging, &backups, &cuid2::create_id())
    })
    .await?
}

async fn offline_snapshot(base: &Path, root: &Path) -> Result<PathBuf> {
    let mut conn = SqliteConnectOptions::new()
        .filename(root.join(DATABASE))
        .read_only(true)
        .pragma("trusted_schema", "OFF")
        .disable_statement_logging()
        .connect()
        .await?;
    let result = snapshot(&mut conn, root, &base.join("backups")).await;
    conn.close().await?;
    result
}

enum Mode<'a> {
    Restore,
    Upgrade(&'a Path),
}

async fn prepare_database(
    path: &Path,
    manifest: &files::Manifest,
    missing: &[String],
    mode: Mode<'_>,
) -> Result<()> {
    let mut before = verify::inspect(path).await?;
    if !before.matches(manifest) {
        return Err(BackupError::Invalid);
    }
    before.without_missing_thumbnails(missing)?;
    verify::clear_thumbnails(path, missing).await?;
    let pool = db::open_staged(path).await?;
    let result = async {
        let mut conn = pool.acquire().await?;
        if matches!(mode, Mode::Restore) {
            verify::reset(&mut conn).await?;
        }
        let after = verify::inspect_connection(&mut conn).await?;
        if after.sequence != before.sequence
            || after.commands != before.commands
            || after.uploads != before.uploads
        {
            return Err(BackupError::Invalid);
        }
        if sqlx::query_scalar::<_, i64>("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&mut *conn)
            .await?
            != 0
        {
            return Err(BackupError::Invalid);
        }
        Ok(())
    }
    .await;
    pool.close().await;
    result
}

async fn activate(base: &Path, source: &Path, mode: Mode<'_>) -> Result<PathBuf> {
    let previous = selection(base)?.map_or_else(|| ORIGINAL.into(), |s| s.current);
    let profiles = base.join("profiles");
    storage::private_dir(&profiles)?;
    let staging = Builder::new().prefix(".restore-").tempdir_in(&profiles)?;
    storage::private_dir(staging.path())?;
    let source = source.to_owned();
    let (staging, manifest, missing) = tokio::task::spawn_blocking(move || {
        let (manifest, missing) = files::stage(
            &source,
            staging.path(),
            fs2::available_space(staging.path())?,
        )?;
        Ok::<_, BackupError>((staging, manifest, missing))
    })
    .await??;
    let db = staging.path().join(DATABASE);
    if let Mode::Upgrade(root) = mode {
        crate::shutdown::drafts::carry_to_upgrade(root, staging.path())
            .map_err(BackupError::DraftIo)?;
    }
    prepare_database(&db, &manifest, &missing, mode).await?;
    fs::File::options().write(true).open(db)?.sync_all()?;
    select_staged(base, staging, previous)
}

fn select_staged(base: &Path, staging: TempDir, previous: String) -> Result<PathBuf> {
    let profiles = base.join("profiles");
    files::sync_dir(staging.path())?;
    let current = cuid2::create_id();
    let path = publish(staging, &profiles, &current)?;
    // Replace a single small file. A crash before this point leaves the original selected.
    files::write_json(base, POINTER, &Selection { current, previous })?;
    Ok(path)
}

/// Publish only a fully migrated, seeded database. A crash before publication
/// leaves at most a private temporary directory that is ignored on restart.
pub(super) async fn initialize(root: &Path) -> std::result::Result<(), ProfileError> {
    let staging = Builder::new().prefix(".initialize-").tempdir_in(root)?;
    storage::private_dir(staging.path())?;
    let path = staging.path().join(DATABASE);
    let pool = db::open(&path).await?;
    let result = async {
        db::seed::owner(&pool).await?;
        if sqlx::query_scalar::<_, i64>("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&pool)
            .await?
            != 0
        {
            return Err(ProfileError::Recovery);
        }
        Ok(())
    }
    .await;
    pool.close().await;
    result?;
    fs::File::options().write(true).open(&path)?.sync_all()?;
    TempPath::try_from_path(path)?
        .persist_noclobber(root.join(DATABASE))
        .map_err(|e| e.error)?;
    files::sync_dir(root).map_err(|_| ProfileError::Recovery)?;
    Ok(())
}

pub(super) async fn upgrade(base: &Path, root: &Path) -> Result<PathBuf> {
    let mut conn = SqliteConnectOptions::new()
        .filename(root.join(DATABASE))
        .read_only(true)
        .pragma("trusted_schema", "OFF")
        .disable_statement_logging()
        .connect()
        .await?;
    let empty = verify::unseeded(&mut conn).await?;
    if empty {
        conn.close().await?;
        if root != base
            || fs::read_dir(root.join("uploads"))?.next().is_some()
            || root.join(storage::DRAFTS).try_exists()?
        {
            return Err(BackupError::Invalid);
        }
        // Keep the original file intact even when the first launch was interrupted.
        let profiles = base.join("profiles");
        storage::private_dir(&profiles)?;
        let staging = Builder::new()
            .prefix(".initialize-")
            .tempdir_in(&profiles)?;
        storage::private_dir(staging.path())?;
        storage::private_dir(&staging.path().join("uploads"))?;
        initialize(staging.path()).await?;
        return select_staged(base, staging, ORIGINAL.into());
    }
    let copy = snapshot(&mut conn, root, &base.join("backups")).await?;
    conn.close().await?;
    activate(base, &copy, Mode::Upgrade(root)).await
}

impl Profile {
    pub async fn backup(&self) -> Result<PathBuf> {
        let pause = self.writer.pause().await?;
        let pool = self.pool.clone();
        let root = self.root.clone();
        let backups = self.base.join("backups");
        // Preserve the writer barrier even if the request is cancelled while copying.
        tokio::spawn(async move {
            let _guard = pause;
            let mut conn = pool.acquire().await?;
            snapshot(&mut conn, &root, &backups).await
        })
        .await?
    }

    pub async fn restore(base: &Path, source: &Path) -> Result<()> {
        let _lock = storage::prepare(base)?;
        activate(base, source, Mode::Restore).await?;
        Ok(())
    }

    /// Rollback also goes through access reset. Never re-enable a stale credential.
    pub async fn rollback(base: &Path) -> Result<()> {
        let _lock = storage::prepare(base)?;
        let previous = selection(base)?.ok_or(BackupError::Invalid)?.previous;
        let root = resolve(base, &previous)?;
        let copy = offline_snapshot(base, &root).await?;
        activate(base, &copy, Mode::Restore).await?;
        Ok(())
    }
}
