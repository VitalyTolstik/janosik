//! Stream authenticated multipart data outside any SQL transaction. Only
//! finished, bounded files and their metadata reach the single writer.
use super::{access::Principal, comments::idempotency_key, AppState};
use crate::{
    db::writer::{
        attachments::{self, Change, Placement, Update, Upload},
        WriteError,
    },
    media::{self, inspect, Published, MAX_BYTES},
};
use axum::{
    body::Body,
    extract::{
        multipart::MultipartError, rejection::QueryRejection, DefaultBodyLimit, FromRequest,
        Multipart, Path, Query, Request, State,
    },
    http::{header::CONTENT_LENGTH, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, post},
    Extension, Json, Router,
};
use futures_util::{stream::poll_fn, StreamExt, TryStreamExt};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use tempfile::NamedTempFile;
use tokio::{
    io::AsyncWriteExt,
    sync::Semaphore,
    time::{timeout, Duration},
};

const OVERHEAD: u64 = 64 * 1024;
const BODY_LIMIT: u64 = MAX_BYTES + OVERHEAD;
const INVALID: WriteError = WriteError::InvalidField("file");
type Reply = Result<Response, WriteError>;

pub(super) struct Limits {
    receiving: Semaphore,
    inspecting: Arc<Semaphore>,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            receiving: Semaphore::new(4),
            inspecting: Arc::new(Semaphore::new(1)),
        }
    }
}

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/v1/cards/{card_id}/attachments",
            post(upload).layer(DefaultBodyLimit::max(BODY_LIMIT as usize)),
        )
        .route("/api/v1/attachments/{attachment_id}", delete(remove))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Flags {
    inline: Option<String>,
    description: Option<String>,
}

impl Flags {
    fn placement(self) -> Result<Placement, WriteError> {
        fn flag(raw: Option<String>) -> Result<bool, WriteError> {
            match raw.as_deref() {
                None | Some("false" | "0") => Ok(false),
                Some("true" | "1") => Ok(true),
                _ => Err(WriteError::InvalidField("query")),
            }
        }
        match (flag(self.inline)?, flag(self.description)?) {
            (true, true) => Err(WriteError::InvalidField("query")),
            (true, false) => Ok(Placement::Inline),
            (false, true) => Ok(Placement::Description),
            _ => Ok(Placement::Regular),
        }
    }
}

fn multipart_error(err: MultipartError) -> WriteError {
    if err.status() == StatusCode::PAYLOAD_TOO_LARGE {
        WriteError::TooLarge
    } else {
        INVALID
    }
}

struct Incoming {
    temp: NamedTempFile,
    name: String,
    declared: String,
    bytes: i64,
    digest: String,
}

