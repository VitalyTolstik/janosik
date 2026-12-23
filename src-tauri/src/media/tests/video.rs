use crate::{
    media::{inspect::video_fixture, video::open_with},
    profile::Profile,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
use tempfile::tempdir;
use tokio::sync::oneshot;

type Test = Result<(), Box<dyn std::error::Error>>;
const VIDEO: &str = "jd-abcdefghijklmnopqrstuvwx.mp4";

async fn fixture(base: &Path) -> Result<Arc<Profile>, Box<dyn std::error::Error>> {
    let profile = Arc::new(Profile::open(&base.join("Video profile")).await?);
    let data = video_fixture();
    fs::write(profile.root().join("uploads").join(VIDEO), &data)?;
    sqlx::query(
        "INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT 'card',id,'Video',0,1,'[]','[]' FROM [Column] WHERE position=0",
    )
    .execute(&profile.pool)
    .await?;
    sqlx::query(
        "INSERT INTO Attachment(id,cardId,boardId,uploadedById,fileName,storedName,mimeType,sizeBytes)
           SELECT 'clip','card',boardId,?, '../untrusted.cmd',?, 'video/mp4',?
           FROM [Column] WHERE position=0",
    ).bind(profile.owner_id()).bind(VIDEO).bind(data.len() as i64)
        .execute(&profile.pool).await?;
    Ok(profile)
}

// Record the actual handoff so an error returned after launching is a failure.
async fn opened(profile: &Arc<Profile>, id: &str) -> Option<PathBuf> {
    let (send, receive) = oneshot::channel();
    let result = open_with(profile.clone(), id.to_owned(), move |path| {
        send.send(path.to_owned()).unwrap();
        Ok(())
    })
    .await;
    let path = receive.await.ok();
    assert_eq!(result.is_ok(), path.is_some(), "{id}: {result:?}");
    path
}

#[tokio::test]
async fn resolves_only_the_generated_video_in_a_readable_live_parent_chain() -> Test {
    let dir = tempdir()?;
    let profile = fixture(dir.path()).await?;
    let target = profile.root().join("uploads").join(VIDEO).canonicalize()?;
    assert_eq!(opened(&profile, "clip").await.as_ref(), Some(&target));
    assert_eq!(opened(&profile, "missing").await, None);
    for sql in [
        "UPDATE Attachment SET deletedAt=?",
        "UPDATE Card SET deletedAt=?",
        "UPDATE [Column] SET deletedAt=? WHERE position=0",
        "UPDATE Board SET deletedAt=?",
        "UPDATE User SET disabledAt=?",
    ] {
        sqlx::query(sql).bind(1_i64).execute(&profile.pool).await?;
        assert_eq!(opened(&profile, "clip").await, None, "{sql}");
        sqlx::query(sql)
            .bind(None::<i64>)
            .execute(&profile.pool)
            .await?;
    }

    // Archived cards remain readable after their original column disappears.
    sqlx::raw_sql(
        "UPDATE Board SET archivedAt=2;
         UPDATE Card SET archivedAt=2;
         UPDATE [Column] SET deletedAt=3 WHERE position=0;",
    )
    .execute(&profile.pool)
    .await?;
    assert_eq!(opened(&profile, "clip").await, Some(target));
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('other','Other',2);
         UPDATE Attachment SET boardId='other';",
    )
    .execute(&profile.pool)
    .await?;
    assert_eq!(opened(&profile, "clip").await, None);
    Arc::into_inner(profile).unwrap().close().await;
    Ok(())
}

#[tokio::test]
async fn renderer_input_cannot_name_a_path_or_command_even_if_an_imported_id_matches() -> Test {
    let dir = tempdir()?;
    let profile = fixture(dir.path()).await?;
    for id in [
        "../clip.mp4",
        "C:\\clip.mp4",
        "player --open",
        "clip;other",
        VIDEO,
    ] {
        sqlx::query("UPDATE Attachment SET id=?")
            .bind(id)
            .execute(&profile.pool)
            .await?;
        assert_eq!(opened(&profile, id).await, None, "{id}");
    }
    Arc::into_inner(profile).unwrap().close().await;
    Ok(())
}

#[tokio::test]
async fn changed_bytes_mismatched_metadata_and_paths_outside_uploads_never_launch() -> Test {
    let dir = tempdir()?;
    let profile = fixture(dir.path()).await?;
    let root = profile.root();
    let uploads = root.join("uploads");
    let file = uploads.join(VIDEO);
    let original = video_fixture();
    fs::remove_file(&file)?;
    assert_eq!(opened(&profile, "clip").await, None);
    fs::write(&file, vec![b'x'; original.len()])?;
    assert_eq!(opened(&profile, "clip").await, None);
    let mut quicktime = original.clone();
    quicktime[8..12].copy_from_slice(b"qt  ");
    fs::write(&file, quicktime)?;
    assert_eq!(opened(&profile, "clip").await, None);

    fs::write(&file, &original)?;
    fs::write(root.join(VIDEO), &original)?;
    let wrong = VIDEO.replace(".mp4", ".mov");
    fs::write(uploads.join(&wrong), &original)?;
    let text = VIDEO.replace(".mp4", ".txt");
    fs::write(uploads.join(&text), vec![b'x'; original.len()])?;
    for (name, mime) in [
        (text, "text/plain"),
        (VIDEO.to_owned(), "video/quicktime"),
        (wrong, "video/mp4"),
        (format!("../{VIDEO}"), "video/mp4"),
        (root.join(VIDEO).display().to_string(), "video/mp4"),
    ] {
        sqlx::query("UPDATE Attachment SET storedName=?,mimeType=?")
            .bind(&name)
            .bind(mime)
            .execute(&profile.pool)
            .await?;
        assert_eq!(opened(&profile, "clip").await, None, "{name}");
    }
    Arc::into_inner(profile).unwrap().close().await;
    Ok(())
}
