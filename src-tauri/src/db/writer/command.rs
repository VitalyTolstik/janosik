mod done;
pub(crate) use done::meets_definition_of_done;

use super::{Command, Receipt, Reply, WriteError, MAX_SAFE_INT};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

use crate::policy::{Operation, PolicyGate};

#[derive(Clone, Copy)]
enum Family {
    Rename,
    Create,
    Card,
    Column,
    Label,
    Checklist,
    Epic,
    Link,
    Workflow,
    Duplicate,
    Restore,
    Claim,
}

fn family(name: &str) -> Result<Family, WriteError> {
    Ok(match name {
        "RESTORE_CARD" | "RESTORE_COLUMN" | "RESTORE_COLUMN_CARDS" => Family::Restore,
        "ADD_CARD" => Family::Create,
        "CLAIM_CARD" => Family::Claim,
        "RENAME_BOARD" => Family::Rename,
        "ADD_COLUMN"
        | "RENAME_COLUMN"
        | "DELETE_COLUMN"
        | "ARCHIVE_COLUMN_CARDS"
        | "ARCHIVE_BOARD"
        | "UNARCHIVE_BOARD"
        | "MOVE_COLUMN"
        | "SORT_COLUMN"
        | "SET_COLUMN_CARD_ORDER"
        | "SET_COLUMN_ACCENT"
        | "SET_BOARD_COLUMN_STYLE" => Family::Column,
        "UPDATE_CARD" | "TOUCH_CARD" | "DELETE_CARD" | "ARCHIVE_CARD" | "UNARCHIVE_CARD"
        | "SET_CARD_DUE_DATE" | "SET_CARD_PRIORITY" | "SET_CARD_ASSIGN" | "SET_CARD_TASK_SPEC"
        | "SET_CARD_COVER" | "MOVE_CARD" => Family::Card,
        "DUPLICATE_COLUMN" | "DUPLICATE_CARD" => Family::Duplicate,
        "SET_CARD_LABEL" | "ADD_LABEL" | "RENAME_LABEL" | "SET_LABEL_COLOR" | "DELETE_LABEL"
        | "RESTORE_LABEL" => Family::Label,
        "ADD_CHECKLIST"
        | "RENAME_CHECKLIST"
        | "DELETE_CHECKLIST"
        | "RESTORE_CHECKLIST"
        | "ADD_CHECKLIST_ITEM"
        | "RENAME_CHECKLIST_ITEM"
        | "SET_CHECKLIST_ITEM_DONE"
        | "DELETE_CHECKLIST_ITEM"
        | "RESTORE_CHECKLIST_ITEM" => Family::Checklist,
        "ADD_EPIC" | "UPDATE_EPIC" | "SET_EPIC_STATUS" | "SET_CARD_EPIC" | "DELETE_EPIC"
        | "RESTORE_EPIC" => Family::Epic,
        "ADD_CARD_LINK" | "REMOVE_CARD_LINK" => Family::Link,
        "SET_COLUMN_WIP_LIMIT" | "SET_BOARD_WORKFLOW" => Family::Workflow,
        _ => return Err(WriteError::Unsupported),
    })
}

pub(crate) fn known_action(action: &Value) -> bool {
    action["type"]
        .as_str()
        .is_some_and(|name| family(name).is_ok())
}

