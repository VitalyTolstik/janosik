//! The lifetime of the open profile owns the process-wide writer lock.

mod storage;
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
    #[error(transparent)]
    Open(#[from] db::OpenError),
    #[error("desktop_profile_initialization_failed")]
    Seed(#[from] sqlx::Error),
}

pub struct Profile {
    writer: Writer,
    pub(crate) pool: SqlitePool,
    owner_id: String,
    root: PathBuf,
    // Keep the handle alive until all access to the database has stopped.
    _lock: Arc<File>,
}

impl Profile {
    pub async fn open(root: &Path) -> Result<Self, ProfileError> {
        let lock = Arc::new(storage::prepare(root)?);
        let pool = db::open(&root.join("janosik.db")).await?;
        let owner_id = match db::seed::owner(&pool).await {
            Ok(id) => id,
            Err(error) => {
                pool.close().await;
                return Err(error);
            }
        };
        let writer = Writer::start(pool.acquire().await?, Arc::clone(&lock));
        Ok(Self {
            writer,
            pool,
            owner_id,
            root: root.to_owned(),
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
