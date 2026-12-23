use super::*;
use crate::db::MIGRATIONS;
use serde_json::{json, Value};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('u','owner@local.invalid');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',0),('x','Other',0);",
    )
    .execute(&mut db)
    .await?;
    Ok(db)
}

async fn seed(db: &mut SqliteConnection, count: i64) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
         INSERT INTO Command(id,seq,boardId,actorId,type,payload,result,touches,createdAt,runId)
         SELECT 'id-'||i,i,'b','u','UPDATE_CARD',
                json_object('type','UPDATE_CARD','description',''),'{}','[]',1,iif(i=1,NULL,'run')
         FROM n",
    )
    .bind(count)
    .execute(db)
    .await?;
    Ok(())
}

async fn rest(delta: Delta) -> Value {
    let bytes = axum::body::to_bytes(delta.into_body(), MAX_BYTES)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn rest_and_sse_use_the_same_committed_action_and_only_public_fields() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO Command(id,seq,boardId,actorId,actorType,type,payload,result,touches,createdAt) VALUES
          ('0',2,'b','u','legacy','RENAME_BOARD',json_object('type','RENAME_BOARD'),'{}','[]',10),
          ('foreign',3,'x','u','agent','UPDATE_CARD',json_object('title','private'),'{}','[]',10),
          ('agent',5,'b','u','agent','UPDATE_CARD',
           json_object('type','UPDATE_CARD','boardId','x','description',NULL,'title','A'||char(10)||'B'),
           json_object('issueKeys',json_object('k','JAN-123','bad',json_object('private',1)),
                       'epicIssueNumbers',json_object('e',2,'bad',1.5,'zero',0,'tooBig',9007199254740992),
                       'versions',json_object('card:k',4),'private','receipt'),
           json_array('board:b','card:k'),11),
          ('noop',8,'b','u','admin','MOVE_CARD',json_object('type','MOVE_CARD'),
           json_object('issueKeys',json_array('private'),'epicIssueNumbers',json_object('bad','1')),'[]',12),
          ('later',10,'b','u','human','ADD_CARD','{}','{}','[]',13);
         UPDATE Command SET agentName='Builder',agentSessionId='session',runId='run' WHERE id='agent';
         UPDATE Command SET agentName='' WHERE id='noop';
         INSERT INTO CommandDetail(commandId,boardId,createdAt,data) VALUES
           ('agent','b',11,json_object('detail','Frozen','changes','private','intentFingerprint','private')),
           ('noop','x',12,json_object('detail','other board')),
           ('noop','b',13,json_object('detail','wrong timestamp')),
           ('0','b',10,json_object('detail',json_object('text','private')));
         INSERT INTO CommandPreimage(commandId,boardId,createdAt,data)
           VALUES('agent','b',11,json_object('title','private'));",
    ).execute(&mut db).await?;
    let budget = Budget::default();
    let all = Filters::default();
    let delta = load(&mut db, &budget, "b", 2, 8, &all, false)
        .await?
        .unwrap();
    let entries = rest(delta).await;
    assert_eq!(
        entries,
        json!([
            {"seq":5,"commandId":"agent","actorId":"u","actorType":"agent",
             "action":{"type":"UPDATE_CARD","boardId":"b","description":null,"title":"A\nB"},
             "touches":["board:b","card:k"],"issueKeys":{"k":"JAN-123"},"epicIssueNumbers":{"e":2},
             "agentSessionId":"session","runId":"run","agentName":"Builder","detail":"Frozen"},
            {"seq":8,"commandId":"noop","actorId":"u","actorType":"admin",
             "action":{"type":"MOVE_CARD","boardId":"b"},"touches":[]}
        ])
    );
    let mut stream = load(&mut db, &budget, "b", 2, 8, &all, true)
        .await?
        .unwrap();
    for mut entry in entries.as_array().unwrap().iter().cloned() {
        entry.as_object_mut().unwrap().remove("detail");
        entry["type"] = json!("command");
        let line = stream.pop().unwrap();
        assert!(!line.contains(['\n', '\r']));
        assert_eq!(serde_json::from_str::<Value>(&line)?, entry);
    }
    assert!(stream.pop().is_none());
    let first = rest(
        load(&mut db, &budget, "b", 0, 2, &all, false)
            .await?
            .unwrap(),
    )
    .await;
    assert_eq!(
        first,
        json!([{"commandId":"0","actorId":"u","actorType":"human","seq":2,
        "action":{"boardId":"b","type":"RENAME_BOARD"},"touches":[]}])
    );
    Ok(())
}

