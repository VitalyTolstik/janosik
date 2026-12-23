use crate::{
    api::{
        access_tests::{value, Site},
        reads::tests::get,
    },
    media::inspect::video_fixture,
};
use axum::{
    body::{to_bytes, Body},
    http::{header::*, Method, Request},
};
use futures_util::TryStreamExt;
use image::{DynamicImage, ImageFormat};
use serde_json::json;
use std::{fs, io::Cursor, path::Path, time::Duration};
use tempfile::tempdir;
use tokio::time::timeout;

type Test = Result<(), Box<dyn std::error::Error>>;
const LIST: &str = "cards/k/attachments";
const VIDEO: &str = "attachments/video/content";
const PREVIEW: &str = "attachments/photo/thumbnail";
const MOVIE: &str = "jd-abcdefghijklmnopqrstuvwx.mp4";
const PHOTO: &str = "jd-zbcdefghijklmnopqrstuvwx.jpg";
const THUMB: &str = "jd-zbcdefghijklmnopqrstuvwx.thumb.png";

fn image_bytes(format: ImageFormat) -> Vec<u8> {
    let mut dst = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(4, 3)
        .write_to(&mut dst, format)
        .unwrap();
    dst.into_inner()
}

async fn fixture(base: &Path) -> Result<Site, Box<dyn std::error::Error>> {
    let site = Site::new(base).await;
    let uploads = site.profile.root().join("uploads");
    let movie = video_fixture();
    let photo = image_bytes(ImageFormat::Jpeg);
    fs::write(uploads.join(MOVIE), &movie)?;
    fs::write(uploads.join(PHOTO), &photo)?;
    fs::write(uploads.join(THUMB), image_bytes(ImageFormat::Png))?;
    sqlx::raw_sql(
        "INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT 'k',id,'Card',0,1,'[]','[]' FROM [Column] WHERE position=0;
         INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('away','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','away','Other card',0,1,'[]','[]');",
    ).execute(&site.profile.pool).await?;
    sqlx::query(
        "WITH files(key,title,storage,mime,bytes,at) AS (VALUES
            ('video','Demo.mp4',?1,'video/mp4',?2,200),
            ('photo','Photo.jpg',?3,'image/jpeg',?4,100),
            ('inline','Embedded','inline','image/png',1,300),
            ('detached','Draft','draft','image/png',1,400),
            ('deleted','Gone','gone','image/png',1,500),
            ('foreign','Private','private','image/png',1,600),
            ('mismatch','Wrong board','wrong','image/png',1,700))
         INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,
           uploadedByTokenId,uploadedBySessionId,isInline,descriptionEmbed,descriptionDetached,
           thumbnailName,deletedAt,createdAt)
         SELECT key,iif(key='foreign','foreign','k'),iif(key IN ('foreign','mismatch'),'outside',t.boardId),
           title,storage,mime,bytes,t.userId,iif(key='video','token',NULL),iif(key='video','session',NULL),
           key='inline',key='detached',key='detached',iif(key='photo',?5,NULL),iif(key='deleted',600,NULL),at
         FROM files,ApiToken t",
    )
    .bind(MOVIE).bind(movie.len() as i64).bind(PHOTO).bind(photo.len() as i64).bind(THUMB)
    .execute(&site.profile.pool).await?;
    Ok(site)
}

