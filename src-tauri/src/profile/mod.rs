//! The lifetime of the open profile owns the process-wide writer lock.

pub mod backup;
pub(crate) mod storage;
#[cfg(test)]
mod tests;

use crate::db::{self, writer::Writer};
use sqlx::SqlitePool;
use std::{
    fs::File,
    io,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Debug, thiserror::Error)]
pub enum ProfileError {
    #[error("desktop_profile_unavailable")]
    Io(#[from] io::Error),
    #[error("desktop_profile_in_use")]
    InUse,
    #[error("desktop_profile_not_local")]
    NotLocal,
    #[error("desktop_profile_unsafe_path")]
    UnsafePath,
    #[error("desktop_profile_incomplete")]
    Incomplete,
    #[error("desktop_profile_recovery_required")]
    Recovery,
    #[error("desktop_backup_missing_original")]
    MissingOriginal,
    #[error("desktop_upgrade_draft_io")]
    DraftUnavailable,
    #[error(transparent)]
    Open(#[from] db::OpenError),
    #[error("desktop_profile_initialization_failed")]
    Seed(#[from] sqlx::Error),
    #[error("desktop_writer_unavailable")]
    Writer,
}

pub struct Profile {
    writer: Writer,
    pub(crate) pool: SqlitePool,
    owner_id: String,
    base: PathBuf,
    root: PathBuf,
    // Keep the handle alive until all access to the database has stopped.
    _lock: Arc<File>,
}

impl Profile {
    pub async fn open(base: &Path) -> Result<Self, ProfileError> {
        let lock = Arc::new(storage::prepare(base)?);
        let mut root = backup::active(base)?;
        storage::check_data(&root)?;
        storage::private_dir(&root.join("uploads"))?;
        let database = root.join("janosik.db");
        if !database.try_exists()? {
            if root != base || !storage::can_initialize(&root)? {
                return Err(ProfileError::Recovery);
            }
            backup::initialize(&root).await?;
        }
        let pool = match db::open_existing(&database).await {
            Err(db::OpenError::BackupRequired) => {
                root = backup::upgrade(base, &root)
                    .await
                    .map_err(|error| match error {
                        backup::BackupError::MissingOriginal => ProfileError::MissingOriginal,
                        backup::BackupError::DraftIo(_) => ProfileError::DraftUnavailable,
                        _ => ProfileError::Recovery,
                    })?;
                db::open_existing(&root.join("janosik.db")).await?
            }
            result => result?,
        };
        let owner_id = match db::seed::owner(&pool).await {
            Ok(id) => id,
            Err(error) => {
                pool.close().await;
                return Err(error);
            }
        };
        let writer = match Writer::start(pool.acquire().await?, Arc::clone(&lock)).await {
            Ok(writer) => writer,
            Err(_) => {
                pool.close().await;
                return Err(ProfileError::Writer);
            }
        };
        Ok(Self {
            writer,
            pool,
            owner_id,
            base: base.to_owned(),
            root,
            _lock: lock,
        })
    }

    pub fn owner_id(&self) -> &str {
        &self.owner_id
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn writer(&self) -> &Writer {
        &self.writer
    }

    pub async fn close(self) {
        self.writer.shutdown().await;
        self.pool.close().await;
    }
}
