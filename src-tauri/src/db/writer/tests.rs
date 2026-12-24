use super::*;
use crate::profile::Profile;
use serde_json::json;
use tempfile::tempdir;
use tokio::time::{timeout, Duration};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

fn rename(profile: &Profile, board: &str, id: &str) -> Command {
    Command {
        actor: Actor {
            token_hash: None,
            user_id: profile.owner_id().to_owned(),
            token_id: None,
            session_id: None,
        },
        command_id: id.into(),
        board_id: board.into(),
        action: json!({"type":"RENAME_BOARD","boardId":"untrusted","title":"Updated","at":1}),
        if_match: None,
        if_match_versions: BTreeMap::new(),
    }
}

async fn board(profile: &Profile) -> String {
    sqlx::query_scalar("SELECT id FROM Board")
        .fetch_one(&profile.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn the_queue_limits_both_count_and_bytes_and_returns_capacity() {
    let (queue, mut receiver) = Queue::new();
    for _ in 0..MAX_PENDING {
        let _response = queue.enqueue(vec![1].into()).unwrap();
    }
    let busy = queue.enqueue(vec![1].into()).unwrap_err();
    assert_eq!((busy.status(), busy.retry_after_seconds()), (503, Some(1)));
    assert_eq!(queue.bytes.available_permits(), BYTE_BUDGET - MAX_PENDING);
    for _ in 0..MAX_PENDING {
        drop(receiver.recv().await.unwrap());
    }
    let _response = queue.enqueue(vec![0; BYTE_BUDGET].into()).unwrap();
    assert!(matches!(
        queue.enqueue(vec![1].into()),
        Err(WriteError::Busy)
    ));
    drop(receiver.recv().await.unwrap());
    assert_eq!(queue.bytes.available_permits(), BYTE_BUDGET);
    drop(receiver);
    assert!(matches!(
        queue.enqueue(vec![1].into()),
        Err(WriteError::Closed)
    ));
    assert_eq!(queue.bytes.available_permits(), BYTE_BUDGET);
}

#[tokio::test]
async fn exact_limit_and_one_byte_over_are_distinct() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let board = board(&profile).await;
    let mut cmd = rename(&profile, &board, "large");
    cmd.action["boardId"] = json!(board);
    cmd.action["extra"] = json!("");
    let padding = MAX_ACTION - serde_json::to_vec(&cmd.action)?.len();
    cmd.action["extra"] = json!("x".repeat(padding + 1));
    let err = profile.writer().submit(cmd.clone()).await.unwrap_err();
    assert_eq!(err.status(), 413);
    assert_eq!(err.to_string(), "payload_too_large");
    cmd.action["extra"] = json!("x".repeat(padding));
    let saved = profile.writer().submit(cmd).await?;
    assert_eq!(saved.response["seq"], 1);
    let value: String = sqlx::query_scalar("SELECT payload FROM Command")
        .fetch_one(&profile.pool)
        .await?;
    assert!(!value.contains("extra"));
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn replay_precedes_freshness_but_never_skips_auth_or_identity() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let board = board(&profile).await;
    let mut cmd = rename(&profile, &board, "id1");
    cmd.if_match = Some(0);
    cmd.if_match_versions.insert(format!("board:{board}"), 0);
    let saved = profile.writer().submit(cmd.clone()).await?;
    assert_eq!(saved.response["seq"], 1);
    assert!(!saved.replayed);
    cmd.action = json!({"at":42,"title":"Updated","type":"RENAME_BOARD"});
    let retry = profile.writer().submit(cmd.clone()).await?;
    assert!(retry.replayed);
    assert_eq!(retry.response, saved.response);

    let mut other = cmd.clone();
    other.command_id = "fresh".into();
    assert!(matches!(
        profile.writer().submit(other).await,
        Err(WriteError::VersionConflict(1))
    ));
    let mut other = cmd.clone();
    other.action["title"] = json!("Another title");
    assert!(matches!(
        profile.writer().submit(other).await,
        Err(WriteError::IdentityConflict)
    ));
    let mut other = cmd.clone();
    other.actor.user_id = "other".into();
    assert!(matches!(
        profile.writer().submit(other).await,
        Err(WriteError::Forbidden)
    ));
    sqlx::query("INSERT INTO Board(id,title,updatedAt) VALUES ('other','Other',2)")
        .execute(&profile.pool)
        .await?;
    let other = rename(&profile, "other", "id1");
    assert!(matches!(
        profile.writer().submit(other).await,
        Err(WriteError::IdConflict(0))
    ));
    let row: (i64, i64, i64, i64, String) = sqlx::query_as(
        "SELECT commandSeq,version,aggregateRevision,(SELECT count(*) FROM CommandKey),
                (SELECT json_extract(payload,'$.boardId') FROM Command)
         FROM DesktopProfile, Board WHERE Board.id=?",
    )
    .bind(&board)
    .fetch_one(&profile.pool)
    .await?;
    assert_eq!(row, (1, 1, 1, 1, board));

    sqlx::query("UPDATE User SET disabledAt=10")
        .execute(&profile.pool)
        .await?;
    assert!(matches!(
        profile.writer().submit(cmd).await,
        Err(WriteError::Forbidden)
    ));
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn revocation_after_enqueue_denies_the_write_before_commit() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let id = board(&profile).await;
    sqlx::query("INSERT INTO ApiToken(id,userId,name,tokenHash) VALUES('pat',?,'test','test')")
        .bind(profile.owner_id())
        .execute(&profile.pool)
        .await?;
    let mut cmd = rename(&profile, &id, "in-flight");
    cmd.actor.token_id = Some("pat".into());
    cmd.actor.token_hash = Some("test".into());
    let guard = profile.writer().pause().await?;
    {
        let request = profile.writer().submit(cmd);
        tokio::pin!(request);
        // Force one synchronous enqueue before changing the grant. No sleeps.
        tokio::select! {
            biased;
            _=&mut request => panic!("write ran during the snapshot barrier"),
            _=std::future::ready(()) => {}
        }
        sqlx::query("UPDATE ApiToken SET revokedAt=1 WHERE id='pat'")
            .execute(&profile.pool)
            .await?;
        drop(guard);
        assert!(matches!(request.await, Err(WriteError::Forbidden)));
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM Command")
        .fetch_one(&profile.pool)
        .await?;
    assert_eq!(count, 0);
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn rotating_a_pat_denies_replay_and_new_writes_from_the_old_actor() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let board = board(&profile).await;
    sqlx::query(
        "INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId)
                 VALUES('pat',?,'test','old','admin',?)",
    )
    .bind(profile.owner_id())
    .bind(&board)
    .execute(&profile.pool)
    .await?;
    let mut cmd = rename(&profile, &board, "before-rotation");
    cmd.actor.token_id = Some("pat".into());
    assert!(matches!(
        profile.writer().submit(cmd.clone()).await,
        Err(WriteError::Forbidden)
    ));
    cmd.actor.token_hash = Some("old".into());
    assert!(!profile.writer().submit(cmd.clone()).await?.replayed);
    assert!(profile.writer().submit(cmd.clone()).await?.replayed);

    sqlx::query("UPDATE ApiToken SET tokenHash='new' WHERE id='pat'")
        .execute(&profile.pool)
        .await?;
    assert!(matches!(
        profile.writer().submit(cmd.clone()).await,
        Err(WriteError::Forbidden)
    ));
    cmd.command_id = "after-rotation".into();
    cmd.action["title"] = json!("Next");
    assert!(matches!(
        profile.writer().submit(cmd.clone()).await,
        Err(WriteError::Forbidden)
    ));
    cmd.actor.token_hash = Some("new".into());
    let saved = profile.writer().submit(cmd).await?;
    assert!(!saved.replayed);
    assert_eq!(saved.response["seq"], 2);
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn a_denied_or_different_token_cannot_read_the_stored_result() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let board = board(&profile).await;
    for id in ["first", "second"] {
        sqlx::query(
            "INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId)
                     VALUES(?,?,'test',?,'admin',?)",
        )
        .bind(id)
        .bind(profile.owner_id())
        .bind(id)
        .bind(&board)
        .execute(&profile.pool)
        .await?;
    }
    let mut cmd = rename(&profile, &board, "agent");
    cmd.actor.token_id = Some("first".into());
    cmd.actor.token_hash = Some("first".into());
    let saved = profile.writer().submit(cmd.clone()).await?;
    assert!(!saved.replayed);
    assert!(profile.writer().submit(cmd.clone()).await?.replayed);
    for token in [None, Some("second".into())] {
        let mut other = cmd.clone();
        other.actor.token_hash = token.clone();
        other.actor.token_id = token;
        assert!(matches!(
            profile.writer().submit(other).await,
            Err(WriteError::IdentityConflict)
        ));
    }
    sqlx::query("UPDATE ApiToken SET revokedAt=1 WHERE id='first'")
        .execute(&profile.pool)
        .await?;
    assert!(matches!(
        profile.writer().submit(cmd).await,
        Err(WriteError::Forbidden)
    ));
    profile.close().await;
    Ok(())
}

#[tokio::test]
async fn a_late_failure_rolls_back_the_data_sequence_and_key() -> Result {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let board = board(&profile).await;
    sqlx::raw_sql(
        "UPDATE Board SET title='Before command';
         CREATE TRIGGER reject_detail BEFORE INSERT ON CommandDetail
                 BEGIN SELECT RAISE(ABORT,'simulated late failure'); END",
    )
    .execute(&profile.pool)
    .await?;
    let cmd = rename(&profile, &board, "rollback");
    let err = profile.writer().submit(cmd.clone()).await.unwrap_err();
    assert!(matches!(err, WriteError::Storage(_)));
    assert_eq!(err.to_string(), "storage_error");
    let original: (String, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT title,version,aggregateRevision,commandSeq,
         (SELECT count(*) FROM CommandKey),(SELECT count(*) FROM Command)
         FROM Board, DesktopProfile",
    )
    .fetch_one(&profile.pool)
    .await?;
    assert_eq!(original, ("Before command".into(), 0, 0, 0, 0, 0));
    sqlx::query("DROP TRIGGER reject_detail")
        .execute(&profile.pool)
        .await?;
    assert_eq!(profile.writer().submit(cmd).await?.response["seq"], 1);
    sqlx::query("UPDATE DesktopProfile SET commandSeq=?")
        .bind(MAX_SAFE_INT)
        .execute(&profile.pool)
        .await?;
    assert!(matches!(
        profile
            .writer()
            .submit(rename(&profile, &board, "overflow"))
            .await,
        Err(WriteError::Exhausted)
    ));
    profile.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn human_and_agent_writes_share_one_sequence_even_with_a_reader() -> Result {
    let dir = tempdir()?;
    let profile = Arc::new(Profile::open(dir.path()).await?);
    let board = board(&profile).await;
    sqlx::query(
        "INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId)
                 VALUES('pat',?,'test','test','admin',?)",
    )
    .bind(profile.owner_id())
    .bind(&board)
    .execute(&profile.pool)
    .await?;
    let mut reader = profile.pool.begin().await?;
    let before: i64 = sqlx::query_scalar("SELECT commandSeq FROM DesktopProfile")
        .fetch_one(&mut *reader)
        .await?;
    let mut callers = tokio::task::JoinSet::new();
    for i in 0..48 {
        let p = profile.clone();
        let mut cmd = rename(&p, &board, &format!("c{i}"));
        cmd.action["title"] = json!(format!("Edit {i}"));
        if i % 2 == 1 {
            cmd.actor.token_id = Some("pat".into());
            cmd.actor.token_hash = Some("test".into());
        }
        callers.spawn(async move { p.writer().submit(cmd).await });
    }
    let mut seqs = Vec::new();
    while let Some(result) = callers.join_next().await {
        seqs.push(result??.response["seq"].as_i64().unwrap());
    }
    seqs.sort_unstable();
    assert_eq!(seqs, (1..=48).collect::<Vec<_>>());
    assert_eq!(
        before,
        sqlx::query_scalar::<_, i64>("SELECT commandSeq FROM DesktopProfile")
            .fetch_one(&mut *reader)
            .await?
    );
    reader.commit().await?;
    let counts: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT count(*),sum(actorType='human'),sum(actorType='agent'),max(seq) FROM Command c
         JOIN CommandDetail d ON c.id=d.commandId AND c.createdAt=d.createdAt",
    )
    .fetch_one(&profile.pool)
    .await?;
    assert_eq!(counts, (48, 24, 24, 48));
    let profile = Arc::into_inner(profile).unwrap();
    profile.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_retries_commit_once_and_a_cancelled_caller_can_replay() -> Result {
    let dir = tempdir()?;
    let profile = Arc::new(Profile::open(dir.path()).await?);
    let board = board(&profile).await;
    let mut callers = tokio::task::JoinSet::new();
    for _ in 0..32 {
        let p = profile.clone();
        let cmd = rename(&p, &board, "same-id");
        callers.spawn(async move { p.writer().submit(cmd).await });
    }
    let mut writes = 0;
    while let Some(result) = callers.join_next().await {
        let receipt = result??;
        assert_eq!(receipt.response["seq"], 1);
        writes += usize::from(!receipt.replayed);
    }
    assert_eq!(writes, 1);
    let profile = Arc::into_inner(profile).unwrap();
    let cmd = rename(&profile, &board, "cancelled");
    drop(
        profile
            .writer()
            .queue
            .enqueue(Write::Single(cmd.clone(), None).encode()?)?,
    );
    let receipt = timeout(Duration::from_secs(5), profile.writer().submit(cmd.clone())).await??;
    assert!(receipt.replayed);
    assert_eq!(receipt.response["seq"], 2);
    profile.close().await;
    let profile = Profile::open(dir.path()).await?;
    assert!(profile.writer().submit(cmd).await?.replayed);
    profile.close().await;
    Ok(())
}