#[tokio::test]
async fn lists_share_the_live_upload_budget_and_keep_storage_names_private() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let res = s.send(get(s.agent(), LIST)).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["x-attachment-count"], "4");
    let tag = res.headers()[ETAG].clone();
    let list = value(res).await;
    assert_eq!(
        list,
        json!([
            {"id":"video","cardId":"k","fileName":"Demo.mp4","mimeType":"video/mp4",
             "sizeBytes":video_fixture().len(),"uploadedById":s.profile.owner_id(),
             "uploadedByTokenId":"token","uploadedBySessionId":"session","transcodeStatus":"none",
             "hasThumbnail":false,"hasPoster":false,"createdAt":200},
            {"id":"photo","cardId":"k","fileName":"Photo.jpg","mimeType":"image/jpeg",
             "sizeBytes":image_bytes(ImageFormat::Jpeg).len(),"uploadedById":s.profile.owner_id(),
             "uploadedByTokenId":null,"uploadedBySessionId":null,"transcodeStatus":"none",
             "hasThumbnail":true,"hasPoster":false,"createdAt":100}
        ])
    );
    let detached = s
        .send(get(s.owner(), "cards/k/attachments?detached=1"))
        .await;
    assert_eq!(detached.headers()["x-attachment-count"], "4");
    let drafts = value(detached).await;
    assert_eq!(drafts.as_array().unwrap().len(), 1);
    assert_eq!(drafts[0]["id"], "detached");
    sqlx::query("UPDATE Attachment SET deletedAt=700 WHERE id='inline'")
        .execute(&s.profile.pool)
        .await?;
    let mut same = get(s.owner(), LIST);
    same.headers_mut().insert(IF_NONE_MATCH, tag);
    let same = s.send(same).await;
    assert_eq!(same.status(), 304);
    assert_eq!(same.headers()["x-attachment-count"], "3");
    let context = s
        .send(get(s.agent(), "attachments/photo/board-context"))
        .await;
    assert_eq!(value(context).await, json!({"boardId":s.board}));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_foreign_board_row_cannot_consume_a_slot_or_inflate_the_visible_card_count() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    // The fixture has four live files and one mismatched row for card k.
    sqlx::raw_sql(
        "UPDATE ApiToken SET scopePreset='worker';
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<15)
         INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,isInline)
         SELECT 'extra-'||i,'k',boardId,'inline.png','inline-'||i,'image/png',1,userId,1
         FROM n,ApiToken",
    ).execute(&s.profile.pool).await?;
    let post = || {
        let mut req = s.agent();
        *req.uri_mut() = "/api/v1/cards/k/attachments".parse().unwrap();
        req.headers_mut().insert(
            CONTENT_TYPE,
            "multipart/form-data; boundary=jd".parse().unwrap(),
        );
        *req.body_mut() = Body::from(
            "--jd\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\nContent-Type: text/plain\r\n\r\nNote\r\n--jd--\r\n",
        );
        req
    };
    let before = s.send(get(s.agent(), LIST)).await;
    assert_eq!(before.headers()["x-attachment-count"], "19");
    assert_eq!(s.send(post()).await.status(), 201);
    let denied = s.send(post()).await;
    assert_eq!(denied.status(), 400);
    assert_eq!(value(denied).await["code"], "attachment_limit");
    let list = s.send(get(s.agent(), LIST)).await;
    assert_eq!(list.headers()["x-attachment-count"], "20");
    assert_eq!(value(list).await.as_array().unwrap().len(), 3);
    let count: i64 = sqlx::query_scalar("SELECT attachmentCount FROM Card WHERE id='k'")
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(count, 3);
    s.close().await;
    Ok(())
}

fn request_with_range(req: Request<Body>, path: &str, range: &str) -> Request<Body> {
    let mut req = get(req, path);
    req.headers_mut().insert(RANGE, range.parse().unwrap());
    req
}

