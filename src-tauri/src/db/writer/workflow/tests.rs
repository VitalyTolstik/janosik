use super::*;
use crate::db::{
    writer::{command::apply_at, Actor},
    MIGRATIONS,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};

type Test = Result<(), Box<dyn std::error::Error>>;

fn command(key: &str, mut action: Value) -> Command {
    action["at"] = json!(100);
    Command {
        actor: Actor {
            token_hash: None,
            user_id: "owner".into(),
            token_id: None,
            session_id: None,
        },
        board_id: "b".into(),
        command_id: key.into(),
        action,
        if_match: None,
        if_match_versions: Default::default(),
    }
}

fn workflow(edges: Value) -> Value {
    json!({
        "type":"SET_BOARD_WORKFLOW",
        "workflow":{"schemaVersion":1,"enabled":true,"doneColumnIds":["done"],"transitions":edges}
    })
}

fn ordinary() -> Value {
    workflow(json!([{"id":"start","fromColumnId":"todo","toColumnId":"doing"}]))
}

fn movement(from: &str, to: &str) -> Value {
    json!({"type":"MOVE_CARD","cardId":"a","fromColumnId":from,"toColumnId":to,
        "fromIndex":0,"toIndex":1,"inverse":true,"role":"MEMBER"})
}

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@example.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES ('b','Board',1),('outside','Outside',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt) VALUES
           ('todo','b','To do',2,1,NULL),('doing','b','Doing',5,1,NULL),('done','b','Done',9,1,NULL),
           ('hidden','b','Gone',0,1,7),('foreign','outside','Other',0,1,NULL);
         INSERT INTO Card(id,columnId,title,position,updatedAt,issueKey,acceptanceCriteria,definitionOfDone) VALUES
           ('a','todo','Task',0,1,'JAN-001','[]','[]'),('b','todo','Other',1,1,'JAN-002','[]','[]'),
           ('c','doing','Busy',0,1,'JAN-003','[]','[]'),('d','done','Finished',0,1,'JAN-004','[]','[]');
         INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId)
           VALUES('pat','owner','Agent','test','worker','b')",
    ).execute(&mut db).await?;
    Ok(db)
}

async fn submit(db: &mut SqliteConnection, cmd: Command) -> Result<Value, WriteError> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    match apply_at(&mut tx, cmd, 100, None).await {
        Ok(receipt) => {
            tx.commit().await?;
            Ok(receipt.response)
        }
        Err(error) => {
            tx.rollback().await?;
            Err(error)
        }
    }
}

async fn run(db: &mut SqliteConnection, key: &str, action: Value) -> Result<Value, WriteError> {
    submit(db, command(key, action)).await
}

fn rejected(error: WriteError) -> Value {
    assert_eq!(error.status(), 409);
    let WriteError::Workflow(value) = error else {
        panic!("expected workflow conflict: {error}")
    };
    assert_eq!(value["code"], "workflow_conflict");
    assert_eq!(value["conflict"], "workflow");
    assert_eq!(
        value["allowedToColumnIds"],
        value["workflow"]["allowedToColumnIds"]
    );
    value
}

fn assert_invalid(error: WriteError, field: &str) {
    assert_eq!(error.status(), 400);
    let WriteError::InvalidWorkflow(value) = error else {
        panic!("expected validation failure: {error}")
    };
    assert_eq!(value["field"], field);
    assert_eq!(value["code"], "validation_failed");
}

