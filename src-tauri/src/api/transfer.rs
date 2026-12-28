//! Owner-only single-board transfer. A successful import creates a new board.
//! Loading, inspecting and staging bytes never holds the SQLite writer.
mod archive;
mod native;
mod source;
#[cfg(test)]
mod tests;

use super::{
    access::Principal,
    comments::idempotency_key,
    reads::{snapshot, snapshot_in},
    AppState,
};
use crate::{
    db::writer::{
        transfer::{Attachment, Comment, Envelope, Import, Stored},
        WriteError,
    },
    media,
    profile::Profile,
};
use axum::{
    body::{Body, Bytes, HttpBody},
    extract::{rejection::QueryRejection, Path, Query, Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use futures_util::{StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::{sync::Arc, time::Duration};
use tokio::{io::AsyncWriteExt, sync::Semaphore};
use tokio_util::io::ReaderStream;

pub(crate) use native::{save_board_file, SaveError};
pub(super) use source::aggregate;

const MAX_MANIFEST: usize = 12 * 1024 * 1024;
const MAX_ARCHIVE: u64 = 512 * 1024 * 1024;
const MAX_FILES: usize = 1000;
const RESERVE: u64 = 512 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    data: Envelope,
    attachments: Vec<Attachment>,
    comments: Vec<Comment>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Flags {
    attachments: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ImportFlags {
    dry_run: Option<String>,
}

type Reply = Result<Response, WriteError>;

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/boards/{id}/export", get(export))
        .route("/api/v1/boards/import", post(import))
        .layer(Extension(Arc::new(Semaphore::new(1))))
}

fn owner(principal: &Principal) -> Result<(), WriteError> {
    if matches!(principal, Principal::Owner { .. }) {
        Ok(())
    } else {
        Err(WriteError::PatForbidden)
    }
}

fn shortfall(available: u64, estimate: u64) -> Option<Response> {
    let required = estimate.saturating_add(RESERVE);
    (available < required).then(|| {
        (
            StatusCode::INSUFFICIENT_STORAGE,
            Json(json!({
                "code":"insufficient_storage","availableBytes":available,"requiredBytes":required
            })),
        )
            .into_response()
    })
}

fn free(state: &AppState) -> Result<u64, WriteError> {
    fs2::available_space(state.profile.root()).map_err(|_| WriteError::FileIo)
}

async fn export_source(
    profile: &Profile,
    principal: &Principal,
    board: &str,
    local: bool,
) -> Result<(source::Source, Vec<u8>), WriteError> {
    let mut snap = snapshot_in(profile.pool.begin().await?, principal, board).await?;
    let source = source::collect(&mut snap.tx, board, local).await?;
    snap.tx.commit().await?;
    let header = if local {
        serde_json::to_vec(&source.bundle)
    } else {
        serde_json::to_vec(&source.bundle.data)
    }
    .map_err(|_| WriteError::Corrupt)?;
    if header.len() > MAX_MANIFEST {
        return Err(WriteError::TooLarge);
    }
    Ok((source, header))
}

async fn export(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Extension(slot): Extension<Arc<Semaphore>>,
    Path(board): Path<String>,
    query: Result<Query<Flags>, QueryRejection>,
) -> Reply {
    owner(&principal)?;
    let Query(flags) = query.map_err(|_| WriteError::InvalidField("query"))?;
    let local = match flags.attachments.as_deref() {
        None => false,
        Some("1") => true,
        _ => return Err(WriteError::InvalidField("attachments")),
    };
    let permit = slot.try_acquire_owned().map_err(|_| WriteError::Busy)?;
    let (source, header) = export_source(&state.profile, &principal, &board, local).await?;
    if !local {
        return Ok((
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CACHE_CONTROL, "no-store"),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"janosik.json\"",
                ),
            ],
            header,
        )
            .into_response());
    }
    let bytes = archive::estimate(&header, &source)?;
    if let Some(response) = shortfall(free(&state)?, bytes) {
        return Ok(response);
    }
    let profile = state.profile.clone();
    let (guard, permit) = tokio::task::spawn_blocking(move || {
        archive::pack(profile.root(), source, header, bytes).map(|file| (file, permit))
    })
    .await
    .map_err(|_| WriteError::FileIo)??;
    let file = tokio::fs::File::from_std(guard.reopen().map_err(|_| WriteError::FileIo)?);
    let stream = ReaderStream::new(file).map(move |chunk| {
        let _keep = (&guard, &permit);
        chunk
    });
    let mut response = (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"janosik.janosik\"",
            ),
        ],
        Body::from_stream(stream),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_LENGTH, bytes.into());
    Ok(response)
}

