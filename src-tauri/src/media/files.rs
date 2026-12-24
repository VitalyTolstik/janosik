use super::{inspect, MAX_BYTES};
use crate::{
    db::writer::WriteError,
    profile::{storage::link, ProfileError},
};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tempfile::{Builder, NamedTempFile};
use tokio_util::sync::CancellationToken;

const UPLOAD_PREFIX: &str = ".jd-upload-";
const PART: &str = ".part";
// The background collector only owns older sessions' filenames. This also
// protects files between persist_noclobber and the writer's eventual commit.
static SESSION: LazyLock<String> = LazyLock::new(|| cuid2::create_id()[..8].to_owned());

fn safe_dir(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || link(&meta) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub(super) fn directory(root: &Path) -> io::Result<PathBuf> {
    safe_dir(root)?;
    let dir = root.join("uploads");
    safe_dir(&dir)?;
    let expected = root.canonicalize()?.join("uploads");
    if dir.canonicalize()? != expected {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(expected)
}

fn generated(name: &str) -> bool {
    let Some((id, suffix)) = name.strip_prefix("jd-").and_then(|n| n.split_once('.')) else {
        return false;
    };
    id.len() == 24
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && (suffix == "thumb.png"
            || (!suffix.is_empty()
                && suffix.len() <= 6
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())))
}

fn temporary(name: &str) -> bool {
    name.strip_prefix(UPLOAD_PREFIX)
        .and_then(|n| n.strip_suffix(PART))
        .is_some_and(|id| id.len() == 24 && id.bytes().all(|c| c.is_ascii_alphanumeric()))
}

// Reject devices, directories, symlinks, junctions and files with other
// names. The opened handle, not the earlier directory entry, is authoritative.
#[cfg(unix)]
fn regular(dir: &Path, name: &str) -> io::Result<File> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    };
    let folder = File::options()
        .read(true)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(dir)?;
    let leaf = std::ffi::CString::new(name).map_err(|_| io::ErrorKind::InvalidInput)?;
    // SAFETY: the live directory fd is held for this call and leaf is a single
    // NUL-terminated generated component. Success transfers ownership to File.
    let fd = unsafe {
        libc::openat(
            folder.as_raw_fd(),
            leaf.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd is a newly opened, valid descriptor owned only here.
    let file = unsafe { File::from_raw_fd(fd) };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}

#[cfg(windows)]
fn regular(dir: &Path, name: &str) -> io::Result<File> {
    use std::os::windows::{ffi::OsStringExt, fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    };
    let path = dir.join(name);
    let file = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || link(&meta) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    let mut path_units = vec![0u16; 32768];
    // SAFETY: the file outlives each call. Windows writes at most the
    // supplied capacity and initializes the information struct on success.
    let len = unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.assume_init().nNumberOfLinks != 1 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            path_units.as_mut_ptr(),
            path_units.len() as u32,
            0,
        ) as usize
    };
    if len == 0
        || len >= path_units.len()
        || std::ffi::OsString::from_wide(&path_units[..len]) != path
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}

pub(crate) fn open_content(
    root: &Path,
    name: &str,
    mime: &str,
    bytes: Option<i64>,
) -> Result<File, WriteError> {
    let Some(ext) = inspect::extension(mime) else {
        return Err(WriteError::NotFound);
    };
    if !generated(name)
        || name.rsplit_once('.').map(|(_, x)| x) != Some(ext)
        || (bytes.is_none() != name.ends_with(".thumb.png"))
        || (bytes.is_none() && mime != "image/png")
    {
        return Err(WriteError::NotFound);
    }
    let mut file = directory(root)
        .and_then(|dir| regular(&dir, name))
        .map_err(|_| WriteError::NotFound)?;
    let size = file.metadata().map_err(|_| WriteError::NotFound)?.len();
    if size == 0 || size > MAX_BYTES || bytes.is_some_and(|expected| size as i64 != expected) {
        return Err(WriteError::NotFound);
    }
    if mime.starts_with("image/") {
        inspect::inspect_image_header(&mut file, mime).map_err(|_| WriteError::NotFound)?;
        std::io::Seek::rewind(&mut file).map_err(|_| WriteError::NotFound)?;
    }
    Ok(file)
}

pub(crate) fn scratch(root: &Path) -> Result<NamedTempFile, WriteError> {
    let dir = directory(root).map_err(|_| WriteError::Corrupt)?;
    Builder::new()
        .prefix(&format!("{UPLOAD_PREFIX}{}", *SESSION))
        .rand_bytes(16)
        .suffix(PART)
        .tempfile_in(dir)
        .map_err(|_| WriteError::FileIo)
}

/// Carries rollback ownership through the writer queue, independent of the
/// request future. Files become visible to clients only after SQLite commits.
pub(crate) struct Published {
    root: PathBuf,
    names: Vec<String>,
}

