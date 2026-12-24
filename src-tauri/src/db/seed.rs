use crate::{locale, profile::ProfileError};
use cuid2::create_id;
use serde_json::json;
use sqlx::{Sqlite, SqlitePool, Transaction};

/// A profile row, not a board count, identifies an initialized workspace.
pub(crate) async fn owner(pool: &SqlitePool) -> Result<String, ProfileError> {
    owner_in_language(pool, locale::system_language()).await
}

async fn owner_in_language(pool: &SqlitePool, lang: &str) -> Result<String, ProfileError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let result = find_or_create(&mut tx, lang).await;
    match result {
        Ok(id) => {
            tx.commit().await?;
            Ok(id)
        }
        Err(error) => {
            tx.rollback().await?;
            Err(error)
        }
    }
}

async fn find_or_create(
    tx: &mut Transaction<'_, Sqlite>,
    lang: &str,
) -> Result<String, ProfileError> {
    let owner = sqlx::query_scalar::<_, String>(
        "SELECT u.id FROM DesktopProfile p JOIN User u ON u.id=p.ownerId
         WHERE p.id=1 AND u.disabledAt IS NULL AND u.id<>''",
    )
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(id) = owner {
        return Ok(id);
    }
    let partial: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM DesktopProfile) OR EXISTS(SELECT 1 FROM User)
             OR EXISTS(SELECT 1 FROM Board) OR EXISTS(SELECT 1 FROM BoardCardKeyNamespace)",
    )
    .fetch_one(&mut **tx)
    .await?;
    if partial {
        return Err(ProfileError::Incomplete);
    }

    let owner = create_id();
    let board = create_id();
    let columns = [create_id(), create_id(), create_id()];
    let workflow = json!({
        "schemaVersion": 1,
        "enabled": false,
        "doneColumnIds": [columns[2]],
        "transitions": []
    });
    let (display_name, board_title, column_titles) = if lang == "ru" {
        ("Владелец", "Моя доска", ["План", "В работе", "Готово"])
    } else {
        ("Owner", "My board", ["To do", "In progress", "Done"])
    };
    let now: i64 = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut **tx)
        .await?;

    sqlx::query(
        "INSERT INTO User(id, email, displayName, locale, createdAt)
                 VALUES (?, 'owner@janosik.invalid', ?, ?, ?)",
    )
    .bind(&owner)
    .bind(display_name)
    .bind(lang)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    sqlx::query("INSERT INTO DesktopProfile(id, ownerId, commandSeq) VALUES (1, ?, 0)")
        .bind(&owner)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "INSERT INTO Board(id, title, workflow, createdAt, updatedAt)
                 VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&board)
    .bind(board_title)
    .bind(workflow.to_string())
    .bind(now)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO BoardCardKeyNamespace(id, prefix, boardId, backfillCompletedAt, createdAt, updatedAt)
         VALUES (?, 'JAN', ?, ?, ?, ?)",
    )
    .bind(create_id()).bind(&board).bind(now).bind(now).bind(now).execute(&mut **tx).await?;
    for (position, (id, title)) in columns.iter().zip(column_titles).enumerate() {
        sqlx::query(
            "INSERT INTO [Column](id, boardId, title, position, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(&board)
        .bind(title)
        .bind(position as i32)
        .bind(now)
        .bind(now)
        .execute(&mut **tx)
        .await?;
    }
    Ok(owner)
}

#[tokio::test]
async fn starter_copy_uses_initial_language_without_rewriting_a_seeded_profile(
) -> Result<(), ProfileError> {
    for (lang, name, title, columns) in [
        ("en", "Owner", "My board", ["To do", "In progress", "Done"]),
        (
            "ru",
            "Владелец",
            "Моя доска",
            ["План", "В работе", "Готово"],
        ),
    ] {
        let dir = tempfile::tempdir()?;
        let pool = super::open(&dir.path().join("local.db")).await?;
        let owner = owner_in_language(&pool, lang).await?;
        let other = if lang == "en" { "ru" } else { "en" };
        assert_eq!(owner_in_language(&pool, other).await?, owner);
        let identity: (String, String) =
            sqlx::query_as("SELECT displayName,locale FROM User WHERE id=?")
                .bind(&owner)
                .fetch_one(&pool)
                .await?;
        assert_eq!((identity.0.as_str(), identity.1.as_str()), (name, lang));
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT title FROM Board")
                .fetch_one(&pool)
                .await?,
            title
        );
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT title FROM [Column] ORDER BY position")
                .fetch_all(&pool)
                .await?,
            columns
        );
        pool.close().await;
    }
    Ok(())
}