fn prepare(cmd: &mut Command, now: i64) -> Result<Family, WriteError> {
    if cmd.if_match_versions.len() > super::MAX_VERSIONS
        || cmd.command_id.is_empty()
        || cmd.command_id.encode_utf16().count() > 64
        || cmd
            .if_match
            .is_some_and(|seq| !(0..=MAX_SAFE_INT).contains(&seq))
    {
        return Err(WriteError::Invalid);
    }
    let at = cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?;
    if at.unsigned_abs() > 8_640_000_000_000_000 {
        return Err(WriteError::Invalid);
    }
    let at = if now.abs_diff(at) > 300_000 { now } else { at };
    // Only public actions are dispatched. Never trust a client-supplied
    // "inverse" flag to authorize an internal restore or bypass limits.
    // A redo of an add or a copy must validate the original parameters,
    // then revive the retained rows instead of allocating new identities.
    let redo = cmd.action["redo"] == true
        && matches!(
            cmd.action["type"].as_str(),
            Some("ADD_CARD" | "ADD_COLUMN" | "DUPLICATE_COLUMN" | "DUPLICATE_CARD")
        );
    if redo {
        cmd.action
            .as_object_mut()
            .ok_or(WriteError::Invalid)?
            .remove("redo");
    }
    let family = family(cmd.action["type"].as_str().ok_or(WriteError::Invalid)?)?;
    match family {
        Family::Restore => super::restore::prepare(cmd, at)?,
        Family::Claim => super::claims::prepare(cmd, at)?,
        Family::Create => super::create::prepare(cmd, at)?,
        Family::Column => super::columns::prepare(cmd, at)?,
        Family::Card => super::cards::prepare(cmd, at)?,
        Family::Label => super::labels::prepare(cmd, at)?,
        Family::Checklist => super::checklists::prepare(cmd, at)?,
        Family::Epic => super::epics::prepare(cmd, at)?,
        Family::Link => super::links::prepare(cmd, at)?,
        Family::Workflow => super::workflow::prepare(cmd, at)?,
        Family::Duplicate => super::duplicate::prepare(cmd, at)?,
        Family::Rename => {
            let mut action = super::input::base(cmd, at)?;
            action["title"] = json!(super::input::text(&cmd.action["title"], 100)?);
            cmd.action = action;
        }
    }
    if redo {
        cmd.action["redo"] = json!(true);
        return Ok(Family::Restore);
    }
    Ok(family)
}

/// Compare parsed JSON so object order is immaterial. The server stamps the
/// route board and may clamp the client clock, just like actionFingerprint.
fn same_action(mut stored: Value, mut incoming: Value) -> bool {
    for value in [&mut stored, &mut incoming] {
        let Some(object) = value.as_object_mut() else {
            return false;
        };
        object.remove("at");
        object.remove("boardId");
        // The local sort result is journal metadata, never a request field.
        object.remove("resolvedCardIds");
    }
    stored == incoming
}

/// A conflict reports the latest committed sequence on the requested board.
pub(super) async fn current_version(
    db: &mut SqliteConnection,
    board: &str,
) -> Result<i64, WriteError> {
    sqlx::query_scalar("SELECT coalesce(max(seq),0) FROM Command WHERE boardId=?")
        .bind(board)
        .fetch_one(db)
        .await
        .map_err(WriteError::Storage)
}

async fn replay(db: &mut SqliteConnection, cmd: &Command) -> Result<Option<Receipt>, WriteError> {
    let key: Option<(String, i64)> =
        sqlx::query_as("SELECT boardId, createdAt FROM CommandKey WHERE id=?")
            .bind(&cmd.command_id)
            .fetch_optional(&mut *db)
            .await?;
    let Some((board, created_at)) = key else {
        return Ok(None);
    };
    if board != cmd.board_id {
        return Err(WriteError::IdConflict(
            current_version(db, &cmd.board_id).await?,
        ));
    }
    // An intent has its own request fingerprint and must replay only through
    // its original route. Action equality alone cannot verify the intent.
    #[derive(sqlx::FromRow)]
    struct Stored {
        actor: String,
        kind: String,
        token: Option<String>,
        session: Option<String>,
        payload: Json<Value>,
        result: Json<Value>,
        intent: bool,
    }
    let previous = sqlx::query_as::<_,Stored>(
        "SELECT c.actorId AS actor,c.actorType AS kind,c.apiTokenId AS token,
                c.agentSessionId AS session,c.payload,c.result,
                json_type(d.data,'$.intentFingerprint') IS NOT NULL AS intent
         FROM Command c LEFT JOIN CommandDetail d ON d.commandId=c.id AND d.createdAt=c.createdAt AND d.boardId=c.boardId
         WHERE c.id=? AND c.createdAt=? AND c.boardId=?",
    )
    .bind(&cmd.command_id)
    .bind(created_at)
    .bind(&cmd.board_id)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::Corrupt)?;
    if previous.intent
        || previous.actor != cmd.actor.user_id
        || previous.kind != cmd.actor.kind()
        || previous.token != cmd.actor.token_id
        || previous.session != cmd.actor.session_id
        || !same_action(previous.payload.0, cmd.action.clone())
    {
        return Err(WriteError::IdentityConflict);
    }
    Ok(Some(Receipt {
        response: previous.result.0,
        replayed: true,
    }))
}

