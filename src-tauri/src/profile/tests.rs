use super::*;
use serde_json::{json, Value};
use tempfile::tempdir;

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[tokio::test]
async fn creates_a_complete_private_profile_before_the_first_command() -> Result {
    let dir = tempdir()?;
    let root = dir.path().join("Профиль 1");
    let profile = Profile::open(&root).await?;
    assert_eq!(profile.root(), root);
    for folder in [&root, &root.join("uploads"), &root.join("backups")] {
        assert!(folder.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(folder.metadata()?.permissions().mode() & 0o777, 0o700);
        }
    }
    let (owner, name, email, locale, seq): (String, String, String, String, i64) = sqlx::query_as(
        "SELECT u.id, displayName, email, locale, commandSeq
             FROM User u JOIN DesktopProfile p ON u.id=p.ownerId WHERE p.id=1",
    )
    .fetch_one(&profile.pool)
    .await?;
    assert_eq!(owner, profile.owner_id());
    assert!(cuid2::is_cuid2(&owner));
    assert_eq!(email, "owner@janosik.invalid");
    assert_eq!(locale, crate::locale::system_language());
    let (expected_name, expected_title, expected_columns) = if locale == "ru" {
        (
            "Владелец",
            "Моя доска",
            [("План", 0), ("В работе", 1), ("Готово", 2)],
        )
    } else {
        (
            "Owner",
            "My board",
            [("To do", 0), ("In progress", 1), ("Done", 2)],
        )
    };
    assert_eq!(name, expected_name);
    assert_eq!(seq, 0);

    let (board, title, prefix, last, workflow): (String, String, String, i64, String) =
        sqlx::query_as(
            "SELECT b.id, title, prefix, lastNumber, workflow FROM Board b
             JOIN BoardCardKeyNamespace n ON b.id=n.boardId
             WHERE n.backfillCompletedAt IS NOT NULL AND b.updatedAt>0",
        )
        .fetch_one(&profile.pool)
        .await?;
    assert!(cuid2::is_cuid2(&board));
    assert_eq!(
        (title.as_str(), prefix.as_str(), last),
        (expected_title, "JAN", 0)
    );
    let columns: Vec<(String, String, i32)> = sqlx::query_as(
        "SELECT id, title, position FROM [Column] WHERE boardId=? ORDER BY position",
    )
    .bind(&board)
    .fetch_all(&profile.pool)
    .await?;
    assert_eq!(
        columns
            .iter()
            .map(|(_, title, pos)| (title.as_str(), *pos))
            .collect::<Vec<_>>(),
        expected_columns
    );
    assert_eq!(
        serde_json::from_str::<Value>(&workflow)?,
        json!({
            "schemaVersion": 1,
            "enabled": false,
            "doneColumnIds": [columns[2].0],
            "transitions": []
        })
    );
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn one_writer_per_profile_and_no_seed_after_deleting_the_last_board() -> Result {
    let dir = tempdir()?;
    let root = dir.path().join("main");
    let profile = Profile::open(&root).await?;
    let owner = profile.owner_id().to_owned();
    assert!(matches!(
        Profile::open(&root).await,
        Err(ProfileError::InUse)
    ));
    let other = Profile::open(&dir.path().join("other")).await?;
    assert_ne!(other.owner_id(), owner);
    other.close().await;
    profile.close().await;

    let profile = Profile::open(&root).await?;
    assert_eq!(owner, profile.owner_id());
    let counts: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM Board), (SELECT count(*) FROM [Column]),
                (SELECT count(*) FROM BoardCardKeyNamespace), (SELECT count(*) FROM User)",
    )
    .fetch_one(&profile.pool)
    .await?;
    assert_eq!(counts, (1, 3, 1, 1));
    sqlx::query("UPDATE Board SET deletedAt=1")
        .execute(&profile.pool)
        .await?;
    profile.close().await;

    let profile = Profile::open(&root).await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Board WHERE deletedAt IS NULL")
            .fetch_one(&profile.pool)
            .await?,
        0
    );
    sqlx::raw_sql("DELETE FROM [Column]; DELETE FROM Board;")
        .execute(&profile.pool)
        .await?;
    profile.close().await;
    let profile = Profile::open(&root).await?;
    assert_eq!(profile.owner_id(), owner);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Board")
            .fetch_one(&profile.pool)
            .await?,
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT prefix FROM BoardCardKeyNamespace WHERE boardId IS NULL"
        )
        .fetch_one(&profile.pool)
        .await?,
        "JAN"
    );
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn seed_rolls_back_as_one_unit_and_releases_the_lock() -> Result {
    let dir = tempdir()?;
    let path = dir.path().join("janosik.db");
    let pool = db::open(&path).await?;
    sqlx::query(
        "CREATE TRIGGER reject_column BEFORE INSERT ON [Column] WHEN NEW.position=2
         BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
    )
    .execute(&pool)
    .await?;
    pool.close().await;
    assert!(matches!(
        Profile::open(dir.path()).await,
        Err(ProfileError::Seed(_))
    ));
    let pool = db::open(&path).await?;
    let partial: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM User) OR EXISTS(SELECT 1 FROM DesktopProfile)
                OR EXISTS(SELECT 1 FROM Board) OR EXISTS(SELECT 1 FROM BoardCardKeyNamespace)
                OR EXISTS(SELECT 1 FROM [Column])",
    )
    .fetch_one(&pool)
    .await?;
    assert!(!partial);
    sqlx::query("DROP TRIGGER reject_column")
        .execute(&pool)
        .await?;
    pool.close().await;
    Profile::open(dir.path()).await?.close().await;
    Ok(())
}

