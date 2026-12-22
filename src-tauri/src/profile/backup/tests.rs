use super::*;
use crate::db::writer::{Actor, Command, WriteError};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::tempdir;

type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;

async fn fixture(base: &Path) -> Result<Profile> {
    let p = Profile::open(base).await?;
    sqlx::raw_sql(
        "INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset) SELECT 't',id,'test','test','admin' FROM User;
         INSERT INTO AgentSession(id,userId,apiTokenId,boardId) SELECT 's',u.id,'t',b.id FROM User u,Board b;
         INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,kind,actionType,summary,plan,planHash,expiresAt,status)
         SELECT state,b.id,u.id,'t','test','test','test','{}','x',1,state FROM User u,Board b,
          (SELECT 'pending' AS state UNION ALL SELECT 'approved' UNION ALL SELECT 'rejected');
         INSERT INTO Card(id,columnId,title,position,updatedAt,claimedByTokenId,claimedBySessionId,leaseUntil,acceptanceCriteria,definitionOfDone)
         SELECT 'card',id,'test',0,1,'t','s',123,'[]','[]' FROM [Column] LIMIT 1;
         INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,thumbnailName)
         SELECT 'file','card',b.id,'user name.jpg','saved.jpg','image/jpeg',3,u.id,'thumb.jpg' FROM User u,Board b;
         INSERT INTO DataExport(id,userId,userEmail,filename,createdBy,expiresAt)
         SELECT 'export',id,email,'export.zip','user',2 FROM User;
         INSERT INTO IdempotencyRecord(id,scope,actorKey,key,requestHash,expiresAt) VALUES('id','test','actor','key','hash',1)"
    ).execute(&p.pool).await?;
    for name in ["saved.jpg", "thumb.jpg", "export.zip"] {
        fs::write(base.join("uploads").join(name), b"old")?;
    }
    Ok(p)
}

async fn rename(p: &Profile, title: &str) -> Command {
    Command {
        actor: Actor {
            user_id: p.owner_id().to_owned(),
            token_id: None,
            session_id: None,
        },
        board_id: sqlx::query_scalar("SELECT id FROM Board")
            .fetch_one(&p.pool)
            .await
            .unwrap(),
        command_id: title.into(),
        action: json!({"type":"RENAME_BOARD","title":title,"at":1}),
        if_match: None,
        if_match_versions: Default::default(),
    }
}

async fn check_reset(p: &Profile) -> TestResult {
    let clean:bool=sqlx::query_scalar(
        "SELECT (SELECT revokedAt IS NOT NULL FROM ApiToken WHERE id='t')
         AND (SELECT status='cancelled' AND endedAt IS NOT NULL FROM AgentSession WHERE id='s')
         AND (SELECT count(*)=2 FROM ApprovalRequest WHERE status='cancelled')
         AND (SELECT status='rejected' FROM ApprovalRequest WHERE id='rejected')
         AND (SELECT leaseUntil IS NULL AND claimedByTokenId IS NULL AND claimedBySessionId IS NULL FROM Card)
         AND NOT EXISTS(SELECT 1 FROM DataExport) AND NOT EXISTS(SELECT 1 FROM IdempotencyRecord)"
    ).fetch_one(&p.pool).await?;
    assert!(clean);
    let mut stale = rename(p, "revoked").await;
    stale.actor.token_id = Some("t".into());
    assert!(matches!(
        p.writer().submit(stale).await,
        Err(WriteError::Forbidden)
    ));
    assert!(!p.root().join("uploads/export.zip").exists());
    Ok(())
}

#[tokio::test]
async fn backup_restore_and_rollback_keep_history_without_renewing_access() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let p = fixture(base).await?;
    let mut first = rename(&p, "first").await;
    first.actor.token_id = Some("t".into());
    p.writer().submit(first).await?;
    let copy = p.backup().await?;
    assert_eq!(fs::read_dir(copy.join("uploads"))?.count(), 2);
    assert!(matches!(
        Profile::restore(base, &copy).await,
        Err(BackupError::Profile(ProfileError::InUse))
    ));
    p.writer().submit(rename(&p, "later").await).await?;
    fs::write(base.join("uploads/saved.jpg"), b"new")?;
    p.close().await;
    Profile::restore(base, &copy).await?;
    let p = Profile::open(base).await?;
    check_reset(&p).await?;
    assert_ne!(p.root(), base);
    assert_eq!(fs::read(p.root().join("uploads/saved.jpg"))?, b"old");
    assert_eq!(fs::read(p.root().join("uploads/thumb.jpg"))?, b"old");
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT title FROM Board")
            .fetch_one(&p.pool)
            .await?,
        "first"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Command")
            .fetch_one(&p.pool)
            .await?,
        1
    );
    p.close().await;
    Profile::rollback(base).await?;
    let p = Profile::open(base).await?;
    check_reset(&p).await?;
    assert_eq!(fs::read(p.root().join("uploads/saved.jpg"))?, b"new");
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT title FROM Board")
            .fetch_one(&p.pool)
            .await?,
        "later"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT commandSeq FROM DesktopProfile")
            .fetch_one(&p.pool)
            .await?,
        2
    );
    p.close().await;
    Ok(())
}

