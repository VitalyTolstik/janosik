use super::*;
use crate::db::{writer, MIGRATIONS};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};

type Test = Result<(), Box<dyn std::error::Error>>;
const KEY: &str = "request-01";

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@example.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1);
         INSERT INTO BoardCardKeyNamespace(id,prefix,boardId,backfillCompletedAt,updatedAt)
           VALUES('keys','JAN','b',1,1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt)
           VALUES('todo','b','To do',0,1),('done','b','Done',1,1);
         INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,trustedCi)
           VALUES('pat','owner','Agent','test','admin',1);
         INSERT INTO AgentSession(id,userId,apiTokenId,boardId)
           VALUES('session','owner','pat','b'),('other','owner','pat','b');",
    )
    .execute(&mut db)
    .await?;
    Ok(db)
}

fn command(id: &str, mut action: Value) -> Command {
    action["at"] = json!(1);
    Command {
        actor: Actor {
            token_hash: Some("test".into()),
            user_id: "owner".into(),
            token_id: Some("pat".into()),
            session_id: Some("session".into()),
        },
        board_id: "b".into(),
        command_id: id.into(),
        action,
        if_match: None,
        if_match_versions: Default::default(),
    }
}

fn rename(id: &str) -> Command {
    command(id, json!({"type":"RENAME_BOARD","title":id}))
}

fn create(id: &str) -> Command {
    command(
        id,
        json!({"type":"ADD_CARD","newCardId":id,"columnId":"todo","title":id}),
    )
}

fn batch(commands: Vec<Command>, key: Option<&str>) -> writer::Write {
    writer::Write::Batch(Batch {
        commands,
        client_run_id: key.map(str::to_owned),
    })
}

async fn submit(db: &mut SqliteConnection, request: writer::Write) -> Reply {
    writer::execute(db, &request.encode()?).await
}

#[tokio::test]
async fn one_run_is_bound_to_the_exact_set_but_returns_results_in_request_order() -> Test {
    let mut db = setup().await?;
    let mut first = rename("first");
    first.if_match = Some(0);
    let mut second = rename("second");
    second.if_match = Some(1);
    second.if_match_versions.insert("board:b".into(), 1);
    let pair = vec![first.clone(), second.clone()];
    let saved = submit(&mut db, batch(pair.clone(), Some(KEY))).await?;
    assert!(!saved.replayed);
    let id = saved.response["runId"].as_str().unwrap();
    assert!(cuid2::is_cuid2(id));
    let linked: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM AgentRun r JOIN AgentSession s ON s.currentRunId=r.id
         WHERE r.id=? AND r.kind='batch' AND r.actorId='owner' AND r.apiTokenId='pat'
           AND r.agentSessionId=s.id AND s.id='session' AND r.clientRunId=?
           AND r.commandCount=2 AND r.firstSeq=1 AND r.lastSeq=2
           AND (SELECT count(*) FROM Command WHERE runId=r.id AND result->>'runId'=r.id)=2)",
    )
    .bind(id)
    .bind(KEY)
    .fetch_one(&mut db)
    .await?;
    assert!(linked);
    let reversed = submit(
        &mut db,
        batch(vec![second.clone(), first.clone()], Some(KEY)),
    )
    .await?;
    assert!(reversed.replayed);
    assert_eq!(
        reversed.response,
        json!({"runId":id,
        "results":[saved.response["results"][1],saved.response["results"][0]]})
    );
    let part = submit(&mut db, batch(vec![first.clone()], None)).await?;
    assert!(part.replayed);
    assert!(part.response["runId"].is_null());
    assert_eq!(part.response["results"][0]["runId"], id);

    for job in [
        batch(pair.clone(), Some("wrong-key")),
        batch(vec![first.clone()], Some(KEY)),
        batch(vec![rename("fresh")], Some(KEY)),
        batch(vec![rename("fresh"), first.clone()], None),
    ] {
        assert!(matches!(
            submit(&mut db, job).await,
            Err(WriteError::RunConflict)
        ));
    }
    let mut changed = first.clone();
    changed.action["title"] = json!("changed");
    let mut other = first.clone();
    other.actor.session_id = Some("other".into());
    for job in [
        batch(vec![changed, second], Some(KEY)),
        batch(vec![other], None),
    ] {
        assert!(matches!(
            submit(&mut db, job).await,
            Err(WriteError::IdentityConflict)
        ));
    }
    let next = submit(&mut db, batch(vec![rename("third")], None)).await?;
    assert_eq!(next.response["results"][0]["seq"], 3);
    let original = submit(&mut db, batch(pair.clone(), None)).await?;
    assert_eq!(original.response, saved.response);
    let current: String =
        sqlx::query_scalar("SELECT currentRunId FROM AgentSession WHERE id='session'")
            .fetch_one(&mut db)
            .await?;
    assert_eq!(next.response["runId"], current);
    assert!(matches!(
        submit(&mut db, batch(vec![first, rename("third")], None)).await,
        Err(WriteError::RunConflict)
    ));
    sqlx::query("UPDATE CommandDetail SET data=json_set(data,'$.intentFingerprint','private') WHERE commandId='second'")
        .execute(&mut db).await?;
    assert!(matches!(
        submit(&mut db, batch(pair, Some(KEY))).await,
        Err(WriteError::IdentityConflict)
    ));
    Ok(())
}