#[test]
fn rejects_bad_shapes_before_any_board_lookup() {
    for (pointer, value, field) in [
        ("/schemaVersion", json!(2), "schemaVersion"),
        ("/enabled", json!(1), "enabled"),
        ("/initialColumnId", Value::Null, "initialColumnId"),
        ("/doneColumnIds", json!(["d", "d"]), "doneColumnIds"),
        (
            "/doneColumnIds",
            json!((0..13).map(|id| id.to_string()).collect::<Vec<_>>()),
            "doneColumnIds",
        ),
        ("/transitions", json!(vec![Value::Null; 201]), "transitions"),
        ("/transitions", json!([]), "transitions"),
        ("/transitions/0/enabled", json!(false), "transitions"),
        ("/transitions/0/id", json!("__proto__"), "transitions[0].id"),
        (
            "/transitions/0/id",
            json!("😀".repeat(65)),
            "transitions[0].id",
        ),
        (
            "/transitions/0/toColumnId",
            json!("todo"),
            "transitions[0].toColumnId",
        ),
        (
            "/transitions/0/label",
            json!("😀".repeat(51)),
            "transitions[0].label",
        ),
        (
            "/transitions/0/conditions",
            json!(["unknown"]),
            "transitions[0].conditions",
        ),
        (
            "/transitions/0/allowedRoles",
            json!([]),
            "transitions[0].allowedRoles",
        ),
        (
            "/transitions/0/allowedRoles",
            json!(["VIEWER"]),
            "transitions[0].allowedRoles",
        ),
        (
            "/transitions/0",
            json!({"id":"a","toColumnId":"doing"}),
            "transitions[0].fromColumnId",
        ),
    ] {
        let mut action = ordinary();
        let raw = &mut action["workflow"];
        if let Some((parent, key)) = pointer.rsplit_once('/') {
            let at = raw.pointer_mut(parent).unwrap();
            if let Some(items) = at.as_array_mut() {
                items[key.parse::<usize>().unwrap()] = value;
            } else {
                at[key] = value;
            }
        }
        assert_invalid(
            prepare(&mut command("id", action), 3).unwrap_err(),
            &format!("action.workflow.{field}"),
        );
    }
    for (next, field) in [
        (
            json!({"id":"start","fromColumnId":null,"toColumnId":"done"}),
            "id",
        ),
        (
            json!({"id":"another","fromColumnId":"todo","toColumnId":"doing","enabled":false}),
            "toColumnId",
        ),
    ] {
        let mut action = ordinary();
        action["workflow"]["transitions"]
            .as_array_mut()
            .unwrap()
            .push(next);
        assert_invalid(
            prepare(&mut command("id", action), 3).unwrap_err(),
            &format!("action.workflow.transitions[1].{field}"),
        );
    }
    for limit in [json!(-1), json!(0), json!(100), json!(1.5), json!("2")] {
        let action = json!({"type":"SET_COLUMN_WIP_LIMIT","columnId":"doing","wipLimit":limit});
        assert_invalid(
            prepare(&mut command("id", action), 1).unwrap_err(),
            "action.wipLimit",
        );
    }
}

#[tokio::test]
async fn canonical_configuration_survives_replay_and_clear_uses_sql_null() -> Test {
    let mut db = setup().await?;
    let mut action = workflow(json!([
        {"id":"start","fromColumnId":"todo","toColumnId":"doing","allowedRoles":["MEMBER","ADMIN","MEMBER"],
         "conditions":["requireDueDate","requireAssignee","requireDueDate"],"label":"","extra":true},
        {"id":"global","fromColumnId":null,"toColumnId":"done","conditions":[],"enabled":false}
    ]));
    action["workflow"]["extra"] = json!("discard");
    action["inverse"] = json!(true);
    let saved = run(&mut db, "save", action).await?;
    assert_eq!(saved["versions"], json!({"board:b":1}));
    let (Json(config), Json(payload), Json(detail)): (Json<Value>, Json<Value>, Json<Value>) =
        sqlx::query_as(
            "SELECT b.workflow,c.payload,d.data FROM Board b JOIN Command c ON c.boardId=b.id
         JOIN CommandDetail d ON d.commandId=c.id WHERE c.id='save'",
        )
        .fetch_one(&mut db)
        .await?;
    let canonical = workflow(json!([
        {"id":"start","fromColumnId":"todo","toColumnId":"doing","allowedRoles":["MEMBER","ADMIN"],
         "conditions":["requireAssignee","requireDueDate"],"label":""},
        {"id":"global","fromColumnId":null,"toColumnId":"done","enabled":false}
    ]));
    assert_eq!(config, canonical["workflow"]);
    assert_eq!(payload["workflow"], config);
    assert!(payload.get("inverse").is_none());
    assert_eq!(
        detail,
        json!({"changes":[{"field":"workflow","from":"off","to":"on (2)"}]})
    );
    assert_eq!(run(&mut db, "save", canonical.clone()).await?, saved);
    assert_eq!(
        run(&mut db, "same", canonical).await?["versions"],
        json!({})
    );
    run(
        &mut db,
        "clear",
        json!({"type":"SET_BOARD_WORKFLOW","workflow":null}),
    )
    .await?;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT workflow IS NULL FROM Board WHERE id='b'")
            .fetch_one(&mut db)
            .await?
    );
    assert_eq!(
        run(&mut db, "repeat", json!({"type":"SET_BOARD_WORKFLOW"})).await?["versions"],
        json!({})
    );
    Ok(())
}