#[tokio::test]
async fn retained_rows_require_a_snapshot_without_sending_a_partial_delta() -> Test {
    let mut db = setup().await?;
    let budget = Budget::default();
    let all = Filters::default();
    sqlx::raw_sql(
        "INSERT INTO Command(id,seq,boardId,actorId,type,payload,result,touches,createdAt,runId)
         VALUES
         ('add',1,'b','u','ADD_CARD',
          json_object('type','ADD_CARD','newCardId','k','columnId','c','title','Card','redo',json('false')),
          '{}','[\"card:k\"]',1,'safe'),
         ('undo',2,'b','u','RESTORE_CARD','{}','{}','[\"card:k\"]',2,NULL),
         ('copy',3,'b','u','DUPLICATE_COLUMN',
          json_object('type','DUPLICATE_COLUMN','columnId','c','newColumnId','d','newCardIds',json_array('k2')),
          '{}','[\"card:k2\"]',3,'safe');
         INSERT INTO CommandPreimage(commandId,boardId,createdAt,data)
         VALUES('undo','b',2,json_object('title','private'));",
    ).execute(&mut db).await?;
    // The writer uses retained values even when the request looks complete.
    for action in [
        json!({"type":"RESTORE_CARD","card":{"id":"k"}}),
        json!({"type":"RESTORE_COLUMN","column":{"id":"c"}}),
        json!({"type":"RESTORE_COLUMN_CARDS","columnId":"c","cardIds":["k"]}),
        json!({"type":"RESTORE_LABEL","label":{"id":"l","name":"stale","color":"red"},"index":0}),
        json!({"type":"RESTORE_EPIC","epic":{"id":"e","title":"stale","status":"active","color":"rose",
            "position":0,"createdAt":0,"updatedAt":1},"index":0,"inverse":true}),
        json!({"type":"RESTORE_CHECKLIST","cardId":"k","checklist":{"id":"l","title":"stale","items":[]},"index":0}),
        json!({"type":"RESTORE_CHECKLIST_ITEM","cardId":"k","checklistId":"l",
            "item":{"id":"i","text":"stale","done":false},"index":0}),
        json!({"type":"DUPLICATE_COLUMN","columnId":"c","newColumnId":"d"}),
        json!({"type":"DUPLICATE_COLUMN","columnId":"c","newColumnId":"d","newCardIds":[],"redo":true}),
        json!({"type":"DUPLICATE_CARD","cardId":"k","newCardId":"k2","redo":true}),
        json!({"type":"ADD_CARD","newCardId":"k","columnId":"c","title":"stale","redo":true}),
    ] {
        sqlx::query("UPDATE Command SET type=?1->>'type', payload=?1 WHERE seq=2")
            .bind(sqlx::types::Json(&action))
            .execute(&mut db)
            .await?;
        for sse in [false, true] {
            assert!(
                load(&mut db, &budget, "b", 0, 3, &all, sse)
                    .await?
                    .is_none(),
                "{action} sse={sse}"
            );
        }
    }
    // Filters and a fresh snapshot can both exclude the unsafe action.
    let safe = Filters {
        run_id: Some("safe".into()),
        ..Filters::default()
    };
    let delta = rest(
        load(&mut db, &budget, "b", 0, 3, &safe, false)
            .await?
            .unwrap(),
    )
    .await;
    assert_eq!(delta.as_array().unwrap().len(), 2);
    assert_eq!(delta[0]["action"]["redo"], false);
    assert_eq!(delta[1]["action"]["newCardIds"], json!(["k2"]));
    let mut live = load(&mut db, &budget, "b", 2, 3, &all, true)
        .await?
        .unwrap();
    let frame = serde_json::from_str::<Value>(&live.pop().unwrap())?;
    assert_eq!(frame["action"], delta[1]["action"]);
    assert!(live.pop().is_none());
    Ok(())
}