#[tokio::test]
async fn malformed_copies_and_low_disk_space_never_replace_a_working_profile() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let p = fixture(base).await?;
    let copy = p.backup().await?;
    p.close().await;
    let stage = tempdir()?;
    assert!(matches!(
        files::stage(&copy, stage.path(), 0),
        Err(BackupError::NoSpace)
    ));
    assert_eq!(fs::read_dir(stage.path())?.count(), 0);
    let path = copy.join("manifest.json");
    let original = fs::read(&path)?;
    let mut m: files::Manifest = serde_json::from_slice(&original)?;
    m.sequence += 1;
    files::write_json(&copy, "manifest.json", &m)?;
    assert!(Profile::restore(base, &copy).await.is_err());
    m.sequence -= 1;
    m.schema = 100000;
    files::write_json(&copy, "manifest.json", &m)?;
    assert!(Profile::restore(base, &copy).await.is_err());
    let item = m.uploads.remove("saved.jpg").unwrap();
    m.uploads.insert("../outside".into(), item);
    m.schema = 1;
    files::write_json(&copy, "manifest.json", &m)?;
    assert!(Profile::restore(base, &copy).await.is_err());
    fs::write(&path, original)?;
    let upload = copy.join("uploads/saved.jpg");
    fs::write(&upload, b"bad")?;
    assert!(Profile::restore(base, &copy).await.is_err());
    fs::remove_file(&upload)?;
    assert!(Profile::restore(base, &copy).await.is_err());
    fs::write(&upload, b"old")?;
    fs::write(copy.join(DATABASE), b"bad")?;
    assert!(Profile::restore(base, &copy).await.is_err());
    assert!(!base.join(POINTER).exists());
    assert_eq!(fs::read_dir(base.join("profiles"))?.count(), 0);
    let p = Profile::open(base).await?;
    assert_eq!(p.root(), base);
    assert_eq!(fs::read_dir(base.join("backups"))?.count(), 1);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT revokedAt IS NULL FROM ApiToken")
            .fetch_one(&p.pool)
            .await?
    );
    p.close().await;
    Ok(())
}

#[tokio::test]
async fn recomputed_digest_cannot_hide_schema_fk_or_history_damage() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let p = fixture(base).await?;
    p.writer().submit(rename(&p, "recorded").await).await?;
    let copy = p.backup().await?;
    p.close().await;
    let db = copy.join(DATABASE);
    let original = fs::read(&db)?;
    let mut m: files::Manifest = files::read_json(&copy.join("manifest.json"))?;
    for sql in [
        "DROP TRIGGER touch_insert",
        "INSERT INTO CommandCardTouch SELECT boardId, 'card:extra',createdAt,seq FROM Command",
        "UPDATE Attachment SET cardId='gone'",
        "DELETE FROM CommandKey",
        "UPDATE DesktopProfile SET commandSeq=0",
    ] {
        fs::write(&db, &original)?;
        let mut conn = SqliteConnectOptions::new()
            .filename(&db)
            .foreign_keys(false)
            .connect()
            .await?;
        sqlx::query(sql).execute(&mut conn).await?;
        conn.close().await?;
        let data = fs::read(&db)?;
        m.database.bytes = data.len() as u64;
        m.database.sha256 = hex::encode(Sha256::digest(data));
        files::write_json(&copy, "manifest.json", &m)?;
        assert!(
            matches!(
                Profile::restore(base, &copy).await,
                Err(BackupError::Invalid)
            ),
            "{sql}"
        );
        assert!(!base.join(POINTER).exists());
    }
    Ok(())
}

#[tokio::test]
async fn failed_snapshot_releases_queue_and_ordinary_start_skips_backups() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let p = fixture(base).await?;
    fs::remove_file(base.join("uploads/thumb.jpg"))?;
    assert!(p.backup().await.is_err());
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        p.writer().submit(rename(&p, "available").await),
    )
    .await??;
    p.close().await;
    let p = Profile::open(base).await?;
    assert_eq!(fs::read_dir(base.join("backups"))?.count(), 0);
    p.close().await;
    files::write_json(
        base,
        POINTER,
        &Selection {
            current: "../else".into(),
            previous: ORIGINAL.into(),
        },
    )?;
    assert!(matches!(
        Profile::open(base).await,
        Err(ProfileError::Recovery)
    ));
    Ok(())
}

#[tokio::test]
async fn migration_snapshot_keeps_live_grants_and_leaves_the_original_in_place() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let p = fixture(base).await?;
    p.close().await;
    let lock = storage::prepare(base)?;
    let path = upgrade(base, base).await?;
    assert_eq!(active(base)?, path);
    assert!(base.join(DATABASE).is_file());
    drop(lock);
    let p = Profile::open(base).await?;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT revokedAt IS NULL FROM ApiToken")
            .fetch_one(&p.pool)
            .await?
    );
    p.close().await;
    Ok(())
}

#[test]
fn rejects_aliases_devices_and_overflows() {
    for name in [
        "..", "../x", "/a", r"a\b", "x:y", "aux.jpg", "LPT3", "x.", "",
    ] {
        assert!(files::check_name(name).is_err());
    }
    assert!(files::check_space(u64::MAX, u64::MAX, 0).is_err());
}

#[tokio::test]
async fn linked_uploads_and_unknown_entries_are_rejected() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let p = fixture(base).await?;
    let copy = p.backup().await?;
    p.close().await;
    let target = copy.join("uploads/saved.jpg");
    fs::remove_file(&target)?;
    fs::hard_link(base.join("uploads/saved.jpg"), &target)?;
    assert!(Profile::restore(base, &copy).await.is_err());
    fs::remove_file(&target)?;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(base.join("uploads/saved.jpg"), &target)?;
        assert!(Profile::restore(base, &copy).await.is_err());
        fs::remove_file(&target)?;
    }
    fs::write(target, b"old")?;
    fs::write(copy.join("janosik.db-wal"), b"untrusted")?;
    assert!(Profile::restore(base, &copy).await.is_err());
    assert!(!base.join(POINTER).exists());
    Ok(())
}