async fn stage(
    root: &std::path::Path,
    body: Body,
    len: u64,
) -> Result<(tempfile::NamedTempFile, String), WriteError> {
    let guard = media::scratch(root)?;
    let mut file = tokio::fs::File::from_std(guard.reopen().map_err(|_| WriteError::FileIo)?);
    let mut stream = body.into_data_stream();
    let mut hash = Sha256::new();
    let mut remaining = len;
    while let Some(chunk) = stream.try_next().await.map_err(|_| WriteError::Invalid)? {
        remaining = remaining
            .checked_sub(chunk.len() as u64)
            .ok_or(WriteError::TooLarge)?;
        file.write_all(&chunk)
            .await
            .map_err(|_| WriteError::FileIo)?;
        hash.update(&chunk);
    }
    if remaining != 0 {
        return Err(WriteError::Invalid);
    }
    file.flush().await.map_err(|_| WriteError::FileIo)?;
    Ok((guard, hex::encode(hash.finalize())))
}

async fn read_json(body: Body, len: u64) -> Result<(Bytes, Envelope), WriteError> {
    let raw = tokio::time::timeout(
        Duration::from_secs(120),
        axum::body::to_bytes(body, len as usize),
    )
    .await
    .map_err(|_| WriteError::Busy)?
    .map_err(|_| WriteError::TooLarge)?;
    if raw.len() as u64 != len {
        return Err(WriteError::Invalid);
    }
    let data = serde_json::from_slice(&raw)
        .or_else(|_| {
            let encoded: String = serde_json::from_slice(&raw)?;
            serde_json::from_str(&encoded)
        })
        .map_err(|_| WriteError::Invalid)?;
    Ok((raw, data))
}

async fn import(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Extension(slot): Extension<Arc<Semaphore>>,
    query: Result<Query<ImportFlags>, QueryRejection>,
    request: Request,
) -> Reply {
    owner(&principal)?;
    let Query(flags) = query.map_err(|_| WriteError::InvalidField("dryRun"))?;
    let preview = match flags.dry_run.as_deref() {
        Some("1" | "true") => true,
        None | Some("0" | "false") => false,
        _ => return Err(WriteError::InvalidField("dryRun")),
    };
    let key = if preview {
        None
    } else {
        idempotency_key(request.headers())?
    };
    let mime = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim);
    let local = match mime {
        Some("application/json") => false,
        Some("application/octet-stream") if !preview => true,
        _ => return Err(WriteError::InvalidField("content-type")),
    };
    let len = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .or_else(|| request.body().size_hint().exact())
        .ok_or(WriteError::InvalidField("content-length"))?;
    let max = if local {
        MAX_ARCHIVE
    } else {
        MAX_MANIFEST as u64
    };
    if len > max {
        return Err(WriteError::TooLarge);
    }
    let permit = slot.try_acquire_owned().map_err(|_| WriteError::Busy)?;
    if preview {
        let (_, data) = read_json(request.into_body(), len).await?;
        return Ok(([(header::CACHE_CONTROL, "no-store")], Json(data.preview()?)).into_response());
    }
    // Include the staged source, new names, regenerated thumbnails and WAL.
    if let Some(response) = shortfall(free(&state)?, len * 2 + len.min(MAX_MANIFEST as u64) * 4) {
        return Ok(response);
    }
    let body = request.into_body();
    let (bundle, stored, guards, digest, _permit) = if local {
        let root = state.profile.root().to_owned();
        let (file, digest) =
            tokio::time::timeout(Duration::from_secs(120), stage(&root, body, len))
                .await
                .map_err(|_| WriteError::Busy)??;
        let profile = state.profile.clone();
        tokio::task::spawn_blocking(move || {
            archive::unpack(profile.root(), file, len)
                .map(|(bundle, stored, guards)| (bundle, stored, guards, digest, permit))
        })
        .await
        .map_err(|_| WriteError::FileIo)??
    } else {
        let (raw, data) = read_json(body, len).await?;
        (
            Bundle {
                data,
                attachments: vec![],
                comments: vec![],
            },
            vec![],
            vec![],
            hex::encode(Sha256::digest(&raw)),
            permit,
        )
    };
    let request = Import {
        actor: principal.actor(),
        data: bundle.data,
        files: stored,
        comments: bundle.comments,
        key,
        digest,
    };
    let receipt = state
        .profile
        .writer()
        .submit_transfer(request, guards)
        .await?;
    let id = receipt.response["id"].as_str().ok_or(WriteError::Corrupt)?;
    let mut snap = snapshot(&state, &principal, id).await?;
    let board = aggregate(&mut snap.tx, id, false).await?;
    snap.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(vec![board]),
    )
        .into_response())
}
