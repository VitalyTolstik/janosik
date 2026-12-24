use super::{File, WriteError, INVALID};
use image::{
    codecs::png::PngEncoder, DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader,
    Limits,
};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const MAX_DECODED: u64 = 64 * 1024 * 1024;
const THUMB_SIDE: u32 = 320;

fn dimensions(width: u32, height: u32) -> Result<(), WriteError> {
    let pixels = u64::from(width) * u64::from(height);
    if width > MAX_SIDE || height > MAX_SIDE || !(1..=MAX_PIXELS).contains(&pixels) {
        return Err(INVALID);
    }
    Ok(())
}

/// Extended WebP stores canvas and frame dimensions separately. Check the
/// compressed frames before decoding. ANMF contains one level of RIFF chunks.
pub(super) fn check_webp_frames(file: &mut File, len: u64) -> Result<(), WriteError> {
    let mut offset = 12;
    let mut frame_end = None;
    for _ in 0..4096 {
        if offset == len {
            return Ok(());
        }
        if frame_end == Some(offset) {
            frame_end = None;
        }
        let end = frame_end.unwrap_or(len);
        let mut header = [0; 18];
        let count = end.saturating_sub(offset).min(header.len() as u64) as usize;
        if count < 8 {
            return Err(INVALID);
        }
        file.seek(SeekFrom::Start(offset))
            .map_err(|_| WriteError::FileIo)?;
        file.read_exact(&mut header[..count])
            .map_err(|_| WriteError::FileIo)?;
        let size = u32::from_le_bytes(header[4..8].try_into().map_err(|_| INVALID)?) as u64;
        let next = offset + 8 + size + size % 2;
        if next > end {
            return Err(INVALID);
        }
        match &header[..4] {
            b"ANMF" if frame_end.is_none() && size >= 24 => {
                frame_end = Some(next);
                offset += 8 + 16;
                continue;
            }
            b"VP8 " if size >= 10 => {
                let width = u16::from_le_bytes([header[14], header[15]]) & 0x3fff;
                let height = u16::from_le_bytes([header[16], header[17]]) & 0x3fff;
                dimensions(width.into(), height.into())?;
            }
            b"VP8L" if size >= 5 => {
                let bits = u32::from_le_bytes(header[9..13].try_into().map_err(|_| INVALID)?);
                dimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)?;
            }
            b"ANMF" | b"VP8 " | b"VP8L" => return Err(INVALID),
            _ => {}
        }
        offset = next;
    }
    Err(INVALID)
}

/// Read only the first frame and encode a fresh PNG without source metadata.
pub(super) fn generate(file: &mut File, mime: &str) -> Result<Option<Vec<u8>>, WriteError> {
    let format = match mime {
        "image/png" => ImageFormat::Png,
        "image/jpeg" => ImageFormat::Jpeg,
        "image/gif" => ImageFormat::Gif,
        "image/webp" => ImageFormat::WebP,
        "image/bmp" => ImageFormat::Bmp,
        _ => return Ok(None),
    };
    let source = decode(BufReader::new(file), format)?;
    let scaled = source
        .thumbnail(
            source.width().min(THUMB_SIDE),
            source.height().min(THUMB_SIDE),
        )
        .into_rgba8();
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(
            &scaled,
            scaled.width(),
            scaled.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|_| WriteError::Corrupt)?;
    Ok(Some(png))
}

pub(super) fn decode<R: BufRead + Seek>(
    source: R,
    format: ImageFormat,
) -> Result<DynamicImage, WriteError> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_DECODED);
    let mut reader = ImageReader::with_format(source, format);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(|_| INVALID)?;
    let (width, height) = decoder.dimensions();
    dimensions(width, height)?;
    // max_alloc alone is advisory for some codecs. Charge the exact output
    // buffer before allocation and leave only the balance for the decoder.
    limits.reserve(decoder.total_bytes()).map_err(|_| INVALID)?;
    decoder.set_limits(limits).map_err(|_| INVALID)?;
    DynamicImage::from_decoder(decoder).map_err(|_| INVALID)
}
