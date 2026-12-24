use super::*;
use crate::db::writer::{Actor, Command, WriteError};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteJournalMode, SqlitePool};
use tempfile::tempdir;

type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;

async fn fixture(base: &Path) -> Result<Profile> {
    let p = Profile::open(base).await?;
    populate(base, &p.pool).await?;
    Ok(p)
}

async fn populate(base: &Path, pool: &SqlitePool) -> Result<()> {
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
    ).execute(pool).await?;
    for name in ["saved.jpg", "thumb.jpg", "export.zip"] {
        fs::write(base.join("uploads").join(name), b"old")?;
    }
    Ok(())
}

async fn rename(p: &Profile, title: &str) -> Command {
    Command {
        actor: Actor {
            token_hash: None,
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
    stale.actor.token_hash = Some("test".into());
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
    first.actor.token_hash = Some("test".into());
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
    let schema = m.schema;
    m.schema = 100000;
    files::write_json(&copy, "manifest.json", &m)?;
    assert!(Profile::restore(base, &copy).await.is_err());
    let item = m.uploads.remove("saved.jpg").unwrap();
    m.uploads.insert("../outside".into(), item);
    m.schema = schema;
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
    fs::remove_file(base.join("uploads/saved.jpg"))?;
    assert!(matches!(
        p.backup().await,
        Err(BackupError::MissingOriginal)
    ));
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

async fn create_v1_profile(base: &Path) -> Result<String> {
    create_old_profile(base, 1).await
}

async fn create_old_profile(base: &Path, version: i64) -> Result<String> {
    let _lock = storage::prepare(base)?;
    storage::private_dir(&base.join("uploads"))?;
    let options = SqliteConnectOptions::new()
        .filename(base.join(DATABASE))
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal);
    let pool = SqlitePool::connect_with(options).await?;
    db::MIGRATIONS
        .run_direct(Some(version), &mut *pool.acquire().await?, false)
        .await
        .map_err(db::OpenError::from)?;
    let owner = db::seed::owner(&pool).await?;
    populate(base, &pool).await?;
    sqlx::raw_sql(
        "INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
           SELECT 'created',b.id,u.id,1,'ADD_CARD','{}','{}',json_array('card:card'),10 FROM Board b,User u;
         UPDATE DesktopProfile SET commandSeq=1;
         INSERT INTO Activity(id,boardId,cardId,type,actorId,details,createdAt)
           SELECT 'added',boardId,cardId,'attachment_added',uploadedById,
                  json_object('fileName',fileName,'attachmentId',id),11 FROM Attachment;",
    )
    .execute(&pool)
    .await?;
    pool.close().await;
    Ok(owner)
}

#[tokio::test]
async fn v7_upgrade_activates_with_damaged_drafts_and_keeps_the_original_bytes() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let owner = create_old_profile(base, 7).await?;
    let draft = base.join(storage::DRAFTS);
    let damaged = b"[{\"cardId\":\"card\",\"field\":\"description\",\"text\":\"unfinished";
    fs::write(&draft, damaged)?;
    let original = fs::read(base.join(DATABASE))?;
    let profile = Profile::open(base).await?;
    check_migrated_history(&profile, &owner).await?;
    let active_root = profile.root().to_owned();
    assert_ne!(active_root, base);
    assert!(active_root.join(storage::DRAFTS_RETAINED).is_file());
    assert!(!active_root.join(storage::DRAFTS).exists());
    assert_eq!(fs::read(&draft)?, damaged);
    assert_eq!(fs::read(base.join(DATABASE))?, original);
    assert!(!profile
        .backup()
        .await?
        .join(storage::DRAFTS_RETAINED)
        .exists());
    profile.close().await;
    let reopened = Profile::open(base).await?;
    assert_eq!(reopened.root(), active_root);
    assert!(reopened.root().join(storage::DRAFTS_RETAINED).is_file());
    reopened.close().await;
    Ok(())
}

#[tokio::test]
async fn v7_upgrade_refuses_an_unsafe_drafts_entry() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    create_old_profile(base, 7).await?;
    let draft = base.join(storage::DRAFTS);
    let outside = tempdir()?;
    let other = outside.path().join("other");
    fs::write(&other, b"private fixture")?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&other, &draft)?;
    #[cfg(not(unix))]
    fs::create_dir(&draft)?;
    assert!(matches!(
        Profile::open(base).await,
        Err(ProfileError::DraftUnavailable)
    ));
    assert!(!base.join(POINTER).exists());
    assert_eq!(fs::read(&other)?, b"private fixture");
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn v7_upgrade_does_not_mask_a_real_draft_read_error() -> TestResult {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = tempdir()?;
    let base = dir.path();
    create_old_profile(base, 7).await?;
    let draft = base.join(storage::DRAFTS);
    fs::write(&draft, b"[]")?;
    let lock = fs::File::options().read(true).share_mode(0).open(&draft)?;
    assert!(matches!(
        Profile::open(base).await,
        Err(ProfileError::DraftUnavailable)
    ));
    assert!(!base.join(POINTER).exists());
    drop(lock);
    assert_eq!(fs::read(&draft)?, b"[]");
    Ok(())
}

