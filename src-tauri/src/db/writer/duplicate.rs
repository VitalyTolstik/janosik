//! Duplicate a card or a column without copying links, events, attachments or
//! authority. All keys, children and positions are committed by the caller.

use super::{
    columns,
    command::{current_version, Mutation},
    create, input, Command, WriteError,
};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};
use std::collections::HashSet;

pub(super) fn prepare(cmd: &mut Command, at: i64) -> Result<(), WriteError> {
    let a = &cmd.action;
    let mut clean = input::base(cmd, at)?;
    let single = a["type"] == "DUPLICATE_CARD";
    if single {
        clean["cardId"] = json!(input::id(&a["cardId"])?);
        clean["newCardId"] = json!(input::new_card_id(&a["newCardId"])?);
    } else {
        clean["columnId"] = json!(columns::column_id(&a["columnId"])?);
        clean["newColumnId"] = json!(columns::column_id(&a["newColumnId"])?);
        let ids = a["newCardIds"]
            .as_array()
            .filter(|v| v.len() <= 1_000)
            .ok_or(WriteError::Invalid)?;
        let mut seen = HashSet::with_capacity(ids.len());
        for v in ids {
            if !seen.insert(input::new_card_id(v)?) {
                return Err(WriteError::Invalid);
            }
        }
        clean["newCardIds"] = a["newCardIds"].clone();
    }
    if !a["title"].is_null() {
        clean["title"] = json!(input::text(&a["title"], if single { 300 } else { 100 })?);
    }
    if !a["redo"].is_null() && a["redo"] != false {
        return Err(WriteError::Invalid);
    }
    cmd.action = clean;
    Ok(())
}

#[derive(Serialize)]
struct CopyRow {
    original: String,
    id: String,
    title: String,
    pos: i64,
    key: String,
}

struct Plan {
    column: String,
    rows: Vec<CopyRow>,
    result: Mutation,
}

fn copy_title(action: &Value, source: &str) -> String {
    let title = input::trim(action["title"].as_str().unwrap_or(source));
    if title.is_empty() {
        "—".to_owned()
    } else {
        title.to_owned()
    }
}

async fn one_card(db: &mut SqliteConnection, cmd: &Command) -> Result<Plan, WriteError> {
    let a = &cmd.action;
    let original = input::id(&a["cardId"])?;
    let id = input::new_card_id(&a["newCardId"])?;
    let (column, title, offset): (String, String, i64) = sqlx::query_as(
        "SELECT c.id,k.title,
         (SELECT count(*) FROM Card r WHERE r.columnId=k.columnId AND r.deletedAt IS NULL
          AND r.archivedAt IS NULL AND (r.position,r.id)<=(k.position,k.id))
         FROM Card k JOIN [Column] c ON c.id=k.columnId AND c.boardId=? AND c.deletedAt IS NULL
         WHERE k.id=? AND k.deletedAt IS NULL AND k.archivedAt IS NULL",
    )
    .bind(&cmd.board_id)
    .bind(original)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::NotFound)?;
    let pos = create::make_room(db, &cmd.board_id, &column, id, Some(offset as u64)).await?;
    let version: i64 =
        sqlx::query_scalar("UPDATE [Column] SET version=version+1 WHERE id=? RETURNING version")
            .bind(&column)
            .fetch_one(&mut *db)
            .await?;
    let title = copy_title(a, &title);
    let result = Mutation {
        versions: vec![(format!("column:{column}"), version)],
        detail: Some(json!({"detail":title})),
        ..Mutation::default()
    };
    Ok(Plan {
        column,
        rows: vec![CopyRow {
            original: original.into(),
            id: id.into(),
            pos,
            title,
            key: String::new(),
        }],
        result,
    })
}