#[tokio::test]
async fn references_only_resolve_against_live_columns_on_this_board() -> Test {
    let mut db = setup().await?;
    for target in ["hidden", "foreign", "missing"] {
        let mut initial = ordinary();
        initial["workflow"]["initialColumnId"] = json!(target);
        let mut done = ordinary();
        done["workflow"]["doneColumnIds"] = json!(["done", target]);
        let mut source = ordinary();
        source["workflow"]["transitions"][0]["fromColumnId"] = json!(target);
        let mut destination = ordinary();
        destination["workflow"]["enabled"] = json!(false);
        destination["workflow"]["transitions"][0]["toColumnId"] = json!(target);
        for (action, field) in [
            (initial, "initialColumnId"),
            (done, "doneColumnIds[1]"),
            (source, "transitions[0].fromColumnId"),
            (destination, "transitions[0].toColumnId"),
        ] {
            assert_invalid(
                run(&mut db, "bad", action).await.unwrap_err(),
                &format!("action.workflow.{field}"),
            );
        }
    }
    sqlx::query("UPDATE [Column] SET deletedAt=1 WHERE id IN ('todo','doing')")
        .execute(&mut db)
        .await?;
    let one = workflow(json!([{"id":"global","fromColumnId":null,"toColumnId":"done"}]));
    assert_invalid(
        run(&mut db, "bad", one).await.unwrap_err(),
        "action.workflow.enabled",
    );
    let row: (bool, i64, i64) = sqlx::query_as(
        "SELECT workflow IS NULL,version,commandSeq FROM Board,DesktopProfile WHERE Board.id='b'",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(row, (true, 0, 0));
    Ok(())
}

#[tokio::test]
async fn capacity_applies_to_incoming_cards_after_workflow_but_not_to_sorting() -> Test {
    let mut db = setup().await?;
    let set = |column: &str, limit: Value| json!({"type":"SET_COLUMN_WIP_LIMIT","columnId":column,"wipLimit":limit});
    let lowered = run(&mut db, "lower", set("todo", json!(1))).await?;
    assert_eq!(lowered["versions"], json!({"board:b":1,"column:todo":1}));
    assert_eq!(
        run(&mut db, "same", set("todo", json!(1))).await?["versions"],
        json!({})
    );
    let sorted = run(&mut db, "sort", movement("todo", "todo")).await?;
    assert_eq!(sorted["versions"]["column:todo"], 2);
    for action in [
        json!({"type":"ADD_CARD","newCardId":"new","columnId":"todo","title":"More"}),
        json!({"type":"DUPLICATE_CARD","cardId":"a","newCardId":"copy"}),
    ] {
        assert!(
            matches!(run(&mut db,"rejected",action).await,Err(WriteError::Wip(id,3)) if id == "todo")
        );
    }
    run(&mut db, "limit", set("doing", json!(1))).await?;
    run(&mut db, "full", set("done", json!(1))).await?;
    run(&mut db, "workflow", ordinary()).await?;
    let problem = rejected(
        run(&mut db, "move", movement("todo", "done"))
            .await
            .unwrap_err(),
    );
    assert_eq!(problem["currentVersion"], 6);
    // Allowed destinations describe workflow only, even when they are full.
    assert_eq!(
        problem["workflow"],
        json!({
            "code":"transition_not_allowed","fromColumnId":"todo","toColumnId":"done","allowedToColumnIds":["doing"]
        })
    );
    assert!(
        matches!(run(&mut db,"move",movement("todo","doing")).await,Err(WriteError::Wip(id,6)) if id == "doing")
    );
    run(&mut db, "clear", set("doing", Value::Null)).await?;
    let row: (bool, i64, i64) =
        sqlx::query_as("SELECT wipLimit IS NULL,version,updatedAt FROM [Column] WHERE id='doing'")
            .fetch_one(&mut db)
            .await?;
    assert_eq!(row, (true, 2, 100));
    let Json(detail): Json<Value> =
        sqlx::query_scalar("SELECT data FROM CommandDetail WHERE commandId='clear'")
            .fetch_one(&mut db)
            .await?;
    assert_eq!(
        detail,
        json!({"detail":"Doing","changes":[{"field":"wipLimit","from":"1","to":null}]})
    );
    let moved = run(&mut db, "move", movement("todo", "doing")).await?;
    assert_eq!(moved["seq"], 8);
    assert_eq!(moved["versions"]["column:doing"], 3);
    run(&mut db, "max", set("doing", json!(99))).await?;
    run(
        &mut db,
        "omit",
        json!({"type":"SET_COLUMN_WIP_LIMIT","columnId":"doing"}),
    )
    .await?;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT wipLimit IS NULL FROM [Column] WHERE id='doing'")
            .fetch_one(&mut db)
            .await?
    );
    Ok(())
}