async fn entity_versions(
    db: &mut SqliteConnection,
    board: &str,
    wanted: &[(&str, &str)],
) -> Result<Vec<Option<i64>>, WriteError> {
    let rows = sqlx::query_scalar(include_str!("../../../queries/check_versions.sql"))
        .bind(board)
        .bind(Json(wanted))
        .fetch_all(db)
        .await?;
    if rows.len() != wanted.len() {
        return Err(WriteError::Corrupt);
    }
    Ok(rows)
}

async fn check_version(db: &mut SqliteConnection, cmd: &Command) -> Result<(), WriteError> {
    if let Some(expected) = cmd.if_match {
        let latest = current_version(db, &cmd.board_id).await?;
        if expected != latest {
            return Err(WriteError::VersionConflict(latest));
        }
    }
    if cmd.if_match_versions.is_empty() {
        return Ok(());
    }
    let mut wanted = Vec::with_capacity(cmd.if_match_versions.len());
    for (key, expected) in &cmd.if_match_versions {
        let (kind, id) = key.split_once(':').ok_or(WriteError::Invalid)?;
        if !(0..=MAX_SAFE_INT).contains(expected)
            || id.is_empty()
            || !matches!(
                kind,
                "board" | "column" | "card" | "epic" | "label" | "checklist" | "checklistItem"
            )
            || (kind == "board" && id != cmd.board_id)
        {
            return Err(WriteError::Invalid);
        }
        wanted.push((kind, id));
    }
    let current = entity_versions(db, &cmd.board_id, &wanted).await?;
    // Purging a retained target is a missing restore, not a version race.
    // Unknown and foreign guarded ids remain indistinguishable.
    if current.iter().any(Option::is_none)
        && (cmd.action["type"]
            .as_str()
            .is_some_and(|kind| kind.starts_with("RESTORE_"))
            || cmd.action["redo"] == true)
    {
        return Err(WriteError::RestoreTargetMissing);
    }
    if current
        .iter()
        .zip(cmd.if_match_versions.values())
        .any(|(actual, expected)| actual.as_ref() != Some(expected))
    {
        let seq = current_version(db, &cmd.board_id).await?;
        // Never disclose whether an out-of-scope id exists. Only return
        // versions that were both requested and resolved on this board.
        return Err(stale(seq, cmd.if_match_versions.keys(), current));
    }
    Ok(())
}

fn stale<'a>(
    seq: i64,
    keys: impl Iterator<Item = &'a String>,
    versions: Vec<Option<i64>>,
) -> WriteError {
    let visible: std::collections::BTreeMap<_, _> = keys
        .zip(versions)
        .filter_map(|(key, n)| n.map(|v| (key.clone(), v)))
        .collect();
    if visible.is_empty() {
        WriteError::VersionConflict(seq)
    } else {
        WriteError::StaleEntities(seq, visible)
    }
}

/// A later command can fail after earlier writes changed versions. Re-read
/// only the conflict fields after rollback, before releasing the FIFO worker.
pub(super) async fn after_rollback(
    db: &mut SqliteConnection,
    board: &str,
    error: WriteError,
) -> Result<WriteError, WriteError> {
    Ok(match error {
        WriteError::StaleEntities(_, map) => {
            let ids = map
                .keys()
                .map(|k| k.split_once(':').ok_or(WriteError::Corrupt))
                .collect::<Result<Vec<_>, _>>()?;
            let current = entity_versions(db, board, &ids).await?;
            stale(current_version(db, board).await?, map.keys(), current)
        }
        WriteError::Workflow(mut body) => {
            body["currentVersion"] = json!(current_version(db, board).await?);
            WriteError::Workflow(body)
        }
        WriteError::VersionConflict(_) => {
            WriteError::VersionConflict(current_version(db, board).await?)
        }
        WriteError::IdConflict(_) => WriteError::IdConflict(current_version(db, board).await?),
        WriteError::Wip(id, _) => WriteError::Wip(id, current_version(db, board).await?),
        other => other,
    })
}