async fn one_column(db: &mut SqliteConnection, cmd: &Command) -> Result<Plan, WriteError> {
    let a = &cmd.action;
    let board = &cmd.board_id;
    let source = columns::column_id(&a["columnId"])?;
    let column = columns::column_id(&a["newColumnId"])?;
    let mut ids = columns::column_ids(db, board).await?;
    let pos = ids
        .iter()
        .position(|v| v == source)
        .ok_or(WriteError::NotFound)?
        + 1;
    if ids.len() >= columns::COLUMN_LIMIT {
        return Err(WriteError::Wip(
            String::new(),
            current_version(db, board).await?,
        ));
    }
    let fresh = a["newCardIds"].as_array().ok_or(WriteError::Invalid)?;
    let originals:Vec<(String,String)>=sqlx::query_as(
        "SELECT id,title FROM Card WHERE columnId=? AND deletedAt IS NULL AND archivedAt IS NULL ORDER BY position,id"
    ).bind(source).fetch_all(&mut *db).await?;
    if fresh.len() != originals.len() {
        return Err(WriteError::VersionConflict(
            current_version(db, board).await?,
        ));
    }
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM [Column] WHERE id=?)
          OR EXISTS(SELECT 1 FROM json_each(?) j CROSS JOIN Card k ON k.id=j.value)",
    )
    .bind(column)
    .bind(Json(fresh))
    .fetch_one(&mut *db)
    .await?;
    if taken {
        return Err(WriteError::IdConflict(current_version(db, board).await?));
    }
    let mut rows = Vec::with_capacity(fresh.len());
    for (i, ((original, title), next)) in originals.into_iter().zip(fresh).enumerate() {
        rows.push(CopyRow {
            original,
            id: input::new_card_id(next)?.to_owned(),
            title: if input::trim(&title).is_empty() {
                "—".into()
            } else {
                title
            },
            pos: i as i64,
            key: String::new(),
        });
    }
    let title: String = sqlx::query_scalar("SELECT title FROM [Column] WHERE boardId=? AND id=?")
        .bind(board)
        .bind(source)
        .fetch_one(&mut *db)
        .await?;
    let title = copy_title(a, &title);
    let at = a["at"].as_i64().ok_or(WriteError::Invalid)?;
    sqlx::query(
        "INSERT INTO [Column](id,boardId,title,wipLimit,accentType,accentValue,position,createdAt,updatedAt)
         SELECT ?1,boardId,?2,wipLimit,accentType,accentValue,?3,?4,?4 FROM [Column] WHERE id=?5 AND boardId=?6"
    ).bind(column).bind(&title).bind(pos as i64).bind(at).bind(source).bind(board).execute(&mut *db).await?;
    ids.insert(pos, column.to_owned());
    columns::write_columns(db, board, &ids).await?;
    let result = Mutation {
        versions: vec![(format!("column:{column}"), 0)],
        detail: Some(json!({"changes":[{"field":"column","from":null,"to":title}]})),
        ..Mutation::default()
    };
    Ok(Plan {
        column: column.to_owned(),
        rows,
        result,
    })
}

// Match shared duplicateChecklistId exactly, including JS UTF-16 code units.
fn checklist_base(id: &str) -> String {
    let lane = |start: u64| {
        id.encode_utf16().fold(start, |n, unit| {
            (n ^ u64::from(unit)).wrapping_mul(0x100000001b3)
        })
    };
    format!(
        "dup-{:016x}{:016x}",
        lane(0xcbf29ce484222325),
        lane(0x84222325cbf29ce4)
    )
}

