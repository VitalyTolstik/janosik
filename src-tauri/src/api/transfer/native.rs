use super::{archive, export_source, Principal, WriteError, RESERVE};
use crate::profile::Profile;
use serde::Serialize;
use std::{io::Write, path::Path, sync::Arc};
use tempfile::NamedTempFile;
use tokio::sync::Semaphore;

static SAVE_SLOT: Semaphore = Semaphore::const_new(1);

#[derive(Debug, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub(crate) enum SaveError {
    Large,
    Busy,
    Disk { available: u64, required: u64 },
    Unavailable,
}

impl From<WriteError> for SaveError {
    fn from(error: WriteError) -> Self {
        match error {
            WriteError::TooLarge => Self::Large,
            WriteError::Busy | WriteError::Closed => Self::Busy,
            _ => Self::Unavailable,
        }
    }
}

fn require_space(directory: &Path, required: u64) -> Result<(), SaveError> {
    let available = fs2::available_space(directory).map_err(|_| SaveError::Unavailable)?;
    if available < required {
        return Err(SaveError::Disk {
            available,
            required,
        });
    }
    Ok(())
}

/// The destination comes from the native picker and is never read from IPC.
pub(crate) async fn save_board_file<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    profile: Arc<Profile>,
    board_id: &str,
    filename: &str,
    local: bool,
) -> Result<bool, SaveError> {
    let extension = if local { "janosik" } else { "json" };
    if filename.len() > 100
        || filename.contains(['/', '\\', ':'])
        || filename.chars().any(char::is_control)
        || Path::new(filename).extension().and_then(|ext| ext.to_str()) != Some(extension)
    {
        return Err(SaveError::Unavailable);
    }
    let _permit = SAVE_SLOT.try_acquire().map_err(|_| SaveError::Busy)?;
    let choice = rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_file_name(filename)
        .add_filter(extension, &[extension])
        .save_file()
        .await;
    let Some(choice) = choice else {
        return Ok(false);
    };
    persist_export(profile, board_id, choice.path(), local).await?;
    Ok(true)
}

pub(super) async fn persist_export(
    profile: Arc<Profile>,
    board_id: &str,
    destination: &Path,
    local: bool,
) -> Result<(), SaveError> {
    let principal = Principal::Owner {
        user_id: profile.owner_id().to_owned(),
    };
    let (source, header) = export_source(&profile, &principal, board_id, local).await?;
    let destination = destination.to_owned();
    tokio::task::spawn_blocking(move || {
        let parent = destination.parent().ok_or(SaveError::Unavailable)?;
        let directory = parent.canonicalize().map_err(|_| SaveError::Unavailable)?;
        let root = profile
            .root()
            .canonicalize()
            .map_err(|_| SaveError::Unavailable)?;
        if directory.starts_with(root) {
            return Err(SaveError::Unavailable);
        }
        let target = directory.join(destination.file_name().ok_or(SaveError::Unavailable)?);
        let mut output = NamedTempFile::new_in(&directory).map_err(|_| SaveError::Unavailable)?;
        if local {
            let len = archive::estimate(&header, &source)?;
            require_space(profile.root(), len.saturating_add(RESERVE))?;
            let mut bundle = archive::pack(profile.root(), source, header, len)?;
            require_space(&directory, len)?;
            let copied =
                std::io::copy(&mut bundle, &mut output).map_err(|_| SaveError::Unavailable)?;
            if copied != len {
                return Err(SaveError::Unavailable);
            }
        } else {
            require_space(&directory, header.len() as u64)?;
            output
                .write_all(&header)
                .map_err(|_| SaveError::Unavailable)?;
        }
        output
            .as_file()
            .sync_all()
            .map_err(|_| SaveError::Unavailable)?;
        output.persist(target).map_err(|_| SaveError::Unavailable)?;
        Ok(())
    })
    .await
    .map_err(|_| SaveError::Unavailable)?
}