#[tokio::test]
async fn even_a_late_session_failure_rolls_back_the_plan_and_frees_the_key() -> Test {
    let mut db = setup().await?;
    let plan = || batch(vec![create("new"), rename("updated")], Some(KEY));
    sqlx::query(
        "CREATE TRIGGER reject_run BEFORE UPDATE OF currentRunId ON AgentSession
                 BEGIN SELECT RAISE(ABORT,'late failure'); END",
    )
    .execute(&mut db)
    .await?;
    assert!(matches!(
        submit(&mut db, plan()).await,
        Err(WriteError::Storage(_))
    ));
    let state: (i64,i64,i64,i64,i64,i64,i64) = sqlx::query_as(
        "SELECT commandSeq,lastNumber,(SELECT count(*) FROM CommandKey),(SELECT count(*) FROM Command),
           (SELECT count(*) FROM AgentRun),(SELECT count(*) FROM Card),(SELECT count(*) FROM CommandDetail)
         FROM DesktopProfile,BoardCardKeyNamespace",
    ).fetch_one(&mut db).await?;
    assert_eq!(state, (0, 0, 0, 0, 0, 0, 0));
    sqlx::query("DROP TRIGGER reject_run")
        .execute(&mut db)
        .await?;
    let mut stale = rename("updated");
    stale.if_match = Some(0);
    assert!(matches!(
        submit(&mut db, batch(vec![create("new"), stale], Some(KEY))).await,
        Err(WriteError::VersionConflict(_))
    ));
    let saved = submit(&mut db, plan()).await?;
    assert_eq!(saved.response["results"][0]["issueKeys"]["new"], "JAN-001");
    assert_eq!(saved.response["results"][1]["seq"], 2);
    Ok(())
}

#[tokio::test]
async fn fresh_pat_limits_count_new_cards_including_copies_and_skip_replays() -> Test {
    let mut db = setup().await?;
    let pair = || batch(vec![create("one"), create("two")], Some(KEY));
    let saved = submit(&mut db, pair()).await?;
    sqlx::query(
        "UPDATE Board SET agentPolicy=json_object('schemaVersion',1,'destructive','approval',
         'requireApprovalFor',json_array(),'maxCardsPerRun',1,'maxCommandsPerRun',1)",
    )
    .execute(&mut db)
    .await?;
    assert_eq!(submit(&mut db, pair()).await?.response, saved.response);
    assert!(matches!(
        submit(&mut db, batch(vec![rename("a"), rename("b")], None)).await,
        Err(WriteError::RunLimit(1, 2))
    ));
    let copy = command(
        "copy",
        json!({"type":"DUPLICATE_COLUMN","columnId":"todo",
        "newColumnId":"copy","newCardIds":["c1","c2"]}),
    );
    for job in [
        batch(vec![copy.clone()], None),
        writer::Write::Single(copy, None),
    ] {
        assert!(matches!(
            submit(&mut db, job).await,
            Err(WriteError::RunLimit(1, 2))
        ));
    }
    let last: i64 = sqlx::query_scalar("SELECT lastNumber FROM BoardCardKeyNamespace")
        .fetch_one(&mut db)
        .await?;
    assert_eq!(last, 2);
    let edit = command(
        "edit",
        json!({"type":"UPDATE_CARD","cardId":"one","title":"Edited"}),
    );
    let changed = submit(&mut db, batch(vec![edit], None)).await?;
    assert_eq!(changed.response["results"][0]["seq"], 3);
    Ok(())
}

#[tokio::test]
async fn only_destructive_pat_singles_claim_a_run_key_and_policy_also_guards_retries() -> Test {
    let mut db = setup().await?;
    let submit_one = |cmd| writer::Write::Single(cmd, Some(KEY.into()));
    let added = submit(&mut db, submit_one(create("one"))).await?;
    assert!(added.response.get("runId").is_none());
    let delete = || {
        submit_one(command(
            "delete",
            json!({"type":"DELETE_CARD","cardId":"one"}),
        ))
    };
    let removed = submit(&mut db, delete()).await?;
    let kind: String = sqlx::query_scalar("SELECT kind FROM AgentRun WHERE id=? AND clientRunId=?")
        .bind(removed.response["runId"].as_str())
        .bind(KEY)
        .fetch_one(&mut db)
        .await?;
    assert_eq!(kind, "single");
    assert_eq!(submit(&mut db, delete()).await?.response, removed.response);
    sqlx::query("UPDATE ApiToken SET revokedAt=1")
        .execute(&mut db)
        .await?;
    assert!(matches!(
        submit(&mut db, delete()).await,
        Err(WriteError::Forbidden)
    ));
    Ok(())
}

#[tokio::test]
async fn mixed_human_retries_keep_order_but_a_mixed_envelope_is_invalid() -> Test {
    let mut db = setup().await?;
    let human = |key| {
        let mut cmd = rename(key);
        cmd.actor.token_id = None;
        cmd.actor.token_hash = None;
        cmd.actor.session_id = None;
        cmd
    };
    let mut foreign = human("other");
    foreign.board_id = "outside".into();
    for other in [foreign, rename("other")] {
        assert!(matches!(
            submit(&mut db, batch(vec![human("first"), other], None)).await,
            Err(WriteError::Invalid)
        ));
    }
    assert!(matches!(
        submit(&mut db, batch(vec![human("x"), human("x")], None)).await,
        Err(WriteError::DuplicateCommand)
    ));
    submit(&mut db, batch(vec![human("first")], Some(KEY))).await?;
    let mixed = submit(
        &mut db,
        batch(vec![human("second"), human("first")], Some(KEY)),
    )
    .await?;
    assert!(!mixed.replayed);
    assert!(mixed.response["runId"].is_null());
    assert_eq!(mixed.response["results"][0]["seq"], 2);
    assert_eq!(mixed.response["results"][1]["seq"], 1);
    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM AgentRun")
        .fetch_one(&mut db)
        .await?;
    assert_eq!(runs, 0);
    Ok(())
}