#[tokio::test]
async fn a_baseline_is_board_specific_and_independent_of_all_three_filters() -> Test {
    let mut db = setup().await?;
    let budget = Budget::default();
    let filters = Filters {
        run_id: Some("run".into()),
        api_token_id: Some("pat".into()),
        agent_session_id: Some("session".into()),
    };
    let initial = load(&mut db, &budget, "b", 0, 0, &filters, false)
        .await?
        .unwrap();
    assert_eq!(rest(initial).await, json!([]));
    sqlx::raw_sql(
        "INSERT INTO Command(id,seq,boardId,actorId,apiTokenId,agentSessionId,runId,type,payload,result,touches,createdAt)
         VALUES ('base',2,'b','u',NULL,NULL,NULL,'ADD_CARD','{}','{}','[]',1),
                ('other',3,'x','u','pat','session','run','ADD_CARD','{}','{}','[]',1),
                ('token',4,'b','u','wrong','session','run','ADD_CARD','{}','{}','[]',1),
                ('session',5,'b','u','pat','wrong','run','ADD_CARD','{}','{}','[]',1),
                ('run',6,'b','u','pat','session','wrong','ADD_CARD','{}','{}','[]',1),
                ('hit',9,'b','u','pat','session','run','ADD_CARD','{}','{}','[]',1);",
    ).execute(&mut db).await?;
    for hint in [3, 7] {
        assert!(load(&mut db, &budget, "b", 0, hint, &filters, true)
            .await?
            .is_none());
    }
    let matches = rest(
        load(&mut db, &budget, "b", 2, 9, &filters, false)
            .await?
            .unwrap(),
    )
    .await;
    assert_eq!(matches.as_array().unwrap().len(), 1);
    assert_eq!(matches[0]["apiTokenId"], "pat");
    assert_eq!(matches[0]["seq"], 9);
    let empty = load(&mut db, &budget, "b", 9, 9, &filters, false)
        .await?
        .unwrap();
    assert_eq!(rest(empty).await, json!([]));
    sqlx::query("DELETE FROM Command WHERE id='base'")
        .execute(&mut db)
        .await?;
    for cursor in [2, 3, 7, 10] {
        assert!(load(&mut db, &budget, "b", cursor, 9, &filters, true)
            .await?
            .is_none());
    }
    let start = load(&mut db, &budget, "b", 0, 9, &filters, false)
        .await?
        .unwrap();
    assert_eq!(rest(start).await, matches);
    // A zero cursor starts at the oldest remaining record, even after pruning.
    let remaining = load(&mut db, &budget, "b", 0, 9, &Filters::default(), false)
        .await?
        .unwrap();
    let entries = rest(remaining).await;
    assert_eq!(entries.as_array().unwrap().len(), 4);
    assert_eq!(entries[0]["seq"], 4);
    Ok(())
}

