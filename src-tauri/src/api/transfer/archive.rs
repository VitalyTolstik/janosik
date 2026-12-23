//! Local copy format v1: eight magic bytes, a big-endian u64 length,
//! UTF-8 JSON, consecutive raw files in manifest order, then SHA-256 of
//! everything before the digest. No path, link or compression semantics.
use super::*;
use sha2::{Digest, Sha256};
use std::io::{self, Read, Seek, Write};
use std::path::Path as FsPath;
use tempfile::NamedTempFile;

const MAGIC: &[u8; 8] = b"JNSK\x00\x01\r\n";
const LEN: u64 = 16;
const FOOTER: u64 = 32;

fn total(header: usize, files: &[Attachment]) -> Result<u64, WriteError> {
    if header > MAX_MANIFEST || files.len() > MAX_FILES {
        return Err(WriteError::TooLarge);
    }
    let mut total = LEN + header as u64 + FOOTER;
    let mut ids = std::collections::BTreeSet::new();
    for file in files {
        if file.id.is_empty()
            || file.id.len() > 128
            || !file
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            || !ids.insert(&file.id)
            || file.file_name.trim().is_empty()
            || file.file_name.len() > 1024
            || file.file_name.contains(['/', '\\', ':'])
            || file.file_name.chars().any(char::is_control)
            || file.is_inline && file.description_embed
            || !(1..=media::MAX_BYTES as i64).contains(&file.size_bytes)
        {
            return Err(WriteError::InvalidField("attachments"));
        }
        total += file.size_bytes as u64;
        if total > MAX_ARCHIVE {
            return Err(WriteError::TooLarge);
        }
    }
    Ok(total)
}

fn digest(file: &mut NamedTempFile, len: u64) -> Result<[u8; 32], WriteError> {
    file.rewind().map_err(|_| WriteError::FileIo)?;
    let mut hash = Sha256::new();
    let mut input = file.as_file_mut().take(len);
    let mut buf = vec![0; 64 * 1024];
    while input.limit() > 0 {
        let n = input.read(&mut buf).map_err(|_| WriteError::FileIo)?;
        if n == 0 {
            return Err(WriteError::Invalid);
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize().into())
}

pub(super) fn estimate(header: &[u8], source: &source::Source) -> Result<u64, WriteError> {
    total(header.len(), &source.bundle.attachments)
}

pub(super) fn pack(
    root: &FsPath,
    source: source::Source,
    header: Vec<u8>,
    len: u64,
) -> Result<NamedTempFile, WriteError> {
    let mut out = media::scratch(root)?;
    out.write_all(MAGIC)
        .and_then(|_| out.write_all(&(header.len() as u64).to_be_bytes()))
        .and_then(|_| out.write_all(&header))
        .map_err(|_| WriteError::FileIo)?;
    for (name, file) in source.names.iter().zip(source.bundle.attachments) {
        let input = media::open_content(root, name, &file.mime_type, Some(file.size_bytes))?;
        let copied = io::copy(&mut input.take(file.size_bytes as u64), &mut out)
            .map_err(|_| WriteError::FileIo)?;
        if copied != file.size_bytes as u64 {
            return Err(WriteError::FileIo);
        }
    }
    let footer = digest(&mut out, len - FOOTER)?;
    out.write_all(&footer)
        .and_then(|_| out.rewind())
        .map_err(|_| WriteError::FileIo)?;
    Ok(out)
}

pub(super) fn unpack(
    root: &FsPath,
    mut src: NamedTempFile,
    len: u64,
) -> Result<(Bundle, Vec<Stored>, Vec<media::Published>), WriteError> {
    if !(LEN + FOOTER..=MAX_ARCHIVE).contains(&len) {
        return Err(WriteError::Invalid);
    }
    let hash = digest(&mut src, len - FOOTER)?;
    let mut footer = [0; 32];
    src.read_exact(&mut footer)
        .map_err(|_| WriteError::Invalid)?;
    if footer != hash {
        return Err(WriteError::InvalidField("checksum"));
    }
    src.rewind().map_err(|_| WriteError::FileIo)?;
    let mut magic = [0; 8];
    let mut size = [0; 8];
    src.read_exact(&mut magic)
        .and_then(|_| src.read_exact(&mut size))
        .map_err(|_| WriteError::Invalid)?;
    let size = u64::from_be_bytes(size);
    if &magic != MAGIC || size > MAX_MANIFEST as u64 || size > len - LEN - FOOTER {
        return Err(WriteError::Invalid);
    }
    let mut header = vec![0; size as usize];
    src.read_exact(&mut header)
        .map_err(|_| WriteError::Invalid)?;
    let mut bundle: Bundle = serde_json::from_slice(&header).map_err(|_| WriteError::Invalid)?;
    if total(header.len(), &bundle.attachments)? != len {
        return Err(WriteError::Invalid);
    }
    let mut files = Vec::new();
    let mut guards = Vec::new();
    for original in bundle.attachments.drain(..) {
        let mut file = media::scratch(root)?;
        let mut part = src.as_file_mut().take(original.size_bytes as u64);
        let copied = io::copy(&mut part, &mut file).map_err(|_| WriteError::FileIo)?;
        if copied != original.size_bytes as u64 {
            return Err(WriteError::Invalid);
        }
        file.rewind().map_err(|_| WriteError::FileIo)?;
        let facts = media::inspect::inspect(file.as_file_mut(), &original.mime_type)?;
        if facts.mime != original.mime_type {
            return Err(WriteError::InvalidField("mimeType"));
        }
        let stored = media::Published::store(root, file, &facts)?;
        files.push(Stored {
            original,
            name: stored.name().to_owned(),
            thumbnail: stored.thumbnail().map(str::to_owned),
            family: facts.family.to_owned(),
        });
        guards.push(stored);
    }
    Ok((bundle, files, guards))
}
