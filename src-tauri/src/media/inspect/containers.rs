//! Check container signatures and bounded structural markers. Never decode a
//! video or audio track, execute a probe, or read the media payload into RAM.
use super::{File, Read, Seek, WriteError, INVALID};
use std::io::SeekFrom;

pub(super) fn iso(file: &mut File, head: &[u8], len: u64) -> Result<&'static str, WriteError> {
    let start = u32::from_be_bytes(head[..4].try_into().map_err(|_| INVALID)?) as u64;
    if start < 16 || start > head.len() as u64 || !start.is_multiple_of(4) {
        return Err(INVALID);
    }
    let mime = match &head[8..12] {
        b"qt  " => "video/quicktime",
        b"isom" | b"iso2" | b"mp41" | b"mp42" | b"avc1" | b"dash" | b"M4V " => "video/mp4",
        b"M4A " => "audio/mp4",
        b"avif" | b"avis" => "image/avif",
        b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" => "image/heic",
        _ => return Err(INVALID),
    };

    // Skip metadata by its declared length. Limit seeks even on a file full
    // of tiny boxes. HEIF images can store their data inside a meta box.
    let mut offset = start;
    for _ in 0..1024 {
        if len - offset < 8 {
            break;
        }
        let mut header = [0; 8];
        file.seek(SeekFrom::Start(offset))
            .map_err(|_| WriteError::FileIo)?;
        file.read_exact(&mut header)
            .map_err(|_| WriteError::FileIo)?;
        let (size, header_size) =
            match u32::from_be_bytes(header[..4].try_into().map_err(|_| INVALID)?) {
                0 => (len - offset, 8),
                1 if len - offset >= 16 => {
                    let mut extended = [0; 8];
                    file.read_exact(&mut extended)
                        .map_err(|_| WriteError::FileIo)?;
                    (u64::from_be_bytes(extended), 16)
                }
                n => (u64::from(n), 8),
            };
        if size < header_size || size > len - offset {
            return Err(INVALID);
        }
        let kind = &header[4..];
        if size > header_size
            && (kind == b"mdat" || (mime.starts_with("image/") && kind == b"meta"))
        {
            return Ok(mime);
        }
        offset += size;
    }
    Err(INVALID)
}

/// Read an EBML variable-length integer, stripping the leading length bit.
/// All value bits set denotes an unknown size in a streaming container.
fn vint(input: &mut &[u8]) -> Result<(u64, bool), WriteError> {
    let first = *input.first().ok_or(INVALID)?;
    if first == 0 {
        return Err(INVALID);
    }
    let width = first.leading_zeros() as usize + 1;
    let (bytes, rest) = input.split_at_checked(width).ok_or(INVALID)?;
    *input = rest;
    let mask = (1u64 << (width * 7)) - 1;
    let value = bytes.iter().fold(0u64, |v, &b| (v << 8) | u64::from(b)) & mask;
    Ok((value, value == mask))
}

pub(super) fn webm(head: &[u8], len: u64) -> Result<(), WriteError> {
    let mut input = &head[4..];
    let (header_size, unknown) = vint(&mut input)?;
    if unknown || header_size > input.len() as u64 {
        return Err(INVALID);
    }
    let (mut fields, rest) = input.split_at(header_size as usize);
    let mut webm = false;
    while !fields.is_empty() {
        let is_type = fields.starts_with(b"\x42\x82");
        vint(&mut fields)?;
        let (size, unknown) = vint(&mut fields)?;
        if unknown || size > fields.len() as u64 {
            return Err(INVALID);
        }
        let (value, next) = fields.split_at(size as usize);
        if is_type {
            if webm || value != b"webm" {
                return Err(INVALID);
            }
            webm = true;
        }
        fields = next;
    }
    let mut segment = rest.strip_prefix(b"\x18\x53\x80\x67").ok_or(INVALID)?;
    let (size, unknown) = vint(&mut segment)?;
    let available = len - (head.len() - segment.len()) as u64;
    if !webm || available == 0 || (!unknown && (size == 0 || size > available)) {
        return Err(INVALID);
    }
    Ok(())
}