#[tokio::test]
async fn video_stream_supports_full_partial_and_head_with_safe_download_headers() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let bytes = video_fixture();
    let size = bytes.len();
    sqlx::query("UPDATE Attachment SET fileName=? WHERE id='video'")
        .bind("../private\\é\r\n name'.exe")
        .execute(&s.profile.pool)
        .await?;
    let full = s.send(get(s.owner(), VIDEO)).await;
    assert_eq!(full.status(), 200);
    assert_eq!(full.headers()[CONTENT_TYPE], "video/mp4");
    assert_eq!(full.headers()[CONTENT_LENGTH], size.to_string());
    assert_eq!(full.headers()[CACHE_CONTROL], "private, no-store");
    assert_eq!(full.headers()[ACCEPT_RANGES], "bytes");
    assert_eq!(full.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        full.headers()[CONTENT_DISPOSITION],
        "attachment; filename*=UTF-8''%C3%A9%20name%27.mp4"
    );
    assert_eq!(to_bytes(full.into_body(), size).await?.as_ref(), bytes);
    for (range, start, end) in [
        ("bytes=0-0", 0, 0),
        ("bytes=4-7", 4, 7),
        ("bytes=8-", 8, size - 1),
        ("bytes=-4", size - 4, size - 1),
        ("bytes=-10000", 0, size - 1),
        ("bytes=3-99999999999999999999999999", 3, size - 1),
    ] {
        let res = s.send(request_with_range(s.agent(), VIDEO, range)).await;
        assert_eq!(res.status(), 206, "{range}");
        assert_eq!(
            res.headers()[CONTENT_RANGE],
            format!("bytes {start}-{end}/{size}")
        );
        assert_eq!(res.headers()[CONTENT_LENGTH], (end - start + 1).to_string());
        assert_eq!(
            to_bytes(res.into_body(), size).await?.as_ref(),
            &bytes[start..=end]
        );
    }
    let mut req = request_with_range(s.owner(), VIDEO, "bytes=4-7");
    *req.method_mut() = Method::HEAD;
    let head = s.send(req).await;
    assert_eq!(head.status(), 206);
    assert_eq!(head.headers()[CONTENT_LENGTH], "4");
    assert_eq!(head.headers()[CONTENT_RANGE], format!("bytes 4-7/{size}"));
    assert!(to_bytes(head.into_body(), 0).await?.is_empty());
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn malformed_and_unsatisfiable_ranges_never_send_file_bytes() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let size = video_fixture().len();
    for range in [
        "bytes=-0",
        "bytes=-",
        "items=0-1",
        "bytes=1-0",
        "bytes=0-1,2-3",
        "bytes=+1-",
        "bytes=2--3",
        "bytes=999999999999999999999999-",
        &format!("bytes={size}-"),
    ] {
        let res = s.send(request_with_range(s.owner(), VIDEO, range)).await;
        assert_eq!(res.status(), 416, "{range}");
        assert_eq!(res.headers()[CONTENT_RANGE], format!("bytes */{size}"));
        assert_eq!(res.headers()[CONTENT_LENGTH], "0");
        assert!(to_bytes(res.into_body(), 0).await?.is_empty());
    }
    let mut repeated = request_with_range(s.agent(), VIDEO, "bytes=1-2");
    repeated.headers_mut().append(RANGE, "bytes=3-4".parse()?);
    assert_eq!(s.send(repeated).await.status(), 416);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn thumbnail_uses_only_its_own_png_or_the_verified_original_image() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let uploads = s.profile.root().join("uploads");
    let preview = s.send(get(s.agent(), PREVIEW)).await;
    assert_eq!(preview.status(), 200);
    assert_eq!(preview.headers()[CONTENT_TYPE], "image/png");
    assert_eq!(preview.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
    let png = image_bytes(ImageFormat::Png);
    assert_eq!(
        to_bytes(preview.into_body(), png.len()).await?.as_ref(),
        png
    );
    for path in ["attachments/video/thumbnail", "attachments/video/poster"] {
        assert_eq!(s.send(get(s.owner(), path)).await.status(), 404);
    }

    fs::write(uploads.join(THUMB), vec![b'x'; png.len()])?;
    assert_eq!(s.send(get(s.agent(), PREVIEW)).await.status(), 404);
    let other = "jd-abcdefghijklmnopqrstuvwx.thumb.png";
    fs::write(uploads.join(other), &png)?;
    sqlx::query("UPDATE Attachment SET thumbnailName=? WHERE id IN ('video','photo')")
        .bind(other)
        .execute(&s.profile.pool)
        .await?;
    for path in [PREVIEW, "attachments/video/thumbnail"] {
        assert_eq!(s.send(get(s.owner(), path)).await.status(), 404);
    }

    sqlx::query("UPDATE Attachment SET thumbnailName=NULL")
        .execute(&s.profile.pool)
        .await?;
    let fallback = s.send(get(s.owner(), PREVIEW)).await;
    assert_eq!(fallback.status(), 200);
    assert_eq!(fallback.headers()[CONTENT_TYPE], "image/jpeg");
    assert_eq!(
        fallback.headers()[CONTENT_DISPOSITION],
        "attachment; filename*=UTF-8''Photo.jpg"
    );
    let jpg = image_bytes(ImageFormat::Jpeg);
    assert_eq!(
        to_bytes(fallback.into_body(), jpg.len()).await?.as_ref(),
        jpg
    );
    fs::write(uploads.join(PHOTO), vec![b'x'; jpg.len()])?;
    for path in [PREVIEW, "attachments/photo/content"] {
        assert_eq!(s.send(get(s.agent(), path)).await.status(), 404);
    }
    s.close().await;
    Ok(())
}