#[tokio::test]
async fn specific_rules_override_global_rules_for_both_the_owner_and_its_token() -> Test {
    let mut db = setup().await?;
    let mut config = workflow(json!([
        {"id":"specific","fromColumnId":"todo","toColumnId":"doing","allowedRoles":["MEMBER"],"conditions":["requireDueDate"]},
        {"id":"global","fromColumnId":null,"toColumnId":"doing"},
        {"id":"other","fromColumnId":null,"toColumnId":"done"}
    ]));
    run(&mut db, "save", config.clone()).await?;
    let mut cmd = command("move", movement("todo", "doing"));
    for token in [None, Some("pat".to_string())] {
        cmd.actor.token_id = token;
        cmd.actor.token_hash = cmd.actor.token_id.as_ref().map(|_| "test".into());
        let problem = rejected(submit(&mut db, cmd.clone()).await.unwrap_err());
        assert_eq!(
            problem["workflow"],
            json!({
                "code":"role_not_allowed","fromColumnId":"todo","toColumnId":"doing",
                "requiredRoles":["MEMBER"],"allowedToColumnIds":["done"]
            })
        );
    }
    assert!(matches!(
        run(&mut db, "stale", movement("doing", "doing")).await,
        Err(WriteError::VersionConflict(1))
    ));
    config["workflow"]["transitions"][0]["enabled"] = json!(false);
    run(&mut db, "disable", config).await?;
    let moved = submit(&mut db, cmd).await?;
    assert_eq!(moved["seq"], 3);
    assert_eq!(moved["versions"]["card:a"], 1);
    Ok(())
}

