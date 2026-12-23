use super::*;
use image::{DynamicImage, ImageFormat};
use std::io::{Cursor, Write};

fn upload(bytes: &[u8]) -> File {
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(bytes).unwrap();
    file
}

fn invalid(bytes: &[u8], declared: &str) {
    assert!(
        matches!(
            inspect(&mut upload(bytes), declared),
            Err(WriteError::InvalidField("file"))
        ),
        "unexpected result for {declared}"
    );
}

#[test]
fn allowed_declarations_cannot_override_the_bytes_or_choose_the_extension() {
    for (format, mime, ext) in [
        (ImageFormat::Png, "image/png", "png"),
        (ImageFormat::Jpeg, "image/jpeg", "jpg"),
        (ImageFormat::WebP, "image/webp", "webp"),
        (ImageFormat::Gif, "image/gif", "gif"),
        (ImageFormat::Bmp, "image/bmp", "bmp"),
    ] {
        let mut file = upload(&[]);
        DynamicImage::new_rgb8(640, 120)
            .write_to(&mut file, format)
            .unwrap();
        let item = inspect(&mut file, "application/pdf").unwrap();
        assert_eq!(
            (item.mime, item.extension, item.family),
            (mime, ext, "image")
        );
        let bytes = item.thumbnail.unwrap();
        assert!(bytes.len() <= 512 * 1024);
        let thumb = image::load_from_memory_with_format(&bytes, ImageFormat::Png).unwrap();
        assert_eq!((thumb.width(), thumb.height()), (320, 60));
        inspect_image_header(&mut file, mime).unwrap();
        inspect_image_header(&mut upload(&bytes), "image/png").unwrap();
        assert!(inspect_image_header(&mut upload(&bytes), "image/jpeg").is_err());
        assert!(inspect_video(&mut file, "video/mp4").is_err());
    }
}

#[test]
fn rejects_truncated_images_and_oversized_canvas_even_with_a_tiny_frame() {
    invalid(b"\x89PNG\r\n\x1a\n", "image/png");
    invalid(b"\xff\xd8\xff", "image/jpeg");
    invalid(b"RIFF\0\0\0\0WEBP", "image/webp");
    let mut gif = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(1, 1)
        .write_to(&mut gif, ImageFormat::Gif)
        .unwrap();
    let mut bytes = gif.into_inner();
    for (width, height) in [(8193u16, 1u16), (1, 8193), (4097, 4096)] {
        bytes[6..8].copy_from_slice(&width.to_le_bytes());
        bytes[8..10].copy_from_slice(&height.to_le_bytes());
        invalid(&bytes, "image/gif");
    }
}

#[test]
fn extended_webp_checks_the_frame_independently_of_the_canvas() {
    let mut data = b"RIFF\x40\0\0\0WEBPVP8X\x0a\0\0\0".to_vec();
    data.extend_from_slice(&[0; 10]);
    data.extend_from_slice(b"ANMF\x22\0\0\0");
    data.extend_from_slice(&[0; 16]);
    data.extend_from_slice(b"VP8 \x0a\0\0\0\0\0\0\x9d\x01\x2a\x01\0\x01\0");
    let len = data.len();
    thumbnail::check_webp_frames(&mut upload(&data), len as u64).unwrap();
    data[len - 4..len - 2].copy_from_slice(&8193u16.to_le_bytes());
    assert!(thumbnail::check_webp_frames(&mut upload(&data), len as u64).is_err());
}

#[test]
fn video_open_checks_the_current_container_and_exact_stored_mime() {
    let mut bytes = video_fixture();
    for (brand, mime, ext, family) in [
        (b"isom", "video/mp4", "mp4", "video"),
        (b"qt  ", "video/quicktime", "mov", "video"),
        (b"M4A ", "audio/mp4", "m4a", "other"),
        (b"avif", "image/avif", "avif", "image"),
        (b"heic", "image/heic", "heic", "image"),
    ] {
        bytes[8..12].copy_from_slice(brand);
        let mut file = upload(&bytes);
        let item = inspect(&mut file, "video/mp4").unwrap();
        assert_eq!(
            (item.mime, item.extension, item.family),
            (mime, ext, family)
        );
        assert!(item.thumbnail.is_none());
        assert_eq!(
            inspect_video(&mut file, mime).ok(),
            (family == "video").then_some(ext)
        );
        assert_eq!(
            inspect_video(&mut file, "video/mp4").is_ok(),
            mime == "video/mp4"
        );
        assert_eq!(
            inspect_image_header(&mut file, mime).is_ok(),
            family == "image"
        );
    }
    let mut bytes = video_fixture();
    invalid(&bytes[..12], "video/mp4");
    invalid(&bytes[..28], "video/mp4");
    bytes[28..32].copy_from_slice(&u32::MAX.to_be_bytes());
    invalid(&bytes, "video/mp4");
    assert!(inspect_video(&mut upload(&bytes), "video/mp4").is_err());
    let webm = b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff\xec\x80";
    let mut file = upload(webm);
    assert_eq!(inspect_video(&mut file, "video/webm").unwrap(), "webm");
    assert!(inspect_video(&mut file, "video/quicktime").is_err());
    invalid(&webm[..11], "video/webm");
    invalid(
        b"\x1a\x45\xdf\xa3\x8b\x42\x82\x88matroska\x18\x53\x80\x67\xff\xec\x80",
        "video/webm",
    );
    invalid(b"\x1a\x45\xdf\xa3\xff", "video/webm");
}