async fn check_migrated_history(p: &Profile, owner: &str) -> TestResult {
    assert_eq!(p.owner_id(), owner);
    assert_eq!(fs::read(p.root().join("uploads/saved.jpg"))?, b"old");
    let indexes = sqlx::query_scalar::<_, String>(
        "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='Activity'
         AND (name GLOB 'Activity_boardId_createdAt*' OR name GLOB 'Activity_cardId_createdAt*')
         ORDER BY name",
    )
    .fetch_all(&p.pool)
    .await?;
    assert_eq!(
        indexes,
        [
            "Activity_boardId_createdAt_id_idx",
            "Activity_cardId_createdAt_id_idx"
        ]
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT (SELECT commandSeq=1 FROM DesktopProfile)
              AND EXISTS(SELECT 1 FROM CommandCardTouch WHERE seq=1 AND touch='card:card')
              AND EXISTS(SELECT 1 FROM Activity WHERE id='added' AND cardId='card' AND createdAt=11
                         AND json_extract(details,'$.fileName')='user name.jpg')",
        )
        .fetch_one(&p.pool)
        .await?
    );
    Ok(())
}

#[tokio::test]
async fn upgrade_clears_a_missing_thumbnail_only_in_the_validated_copy() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let owner = create_v1_profile(base).await?;
    let original_db = fs::read(base.join(DATABASE))?;
    fs::remove_file(base.join("uploads/thumb.jpg"))?;
    let p = Profile::open(base).await?;
    assert_ne!(p.root(), base);
    check_migrated_history(&p, &owner).await?;
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>("SELECT thumbnailName FROM Attachment")
            .fetch_one(&p.pool)
            .await?,
        None
    );
    assert!(fs::read(base.join(DATABASE))? == original_db);
    assert!(p.backup().await.is_ok());
    p.close().await;
    Ok(())
}

#[tokio::test]
async fn missing_original_blocks_upgrade_and_leaves_the_source_selected() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    create_v1_profile(base).await?;
    let original_db = fs::read(base.join(DATABASE))?;
    fs::remove_file(base.join("uploads/saved.jpg"))?;
    assert!(matches!(
        Profile::open(base).await,
        Err(ProfileError::MissingOriginal)
    ));
    assert!(!base.join(POINTER).exists());
    assert!(fs::read(base.join(DATABASE))? == original_db);
    assert_eq!(fs::read_dir(base.join("backups"))?.count(), 0);
    Ok(())
}

#[tokio::test]
async fn restore_can_omit_a_thumbnail_from_an_existing_manifest() -> TestResult {
    let dir = tempdir()?;
    let p = fixture(dir.path()).await?;
    let copy = p.backup().await?;
    p.close().await;
    fs::remove_file(copy.join("uploads/thumb.jpg"))?;
    Profile::restore(dir.path(), &copy).await?;
    let p = Profile::open(dir.path()).await?;
    assert_eq!(fs::read(p.root().join("uploads/saved.jpg"))?, b"old");
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>("SELECT thumbnailName FROM Attachment")
            .fetch_one(&p.pool)
            .await?,
        None
    );
    p.close().await;
    Ok(())
}