#[tokio::test]
async fn evaluates_all_conditions_on_live_data_and_rechecks_after_edits() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "UPDATE Card SET description='   ' WHERE id='a';
         INSERT INTO Checklist(id,cardId,title,position,deletedAt)
           VALUES ('live','a','Tasks',0,NULL),('gone','a','Deleted',1,5);
         INSERT INTO ChecklistItem(id,checklistId,text,position,done,deletedAt)
           VALUES ('item','live','Open',0,0,NULL),('deleted','live','Old',1,0,2),('hidden','gone','Hidden',0,0,NULL)",
    ).execute(&mut db).await?;
    let config = workflow(json!([
        {"id":"gate","fromColumnId":"todo","toColumnId":"doing",
         "conditions":["requireChecklistsDone","requireDescription","requireDueDate","requireAssignee"]}
    ]));
    run(&mut db, "save", config).await?;
    let problem = rejected(
        run(&mut db, "move", movement("todo", "doing"))
            .await
            .unwrap_err(),
    );
    assert_eq!(
        problem["workflow"],
        json!({
            "code":"condition_failed","fromColumnId":"todo","toColumnId":"doing","allowedToColumnIds":[],
            "failedConditions":["requireAssignee","requireDueDate","requireDescription","requireChecklistsDone"]
        })
    );
    let state: (i64,i64,String,i64) = sqlx::query_as(
        "SELECT commandSeq,(SELECT count(*) FROM CommandKey),columnId,version FROM DesktopProfile,Card WHERE Card.id='a'",
    ).fetch_one(&mut db).await?;
    assert_eq!(state, (1, 1, "todo".into(), 0));
    run(
        &mut db,
        "date",
        json!({"type":"SET_CARD_DUE_DATE","cardId":"a","dueDate":0}),
    )
    .await?;
    run(
        &mut db,
        "assign",
        json!({"type":"SET_CARD_ASSIGN","cardId":"a","assigneeId":"owner"}),
    )
    .await?;
    run(
        &mut db,
        "edit",
        json!({"type":"UPDATE_CARD","cardId":"a","description":"  documented "}),
    )
    .await?;
    let problem = rejected(
        run(&mut db, "move", movement("todo", "doing"))
            .await
            .unwrap_err(),
    );
    assert_eq!(
        problem["workflow"]["failedConditions"],
        json!(["requireChecklistsDone"])
    );
    sqlx::query("UPDATE ChecklistItem SET done=1 WHERE id='item'")
        .execute(&mut db)
        .await?;
    let moved = run(&mut db, "move", movement("todo", "doing")).await?;
    assert_eq!(moved["seq"], 5);
    // A replay of this committed command must precede the stale-source check.
    assert_eq!(
        run(&mut db, "move", movement("todo", "doing")).await?,
        moved
    );
    Ok(())
}