impl Published {
    pub(crate) fn store(
        root: &Path,
        original: NamedTempFile,
        inspected: &inspect::Inspected,
    ) -> Result<Self, WriteError> {
        let stem = format!("{}{}", *SESSION, &cuid2::create_id()[..16]);
        let mut guard = Self {
            root: root.to_path_buf(),
            names: Vec::with_capacity(2),
        };
        guard.place(original, format!("jd-{stem}.{}", inspected.extension))?;
        if let Some(buf) = &inspected.thumbnail {
            let mut thumb = scratch(root)?;
            thumb.write_all(buf).map_err(|_| WriteError::FileIo)?;
            guard.place(thumb, format!("jd-{stem}.thumb.png"))?;
        }
        #[cfg(unix)]
        File::open(directory(root).map_err(|_| WriteError::Corrupt)?)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| WriteError::FileIo)?;
        Ok(guard)
    }

    fn place(&mut self, temp: NamedTempFile, name: String) -> Result<(), WriteError> {
        let dir = directory(&self.root).map_err(|_| WriteError::Corrupt)?;
        if !generated(&name) || temp.path().parent() != Some(dir.as_path()) {
            return Err(WriteError::Corrupt);
        }
        temp.as_file().sync_all().map_err(|_| WriteError::FileIo)?;
        drop(
            temp.persist_noclobber(dir.join(&name))
                .map_err(|_| WriteError::FileIo)?,
        );
        self.names.push(name);
        Ok(())
    }

    pub(crate) fn name(&self) -> &str {
        &self.names[0]
    }
    pub(crate) fn thumbnail(&self) -> Option<&str> {
        self.names.get(1).map(String::as_str)
    }
    pub(crate) fn preserve(mut self) {
        self.names.clear();
    }
}

impl Drop for Published {
    fn drop(&mut self) {
        if self.names.is_empty() {
            return;
        }
        if let Ok(dir) = directory(&self.root) {
            for name in &self.names {
                let _ = fs::remove_file(dir.join(name));
            }
        }
    }
}

fn candidate(name: &str) -> bool {
    let id = if generated(name) {
        name.strip_prefix("jd-")
    } else if temporary(name) {
        name.strip_prefix(UPLOAD_PREFIX)
    } else {
        None
    };
    id.is_some_and(|s| !s.starts_with(SESSION.as_str()))
}

/// Missing and proven-invalid derivatives can be forgotten. Open the
/// validated regular file first, then decode memory so disk I/O errors
/// cannot be misclassified as malformed PNG data.
pub(crate) fn keep_thumbnail(root: &Path, name: &str) -> io::Result<bool> {
    if !generated(name) || !name.ends_with(".thumb.png") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let dir = directory(root)?;
    let file = match regular(&dir, name) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return match fs::symlink_metadata(dir.join(name)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(e),
                Ok(_) => Err(io::ErrorKind::InvalidData.into()),
            };
        }
        Err(error) => return Err(error),
    };
    let before = file.metadata()?;
    let mut data = Vec::new();
    (&file).take(MAX_BYTES + 1).read_to_end(&mut data)?;
    if (data.len() as u64) != before.len().min(MAX_BYTES + 1) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let valid = data.len() as u64 <= MAX_BYTES && inspect::valid_thumbnail(&data);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let current = fs::symlink_metadata(dir.join(name))?;
        if !current.is_file()
            || current.nlink() != 1
            || (
                before.dev(),
                before.ino(),
                before.len(),
                before.mtime(),
                before.mtime_nsec(),
                before.ctime(),
                before.ctime_nsec(),
            ) != (
                current.dev(),
                current.ino(),
                current.len(),
                current.mtime(),
                current.mtime_nsec(),
                current.ctime(),
                current.ctime_nsec(),
            )
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    // Windows regular() holds a read-only sharing mode, preventing
    // replacement and writes while the validated handle is open.
    Ok(valid)
}

pub(crate) async fn maintain_uploads(
    profile: std::sync::Arc<crate::profile::Profile>,
    stop: CancellationToken,
) {
    use std::time::Duration;
    let mut retry = Vec::new();
    while !stop.is_cancelled() {
        for names in std::mem::take(&mut retry).chunks(128) {
            retry_removal(&profile, &stop, names, &mut retry).await;
        }
        // Bound the cleanup work and yield to foreground writes between
        // batches. Removing the row releases references before file GC.
        loop {
            let removed = tokio::select! {
                biased;
                () = stop.cancelled() => return,
                result = profile.writer().purge_expired_attachments() => result,
            };
            let Ok(files) = removed else {
                break;
            };
            if files.is_empty() {
                break;
            }
            // A current-session file is safe to consider only when the
            // writer just retired its committed row. New uploads never
            // reuse that generated name. Other references still pin it.
            let names: Vec<_> = files
                .into_iter()
                .flat_map(|(original, thumb)| std::iter::once(original).chain(thumb))
                .filter(|name| generated(name))
                .collect();
            retry_removal(&profile, &stop, &names, &mut retry).await;
            tokio::task::yield_now().await;
        }
        let _ = collect_orphans(&profile, &stop).await;
        tokio::select! {
            () = stop.cancelled() => return,
            () = tokio::time::sleep(Duration::from_secs(3600)) => {}
        }
    }
}

