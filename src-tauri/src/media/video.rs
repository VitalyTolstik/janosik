use super::{files::directory, inspect, open_content};
use crate::{
    db::writer::{Actor, WriteError},
    policy::{Operation, PolicyGate},
    profile::Profile,
};
use std::{path::Path, sync::Arc};

pub(crate) async fn open_video(profile: Arc<Profile>, id: String) -> Result<(), WriteError> {
    open_with(profile, id, launch).await
}

pub(super) async fn open_with<F>(
    profile: Arc<Profile>,
    id: String,
    launch: F,
) -> Result<(), WriteError>
where
    F: FnOnce(&Path) -> Result<(), WriteError> + Send + 'static,
{
    if !(1..=128).contains(&id.len())
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(WriteError::NotFound);
    }
    let owner = Actor {
        token_hash: None,
        user_id: profile.owner_id().to_owned(),
        token_id: None,
        session_id: None,
    };
    let mut tx = profile.pool.begin().await?;
    let (board, name, mime, size): (String, String, String, i64) = sqlx::query_as(
        "SELECT a.boardId,a.storedName,a.mimeType,a.sizeBytes FROM Attachment a
         JOIN Card k ON k.id=a.cardId JOIN [Column] c ON c.id=k.columnId AND c.boardId=a.boardId
         WHERE a.id=? AND a.deletedAt IS NULL AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
           AND a.mimeType IN ('video/quicktime','video/mp4','video/webm')",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(WriteError::NotFound)?;
    PolicyGate::check(&mut tx, &owner, Some(&board), Operation::ReadBoard, 0).await?;
    tx.commit().await?;
    tokio::task::spawn_blocking(move || {
        let mut file = open_content(profile.root(), &name, &mime, Some(size))?;
        let ext = inspect::inspect_video(&mut file, &mime)?;
        if !matches!(ext, "mp4" | "webm" | "mov") || name.rsplit_once('.').map(|v| v.1) != Some(ext)
        {
            return Err(WriteError::NotFound);
        }
        let dir = directory(profile.root()).map_err(|_| WriteError::NotFound)?;
        let path = dir.join(name);
        if path.canonicalize().map_err(|_| WriteError::NotFound)? != path {
            return Err(WriteError::NotFound);
        }
        // Keep the verified handle open through the handoff. On Windows this
        // also blocks writers and renames while resolving the association.
        let result = launch(&path);
        drop(file);
        result
    })
    .await
    .map_err(|_| WriteError::FileIo)?
}

#[cfg(windows)]
fn launch(path: &Path) -> Result<(), WriteError> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };
    let raw: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let path = raw.strip_prefix(&[92, 92, 63, 92]).unwrap_or(&raw);
    // Removing a verbatim prefix must not turn a device or UNC path
    // into a relative path resolved against the working directory.
    if !matches!(path, [65..=90 | 97..=122, 58, 92, ..]) {
        return Err(WriteError::FileIo);
    }
    // The Windows file association takes a UTF-16 file argument and no
    // parameters. No command interpreter or renderer-supplied path is used.
    // SAFETY: all non-null strings are NUL-terminated and outlive the call.
    let code = unsafe {
        let initialized = CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32);
        if initialized < 0 {
            return Err(WriteError::FileIo);
        }
        let result = ShellExecuteW(
            ptr::null_mut(),
            windows_sys::w!("open"),
            path.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        );
        CoUninitialize();
        result as isize
    };
    if code > 32 {
        Ok(())
    } else {
        Err(WriteError::FileIo)
    }
}

#[cfg(unix)]
fn launch(path: &Path) -> Result<(), WriteError> {
    use std::{
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    #[cfg(target_os = "macos")]
    let program = "/usr/bin/open";
    #[cfg(not(target_os = "macos"))]
    let program = "/usr/bin/xdg-open";
    let mut child = Command::new(program)
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| WriteError::FileIo)?;
    // Report rejection during handoff; xdg-open may also stay alive for
    // the duration of playback, so reap a running opener in the background.
    let deadline = Instant::now() + Duration::from_millis(350);
    loop {
        if let Some(status) = child.try_wait().map_err(|_| WriteError::FileIo)? {
            return if status.success() {
                Ok(())
            } else {
                Err(WriteError::FileIo)
            };
        }
        if Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