async fn children(
    db: &mut SqliteConnection,
    rows: &[CopyRow],
    change: &mut Mutation,
) -> Result<(), WriteError> {
    let active: Vec<(i64, String, i64)> = sqlx::query_as(
        "SELECT j.key,ch.id,row_number() OVER (PARTITION BY j.key ORDER BY ch.position,ch.id)-1
         FROM json_each(?) j CROSS JOIN Checklist ch ON ch.cardId=j.value->>'original'
         WHERE ch.deletedAt IS NULL ORDER BY j.key,ch.position,ch.id",
    )
    .bind(Json(rows))
    .fetch_all(&mut *db)
    .await?;
    if active.is_empty() {
        return Ok(());
    }
    let mut lists = Vec::with_capacity(active.len());
    for (index, original, position) in active {
        let row = rows.get(index as usize).ok_or(WriteError::Corrupt)?;
        let new_id = format!("{}~cl~{position}", checklist_base(&row.id));
        change.versions.push((format!("checklist:{new_id}"), 0));
        lists.push(json!({"original":original,"id":new_id,"card":row.id,"pos":position}));
    }
    sqlx::query(
        "INSERT INTO Checklist(id,cardId,title,position)
         SELECT j.value->>'id',j.value->>'card',ch.title,j.value->>'pos'
           FROM json_each(?) j CROSS JOIN Checklist ch ON ch.id=j.value->>'original'",
    )
    .bind(Json(&lists))
    .execute(&mut *db)
    .await?;
    let item_ids: Vec<String> = sqlx::query_scalar(
        "WITH children AS (
          SELECT j.value->>'id' AS parent,i.text,i.done,
            row_number() OVER(PARTITION BY j.key ORDER BY i.position,i.id)-1 AS pos
          FROM json_each(?) j CROSS JOIN ChecklistItem i ON i.checklistId=j.value->>'original'
          WHERE i.deletedAt IS NULL
         )
         INSERT INTO ChecklistItem(id,checklistId,text,done,position)
           SELECT parent||'~i~'||pos,parent,text,done,pos FROM children RETURNING id",
    )
    .bind(Json(&lists))
    .fetch_all(&mut *db)
    .await?;
    change.versions.extend(
        item_ids
            .into_iter()
            .map(|id| (format!("checklistItem:{id}"), 0)),
    );
    Ok(())
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    cmd: &Command,
    now: i64,
) -> Result<Mutation, WriteError> {
    let Plan {
        column,
        mut rows,
        mut result,
    } = if cmd.action["type"] == "DUPLICATE_CARD" {
        one_card(db, cmd).await?
    } else {
        one_column(db, cmd).await?
    };
    if rows.is_empty() {
        return Ok(result);
    }
    let at = cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?;
    let (prefix, first) = create::allocate_range(db, &cmd.board_id, now, rows.len() as i64).await?;
    let mut keys = serde_json::Map::new();
    for (i, row) in rows.iter_mut().enumerate() {
        row.key = format!("{prefix}-{:03}", first + i as i64);
        keys.insert(row.id.clone(), json!(row.key));
        result.versions.push((format!("card:{}", row.id), 1));
    }
    result
        .extras
        .insert("issueKeys".to_owned(), Value::Object(keys));

    // Both endpoints are scoped before any child row is copied. A new task has
    // its own identity and never inherits an active agent lease.
    let inserted=sqlx::query(
        "INSERT INTO Card(id,columnId,title,position,issueKey,version,lastActorId,createdAt,updatedAt,
           description,descriptionLength,coverType,coverValue,dueDate,priority,assigneeId,
           acceptanceCriteria,definitionOfDone,epicId)
         SELECT j.value->>'id',?2,j.value->>'title',j.value->>'pos',j.value->>'key',1,?3,?4,?4,
           k.description,k.descriptionLength,k.coverType,k.coverValue,k.dueDate,k.priority,k.assigneeId,
           k.acceptanceCriteria,k.definitionOfDone,e.id
         FROM json_each(?1) j CROSS JOIN Card k ON k.id=j.value->>'original'
         CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=?5 AND c.deletedAt IS NULL
         LEFT JOIN Epic e ON e.id=k.epicId AND e.boardId=?5 AND e.deletedAt IS NULL
         WHERE k.deletedAt IS NULL AND k.archivedAt IS NULL"
    ).bind(Json(&rows)).bind(&column).bind(&cmd.actor.user_id).bind(at).bind(&cmd.board_id)
        .execute(&mut *db).await?;
    if inserted.rows_affected() != rows.len() as u64 {
        return Err(WriteError::Corrupt);
    }
    sqlx::query(
        "INSERT INTO CardLabel(cardId,labelId,position)
         SELECT j.value->>'id',l.id,p.position FROM json_each(?1) j
         CROSS JOIN CardLabel p ON p.cardId=j.value->>'original'
         CROSS JOIN Label l ON l.id=p.labelId AND l.boardId=?2 AND l.deletedAt IS NULL",
    )
    .bind(Json(&rows))
    .bind(&cmd.board_id)
    .execute(&mut *db)
    .await?;
    let epics:Vec<(String,i64)>=sqlx::query_as(
        "SELECT DISTINCT 'epic:'||e.id,e.version FROM json_each(?1) j
         CROSS JOIN Card k ON k.id=j.value->>'id' CROSS JOIN Epic e ON e.id=k.epicId AND e.boardId=?2"
    ).bind(Json(&rows)).bind(&cmd.board_id).fetch_all(&mut *db).await?;
    result.versions.extend(epics);
    if let Err(e) = children(db, &rows, &mut result).await {
        if matches!(&e,WriteError::Storage(sqlx::Error::Database(cause)) if cause.is_unique_violation())
        {
            return Err(WriteError::IdConflict(
                current_version(db, &cmd.board_id).await?,
            ));
        }
        return Err(e);
    }
    Ok(result)
}
