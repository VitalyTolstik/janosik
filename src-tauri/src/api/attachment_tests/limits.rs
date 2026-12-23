use super::{files, fixture, Test};
use crate::api::access_tests::{value, Site};
use axum::{
    body::{Body, Bytes},
    http::{header::*, HeaderValue, Method, Request},
};
use futures_util::{stream, StreamExt};
use serde_json::json;
use std::{fs, io, task::Poll, time::Duration};
use tempfile::tempdir;
use tokio::{sync::oneshot, time::timeout};

const FILE_LIMIT: usize = 25 * 1024 * 1024;
const OVERHEAD: usize = 64 * 1024;
const ROUTE: &str = "/api/v1/cards/c/attachments";
const PART: &str = "--jd\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\nContent-Type: text/plain\r\n";
const END: &str = "\r\n--jd--\r\n";

fn upload(mut req: Request<Body>, path: &str, body: Body) -> Request<Body> {
    *req.uri_mut() = path.parse().unwrap();
    *req.method_mut() = Method::POST;
    req.headers_mut().remove(CONTENT_LENGTH);
    req.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("multipart/form-data; boundary=jd"),
    );
    *req.body_mut() = body;
    req
}

fn streamed(size: usize, overhead: usize) -> Body {
    static CHUNK: [u8; 64 * 1024] = [b'x'; 64 * 1024];
    let mut prefix = format!("{PART}X-Pad: ");
    prefix.extend(std::iter::repeat_n(
        'x',
        overhead - prefix.len() - 4 - END.len(),
    ));
    prefix.push_str("\r\n\r\n");
    let chunks = stream::unfold(size, |left| async move {
        if left == 0 {
            return None;
        }
        tokio::task::yield_now().await;
        let len = left.min(CHUNK.len());
        Some((Bytes::from_static(&CHUNK[..len]), left - len))
    });
    Body::from_stream(
        stream::iter([Bytes::from(prefix)])
            .chain(chunks)
            .chain(stream::iter([Bytes::from_static(END.as_bytes())]))
            .map(Ok::<_, io::Error>),
    )
}

async fn counts(s: &Site) -> (i64, i64, i64, i64, i64) {
    sqlx::query_as(
        "SELECT count(*),coalesce(sum(isInline),0),coalesce(sum(descriptionDetached),0),
           (SELECT attachmentCount FROM Card WHERE id='c'),
           (SELECT count(*) FROM Activity WHERE cardId='c' AND type='attachment_added')
         FROM Attachment WHERE cardId='c'",
    )
    .fetch_one(&s.profile.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn file_and_multipart_limits_are_independent_and_inclusive_without_content_length() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let exact = s
        .send(upload(s.owner(), ROUTE, streamed(FILE_LIMIT, OVERHEAD)))
        .await;
    assert_eq!(exact.status(), 201);
    assert_eq!(value(exact).await["sizeBytes"], FILE_LIMIT);
    let saved = files(&s);
    assert_eq!(saved.len(), 1);
    let stored = s.profile.root().join("uploads").join(&saved[0]);
    assert_eq!(fs::metadata(stored)?.len(), FILE_LIMIT as u64);

    for (size, overhead) in [
        (FILE_LIMIT + 1, 256),
        (1, OVERHEAD + 1),
        (FILE_LIMIT, OVERHEAD + 1),
    ] {
        let res = s
            .send(upload(s.agent(), ROUTE, streamed(size, overhead)))
            .await;
        assert_eq!(res.status(), 413, "file {size}, overhead {overhead}");
        assert_eq!(files(&s), saved);
    }
    assert_eq!(counts(&s).await, (1, 0, 0, 1, 1));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn late_epilogue_counts_even_after_the_multipart_parser_finishes() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let first = Bytes::from(format!("{PART}\r\nx{END}"));
    let epilogue = OVERHEAD + 1 - (first.len() - 1);
    let stream = stream::iter([first]).chain(stream::once(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        Bytes::from(vec![b'x'; epilogue])
    }));
    let body = Body::from_stream(stream.map(Ok::<_, io::Error>));
    assert_eq!(s.send(upload(s.owner(), ROUTE, body)).await.status(), 413);
    assert!(files(&s).is_empty());
    assert_eq!(counts(&s).await, (0, 0, 0, 0, 0));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn disconnect_after_a_partial_disk_write_removes_the_staged_upload() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let first = Bytes::from(format!("{PART}\r\n{}", "x".repeat(64 * 1024)));
    let (disconnect, signal) = oneshot::channel();
    let stream = stream::iter([Ok::<_, io::Error>(first)]).chain(stream::once(async move {
        let _ = signal.await;
        Err(io::Error::from(io::ErrorKind::ConnectionReset))
    }));
    let req = upload(s.agent(), ROUTE, Body::from_stream(stream));
    let abort = async {
        let uploads = s.profile.root().join("uploads");
        while !files(&s).iter().any(|name| {
            name.ends_with(".part") && fs::metadata(uploads.join(name)).is_ok_and(|m| m.len() > 0)
        }) {
            tokio::task::yield_now().await;
        }
        disconnect.send(()).unwrap();
    };
    let (res, ()) = timeout(Duration::from_secs(5), async {
        tokio::join!(s.send(req), abort)
    })
    .await?;
    assert_eq!(res.status(), 400);
    assert!(files(&s).is_empty());
    assert_eq!(counts(&s).await, (0, 0, 0, 0, 0));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn malformed_forms_and_unsafe_names_never_publish() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let valid = format!("{PART}\r\na{END}");
    for form in [
        "--jd--\r\n".to_owned(),
        format!("{PART}\r\n{END}"),
        format!("{PART}\r\na"),
        format!("{PART}\r\na\r\n{PART}\r\nb{END}"),
        valid.replace("name=\"file\"", "name=\"other\""),
        valid.replace("note.txt", "../escape.txt"),
        valid.replace("note.txt", "..\\escape.txt"),
        valid.replace("note.txt", "drive:stream"),
        valid.replace("note.txt", ".."),
    ] {
        let res = s.send(upload(s.owner(), ROUTE, Body::from(form))).await;
        assert_eq!(res.status(), 400);
        assert!(files(&s).is_empty());
    }
    assert_eq!(counts(&s).await, (0, 0, 0, 0, 0));
    s.close().await;
    Ok(())
}