async fn retry_removal(
    profile: &crate::profile::Profile,
    stop: &CancellationToken,
    names: &[String],
    retry: &mut Vec<String>,
) {
    match remove_unreferenced(profile, stop, names).await {
        Ok(failed) => retry.extend(failed),
        Err(_) => retry.extend_from_slice(names),
    }
}

async fn remove_unreferenced(
    profile: &crate::profile::Profile,
    stop: &CancellationToken,
    names: &[String],
) -> Result<Vec<String>, ProfileError> {
    if names.is_empty() || stop.is_cancelled() {
        return Ok(Vec::new());
    }
    let unused = sqlx::query_scalar::<_, String>(
        "SELECT n.value FROM json_each(?) n WHERE
         NOT EXISTS(SELECT 1 FROM Attachment WHERE storedName=n.value COLLATE NOCASE)
         AND NOT EXISTS(SELECT 1 FROM Attachment WHERE thumbnailName=n.value COLLATE NOCASE
                        AND thumbnailName IS NOT NULL)",
    )
    .bind(sqlx::types::Json(names))
    .fetch_all(&profile.pool)
    .await?;
    if !unused.is_empty() {
        let root = profile.root().to_path_buf();
        // Keep the profile lock until the current removal has finished.
        // Dropping a blocking task's handle would let it outlive the lock.
        let stop = stop.clone();
        return Ok(
            tokio::task::spawn_blocking(move || -> io::Result<Vec<String>> {
                let dir = directory(&root)?;
                let mut failed = Vec::new();
                for name in unused {
                    if stop.is_cancelled() {
                        break;
                    }
                    let result = regular(&dir, &name).and_then(|file| {
                        drop(file);
                        fs::remove_file(dir.join(&name))
                    });
                    if result.is_err_and(|error| error.kind() != io::ErrorKind::NotFound) {
                        failed.push(name);
                    }
                }
                Ok(failed)
            })
            .await
            .map_err(|_| ProfileError::UnsafePath)??,
        );
    }
    Ok(Vec::new())
}

/// Only after opening the window. Keep the profile lock, but no SQL connection
/// across file I/O or sleeps. Tombstoned originals are still needed by undo.
pub(crate) async fn collect_orphans(
    profile: &crate::profile::Profile,
    stop: &CancellationToken,
) -> Result<(), ProfileError> {
    const BATCH: usize = 32;
    if stop.is_cancelled() {
        return Ok(());
    }
    let mut entries = tokio::fs::read_dir(directory(profile.root())?).await?;
    loop {
        let mut names = Vec::with_capacity(BATCH);
        let mut finished = false;
        for _ in 0..BATCH {
            if stop.is_cancelled() {
                return Ok(());
            }
            let Some(entry) = entries.next_entry().await? else {
                finished = true;
                break;
            };
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if candidate(&name) {
                names.push(name)
            }
        }
        if stop.is_cancelled() {
            return Ok(());
        }
        remove_unreferenced(profile, stop, &names).await?;
        if finished {
            return Ok(());
        }
        tokio::select! {
            () = stop.cancelled() => return Ok(()),
            () = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn retries_a_retired_current_name_without_sweeping_other_current_uploads(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let profile = crate::profile::Profile::open(temp.path()).await?;
    let dir = directory(profile.root())?;
    let stop = CancellationToken::new();
    let retired = format!("jd-{}{}.txt", *SESSION, "a".repeat(16));
    let in_flight = format!("jd-{}{}.txt", *SESSION, "b".repeat(16));
    fs::write(dir.join(&retired), b"retired bytes")?;
    fs::write(dir.join(&in_flight), b"pending bytes")?;
    let alias = dir.join("alias.txt");
    fs::hard_link(dir.join(&retired), &alias)?;
    let mut retry = Vec::new();
    retry_removal(&profile, &stop, std::slice::from_ref(&retired), &mut retry).await;
    assert_eq!(retry.as_slice(), std::slice::from_ref(&retired));
    assert!(dir.join(&retired).exists());
    fs::remove_file(alias)?;
    let names = std::mem::take(&mut retry);
    retry_removal(&profile, &stop, &names, &mut retry).await;
    collect_orphans(&profile, &stop).await?;
    assert!(retry.is_empty());
    assert!(!dir.join(retired).exists());
    assert_eq!(fs::read(dir.join(in_flight))?, b"pending bytes");
    profile.close().await;
    Ok(())
}