#[test]
fn text_validation_checks_every_chunk_and_json_grammar() {
    let mut bytes = vec![b'a'; 16 * 1024 - 1];
    bytes.extend_from_slice("💡\tДанные\r\n".as_bytes());
    let item = inspect(&mut upload(&bytes), "text/plain; charset=UTF-8").unwrap();
    assert_eq!(
        (item.mime, item.extension, item.family),
        ("text/plain", "txt", "document")
    );
    assert!(item.thumbnail.is_none());
    for suffix in [b"\0".as_slice(), b"\x01", b"\x7f", b"\xff", b"\xe2\x82"] {
        invalid(&[bytes.as_slice(), suffix].concat(), "text/plain");
    }
    for body in [
        "<html>bad",
        "\u{feff} \n<SVG onload='x'>",
        "#!/bin/sh",
        "<?xml version='1'?>",
        "<script>",
    ] {
        invalid(body.as_bytes(), "text/plain");
        invalid(body.as_bytes(), "image/png");
    }
    let json = br#"{"text":"[\"{","value":[2,null]}"#;
    let item = inspect(&mut upload(json), "application/json").unwrap();
    assert_eq!((item.extension, item.family), ("json", "other"));
    invalid(b"[1,]", "application/json");
    invalid(b"{} {}", "application/json");
    invalid(b"\"\xff\"", "application/json");
    invalid(
        format!("{}{}", "[".repeat(129), "]".repeat(129)).as_bytes(),
        "application/json",
    );
}

#[test]
fn file_limit_and_declaration_checks_precede_type_detection() {
    let mut file = upload(b"%PDF-1.7\n");
    file.set_len(MAX_BYTES).unwrap();
    let item = inspect(&mut file, "application/pdf").unwrap();
    assert_eq!((item.extension, item.family), ("pdf", "pdf"));
    file.set_len(MAX_BYTES + 1).unwrap();
    assert!(matches!(
        inspect(&mut file, "application/octet-stream"),
        Err(WriteError::TooLarge)
    ));
    invalid(&[], "text/plain");
    for mime in [
        "",
        "application/octet-stream",
        "application/javascript",
        "image/svg+xml",
        "text/html",
        "text/plain\r\nx-header: test",
        "video/../../run",
        "text/plain; charset=utf-16",
    ] {
        invalid(&video_fixture(), mime);
        assert!(extension(mime).is_none());
    }
}

#[test]
fn archives_audio_and_legacy_documents_require_a_matching_signature() {
    for (bytes, mime, ext) in [
        (b"RIFF\x10\0\0\0WAVE".as_slice(), "audio/wav", "wav"),
        (b"ID3\x04\0\0\0\0\0\0", "audio/mpeg", "mp3"),
        (b"OggS\0", "audio/ogg", "ogg"),
        (b"\x1f\x8b\x08", "application/gzip", "gz"),
        (b"7z\xbc\xaf\x27\x1c", "application/x-7z-compressed", "7z"),
        (b"{\\rtf1}", "application/rtf", "rtf"),
        (
            b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1",
            "application/msword",
            "doc",
        ),
    ] {
        let item = inspect(&mut upload(bytes), mime).unwrap();
        assert_eq!((item.mime, item.extension), (mime, ext));
        assert!(item.thumbnail.is_none());
        invalid(b"no signature", mime);
    }
    let mut tar = [0; 512];
    tar[257..262].copy_from_slice(b"ustar");
    assert_eq!(
        inspect(&mut upload(&tar), "application/x-tar")
            .unwrap()
            .extension,
        "tar"
    );
    invalid(&tar, "application/msword");
    let item = inspect(
        &mut upload(b"PK\x03\x04rest"),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    .unwrap();
    assert_eq!((item.mime, item.extension), ("application/zip", "zip"));
}