#[tokio::test]
async fn refuses_incomplete_or_disabled_profiles() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let owner = profile.owner_id().to_owned();
    let board: (String, String) = sqlx::query_as("SELECT id, title FROM Board")
        .fetch_one(&profile.pool)
        .await?;
    sqlx::query("UPDATE User SET disabledAt=10")
        .execute(&profile.pool)
        .await?;
    profile.close().await;
    assert!(matches!(
        Profile::open(dir.path()).await,
        Err(ProfileError::Incomplete)
    ));
    let pool = db::open(&dir.path().join("janosik.db")).await?;
    sqlx::raw_sql("DELETE FROM DesktopProfile; UPDATE User SET disabledAt=NULL;")
        .execute(&pool)
        .await?;
    pool.close().await;
    let error = Profile::open(dir.path())
        .await
        .err()
        .expect("a profile without ownership must be refused");
    assert!(matches!(&error, ProfileError::Incomplete));
    assert_eq!(
        crate::profile_open_error(&error, "en-US"),
        "The local profile is incomplete. Keep a copy of the original profile, then restore it from a complete backup. (desktop_profile_incomplete)"
    );
    assert_eq!(
        crate::profile_open_error(&error, "ru-RU"),
        "Локальный профиль неполный. Сохраните копию исходного профиля, затем восстановите его из полной резервной копии. (desktop_profile_incomplete)"
    );

    let pool = db::open(&dir.path().join("janosik.db")).await?;
    let owners: Vec<String> = sqlx::query_scalar("SELECT id FROM User")
        .fetch_all(&pool)
        .await?;
    let boards: Vec<(String, String)> = sqlx::query_as("SELECT id, title FROM Board")
        .fetch_all(&pool)
        .await?;
    let links: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM DesktopProfile")
        .fetch_one(&pool)
        .await?;
    assert_eq!(owners, vec![owner]);
    assert_eq!(boards, vec![board]);
    assert_eq!(links, 0);
    pool.close().await;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn refuses_a_redirected_database() -> Result {
    let dir = tempdir()?;
    let target = dir.path().join("outside");
    std::os::unix::fs::symlink(&target, dir.path().join("janosik.db"))?;
    assert!(matches!(
        Profile::open(dir.path()).await,
        Err(ProfileError::UnsafePath)
    ));
    assert!(!target.exists());
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn refuses_network_roots_before_opening_a_file() {
    for root in [
        r"\\example.invalid\test\profile",
        r"\\?\UNC\example.invalid\test\profile",
    ] {
        assert!(matches!(
            Profile::open(Path::new(root)).await,
            Err(ProfileError::NotLocal)
        ));
    }
}

#[tokio::test]
async fn missing_database_never_reseeds_over_recoverable_files() -> Result {
    for name in [
        "uploads/jd-aaaaaaaaaaaaaaaaaaaaaaaa.png",
        "janosik.db-wal",
        "janosik.db-shm",
        "janosik.db-journal",
        "editor-drafts.json",
    ] {
        let dir = tempdir()?;
        let root = dir.path();
        std::fs::create_dir(root.join("uploads"))?;
        std::fs::write(root.join(name), b"keep")?;
        assert!(matches!(
            Profile::open(root).await,
            Err(ProfileError::Recovery)
        ));
        assert!(!root.join("janosik.db").exists());
        assert_eq!(std::fs::read(root.join(name))?, b"keep");
    }
    Ok(())
}