#[tokio::test]
async fn bounded_index_scan_applies_filters_before_the_five_thousand_command_cap() -> Test {
    let mut db = setup().await?;
    seed(&mut db, 5_001).await?;
    let budget = Budget::default();
    let all = Filters::default();
    assert!(load(&mut db, &budget, "b", 0, 5001, &all, false)
        .await?
        .is_none());
    let filtered = Filters {
        run_id: Some("run".into()),
        ..all
    };
    let mut delta = load(&mut db, &budget, "b", 0, 5001, &filtered, true)
        .await?
        .unwrap();
    for seq in 2..=5001 {
        let event: Value = serde_json::from_str(&delta.pop().unwrap())?;
        assert_eq!(event["seq"], seq);
    }
    assert!(delta.pop().is_none());
    for sql in [
        concat!("EXPLAIN QUERY PLAN ", page!(include_str!("frame.sql"))),
        concat!(
            "EXPLAIN QUERY PLAN ",
            page!(concat!("octet_length(", include_str!("frame.sql"), ")"))
        ),
    ] {
        let rows = sqlx::query(sql)
            .bind("b")
            .bind(10)
            .bind(5001)
            .bind("run")
            .bind("pat")
            .bind("session")
            .bind(true)
            .bind(MAX_BYTES as i64)
            .bind(64)
            .fetch_all(&mut db)
            .await?;
        let plan = rows
            .iter()
            .map(|r| r.get::<String, _>(3))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            plan.contains("Command_boardId_seq_idx (boardId=? AND seq>? AND seq<?)"),
            "{plan}"
        );
        assert!(
            !plan.contains("TEMP B-TREE") && !plan.contains("SCAN c "),
            "{plan}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn readers_fail_fast_and_reservations_follow_sse_and_rest_buffer_ownership() -> Test {
    let mut db = setup().await?;
    seed(&mut db, 1).await?;
    let budget = Budget::default();
    let all = Filters::default();
    let occupied = budget.readers.try_acquire_many(6).unwrap();
    assert!(load(&mut db, &budget, "b", 0, 1, &all, false)
        .await?
        .is_none());
    drop(occupied);
    let capacity = budget.bytes.available_permits();
    let mut stream = load(&mut db, &budget, "b", 0, 1, &all, true)
        .await?
        .unwrap();
    let event = stream.pop().unwrap();
    assert_eq!(budget.readers.available_permits(), 6);
    assert_eq!(budget.bytes.available_permits(), capacity - event.len() - 8);
    drop(stream);
    assert_eq!(budget.bytes.available_permits(), capacity);
    let body = load(&mut db, &budget, "b", 0, 1, &all, false)
        .await?
        .unwrap()
        .into_body();
    let mut chunks = body.into_data_stream();
    let bytes = chunks.try_next().await?.unwrap();
    let used = bytes.len();
    let retained = bytes.slice(..1);
    drop(bytes);
    drop(chunks);
    assert_eq!(budget.bytes.available_permits(), capacity - used);
    drop(retained);
    assert_eq!(budget.bytes.available_permits(), capacity);
    Ok(())
}

#[tokio::test]
async fn oversize_single_frame_resyncs_instead_of_reopening_at_the_same_cursor() -> Test {
    let mut db = setup().await?;
    seed(&mut db, 1).await?;
    let budget = Budget::default();
    let all = Filters::default();
    let base = load(&mut db, &budget, "b", 0, 1, &all, true)
        .await?
        .unwrap()
        .pop()
        .unwrap()
        .len() as i64;
    for extra in [0, 1] {
        sqlx::query(
            "UPDATE Command SET payload=json_set(payload,'$.description',printf('%*s',?,''))",
        )
        .bind(MAX_SSE_JSON - base + extra)
        .execute(&mut db)
        .await?;
        assert_eq!(
            load(&mut db, &budget, "b", 0, 1, &all, true)
                .await?
                .is_some(),
            extra == 0
        );
    }
    assert!(load(&mut db, &budget, "b", 0, 1, &all, false)
        .await?
        .is_some());
    Ok(())
}

#[tokio::test]
async fn later_heavy_pages_obey_exact_utf8_and_shared_byte_boundaries() -> Test {
    let mut db = setup().await?;
    seed(&mut db, 128).await?;
    let budget = Budget::default();
    let all = Filters::default();
    let base = load(&mut db, &budget, "b", 0, 128, &all, false)
        .await?
        .unwrap()
        .as_ref()
        .len();
    let padding = MAX_BYTES - base;
    sqlx::query(
        "UPDATE Command SET payload=json_set(payload,'$.description',
           printf('%*s',?1+iif(seq=128,?2,0),''))
         WHERE seq>64",
    )
    .bind((padding / 64) as i64)
    .bind((padding % 64) as i64)
    .execute(&mut db)
    .await?;
    let exact = load(&mut db, &budget, "b", 0, 128, &all, false)
        .await?
        .unwrap();
    assert_eq!(exact.as_ref().len(), 16 * 1024 * 1024);
    let body = exact.into_body();
    let other = load(&mut db, &budget, "b", 0, 128, &all, false)
        .await?
        .unwrap();
    assert_eq!(budget.bytes.available_permits(), 0);
    assert!(load(&mut db, &budget, "b", 0, 1, &all, false)
        .await?
        .is_none());
    drop(body);
    assert_eq!(budget.bytes.available_permits(), MAX_BYTES);
    drop(other);
    // Replace one ASCII space by a two-byte code point without adding a character.
    sqlx::query(
        "UPDATE Command SET payload=json_set(payload,'$.description',
                    'é'||substr(payload->>'description',2)) WHERE seq=128",
    )
    .execute(&mut db)
    .await?;
    assert!(load(&mut db, &budget, "b", 0, 128, &all, false)
        .await?
        .is_none());
    assert_eq!(budget.bytes.available_permits(), 32 * 1024 * 1024);
    Ok(())
}
