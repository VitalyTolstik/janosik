//! Main-window recovery data, kept out of browser storage and board exports.
//! The caller can neither select a file nor cause a recovered edit to run.
use super::{window, Host, Runtime, WebviewWindow};
use crate::profile::storage;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tauri::Manager;

const MAX_FILE: u64 = 8 * 1024 * 1024;
const FILE: &str = storage::DRAFTS;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Field {
    Title,
    Description,
    Comment,
    CommentEdit,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Draft {
    card_id: String,
    field: Field,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    comment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base: Option<CommentEditBase>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CommentEditBase {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 512 && !id.contains('\0')
}

fn validate(items: &[Draft]) -> io::Result<()> {
    if items.len() > 128
        || items.iter().any(|d| {
            !valid_id(&d.card_id)
                || d.text.len() > 4 * 1024 * 1024
                || match d.field {
                    Field::CommentEdit => {
                        !d.comment_id.as_deref().is_some_and(valid_id)
                            || !d
                                .kind
                                .as_deref()
                                .is_some_and(crate::db::writer::comments::valid_kind)
                            || d.base.as_ref().is_some_and(|base| {
                                (base.text.is_none() && base.kind.is_none())
                                    || base
                                        .text
                                        .as_ref()
                                        .is_some_and(|text| text.len() > 4 * 1024 * 1024)
                                    || base.kind.as_deref().is_some_and(|kind| {
                                        !crate::db::writer::comments::valid_kind(kind)
                                    })
                            })
                    }
                    _ => d.comment_id.is_some() || d.kind.is_some() || d.base.is_some(),
                }
        })
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

fn path(root: &Path) -> io::Result<PathBuf> {
    let meta = fs::symlink_metadata(root)?;
    if storage::link(&meta) || !meta.is_dir() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let target = root.join(FILE);
    match fs::symlink_metadata(&target) {
        Ok(meta) if !meta.is_file() || storage::link(&meta) => {
            return Err(io::ErrorKind::InvalidData.into())
        }
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    Ok(target)
}

fn access(root: &Path, update: Option<Vec<Draft>>) -> io::Result<Vec<Draft>> {
    let target = path(root)?;
    if let Some(items) = update {
        validate(&items)?;
        if items.is_empty() {
            match fs::remove_file(target) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        } else {
            let bytes = serde_json::to_vec(&items)?;
            if bytes.len() as u64 > MAX_FILE {
                return Err(io::ErrorKind::InvalidData.into());
            }
            // Write a private file beside the old copy before replacing it.
            // A failed write (including ENOSPC) leaves the last copy intact.
            let mut temp = tempfile::NamedTempFile::new_in(root)?;
            temp.write_all(&bytes)?;
            temp.as_file().sync_all()?;
            temp.persist(target)?;
        }
        #[cfg(unix)]
        fs::File::open(root)?.sync_all()?;
        return Ok(Vec::new());
    }
    read(target)?.ok_or_else(|| io::ErrorKind::InvalidData.into())
}

// None denotes a damaged regular file. Unsafe paths and actual I/O errors
// are separate: callers must not treat them as a successful read.
fn read(target: PathBuf) -> io::Result<Option<Vec<Draft>>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match options.open(target) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Some(Vec::new())),
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || storage::link(&meta) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    if meta.len() > MAX_FILE {
        return Ok(None);
    }
    let mut bytes = vec![];
    file.take(MAX_FILE + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE {
        return Ok(None);
    }
    Ok(serde_json::from_slice::<Vec<Draft>>(&bytes)
        .ok()
        .filter(|items| validate(items).is_ok()))
}

/// Keep a damaged copy in the untouched source profile. A marker travels
/// with the active profile so the warning survives a restart before UI load.
pub(crate) fn carry_to_upgrade(root: &Path, staging: &Path) -> io::Result<()> {
    let marker = root.join(storage::DRAFTS_RETAINED);
    let previous_damage = match fs::symlink_metadata(marker) {
        Ok(meta) if meta.is_file() && !storage::link(&meta) => true,
        Ok(_) => return Err(io::ErrorKind::PermissionDenied.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    let items = read(path(root)?)?;
    if previous_damage || items.is_none() {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(staging.join(storage::DRAFTS_RETAINED))?
            .sync_all()?;
    }
    if let Some(items) = items.filter(|items| !items.is_empty()) {
        access(staging, Some(items))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn desktop_drafts<R: Runtime>(
    window: WebviewWindow<R>,
    update: Option<Vec<Draft>>,
) -> Result<Vec<Draft>, &'static str> {
    window::trusted_main(&window)?;
    let host = window.try_state::<Host>().ok_or("api_not_ready")?;
    let _guard = host.drafts.lock().await;
    let profile = host.profile().ok_or("api_not_ready")?;
    tokio::task::spawn_blocking(move || access(profile.root(), update))
        .await
        .map_err(|_| "draft_unavailable")?
        .map_err(|_| "draft_unavailable")
}

#[cfg(test)]
#[test]
fn rejected_changes_preserve_the_last_private_copy() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let write = |text| {
        access(
            root,
            Some(vec![Draft {
                card_id: "one".into(),
                field: Field::Description,
                text,
                comment_id: None,
                kind: None,
                base: None,
            }]),
        )
    };
    write("not yet committed".into())?;
    assert!(write("x".repeat(4 * 1024 * 1024 + 1)).is_err());
    assert_eq!(access(root, None)?[0].text, "not yet committed");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(root.join(FILE))?.permissions().mode() & 0o077,
            0
        );
    }
    access(root, Some(vec![]))?;
    assert!(!root.join(FILE).exists());
    assert!(access(root, None)?.is_empty());
    #[cfg(unix)]
    {
        let other = root.join("other");
        fs::write(&other, "unchanged")?;
        std::os::unix::fs::symlink(&other, root.join(FILE))?;
        assert!(write("no".into()).is_err());
        assert!(access(root, None).is_err());
        assert_eq!(fs::read_to_string(other)?, "unchanged");
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn comment_edits_round_trip_beside_old_composer_drafts() -> io::Result<()> {
    use serde_json::json;

    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let rows = json!([
        {"cardId":"card","field":"comment","text":"unsent new comment"},
        {"cardId":"card","field":"commentEdit","commentId":"one","kind":"note","text":"first edit"},
        {"cardId":"card","field":"commentEdit","commentId":"two","kind":"question","text":"second edit",
         "base":{"text":"Published text","kind":"note"}}
    ]);
    access(root, Some(serde_json::from_value(rows.clone())?))?;
    let invalid =
        json!([{"cardId":"card","field":"commentEdit","kind":"note","text":"no comment id"}]);
    assert!(access(root, Some(serde_json::from_value(invalid)?)).is_err());
    assert_eq!(serde_json::to_value(access(root, None)?)?, rows);
    Ok(())
}