#[derive(Default)]
pub(super) struct Mutation {
    pub(super) resolved_order: Option<Vec<String>>,
    pub(super) noop: bool,
    pub(super) touches: Vec<String>,
    pub(super) versions: Vec<(String, i64)>,
    pub(super) detail: Option<Value>,
    pub(super) extras: serde_json::Map<String, Value>,
}

impl Mutation {
    pub(super) fn noop() -> Self {
        Self {
            noop: true,
            ..Self::default()
        }
    }
}

async fn rename(db: &mut SqliteConnection, cmd: &Command) -> Result<Mutation, WriteError> {
    let previous: String = sqlx::query_scalar("SELECT title FROM Board WHERE id=?")
        .bind(&cmd.board_id)
        .fetch_one(&mut *db)
        .await?;
    let title = super::input::trim(cmd.action["title"].as_str().ok_or(WriteError::Invalid)?);
    if title == previous {
        return Ok(Mutation::noop());
    }
    sqlx::query("UPDATE Board SET title=? WHERE id=?")
        .bind(title)
        .bind(&cmd.board_id)
        .execute(&mut *db)
        .await?;
    Ok(Mutation {
        detail: Some(json!({"changes":[{"field":"title","from":previous,"to":title}]})),
        ..Mutation::default()
    })
}

/// The action, receipt, ordered touches and visible board revision are a
/// single commit. Queue retries are answered directly from the stored result.
async fn record(
    db: &mut SqliteConnection,
    mut cmd: Command,
    seq: i64,
    now: i64,
    change: Mutation,
) -> Reply {
    let mut touches = Vec::new();
    let mut versions = serde_json::Map::new();
    if !change.noop {
        let version: i64 = sqlx::query_scalar(
            "UPDATE Board SET updatedAt=?, version=version+1, aggregateRevision=aggregateRevision+1
         WHERE id=? RETURNING version",
        )
        .bind(cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?)
        .bind(&cmd.board_id)
        .fetch_one(&mut *db)
        .await?;
        let board = (format!("board:{}", cmd.board_id), version);
        for (key, n) in std::iter::once(board).chain(change.versions) {
            if !versions.contains_key(&key) {
                touches.push(key.clone());
            }
            versions.insert(key, json!(n));
        }
        if !change.touches.is_empty() {
            // A sort or column move can touch rows without bumping their
            // versions. Clients still need those versions to guard an undo.
            let ids = change
                .touches
                .iter()
                .map(|key| key.split_once(':').ok_or(WriteError::Corrupt))
                .collect::<Result<Vec<_>, _>>()?;
            let current = entity_versions(db, &cmd.board_id, &ids).await?;
            for (key, n) in change.touches.into_iter().zip(current) {
                if !versions.contains_key(&key) {
                    touches.push(key.clone());
                    versions.insert(key, json!(n.ok_or(WriteError::Corrupt)?));
                }
            }
        }
    }
    let mut response = Value::Object(change.extras);
    if let Some(ids) = change.resolved_order {
        cmd.action["resolvedCardIds"] = json!(ids);
    }
    response["seq"] = json!(seq);
    response["versions"] = Value::Object(versions);
    let kind = cmd.action["type"].as_str().ok_or(WriteError::Invalid)?;
    sqlx::query(
        "INSERT INTO Command(id,boardId,actorId,actorType,apiTokenId,agentSessionId,seq,type,payload,result,touches,createdAt,agentName)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,(SELECT name FROM ApiToken WHERE id=?5 AND userId=?3))"
    )
    .bind(&cmd.command_id).bind(&cmd.board_id).bind(&cmd.actor.user_id)
    .bind(cmd.actor.kind()).bind(&cmd.actor.token_id).bind(&cmd.actor.session_id).bind(seq).bind(kind).bind(Json(&cmd.action))
    .bind(Json(&response)).bind(Json(touches)).bind(now).execute(&mut *db).await?;
    if let Some(detail) = change.detail {
        sqlx::query("INSERT INTO CommandDetail(commandId,boardId,createdAt,data) VALUES(?,?,?,?)")
            .bind(&cmd.command_id)
            .bind(&cmd.board_id)
            .bind(now)
            .bind(Json(detail))
            .execute(&mut *db)
            .await?;
    }
    Ok(Receipt {
        response,
        replayed: false,
    })
}

