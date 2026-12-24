use super::*;
use crate::{
    db::writer::{
        attachments::{Change, Placement, Update, Upload},
        Actor,
    },
    media::{self, Published},
};
use std::{fs, io::Write};

#[tokio::test]
async fn an_archived_board_allows_only_a_matching_upload_receipt() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let upload = |body: &[u8], key| multipart(s.agent(), "", "file.txt", "text/plain", body, key);
    let key = Some("upload-receipt");
    let saved = send(&s, upload(b"hello", key), 201).await;
    let names = files(&s);
    let before = totals(&s).await;
    sqlx::query("UPDATE Board SET archivedAt=123")
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(send(&s, upload(b"hello", key), 201).await, saved);
    send(&s, upload(b"changed", key), 409).await;
    send(&s, upload(b"hello", Some("new-upload")), 409).await;
    send(&s, upload(b"hello", None), 409).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='observer'")
        .execute(&s.profile.pool)
        .await?;
    send(&s, upload(b"hello", key), 403).await;
    assert_eq!(files(&s), names);
    assert_eq!(totals(&s).await, before);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn canceled_client_leaves_commit_ownership_in_the_writer_queue() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let barrier = s.profile.writer().pause().await?;
    let root = s.profile.root();
    let mut scratch = media::scratch(root)?;
    let bytes = png();
    scratch.write_all(&bytes)?;
    let info = media::inspect::inspect(scratch.as_file_mut(), "image/png")?;
    let guard = Published::store(root, scratch, &info)?;
    let update = Update {
        actor: Actor {
            token_hash: None,
            user_id: s.profile.owner_id().to_owned(),
            token_id: None,
            session_id: None,
        },
        scope: None,
        change: Change::Upload(Box::new(Upload {
            card: "c".into(),
            placement: Placement::Regular,
            name: "file.png".into(),
            stored: guard.name().into(),
            thumbnail: guard.thumbnail().map(str::to_owned),
            key: None,
            mime: info.mime.into(),
            family: info.family.into(),
            bytes: bytes.len() as i64,
            digest: "test".into(),
        })),
    };
    {
        let reply = s.profile.writer().submit_attachment(update, Some(guard));
        tokio::pin!(reply);
        tokio::select! {
            biased;
            _=&mut reply=>panic!("paused writer accepted a write"),
            _=std::future::ready(())=>{}
        }
        // Client disconnects after enqueue, before SQLite is allowed to write.
    }
    media::collect_orphans(&s.profile, &Default::default()).await?;
    assert_eq!(files(&s).len(), 2);
    assert_eq!(totals(&s).await.0, 0);
    drop(barrier);
    let drained = s.profile.writer().pause().await?;
    assert_eq!(totals(&s).await.0, 1);
    assert_eq!(files(&s).len(), 2);
    drop(drained);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn cleanup_is_deferred_batched_and_skips_active_or_recoverable_files() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let item = send(
        &s,
        multipart(s.owner(), "", "file.png", "image/png", &png(), None),
        201,
    )
    .await;
    let path = format!("attachments/{}", item["id"].as_str().unwrap());
    send(
        &s,
        json_req(s.owner(), Method::DELETE, &path, Value::Null),
        200,
    )
    .await;
    let uploads = s.profile.root().join("uploads");
    let original = "jd-000000000000000000000000.png";
    let thumb = "jd-000000000000000000000000.thumb.png";
    for name in files(&s) {
        let dest = if name.ends_with(".thumb.png") {
            thumb
        } else {
            original
        };
        fs::rename(uploads.join(name), uploads.join(dest))?;
    }
    sqlx::query("UPDATE Attachment SET storedName=?, thumbnailName=?")
        .bind(original)
        .bind(thumb)
        .execute(&s.profile.pool)
        .await?;
    s.close().await;
    for i in 1..=68 {
        fs::write(uploads.join(format!("jd-{i:024}.txt")), b"old")?;
    }
    fs::write(
        uploads.join(".jd-upload-000000000000000000000001.part"),
        b"partial",
    )?;
    fs::write(uploads.join("notes.txt"), b"user")?;
    let hardlink = "jd-000000000000000000000099.txt";
    fs::hard_link(uploads.join("notes.txt"), uploads.join(hardlink))?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(
        uploads.join("notes.txt"),
        uploads.join("jd-000000000000000000000098.txt"),
    )?;
    let s = Site::reopen(dir.path()).await;
    assert!(files(&s).len() > 70);
    let partial = media::scratch(s.profile.root())?;
    let mut expected = vec![
        original,
        thumb,
        "notes.txt",
        hardlink,
        partial.path().file_name().unwrap().to_str().unwrap(),
    ];
    #[cfg(unix)]
    expected.push("jd-000000000000000000000098.txt");
    expected.sort();
    for _ in 0..2 {
        media::collect_orphans(&s.profile, &Default::default()).await?;
        assert_eq!(files(&s), expected);
    }
    let id = item["id"].as_str().unwrap();
    sqlx::query("UPDATE Attachment SET deletedAt=1 WHERE id=?")
        .bind(id)
        .execute(&s.profile.pool)
        .await?;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('other','Other',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('other-column','other','Start',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('other-card','other-column','Reference',0,1,'[]','[]');",
    )
    .execute(&s.profile.pool)
    .await?;
    let link = format!(r"[Download](/api/v1/attach&#109;ents&sol;{id}\/content)");
    let expired_name = "jd-000000000000000000000077.png";
    fs::write(uploads.join(expired_name), b"unreferenced fixture")?;
    sqlx::query(
        "INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,deletedAt)
         SELECT 'unreferenced',cardId,boardId,'old.png',?1,'image/png',20,uploadedById,1
           FROM Attachment WHERE id=?2",
    )
    .bind(expired_name)
    .bind(id)
    .execute(&s.profile.pool)
    .await?;
    sqlx::query("UPDATE Card SET description=? WHERE id='other-card'")
        .bind(&link)
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(
        s.profile.writer().purge_expired_attachments().await?,
        [(expired_name.to_owned(), None)]
    );
    media::collect_orphans(&s.profile, &Default::default()).await?;
    assert_eq!(files(&s), expected);
    sqlx::query("UPDATE Card SET description=NULL WHERE id='other-card'")
        .execute(&s.profile.pool)
        .await?;
    sqlx::query(
        "INSERT INTO Comment(id,cardId,authorId,text,updatedAt)
         SELECT 'other-comment','other-card',ownerId,?,1 FROM DesktopProfile",
    )
    .bind(&link)
    .execute(&s.profile.pool)
    .await?;
    assert!(s
        .profile
        .writer()
        .purge_expired_attachments()
        .await?
        .is_empty());
    sqlx::query("DELETE FROM Comment WHERE id='other-comment'")
        .execute(&s.profile.pool)
        .await?;
    sqlx::query("UPDATE Card SET description=? WHERE id='other-card'")
        .bind(&link)
        .execute(&s.profile.pool)
        .await?;
    let mut edit = crate::api::create_tests::with(
        s.owner(),
        &json!({"commandId":"retained-undo","action":{
            "type":"UPDATE_CARD","cardId":"other-card","description":"","at":1
        }}),
    );
    *edit.uri_mut() = "/api/v1/boards/other/commands".parse()?;
    send(&s, edit, 200).await;
    let preserved: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM CommandPreimage p, json_tree(p.data) leaf
           WHERE p.commandId='retained-undo' AND p.boardId='other' AND leaf.atom=?)",
    )
    .bind(&link)
    .fetch_one(&s.profile.pool)
    .await?;
    assert!(preserved);
    assert!(s
        .profile
        .writer()
        .purge_expired_attachments()
        .await?
        .is_empty());
    sqlx::query("DELETE FROM CommandPreimage WHERE commandId='retained-undo'")
        .execute(&s.profile.pool)
        .await?;
    assert_eq!(
        s.profile.writer().purge_expired_attachments().await?.len(),
        1
    );
    assert!(s
        .profile
        .writer()
        .purge_expired_attachments()
        .await?
        .is_empty());
    media::collect_orphans(&s.profile, &Default::default()).await?;
    expected.retain(|name| *name != original && *name != thumb);
    assert_eq!(files(&s), expected);
    assert_eq!(fs::read(uploads.join("notes.txt"))?, b"user");
    drop(partial);
    s.close().await;
    Ok(())
}