#[tokio::test]
async fn recovery_uses_the_persisted_origin_and_checks_the_default_first_column() -> Test {
    let mut db = setup().await?;
    run(&mut db, "save", ordinary()).await?;
    assert!(matches!(
        run(
            &mut db,
            "forged",
            json!({
                "type":"ARCHIVE_CARD","cardId":"a","archivedFromColumnId":"done","inverse":true
            })
        )
        .await,
        Err(WriteError::VersionConflict(1))
    ));
    run(
        &mut db,
        "archive",
        json!({"type":"ARCHIVE_CARD","cardId":"a"}),
    )
    .await?;
    let restore = |column: &str| json!({"type":"UNARCHIVE_CARD","columnId":column,"cardId":"a","inverse":true});
    for id in ["hidden", "foreign", "missing"] {
        assert!(matches!(
            run(&mut db, "restore", restore(id)).await,
            Err(WriteError::VersionConflict(2))
        ));
    }
    let problem = rejected(run(&mut db, "restore", restore("done")).await.unwrap_err());
    assert_eq!(
        problem["workflow"],
        json!({
            "code":"transition_not_allowed","fromColumnId":"todo","toColumnId":"done","allowedToColumnIds":["doing"]
        })
    );
    sqlx::query("UPDATE [Column] SET wipLimit=1 WHERE id='doing'")
        .execute(&mut db)
        .await?;
    assert!(
        matches!(run(&mut db,"restore",restore("doing")).await,Err(WriteError::Wip(id,2)) if id == "doing")
    );
    sqlx::query("UPDATE [Column] SET wipLimit=NULL WHERE id='doing'")
        .execute(&mut db)
        .await?;
    run(&mut db, "restore", restore("doing")).await?;
    run(
        &mut db,
        "archive2",
        json!({"type":"ARCHIVE_CARD","cardId":"a"}),
    )
    .await?;
    let first = json!({"type":"UNARCHIVE_CARD","cardId":"a"});
    let problem = rejected(run(&mut db, "first", first.clone()).await.unwrap_err());
    assert_eq!(problem["workflow"]["fromColumnId"], "doing");
    assert_eq!(problem["workflow"]["toColumnId"], "todo");
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT archivedAt IS NOT NULL FROM Card WHERE id='a'")
            .fetch_one(&mut db)
            .await?
    );
    run(
        &mut db,
        "delete",
        json!({"type":"DELETE_COLUMN","columnId":"doing"}),
    )
    .await?;
    run(&mut db, "first", first).await?;
    let row: (String,String) = sqlx::query_as(
        "SELECT columnId,issueKey FROM Card WHERE id='a' AND archivedAt IS NULL AND deletedAt IS NULL",
    ).fetch_one(&mut db).await?;
    assert_eq!(row, ("todo".into(), "JAN-001".into()));
    Ok(())
}

#[tokio::test]
async fn unreadable_storage_closes_the_graph_until_repaired_without_locking_layout() -> Test {
    let mut db = setup().await?;
    let raw = json!({"schemaVersion":2,"enabled":false,"transitions":[],"doneColumnIds":["todo"]});
    sqlx::query("UPDATE Board SET workflow=? WHERE id='b'")
        .bind(Json(&raw))
        .execute(&mut db)
        .await?;
    let mut board = json!({"id":"b","workflow":raw});
    normalize_board(&mut board);
    assert_eq!(board["workflowInvalid"], true);
    assert_eq!(
        board["workflow"],
        json!({"schemaVersion":1,"enabled":true,"transitions":[],"doneColumnIds":[]})
    );
    let problem = rejected(
        run(&mut db, "blocked", movement("todo", "doing"))
            .await
            .unwrap_err(),
    );
    assert_eq!(problem["workflow"]["code"], "transition_not_allowed");
    assert_eq!(problem["workflow"]["allowedToColumnIds"], json!([]));
    let sorted = run(&mut db, "layout", movement("todo", "todo")).await?;
    assert_eq!(sorted["versions"]["column:todo"], 1);
    let mut disabled = ordinary();
    disabled["workflow"]["enabled"] = json!(false);
    disabled["workflow"]["transitions"][0]["enabled"] = json!(false);
    let saved = run(&mut db, "repair", disabled.clone()).await?;
    assert_eq!(saved["versions"]["board:b"], 2);
    let mut board = json!({"workflow":disabled["workflow"]});
    normalize_board(&mut board);
    assert!(board.get("workflowInvalid").is_none());
    assert_eq!(board["workflow"], disabled["workflow"]);
    let moved = run(&mut db, "blocked", movement("todo", "done")).await?;
    assert_eq!(moved["versions"]["column:done"], 1);
    Ok(())
}

