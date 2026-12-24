use super::ProfileError;
use std::{
    fs::{self, File, Metadata, OpenOptions, TryLockError},
    io,
    path::Path,
};

pub(crate) fn link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(unix)]
    {
        meta.is_symlink()
    }
}

pub(super) fn check_entry(path: &Path, dir: bool) -> Result<(), ProfileError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !link(&meta) && (if dir { meta.is_dir() } else { meta.is_file() }) => Ok(()),
        Ok(_) => Err(ProfileError::UnsafePath),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub(super) fn private_dir(path: &Path) -> Result<(), ProfileError> {
    check_entry(path, true)?;
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(path)?;
        if link(&meta) {
            return Err(ProfileError::UnsafePath);
        }
        if meta.permissions().mode() & 0o077 != 0 {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

pub(super) fn check_data(root: &Path) -> Result<(), ProfileError> {
    check_entry(root, true)?;
    for name in [
        "janosik.db",
        "janosik.db-wal",
        "janosik.db-shm",
        "janosik.db-journal",
        DRAFTS_RETAINED,
    ] {
        check_entry(&root.join(name), false)?;
    }
    check_entry(&root.join("uploads"), true)
}

pub(crate) const DRAFTS: &str = "editor-drafts.json";
pub(crate) const DRAFTS_RETAINED: &str = "editor-drafts-retained";

/// A missing database can be a partial restore. Never let a newly seeded
/// profile's orphan collector interpret existing uploads as abandoned.
pub(super) fn can_initialize(root: &Path) -> Result<bool, ProfileError> {
    for name in [
        "janosik.db-wal",
        "janosik.db-shm",
        "janosik.db-journal",
        DRAFTS,
        DRAFTS_RETAINED,
    ] {
        check_entry(&root.join(name), false)?;
        if root.join(name).try_exists()? {
            return Ok(false);
        }
    }
    for name in ["uploads", "backups", "profiles"] {
        let path = root.join(name);
        check_entry(&path, true)?;
        if path.try_exists()? && fs::read_dir(path)?.next().transpose()?.is_some() {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) fn prepare(root: &Path) -> Result<File, ProfileError> {
    if !root.is_absolute() || root.parent().is_none() {
        return Err(ProfileError::UnsafePath);
    }
    local_volume(root)?;
    private_dir(root)?;
    check_entry(&root.join("profile.lock"), false)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(root.join("profile.lock"))?;
    file.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => ProfileError::InUse,
        TryLockError::Error(e) => e.into(),
    })?;
    private_dir(&root.join("backups"))?;
    Ok(file)
}

#[cfg(windows)]
fn local_volume(root: &Path) -> Result<(), ProfileError> {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::{
        Storage::FileSystem::GetDriveTypeW,
        System::WindowsProgramming::{DRIVE_FIXED, DRIVE_REMOVABLE},
    };

    let Some(Component::Prefix(prefix)) = root.components().next() else {
        return Err(ProfileError::NotLocal);
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return Err(ProfileError::NotLocal);
    };
    let drive = [letter as u16, b':' as u16, b'\\' as u16, 0];
    // SAFETY: drive is a live NUL-terminated UTF-16 volume root.
    match unsafe { GetDriveTypeW(drive.as_ptr()) } {
        DRIVE_FIXED | DRIVE_REMOVABLE => Ok(()),
        _ => Err(ProfileError::NotLocal),
    }
}

#[cfg(unix)]
fn local_volume(root: &Path) -> Result<(), ProfileError> {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let mut existing = root;
    while !existing.try_exists()? {
        existing = existing.parent().ok_or(ProfileError::UnsafePath)?;
    }
    let path =
        CString::new(existing.as_os_str().as_bytes()).map_err(|_| ProfileError::UnsafePath)?;
    let mut info = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the C string outlives statfs, which fills info on success.
    if unsafe { libc::statfs(path.as_ptr(), info.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: statfs returned success.
    let info = unsafe { info.assume_init() };
    #[cfg(target_os = "macos")]
    let local = info.f_flags & libc::MNT_LOCAL as u32 != 0;
    #[cfg(target_os = "linux")]
    let local = matches!(
        info.f_type,
        libc::EXT4_SUPER_MAGIC
            | libc::BTRFS_SUPER_MAGIC
            | libc::F2FS_SUPER_MAGIC
            | libc::OVERLAYFS_SUPER_MAGIC
            | libc::TMPFS_MAGIC
            | 0x58465342
            | 0x2fc12fc1 // XFS and ZFS
    );
    if !local {
        return Err(ProfileError::NotLocal);
    }
    Ok(())
}