async fn receive(state: &Arc<AppState>, request: Request) -> Result<Incoming, WriteError> {
    let length = request
        .headers()
        .get(CONTENT_LENGTH)
        .map(|s| {
            s.to_str()
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .ok_or(INVALID)
        })
        .transpose()?;
    if length.is_some_and(|n| n > BODY_LIMIT) {
        return Err(WriteError::TooLarge);
    }
    let consumed = Arc::new(AtomicU64::new(0));
    let count = consumed.clone();
    // Multipart can stop at the closing boundary. Retain the underlying
    // stream so a separately chunked epilogue counts toward the same cap.
    let (parts, body) = request.into_parts();
    let stream = Arc::new(std::sync::Mutex::new(body.into_data_stream().fuse()));
    let source = stream.clone();
    let tracked = poll_fn(move |cx| {
        source
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .poll_next_unpin(cx)
    });
    let request = Request::from_parts(
        parts,
        Body::from_stream(tracked.inspect_ok(move |chunk| {
            count.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        })),
    );
    let mut form = Multipart::from_request(request, state)
        .await
        .map_err(|_| INVALID)?;
    let mut field = form
        .next_field()
        .await
        .map_err(multipart_error)?
        .ok_or(INVALID)?;
    if field.name() != Some("file") {
        return Err(INVALID);
    }
    let name = field.file_name().ok_or(INVALID)?.trim().to_owned();
    if name.is_empty()
        || name.len() > 1024
        || matches!(name.as_str(), "." | "..")
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err(INVALID);
    }
    let declared = field.content_type().unwrap_or("").to_ascii_lowercase();
    if declared.len() > 256 {
        return Err(INVALID);
    }
    let root = state.profile.root().to_path_buf();
    let temp = tokio::task::spawn_blocking(move || media::scratch(&root))
        .await
        .map_err(|_| WriteError::FileIo)??;
    let (file, path) = temp.into_parts();
    let mut output = tokio::fs::File::from_std(file);
    let mut digest = Sha256::new();
    let mut size = 0;
    while let Some(chunk) = field.chunk().await.map_err(multipart_error)? {
        size += chunk.len() as u64;
        if size > MAX_BYTES {
            return Err(WriteError::TooLarge);
        }
        digest.update(&chunk);
        output
            .write_all(&chunk)
            .await
            .map_err(|_| WriteError::FileIo)?;
    }
    drop(field);
    if size == 0 || form.next_field().await.map_err(multipart_error)?.is_some() {
        return Err(INVALID);
    }
    drop(form);
    let mut total = consumed.load(Ordering::Relaxed);
    while let Some(chunk) = std::future::poll_fn(|cx| {
        stream
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .poll_next_unpin(cx)
    })
    .await
    {
        total += chunk.map_err(|_| INVALID)?.len() as u64;
        if total > size + OVERHEAD {
            return Err(WriteError::TooLarge);
        }
    }
    if length.unwrap_or_default().max(total) > size + OVERHEAD {
        return Err(WriteError::TooLarge);
    }
    if length.is_some_and(|n| n != total) {
        return Err(INVALID);
    }
    output.flush().await.map_err(|_| WriteError::FileIo)?;
    let temp = NamedTempFile::from_parts(output.into_std().await, path);
    Ok(Incoming {
        temp,
        name,
        declared,
        bytes: size as i64,
        digest: hex::encode(digest.finalize()),
    })
}

async fn upload(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(card): Path<String>,
    flags: Result<Query<Flags>, QueryRejection>,
    request: Request,
) -> Reply {
    let key = idempotency_key(request.headers())?;
    let placement = flags
        .map_err(|_| WriteError::InvalidField("query"))?
        .0
        .placement()?;
    let actor = principal.actor();
    let scope = principal.board_filter().map(str::to_owned);
    {
        let mut tx = state.profile.pool.begin().await?;
        attachments::preflight(&mut tx, &actor, scope.as_deref(), &card, key.is_some()).await?;
        tx.commit().await?;
    }
    let _slot = state
        .uploads
        .receiving
        .try_acquire()
        .map_err(|_| WriteError::Busy)?;
    let mut input = timeout(Duration::from_secs(120), receive(&state, request))
        .await
        .map_err(|_| WriteError::Busy)??;
    // The blocking task owns this permit even when the HTTP client disconnects.
    let permit = state
        .uploads
        .inspecting
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| WriteError::Closed)?;
    let profile = state.profile.clone();
    let (change, files) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let meta = inspect::inspect(input.temp.as_file_mut(), &input.declared)?;
        let name = media::display_name(&input.name, meta.mime);
        let files = Published::store(profile.root(), input.temp, &meta)?;
        let data = Upload {
            card,
            placement,
            name,
            stored: files.name().to_owned(),
            thumbnail: files.thumbnail().map(str::to_owned),
            key,
            mime: meta.mime.to_owned(),
            family: meta.family.to_owned(),
            bytes: input.bytes,
            digest: input.digest,
        };
        Ok::<_, WriteError>((Change::Upload(Box::new(data)), files))
    })
    .await
    .map_err(|_| WriteError::FileIo)??;
    let result = state
        .profile
        .writer()
        .submit_attachment(
            Update {
                actor,
                scope,
                change,
            },
            Some(files),
        )
        .await?;
    Ok((StatusCode::CREATED, Json(result.response)).into_response())
}

async fn remove(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    axum::extract::RawQuery(flags): axum::extract::RawQuery,
    headers: axum::http::HeaderMap,
) -> Reply {
    let unused = match flags.as_deref() {
        None => false,
        Some("unused=1") => true,
        _ => return Err(WriteError::InvalidField("query")),
    };
    let update = Update {
        actor: principal.actor(),
        scope: principal.board_filter().map(str::to_owned),
        change: Change::Delete {
            id,
            unused,
            approval: super::approvals::header(&headers)?,
        },
    };
    let result = state
        .profile
        .writer()
        .submit_attachment(update, None)
        .await?;
    Ok(Json(result.response).into_response())
}