#[tokio::test]
async fn done_ids_come_only_from_a_readable_schema_even_when_rules_are_disabled() -> Test {
    let mut db = setup().await?;
    assert!(configured_done(&mut db, "missing").await?.is_empty());
    assert!(configured_done(&mut db, "b").await?.is_empty());
    let mut raw = json!({"schemaVersion":1,"enabled":false,"doneColumnIds":["done","doing"],"transitions":[]});
    run(
        &mut db,
        "save",
        json!({"type":"SET_BOARD_WORKFLOW","workflow":raw}),
    )
    .await?;
    assert_eq!(configured_done(&mut db, "b").await?, ["done", "doing"]);
    assert!(configured_done(&mut db, "outside").await?.is_empty());
    raw["schemaVersion"] = json!(2);
    for value in [raw, json!({"doneColumnIds":["doing"]}), Value::Null] {
        sqlx::query("UPDATE Board SET workflow=? WHERE id='b'")
            .bind(Json(value))
            .execute(&mut db)
            .await?;
        assert!(configured_done(&mut db, "b").await?.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn undo_unarchive_proves_the_original_edge_and_preserves_transition_rules() -> Test {
    let mut db = setup().await?;
    let graph = workflow(json!([
        {"id":"start","fromColumnId":"todo","toColumnId":"doing"},
        {"id":"ship","fromColumnId":"doing","toColumnId":"done"}
    ]));
    run(&mut db, "wf", graph).await?;
    run(
        &mut db,
        "put",
        json!({"type":"ARCHIVE_CARD","cardId":"a","archivedAt":41}),
    )
    .await?;
    run(
        &mut db,
        "recover",
        json!({"type":"UNARCHIVE_CARD","cardId":"a","columnId":"doing"}),
    )
    .await?;
    let mut undo = json!({"type":"ARCHIVE_CARD","cardId":"a","archivedAt":41,
        "archivedFromColumnId":"todo","inverse":true,"cardUpdatedAt":100});
    let mut pat = command("undo", undo.clone());
    pat.actor.token_id = Some("pat".into());
    pat.actor.token_hash = Some("test".into());
    assert!(matches!(
        submit(&mut db, pat).await,
        Err(WriteError::VersionConflict(3))
    ));
    undo["archivedAt"] = json!(42);
    assert!(matches!(
        run(&mut db, "undo", undo.clone()).await,
        Err(WriteError::VersionConflict(3))
    ));
    undo["archivedAt"] = json!(41);
    run(&mut db, "undo", undo).await?;
    let row: (String, i64) =
        sqlx::query_as("SELECT archivedFromColumnId,archivedAt FROM Card WHERE id='a'")
            .fetch_one(&mut db)
            .await?;
    assert_eq!(row, ("todo".into(), 41));
    let failure = rejected(
        run(
            &mut db,
            "unsafe",
            json!({"type":"UNARCHIVE_CARD","cardId":"a","columnId":"done"}),
        )
        .await
        .unwrap_err(),
    );
    assert_eq!(failure["workflow"]["fromColumnId"], "todo");
    assert_eq!(failure["currentVersion"], 4);
    Ok(())
}

#[tokio::test]
async fn undo_unarchive_into_another_column_then_restore_the_whole_archive_group() -> Test {
    let mut db = setup().await?;
    run(
        &mut db,
        "group",
        json!({"type":"ARCHIVE_COLUMN_CARDS","columnId":"todo"}),
    )
    .await?;
    run(
        &mut db,
        "recover",
        json!({"type":"UNARCHIVE_CARD","cardId":"a","columnId":"doing"}),
    )
    .await?;
    run(
        &mut db,
        "undo-one",
        json!({"type":"ARCHIVE_CARD","cardId":"a","archivedAt":100,
        "archivedFromColumnId":"todo","cardUpdatedAt":100}),
    )
    .await?;
    let mut restore = command(
        "undo-many",
        json!({"type":"RESTORE_COLUMN_CARDS",
        "columnId":"todo","cardIds":["a","b"]}),
    );
    restore.if_match_versions.insert("board:b".into(), 3);
    submit(&mut db, restore).await?;
    let active: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM Card WHERE columnId='todo' AND archivedAt IS NULL ORDER BY position,id",
    )
    .fetch_all(&mut db)
    .await?;
    assert_eq!(active, ["a", "b"]);
    Ok(())
}