fn unread(req: Request<Body>, path: &str) -> Request<Body> {
    let stream = stream::poll_fn(|_| -> Poll<Option<io::Result<Bytes>>> {
        panic!("request must be rejected before polling the upload")
    });
    upload(req, path, Body::from_stream(stream))
}

#[tokio::test]
async fn preflight_denies_missing_cards_foreign_scopes_and_invalid_grants_before_body_reads() -> Test
{
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let mut anon = unread(s.owner(), ROUTE);
    anon.headers_mut().remove(AUTHORIZATION);
    assert_eq!(s.send(anon).await.status(), 401);
    let missing = unread(s.agent(), "/api/v1/cards/missing/attachments");
    assert_eq!(s.send(missing).await.status(), 404);
    let mut huge = unread(s.owner(), ROUTE);
    huge.headers_mut()
        .insert(CONTENT_LENGTH, HeaderValue::from(FILE_LIMIT + OVERHEAD + 1));
    assert_eq!(s.send(huge).await.status(), 413);
    for (sql, status) in [
        ("UPDATE ApiToken SET scopePreset='observer'", 403),
        (
            "INSERT INTO Board(id,title,updatedAt) VALUES('private-limits','Other',2);
          UPDATE ApiToken SET scopePreset='worker',boardId='private-limits'",
            404,
        ),
        ("UPDATE ApiToken SET revokedAt=9", 401),
    ] {
        sqlx::raw_sql(sql).execute(&s.profile.pool).await?;
        assert_eq!(s.send(unread(s.agent(), ROUTE)).await.status(), status);
    }
    sqlx::query("UPDATE Card SET deletedAt=1 WHERE id='c'")
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(s.send(unread(s.owner(), ROUTE)).await.status(), 404);
    assert!(files(&s).is_empty());
    assert_eq!(counts(&s).await, (0, 0, 0, 0, 0));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn inline_and_detached_files_consume_slots_without_inflating_the_visible_count() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let form = || Body::from(format!("{PART}\r\na{END}"));
    for i in 0..20 {
        let flags = match i {
            0 => "?inline=1",
            1 => "?description=1",
            _ => "",
        };
        let res = s
            .send(upload(s.agent(), &format!("{ROUTE}{flags}"), form()))
            .await;
        assert_eq!(res.status(), 201, "upload {i}");
    }
    let saved = files(&s);
    assert_eq!(saved.len(), 20);
    assert_eq!(counts(&s).await, (20, 1, 2, 18, 18));
    let res = s.send(upload(s.owner(), ROUTE, form())).await;
    assert_eq!(res.status(), 400);
    assert_eq!(
        value(res).await,
        json!({"code":"attachment_limit","field":"file","limit":20})
    );
    assert_eq!(counts(&s).await, (20, 1, 2, 18, 18));
    assert_eq!(files(&s), saved);
    s.close().await;
    Ok(())
}