async fn hidden(s: &Site, id: &str) {
    for suffix in ["board-context", "content", "thumbnail"] {
        let path = format!("attachments/{id}/{suffix}");
        let res = s
            .send(request_with_range(s.agent(), &path, "bytes=-0"))
            .await;
        assert_eq!(res.status(), 404, "{path}");
        assert!(!res.headers().contains_key(CONTENT_RANGE));
        assert!(!res.headers().contains_key(CONTENT_DISPOSITION));
    }
}

#[tokio::test]
async fn read_checks_the_full_ownership_chain_before_ranges_or_disk_access() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let other = "jd-fbcdefghijklmnopqrstuvwx.png";
    let data = image_bytes(ImageFormat::Png);
    fs::write(s.profile.root().join("uploads").join(other), &data)?;
    sqlx::query("UPDATE Attachment SET storedName=?,sizeBytes=? WHERE id='foreign'")
        .bind(other)
        .bind(data.len() as i64)
        .execute(&s.profile.pool)
        .await?;
    let foreign = s.send(get(s.owner(), "attachments/foreign/content")).await;
    assert_eq!(foreign.status(), 200);
    assert_eq!(
        to_bytes(foreign.into_body(), data.len()).await?.as_ref(),
        data
    );
    let mut missing = get(s.agent(), VIDEO);
    missing.headers_mut().remove(AUTHORIZATION);
    assert_eq!(s.send(missing).await.status(), 401);
    for id in ["deleted", "foreign", "mismatch", "unknown"] {
        hidden(&s, id).await;
    }
    assert_eq!(
        s.send(get(s.agent(), "cards/foreign/attachments"))
            .await
            .status(),
        404
    );
    assert_eq!(
        s.send(get(s.owner(), "attachments/mismatch/board-context"))
            .await
            .status(),
        404
    );
    assert_eq!(
        s.send(get(s.owner(), "attachments/foreign/board-context"))
            .await
            .status(),
        200
    );
    for update in [
        "UPDATE Attachment SET deletedAt=? WHERE id='photo'",
        "UPDATE Card SET deletedAt=? WHERE id='k'",
        "UPDATE [Column] SET deletedAt=? WHERE position=0",
        "UPDATE Board SET deletedAt=?",
    ] {
        sqlx::query(update)
            .bind(1_i64)
            .execute(&s.profile.pool)
            .await?;
        hidden(&s, "photo").await;
        sqlx::query(update)
            .bind(None::<i64>)
            .execute(&s.profile.pool)
            .await?;
    }
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn unexpected_paths_mime_size_and_missing_files_are_opaque() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let root = s.profile.root();
    let movie = video_fixture();
    let size = movie.len();
    fs::write(root.join(MOVIE), movie)?;
    for (name, mime, size) in [
        (format!("../{MOVIE}"), "video/mp4", size),
        (format!("..\\{MOVIE}"), "video/mp4", size),
        (root.join(MOVIE).display().to_string(), "video/mp4", size),
        (MOVIE.to_owned(), "text/html", size),
        (MOVIE.to_owned(), "image/png", size),
        (MOVIE.to_owned(), "video/mp4", size + 1),
        (
            "jd-abcdefghijklmnopqrstuvwy.mp4".to_owned(),
            "video/mp4",
            size,
        ),
    ] {
        sqlx::query("UPDATE Attachment SET storedName=?,mimeType=?,sizeBytes=? WHERE id='video'")
            .bind(&name)
            .bind(mime)
            .bind(size as i64)
            .execute(&s.profile.pool)
            .await?;
        let res = s
            .send(request_with_range(s.owner(), VIDEO, "bytes=-0"))
            .await;
        assert_eq!(res.status(), 404, "{name}");
        assert!(!res.headers().contains_key(CONTENT_RANGE));
        assert!(!value(res).await.to_string().contains(&name));
    }
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn committed_revocation_stops_small_downloads_before_the_next_chunk() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let mut movie = video_fixture();
    movie.resize(768 * 1024, 0);
    fs::write(s.profile.root().join("uploads").join(MOVIE), &movie)?;
    sqlx::query("UPDATE Attachment SET sizeBytes=? WHERE id='video'")
        .bind(movie.len() as i64)
        .execute(&s.profile.pool)
        .await?;

    let mut create = s.owner();
    *create.uri_mut() = "/api/v1/users/me/tokens".parse()?;
    *create.body_mut() = Body::from(json!({"name":"Other client"}).to_string());
    let response = s.send(create).await;
    assert_eq!(response.status(), 201);
    let other = value(response).await["apiToken"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let revoke = |id: &str| {
        let mut req = get(s.owner(), &format!("users/me/tokens/{id}"));
        *req.method_mut() = Method::DELETE;
        req
    };

    let response = s.send(get(s.agent(), VIDEO)).await;
    assert_eq!(response.status(), 200);
    let mut stream = response.into_body().into_data_stream();
    let first = stream.try_next().await?.unwrap();
    assert_eq!(first.as_ref(), &movie[..first.len()]);

    // A global signal rechecks this key. An unrelated revoke must not abort it.
    assert_eq!(s.send(revoke(&other)).await.status(), 200);
    let second = stream.try_next().await?.unwrap();
    let sent = first.len() + second.len();
    assert!(sent < movie.len());
    assert_eq!(second.as_ref(), &movie[first.len()..sent]);

    // Also cover a response whose headers have been sent but no bytes polled.
    let preview = s.send(get(s.agent(), PREVIEW)).await;
    assert_eq!(preview.status(), 200);
    assert_eq!(s.send(revoke("token")).await.status(), 200);
    assert!(stream.try_next().await.is_err());
    assert!(preview
        .into_body()
        .into_data_stream()
        .try_next()
        .await
        .is_err());
    drop(stream);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn stalled_readers_release_sqlite_and_revocation_stops_active_streams() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await?;
    let mut movie = video_fixture();
    movie.resize(4 * 1024 * 1024, 0);
    fs::write(s.profile.root().join("uploads").join(MOVIE), &movie)?;
    sqlx::query("UPDATE Attachment SET sizeBytes=? WHERE id='video'")
        .bind(movie.len() as i64)
        .execute(&s.profile.pool)
        .await?;
    let full = s.send(get(s.agent(), VIDEO)).await;
    assert_eq!(full.status(), 200);
    assert!(to_bytes(full.into_body(), movie.len()).await?.as_ref() == movie);
    let mut stream = s
        .send(get(s.agent(), VIDEO))
        .await
        .into_body()
        .into_data_stream();
    let mut sent = stream.try_next().await?.unwrap().len();
    assert!((1..=256 * 1024).contains(&sent));
    let stalled = timeout(Duration::from_secs(5), async {
        let mut stalled = vec![];
        for _ in 0..6 {
            let res = s.send(get(s.owner(), VIDEO)).await;
            assert_eq!(res.status(), 200);
            stalled.push(res);
        }
        sqlx::query("UPDATE ApiToken SET revokedAt=9")
            .execute(&s.profile.pool)
            .await
            .unwrap();
        stalled
    })
    .await?;
    while let Ok(chunk) = stream.try_next().await {
        sent += chunk.expect("revocation must interrupt the download").len();
        assert!(sent <= 2 * 1024 * 1024);
    }
    drop(stream);
    assert_eq!(s.send(get(s.agent(), VIDEO)).await.status(), 401);
    sqlx::query("UPDATE Attachment SET deletedAt=9 WHERE id='video'")
        .execute(&s.profile.pool)
        .await?;
    // Even a small read must pass a fresh access check after a long stall.
    tokio::time::sleep(Duration::from_millis(510)).await;
    for res in stalled {
        let mut stream = res.into_body().into_data_stream();
        assert!(stream.try_next().await.is_err());
    }
    s.close().await;
    Ok(())
}