#[tokio::test]
async fn v1_upgrade_preserves_live_access_and_a_restorable_snapshot() -> TestResult {
    let dir = tempdir()?;
    let base = dir.path();
    let owner = create_v1_profile(base).await?;
    let drafts = br#"[{"cardId":"card","field":"comment","text":"unfinished"}]"#;
    fs::write(base.join("editor-drafts.json"), drafts)?;
    let original = fs::read(base.join(DATABASE))?;
    let p = Profile::open(base).await?;
    assert_ne!(p.root(), base);
    assert_eq!(active(base)?, p.root());
    assert_eq!(selection(base)?.unwrap().previous, ORIGINAL);
    check_migrated_history(&p, &owner).await?;
    let mut copies = fs::read_dir(base.join("backups"))?;
    let snapshot = copies.next().unwrap()?.path();
    assert!(copies.next().is_none());
    let before = verify::inspect(&snapshot.join(DATABASE)).await?;
    assert_eq!((before.schema, before.commands, before.sequence), (1, 1, 1));
    assert_eq!(fs::read(p.root().join("editor-drafts.json"))?, drafts);
    assert!(!snapshot.join("editor-drafts.json").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(p.root().join("editor-drafts.json"))?
                .permissions()
                .mode()
                & 0o077,
            0
        );
    }
    let upgraded = p.backup().await?;
    assert!(!upgraded.join("editor-drafts.json").exists());
    let after = verify::inspect(&upgraded.join(DATABASE)).await?;
    assert_eq!(
        after,
        verify::Inventory {
            schema: db::MIGRATIONS.iter().next_back().unwrap().version,
            ..before
        }
    );
    let mut live = rename(&p, "after-upgrade").await;
    live.actor.token_id = Some("t".into());
    live.actor.token_hash = Some("test".into());
    live.actor.session_id = Some("s".into());
    p.writer().submit(live).await?;
    p.close().await;
    assert!(fs::read(base.join(DATABASE))? == original);

    // Explicit recovery of the pre-upgrade backup must still revoke old access.
    let recovery = tempdir()?;
    Profile::restore(recovery.path(), &snapshot).await?;
    let restored = Profile::open(recovery.path()).await?;
    check_migrated_history(&restored, &owner).await?;
    assert!(!restored.root().join("editor-drafts.json").exists());
    check_reset(&restored).await?;
    restored.close().await;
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

#[tokio::test]
async fn interrupted_first_migrations_recover_only_an_empty_known_schema() -> TestResult {
    for version in [0, 1, 6] {
        let dir = tempdir()?;
        let root = dir.path();
        let db = root.join(DATABASE);
        let mut conn = SqliteConnectOptions::new()
            .filename(&db)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .connect()
            .await?;
        db::MIGRATIONS
            .run_direct(Some(version), &mut conn, false)
            .await?;
        conn.close().await?;
        let profile = Profile::open(root).await?;
        let owner = profile.owner_id().to_owned();
        profile.close().await;
        let reopened = Profile::open(root).await?;
        assert_eq!(reopened.owner_id(), owner);
        reopened.close().await;
    }
    Ok(())
}

#[tokio::test]
async fn unfinished_schema_with_user_data_is_not_a_fresh_install() -> TestResult {
    let dir = tempdir()?;
    let root = dir.path();
    let db = root.join(DATABASE);
    let mut conn = SqliteConnectOptions::new()
        .filename(&db)
        .create_if_missing(true)
        .connect()
        .await?;
    db::MIGRATIONS.run_direct(Some(1), &mut conn, false).await?;
    sqlx::query("INSERT INTO User(id,email) VALUES('keep','keep@janosik.invalid')")
        .execute(&mut conn)
        .await?;
    conn.close().await?;
    let original = fs::read(&db)?;
    assert!(matches!(
        Profile::open(root).await,
        Err(ProfileError::Recovery)
    ));
    assert_eq!(fs::read(&db)?, original);
    assert!(!root.join(POINTER).exists());
    Ok(())
}
