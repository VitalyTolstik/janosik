use super::{containers, extension, File, WriteError, INVALID};

/// Multipart types are hints. Narrow aliases can admit a file, but only
/// canonical types with a server-selected extension may be persisted.
pub(super) fn allowed(declared: &str) -> Result<String, WriteError> {
    if declared.len() > 160 || declared.bytes().any(|b| b.is_ascii_control()) {
        return Err(INVALID);
    }
    let value = declared.trim().to_ascii_lowercase();
    let mime = match value.split_once(';') {
        Some((mime, param))
            if matches!(mime.trim(), "text/plain" | "application/json")
                && matches!(
                    param.trim(),
                    "charset=utf-8" | "charset=\"utf-8\"" | "charset=us-ascii"
                ) =>
        {
            mime.trim()
        }
        Some(_) => return Err(INVALID),
        None => &value,
    };
    if extension(mime).is_none()
        && !matches!(
            mime,
            "audio/mp3"
                | "audio/x-wav"
                | "audio/x-m4a"
                | "video/x-m4v"
                | "application/x-zip-compressed"
                | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        )
    {
        return Err(INVALID);
    }
    Ok(mime.to_owned())
}

pub(super) fn sniff(
    file: &mut File,
    head: &[u8],
    len: u64,
    declared: &str,
) -> Result<Option<&'static str>, WriteError> {
    let starts = |magic: &[u8]| head.starts_with(magic);
    Ok(Some(match head {
        _ if starts(b"\x89PNG\r\n\x1a\n") => "image/png",
        _ if starts(b"\xff\xd8\xff") => "image/jpeg",
        _ if starts(b"GIF87a") || starts(b"GIF89a") => "image/gif",
        _ if starts(b"BM") => "image/bmp",
        _ if starts(b"RIFF") => match head.get(8..12) {
            Some(b"WEBP") => "image/webp",
            Some(b"WAVE") => "audio/wav",
            _ => return Err(INVALID),
        },
        _ if starts(b"\x1a\x45\xdf\xa3") => {
            containers::webm(head, len)?;
            "video/webm"
        }
        _ if head.get(4..8) == Some(b"ftyp") => containers::iso(file, head, len)?,
        _ if starts(b"OggS\0") => "audio/ogg",
        _ if starts(b"ID3") && head.len() >= 10 && (2..=4).contains(&head[3]) => "audio/mpeg",
        [0xff, version, rate, _, ..]
            if version & 0xe0 == 0xe0
                && version & 0x18 != 0x08
                && version & 6 != 0
                && rate & 0xf0 != 0xf0
                && rate & 0x0c != 0x0c =>
        {
            "audio/mpeg"
        }
        _ if starts(b"%PDF-") => "application/pdf",
        _ if starts(b"{\\rtf") => "application/rtf",
        _ if starts(b"PK\x03\x04") || starts(b"PK\x05\x06") => "application/zip",
        _ if starts(b"\x1f\x8b\x08") => "application/gzip",
        _ if starts(b"7z\xbc\xaf\x27\x1c") => "application/x-7z-compressed",
        _ if declared == "application/x-tar"
            && len >= 512
            && head.get(257..262) == Some(b"ustar") =>
        {
            "application/x-tar"
        }
        _ if starts(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") => match declared {
            "application/msword" => "application/msword",
            "application/vnd.ms-excel" => "application/vnd.ms-excel",
            "application/vnd.ms-powerpoint" => "application/vnd.ms-powerpoint",
            _ => return Err(INVALID),
        },
        _ => return Ok(None),
    }))
}
