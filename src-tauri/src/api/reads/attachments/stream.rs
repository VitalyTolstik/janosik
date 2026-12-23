use super::{attachment_snapshot, AppState, Attachment, Principal, Read, WriteError};
use crate::media;
use axum::{
    body::Body,
    http::{header, HeaderMap, Method, StatusCode},
    response::Response,
};
use futures_util::{stream::try_unfold, TryStreamExt};
use sqlx::SqlitePool;
use std::{
    fmt::Write,
    io::{self, SeekFrom},
    time::{Duration, Instant},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
    sync::watch,
};
use tokio_util::io::ReaderStream;

pub(super) enum Kind<'a> {
    Content(&'a HeaderMap),
    Thumbnail,
}

fn disposition(item: &Attachment) -> String {
    let mut result = String::from("attachment; filename*=UTF-8''");
    for byte in media::display_name(&item.file_name, &item.mime_type).bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            result.push(char::from(byte));
        } else {
            write!(result, "%{byte:02X}").expect("writing to a String");
        }
    }
    result
}

// Accept a single range. Saturation clips even very long decimal upper bounds
// to EOF, while a lower bound beyond EOF remains unsatisfiable.
fn range(headers: &HeaderMap, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let mut fields = headers.get_all(header::RANGE).iter();
    let Some(value) = fields.next() else {
        return Ok(None);
    };
    if fields.next().is_some() {
        return Err(());
    }
    let (first, last) = value
        .to_str()
        .map_err(|_| ())?
        .trim()
        .strip_prefix("bytes=")
        .and_then(|s| s.split_once('-'))
        .ok_or(())?;
    let number = |s: &str| {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(());
        }
        Ok(s.parse::<u64>().unwrap_or(u64::MAX))
    };
    let eof = size.checked_sub(1).ok_or(())?;
    let (start, end) = match (first, last) {
        ("", suffix) => (size.saturating_sub(number(suffix)?), eof),
        (start, "") => (number(start)?, eof),
        (start, end) => (number(start)?, number(end)?.min(eof)),
    };
    (start <= end).then_some(Some((start, end))).ok_or(())
}

const RECHECK_BYTES: usize = 2 * 1024 * 1024;
const RECHECK_INTERVAL: Duration = Duration::from_millis(500);

struct Access {
    pool: SqlitePool,
    principal: Principal,
    item: Attachment,
    changes: watch::Receiver<()>,
    checked: Instant,
    budget: usize,
}

impl Access {
    async fn verify(&mut self, bytes: usize) -> Result<(), WriteError> {
        let mut due = self.checked.elapsed() >= RECHECK_INTERVAL || self.budget < bytes;
        // Consume the signal before taking the snapshot. If another grant
        // changes while SQLite is reading, verify again before yielding bytes.
        while self.changes.borrow_and_update().has_changed() || due {
            due = false;
            self.checked = Instant::now();
            let (snap, current) =
                attachment_snapshot(&self.pool, &self.principal, &self.item.id).await?;
            if current != self.item {
                return Err(WriteError::NotFound);
            }
            snap.tx.commit().await?;
            self.budget = RECHECK_BYTES;
        }
        self.budget -= bytes;
        Ok(())
    }

    // Demand-driven reads keep at most one chunk in flight. A stalled client
    // holds neither a connection nor a transaction. Recheck before yielding.
    fn body(self, file: File, length: u64) -> Body {
        let reader = ReaderStream::with_capacity(file.take(length), 256 * 1024);
        Body::from_stream(try_unfold(
            (reader, self, length),
            |(mut reader, mut access, remaining)| async move {
                if remaining == 0 {
                    return Ok::<_, io::Error>(None);
                }
                let bytes = reader
                    .try_next()
                    .await?
                    .ok_or(io::ErrorKind::UnexpectedEof)?;
                access
                    .verify(bytes.len())
                    .await
                    .map_err(|_| io::ErrorKind::PermissionDenied)?;
                let remaining = remaining - bytes.len() as u64;
                Ok(Some((bytes, (reader, access, remaining))))
            },
        ))
    }
}

pub(super) async fn send(
    state: &AppState,
    principal: Principal,
    id: &str,
    method: Method,
    kind: Kind<'_>,
) -> Read {
    // Cover changes during both the initial snapshot and the file open.
    let changes = state.profile.writer().events().watch_access();
    let checked = Instant::now();
    let pool = state.profile.pool.clone();
    let item = {
        let (snap, item) = attachment_snapshot(&pool, &principal, id).await?;
        snap.tx.commit().await?;
        item
    };
    let derivative = match kind {
        Kind::Content(_) => None,
        Kind::Thumbnail if item.mime_type.starts_with("image/") => item.thumbnail_name.as_deref(),
        Kind::Thumbnail => return Err(WriteError::NotFound),
    };
    let (name, mime, bytes) = if let Some(name) = derivative {
        let (stem, _) = item
            .stored_name
            .rsplit_once('.')
            .ok_or(WriteError::NotFound)?;
        if name.strip_suffix(".thumb.png") != Some(stem) {
            return Err(WriteError::NotFound);
        }
        (name.to_owned(), "image/png".to_owned(), None)
    } else {
        (
            item.stored_name.clone(),
            item.mime_type.clone(),
            Some(item.size_bytes),
        )
    };
    let root = state.profile.root().to_owned();
    let (file, size, mime) = tokio::task::spawn_blocking(move || {
        let file = media::open_content(&root, &name, &mime, bytes)?;
        let size = file.metadata().map_err(|_| WriteError::NotFound)?.len();
        Ok::<_, WriteError>((file, size, mime))
    })
    .await
    .map_err(|_| WriteError::Corrupt)?
    .map_err(|_| WriteError::NotFound)?;
    let mut res = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, no-store");
    if derivative.is_none() {
        res = res.header(header::CONTENT_DISPOSITION, disposition(&item));
    }
    let mut access = Access {
        pool,
        principal,
        item,
        changes,
        checked,
        budget: RECHECK_BYTES,
    };
    access.verify(0).await?;
    let (start, length) = match kind {
        Kind::Content(headers) => {
            res = res.header(header::ACCEPT_RANGES, "bytes");
            match range(headers, size) {
                Ok(None) => (0, size),
                Ok(Some((start, end))) => {
                    res = res
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
                    (start, end - start + 1)
                }
                Err(()) => {
                    res = res
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(header::CONTENT_RANGE, format!("bytes */{size}"));
                    (0, 0)
                }
            }
        }
        Kind::Thumbnail => (0, size),
    };
    let body = if method == Method::HEAD || length == 0 {
        Body::empty()
    } else {
        let mut file = File::from_std(file);
        file.seek(SeekFrom::Start(start))
            .await
            .map_err(|_| WriteError::NotFound)?;
        access.body(file, length)
    };
    res.header(header::CONTENT_LENGTH, length)
        .body(body)
        .map_err(|_| WriteError::NotFound)
}
