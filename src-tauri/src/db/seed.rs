use crate::profile::ProfileError;
use cuid2::create_id;
use serde_json::json;
use sqlx::{Sqlite, SqlitePool, Transaction};

fn locale(value: &str) -> &'static str {
    if value
        .split(['-', '_'])
        .next()
        .is_some_and(|lang| lang.eq_ignore_ascii_case("ru"))
    {
        "ru"
    } else {
        "en"
    }
}

/// A profile row, not a board count, identifies an initialized workspace.
pub(crate) async fn owner(pool: &SqlitePool) -> Result<String, ProfileError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let result = find_or_create(&mut tx).await;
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

async fn find_or_create(tx: &mut Transaction<'_, Sqlite>) -> Result<String, ProfileError> {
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
    let lang = sys_locale::get_locale().unwrap_or_default();
    let now: i64 = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut **tx)
        .await?;

    sqlx::query(
        "INSERT INTO User(id, email, displayName, locale, createdAt)
                 VALUES (?, 'owner@janosik.invalid', 'Владелец', ?, ?)",
    )
    .bind(&owner)
    .bind(locale(&lang))
    .bind(now)
    .execute(&mut **tx)
    .await?;
    sqlx::query("INSERT INTO DesktopProfile(id, ownerId, commandSeq) VALUES (1, ?, 0)")
        .bind(&owner)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "INSERT INTO Board(id, title, workflow, createdAt, updatedAt)
                 VALUES (?, 'Моя доска', ?, ?, ?)",
    )
    .bind(&board)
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
    for (position, (id, title)) in columns
        .iter()
        .zip(["План", "В работе", "Готово"])
        .enumerate()
    {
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

#[test]
fn selects_a_supported_language() {
    assert_eq!(locale("ru-RU"), "ru");
    assert_eq!(locale("RU_BY"), "ru");
    assert_eq!(locale("fr-FR"), "en");
    assert_eq!(locale(""), "en");
}