// Order and membership changes can promote a whole column even when no
// MOVE_CARD was requested. In the absence of a configured, live Done column,
// shared treats the last live column as Done.
pub(crate) async fn done_columns(
    db: &mut SqliteConnection,
    board: &str,
    populated_only: bool,
) -> Result<Vec<String>, WriteError> {
    let configured = super::workflow::configured_done(db, board).await?;
    Ok(sqlx::query_scalar(
        "WITH configured AS (
            SELECT c.id FROM json_each(?3) d
            JOIN [Column] c ON c.boardId=?1 AND c.id=d.value AND c.deletedAt IS NULL
         ), done AS (
            SELECT id FROM configured
            UNION ALL
            SELECT (SELECT id FROM [Column] WHERE boardId=?1 AND deletedAt IS NULL
                    ORDER BY position DESC,id DESC LIMIT 1) WHERE NOT EXISTS(SELECT 1 FROM configured)
         )
         SELECT DISTINCT d.id FROM done d WHERE d.id IS NOT NULL AND
           (NOT ?2 OR EXISTS(SELECT 1 FROM Card k WHERE k.columnId=d.id AND k.deletedAt IS NULL AND k.archivedAt IS NULL))"
    ).bind(board).bind(populated_only).bind(Json(configured)).fetch_all(db).await?)
}

pub(super) async fn operation(
    db: &mut SqliteConnection,
    cmd: &Command,
) -> Result<Operation, WriteError> {
    let a = &cmd.action;
    let kind = a["type"].as_str().ok_or(WriteError::Invalid)?;
    if a["redo"] == true {
        return Ok(Operation::Restore);
    }
    let dest = match kind {
        "ARCHIVE_BOARD" => return Ok(Operation::ArchiveBoard),
        "UNARCHIVE_BOARD" => return Ok(Operation::UnarchiveBoard),
        "SET_BOARD_WORKFLOW" => return Ok(Operation::ChangeWorkflow),
        "DELETE_EPIC" => return Ok(Operation::DeleteEpic),
        "DELETE_LABEL" | "DELETE_CHECKLIST" | "DELETE_CHECKLIST_ITEM" => return Ok(Operation::DeleteCardMetadata),
        kind if kind.starts_with("RESTORE_") => return Ok(Operation::Restore),
        "DELETE_CARD" => return Ok(Operation::DeleteCard),
        "DELETE_COLUMN" => return Ok(Operation::DeleteColumn),
        "ARCHIVE_COLUMN_CARDS" => return Ok(Operation::ArchiveColumn),
        _ if cmd.actor.token_id.is_none() => return Ok(Operation::Edit),
        "ADD_CARD" => a["columnId"].as_str().map(str::to_owned),
        "MOVE_CARD" if a["fromColumnId"] != a["toColumnId"] => a["toColumnId"].as_str().map(str::to_owned),
        "UNARCHIVE_CARD" if a["columnId"].is_null() => sqlx::query_scalar(
            "SELECT id FROM [Column] WHERE boardId=? AND deletedAt IS NULL ORDER BY position,id LIMIT 1"
        ).bind(&cmd.board_id).fetch_optional(&mut *db).await?,
        "UNARCHIVE_CARD" => a["columnId"].as_str().map(str::to_owned),
        "DUPLICATE_CARD" => sqlx::query_scalar(
            "SELECT c.id FROM Card k JOIN [Column] c ON k.columnId=c.id
             WHERE c.boardId=? AND k.id=? AND c.deletedAt IS NULL AND k.deletedAt IS NULL AND k.archivedAt IS NULL"
        ).bind(&cmd.board_id).bind(a["cardId"].as_str()).fetch_optional(&mut *db).await?,
        _ => None,
    };
    if let Some(column) = dest {
        if done_columns(db, &cmd.board_id, false)
            .await?
            .contains(&column)
        {
            return Ok(Operation::EnterDone);
        }
    }
    Ok(Operation::Edit)
}

/// Only a replay of a locally persisted command supplies a resolved order.
/// Public input is canonicalized first, stripping any client-supplied override.
pub(super) async fn apply_at(
    db: &mut SqliteConnection,
    cmd: Command,
    now: i64,
    stored_order: Option<Value>,
) -> Reply {
    apply_command(db, cmd, now, stored_order, false).await
}

