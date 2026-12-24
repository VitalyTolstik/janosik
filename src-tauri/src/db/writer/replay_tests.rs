//! One trace checks the shared reducer and the SQLite writer. Replay reads
//! committed journal entries, never the input actions or an existing receipt.
use super::{command::apply_at, Actor, Command, WriteError};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{types::Json, SqlitePool};
use std::collections::BTreeMap;
use tempfile::tempdir;

#[derive(Deserialize)]
struct Trace {
    board: Value,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
struct Step {
    action: Value,
    expect: BTreeMap<String, Value>,
    #[serde(default, rename = "issueKeys")]
    issue_keys: Value,
}

#[derive(sqlx::FromRow)]
struct Entry {
    id: String,
    board_id: String,
    actor_id: String,
    seq: i64,
    created_at: i64,
    payload: Json<Value>,
    result: Json<Value>,
}

async fn seed(pool: &SqlitePool, board: &Value) -> Result<(), sqlx::Error> {
    sqlx::raw_sql(
        "INSERT INTO User(id,email,createdAt) VALUES('owner','owner@example.invalid',1);
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');",
    )
    .execute(pool)
    .await?;
    sqlx::query("INSERT INTO Board(id,title,createdAt,updatedAt) VALUES(?,?,?,?)")
        .bind(board["id"].as_str())
        .bind(board["title"].as_str())
        .bind(board["createdAt"].as_i64())
        .bind(board["updatedAt"].as_i64())
        .execute(pool)
        .await?;
    sqlx::query(
        "INSERT INTO BoardCardKeyNamespace(id,prefix,boardId,backfillCompletedAt,createdAt,updatedAt)
         SELECT 'ns','JAN',id,createdAt,createdAt,updatedAt FROM Board",
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn commit(
    pool: &SqlitePool,
    cmd: Command,
    now: i64,
    stored_order: Option<Value>,
) -> Result<Value, WriteError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let receipt = apply_at(&mut tx, cmd, now, stored_order).await?;
    assert!(
        !receipt.replayed,
        "the trace must write to a fresh database"
    );
    tx.commit().await?;
    Ok(receipt.response)
}

// Board fields follow the shared model. Extra counters and retained rows catch
// a replay that looks right on screen but loses a version or reuses a key.
async fn snapshot(pool: &SqlitePool) -> Result<Value, sqlx::Error> {
    let Json(state) = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_object(
           'id', b.id, 'title', b.title, 'columnStyle', b.columnStyle,
           'updatedAt', b.updatedAt, 'archivedAt', b.archivedAt,
           'seq', p.commandSeq, 'revision', b.aggregateRevision,
           'lastNumber', ns.lastNumber,
           'columns', json((SELECT json_group_array(json_object(
             'id', c.id, 'title', c.title, 'createdAt', c.createdAt,
             'accent', CASE WHEN c.accentType IS NOT NULL
                       THEN json_object('type',c.accentType,'value',c.accentValue) END,
             'cardIds', json((SELECT json_group_array(id ORDER BY position,id) FROM Card
                         WHERE columnId=c.id AND archivedAt IS NULL AND deletedAt IS NULL))
           ) ORDER BY c.position,c.id) FROM [Column] c WHERE c.deletedAt IS NULL)),
           'cards', json((SELECT json_group_object(id, json_object(
             'title', title, 'description', description, 'issueKey', issueKey,
             'createdAt', createdAt, 'updatedAt', updatedAt, 'lastActorId', lastActorId,
             'archivedAt', archivedAt, 'archivedFromColumnId', archivedFromColumnId,
             'dueDate', dueDate, 'priority', priority, 'assigneeId', assigneeId,
             'cover', CASE WHEN coverType IS NOT NULL
                      THEN json_object('type',coverType,'value',coverValue) END,
             'acceptanceCriteria', json(nullif(acceptanceCriteria,'[]')),
             'definitionOfDone', json(nullif(definitionOfDone,'[]'))
           )) FROM Card WHERE deletedAt IS NULL)),
           'versions', json((SELECT json_group_object(entity, version) FROM (
             SELECT 'board:'||id AS entity,version FROM Board
             UNION ALL SELECT 'column:'||id,version FROM [Column]
             UNION ALL SELECT 'card:'||id,version FROM Card
           ))),
           'retained', json((SELECT json_group_object(id,json_array(issueKey,deletedAt))
                        FROM Card WHERE deletedAt IS NOT NULL))
         ) FROM Board b JOIN BoardCardKeyNamespace ns ON ns.boardId=b.id CROSS JOIN DesktopProfile p",
    )
    .fetch_one(pool)
    .await?;
    Ok(state)
}

fn command(board_id: String, command_id: String, user_id: String, action: Value) -> Command {
    Command {
        actor: Actor {
            token_hash: None,
            user_id,
            token_id: None,
            session_id: None,
        },
        command_id,
        board_id,
        action,
        if_match: None,
        if_match_versions: BTreeMap::new(),
    }
}

#[tokio::test]
async fn replay_persisted_commands_matches_the_shared_board_trace(
) -> Result<(), Box<dyn std::error::Error>> {
    let trace: Trace = serde_json::from_str(include_str!(
        "../../../../shared/test-fixtures/board-commands.json"
    ))?;
    let dir = tempdir()?;
    let source = crate::db::open(&dir.path().join("source.db")).await?;
    seed(&source, &trace.board).await?;
    let board_id = trace.board["id"].as_str().unwrap();
    let mut recorded = Vec::new();

    for (index, step) in trace.steps.into_iter().enumerate() {
        let seq = index as i64 + 1;
        let id = format!("command-{seq}");
        let mut action = step.action;
        let at = action["at"].as_i64().unwrap();
        let kind = action["type"].as_str().unwrap().to_owned();
        let context = format!("{id} {kind}");
        action["boardId"] = json!(board_id);
        action["commandId"] = json!(id);
        let cmd = command(board_id.into(), id, "owner".into(), action);
        // Client time is independent of the commit clock, within the skew limit.
        let reply = commit(&source, cmd, at + 542, None)
            .await
            .unwrap_or_else(|e| panic!("{context}: {e:?}"));
        let state = snapshot(&source).await?;
        assert_eq!(state["updatedAt"], at, "{context}");
        assert_eq!(state["seq"], seq, "{context}");
        assert_eq!(state["revision"], seq, "{context}");
        assert_eq!(reply["seq"], seq, "{context}");
        assert_eq!(
            reply["versions"][format!("board:{board_id}")],
            seq,
            "{context}"
        );
        for (entity, version) in reply["versions"].as_object().unwrap() {
            assert_eq!(state["versions"][entity], *version, "{context} {entity}");
        }
        if matches!(kind.as_str(), "MOVE_COLUMN" | "SORT_COLUMN") {
            let touched_kind = if kind == "MOVE_COLUMN" {
                "column:"
            } else {
                "card:"
            };
            assert!(
                reply["versions"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|key| key.starts_with(touched_kind)),
                "{context}"
            );
        }
        assert_eq!(reply["issueKeys"], step.issue_keys, "{context}");
        if let Some(keys) = step.issue_keys.as_object() {
            for (id, key) in keys {
                assert_eq!(state["cards"][id]["issueKey"], *key, "{context} {id}");
            }
        }
        for (pointer, expected) in step.expect {
            assert_eq!(
                state.pointer(&pointer).unwrap_or(&Value::Null),
                &expected,
                "{context} {pointer}"
            );
        }
        recorded.push((reply, state));
    }

    let entries = sqlx::query_as::<_, Entry>(
        "SELECT id, boardId AS board_id, actorId AS actor_id, seq, createdAt AS created_at, payload, result
         FROM Command ORDER BY seq",
    )
    .fetch_all(&source)
    .await?;
    source.close().await;
    assert_eq!(entries.len(), recorded.len());

    let rebuilt = crate::db::open(&dir.path().join("rebuilt.db")).await?;
    seed(&rebuilt, &trace.board).await?;
    for (entry, (reply, state)) in entries.into_iter().zip(recorded) {
        let seq = entry.seq;
        assert_eq!(seq, reply["seq"], "journal order");
        assert_eq!(entry.actor_id, "owner");
        assert_eq!(entry.result.0, reply, "stored receipt for seq {seq}");
        let cmd = command(entry.board_id, entry.id, entry.actor_id, entry.payload.0);
        let order = cmd.action.get("resolvedCardIds").cloned();
        if cmd.action["type"] == "SORT_COLUMN" && cmd.action["sortBy"] == "title" {
            assert!(order.as_ref().is_some_and(Value::is_array));
        }
        let replayed = commit(&rebuilt, cmd, entry.created_at, order).await?;
        assert_eq!(replayed, reply, "replayed receipt for seq {seq}");
        assert_eq!(
            snapshot(&rebuilt).await?,
            state,
            "replayed state for seq {seq}"
        );
    }
    rebuilt.close().await;
    Ok(())
}
