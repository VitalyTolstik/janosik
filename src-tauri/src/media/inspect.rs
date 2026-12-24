//! Attachment types come from the already-open upload, never a client path.
mod containers;
mod signatures;
#[cfg(test)]
mod tests;
mod text;
mod thumbnail;

use super::MAX_BYTES;
use crate::db::writer::WriteError;
use std::{
    fs::File,
    io::{Read, Seek},
};

const INVALID: WriteError = WriteError::InvalidField("file");

#[derive(Debug)]
pub(crate) struct Inspected {
    pub mime: &'static str,
    pub extension: &'static str,
    pub family: &'static str,
    pub thumbnail: Option<Vec<u8>>,
}

/// Check the exact canonical type when resolving a stored name for download.
pub(crate) fn extension(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        "image/heic" => "heic",
        "video/mp4" => "mp4",
        "video/quicktime" => "mov",
        "video/webm" => "webm",
        "audio/mpeg" => "mp3",
        "audio/mp4" => "m4a",
        "audio/ogg" => "ogg",
        "audio/wav" => "wav",
        "text/plain" => "txt",
        "application/json" => "json",
        "application/pdf" => "pdf",
        "application/rtf" => "rtf",
        "application/zip" => "zip",
        "application/gzip" => "gz",
        "application/x-7z-compressed" => "7z",
        "application/x-tar" => "tar",
        "application/msword" => "doc",
        "application/vnd.ms-excel" => "xls",
        "application/vnd.ms-powerpoint" => "ppt",
        _ => return None,
    })
}

fn family(mime: &str) -> &'static str {
    match mime {
        m if m.starts_with("image/") => "image",
        m if m.starts_with("video/") => "video",
        "application/pdf" => "pdf",
        "text/plain"
        | "application/rtf"
        | "application/msword"
        | "application/vnd.ms-excel"
        | "application/vnd.ms-powerpoint" => "document",
        _ => "other",
    }
}

fn header(file: &mut File) -> Result<(Vec<u8>, u64), WriteError> {
    let metadata = file.metadata().map_err(|_| WriteError::FileIo)?;
    let len = metadata.len();
    if len > MAX_BYTES {
        return Err(WriteError::TooLarge);
    }
    if !metadata.is_file() || len == 0 {
        return Err(INVALID);
    }
    let mut prefix = vec![0; len.min(4096) as usize];
    file.rewind().map_err(|_| WriteError::FileIo)?;
    file.read_exact(&mut prefix)
        .map_err(|_| WriteError::FileIo)?;
    file.rewind().map_err(|_| WriteError::FileIo)?;
    Ok((prefix, len))
}

pub(crate) fn inspect(file: &mut File, declared: &str) -> Result<Inspected, WriteError> {
    let (prefix, len) = header(file)?;
    let declared = signatures::allowed(declared)?;
    let mime = match signatures::sniff(file, &prefix, len, &declared)? {
        Some(mime) => mime,
        None => text::validate(file, &declared)?,
    };
    if mime == "image/webp" && prefix.get(12..16) == Some(b"VP8X") {
        thumbnail::check_webp_frames(file, len)?;
        file.rewind().map_err(|_| WriteError::FileIo)?;
    }
    Ok(Inspected {
        mime,
        extension: extension(mime).ok_or(INVALID)?,
        family: family(mime),
        thumbnail: thumbnail::generate(file, mime)?,
    })
}

/// A stored attachment can change on disk. Check its signature without
/// invoking any decoder on the IPC or download paths.
fn verify(file: &mut File, expected: &str, required: &str) -> Result<(), WriteError> {
    let (prefix, len) = header(file)?;
    let mime = signatures::sniff(file, &prefix, len, expected)?.ok_or(INVALID)?;
    if mime != expected || family(mime) != required {
        return Err(INVALID);
    }
    Ok(())
}

pub(crate) fn inspect_image_header(file: &mut File, expected: &str) -> Result<(), WriteError> {
    verify(file, expected, "image")
}

pub(super) fn valid_thumbnail(bytes: &[u8]) -> bool {
    thumbnail::decode(std::io::Cursor::new(bytes), image::ImageFormat::Png).is_ok()
}

pub(crate) fn inspect_video(file: &mut File, expected: &str) -> Result<&'static str, WriteError> {
    verify(file, expected, "video")?;
    extension(expected).ok_or(INVALID)
}

#[cfg(test)]
pub(crate) fn video_fixture() -> Vec<u8> {
    b"\0\0\0\x14ftypisom\0\0\0\0mp42\0\0\0\x08free\0\0\0\x0cmdatdata".to_vec()
}