pub(super) async fn apply_in_run(db: &mut SqliteConnection, cmd: Command, now: i64) -> Reply {
    apply_command(db, cmd, now, None, true).await
}

async fn apply_command(
    db: &mut SqliteConnection,
    mut cmd: Command,
    now: i64,
    stored_order: Option<Value>,
    capture_run: bool,
) -> Reply {
    let family = prepare(&mut cmd, now)?;
    if let Some(ids) = stored_order {
        if cmd.action["type"] != "SORT_COLUMN" || cmd.action["sortBy"] != "title" {
            return Err(WriteError::Corrupt);
        }
        cmd.action["resolvedCardIds"] = ids;
    }
    let op = operation(db, &cmd).await?;
    let access = PolicyGate::authorize(db, &cmd.actor, Some(&cmd.board_id), op, now).await?;
    if let Some(receipt) = replay(db, &cmd).await? {
        return Ok(receipt);
    }
    access.require_fresh()?;
    check_version(db, &cmd).await?;
    super::workflow::check(db, &cmd).await?;
    if op == Operation::EnterDone
        && cmd.actor.token_id.is_some()
        && cmd.action["type"] == "MOVE_CARD"
    {
        done::check(db, &cmd).await?;
    }
    if cmd.action["redo"] == true {
        super::restore::check_redo(db, &cmd).await?;
    }
    let seq: i64 = sqlx::query_scalar(
        "UPDATE DesktopProfile SET commandSeq=commandSeq+1 WHERE id=1 AND commandSeq<? RETURNING commandSeq"
    ).bind(MAX_SAFE_INT).fetch_optional(&mut *db).await?.ok_or(WriteError::Exhausted)?;
    let before = if cmd.actor.token_id.is_some()
        && matches!(
            cmd.action["type"].as_str(),
            Some(
                "MOVE_COLUMN"
                    | "DUPLICATE_COLUMN"
                    | "DELETE_COLUMN"
                    | "ADD_COLUMN"
                    | "SET_BOARD_WORKFLOW"
            )
        ) {
        Some(done_columns(db, &cmd.board_id, true).await?)
    } else {
        None
    };
    let preimage = super::restore::capture(db, &cmd).await?;
    let run_seed = if capture_run {
        super::runs::capture(db, &cmd).await?
    } else {
        None
    };
    let old_description = super::attachments::before_command(db, &cmd).await?;
    let change = match family {
        Family::Restore => super::restore::apply(db, &cmd, now).await?,
        Family::Claim => super::claims::apply(db, &cmd, now).await?,
        Family::Rename => rename(db, &cmd).await?,
        Family::Create => super::create::apply(db, &cmd, now).await?,
        Family::Column => super::columns::apply(db, &cmd, now).await?,
        Family::Card => super::cards::apply(db, &cmd, now).await?,
        Family::Label => super::labels::apply(db, &cmd, now).await?,
        Family::Checklist => super::checklists::apply(db, &cmd, now).await?,
        Family::Epic => super::epics::apply(db, &cmd, now).await?,
        Family::Link => super::links::apply(db, &cmd, now).await?,
        Family::Workflow => super::workflow::apply(db, &cmd, now).await?,
        Family::Duplicate => super::duplicate::apply(db, &cmd, now).await?,
    };
    if let Some(previous) = before {
        let current = done_columns(db, &cmd.board_id, true).await?;
        if current.iter().any(|id| !previous.contains(id)) {
            // Still inside BEGIN IMMEDIATE. Denial rolls back even a reserved
            // key range, a column copy or a cascading soft delete.
            PolicyGate::check(
                db,
                &cmd.actor,
                Some(&cmd.board_id),
                Operation::EnterDone,
                now,
            )
            .await?;
        }
    }
    if !change.noop {
        super::attachments::after_command(db, &cmd, old_description).await?;
    }
    if let Some(saved) = preimage.filter(|_| !change.noop) {
        super::restore::persist(db, &cmd, now, saved).await?;
    }
    super::sessions::touch(db, &cmd.actor, &cmd.board_id, now).await?;
    let receipt = record(db, cmd, seq, now, change).await?;
    super::runs::finalize(db, run_seed, &receipt, now).await?;
    Ok(receipt)
}
