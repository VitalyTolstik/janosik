use super::*;
use crate::{
    db::{
        writer::{Actor, Command},
        MIGRATIONS,
    },
    events::Delivery,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};
use tokio::time::{timeout, Duration};

type Test = Result<(), Box<dyn std::error::Error>>;

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .pragma("trusted_schema", "OFF")
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email) VALUES('owner','owner@local.invalid');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES('a','A',1),('b','B',1);
         INSERT INTO ApiToken(id,userId,name,tokenHash) VALUES('token','owner','Agent','secret');",
    )
    .execute(&mut db)
    .await?;
    install(&mut db).await?;
    Ok(db)
}

fn owner() -> Actor {
    Actor {
        token_hash: None,
        user_id: "owner".into(),
        token_id: None,
        session_id: None,
    }
}

async fn apply(db: &mut SqliteConnection, request: Write) -> Result<Batch, WriteError> {
    let capture = Capture::new(&request);
    let mut tx = db.begin().await?;
    let receipt = request.apply(&mut tx).await?;
    let batch = capture.collect(&mut tx, &receipt).await?;
    tx.commit().await?;
    Ok(batch)
}

async fn drain(db: &mut SqliteConnection) -> Result<Batch, WriteError> {
    Capture::Other
        .collect(
            db,
            &Receipt {
                response: Value::Null,
                replayed: false,
            },
        )
        .await
}

fn frame(batch: &Batch, index: usize, target: Target) -> &Value {
    let (recipient, message) = &batch.frames[index];
    assert_eq!(recipient, &target);
    let Message::Json(value) = message else {
        panic!("expected a JSON event")
    };
    value
}

#[tokio::test]
async fn rollback_drops_hints_and_replaying_a_receipt_never_announces_it_twice() -> Test {
    let mut db = setup().await?;
    let mut tx = db.begin().await?;
    sqlx::query("UPDATE Board SET agentsPausedAt=10 WHERE id='a'")
        .execute(&mut *tx)
        .await?;
    tx.rollback().await?;

    let rename = |id: &str| {
        Write::Single(
            Command {
                actor: owner(),
                board_id: id.into(),
                command_id: format!("rename-{id}"),
                action: json!({"type":"RENAME_BOARD","boardId":id,"title":"Edited","at":1}),
                if_match: None,
                if_match_versions: Default::default(),
            },
            None,
        )
    };
    for (board, seq) in [("a", 1), ("b", 2)] {
        let first = apply(&mut db, rename(board)).await?;
        assert!(!first.access_changed);
        assert!(
            matches!(first.frames.as_slice(),[(Target::Board(id),Message::Command(n))]
            if id == board && *n == seq)
        );
        assert!(apply(&mut db, rename(board)).await?.frames.is_empty());
    }
    Ok(())
}

async fn media() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('ca','a','A',0,1),('cb','b','B',0,1);
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('shared','ca','File owner','A-1',0,1,'[]','[]'),('peer','ca','Peer','A-2',1,1,'[]','[]'),
                 ('other','cb','Other','B-1',0,1,'[]','[]');"
    ).execute(&mut db).await?;
    Ok(db)
}

#[tokio::test]
async fn description_edits_invalidate_attachments_without_copying_private_text() -> Test {
    let mut db = media().await?;
    sqlx::query(
        r#"INSERT INTO Command(id,boardId,actorId,seq,type,payload,result,touches,createdAt)
           VALUES('title','a','owner',1,'UPDATE_CARD','{"cardId":"shared","title":"Edited"}','{}','[]',1),
                 ('edit','b','owner',2,'UPDATE_CARD','{"cardId":"other","description":"secret"}','{}','[]',1)"#,
    )
    .execute(&mut db)
    .await?;
    let batch = drain(&mut db).await?;
    assert_eq!(batch.frames.len(), 3);
    assert!(matches!(&batch.frames[0], (Target::Board(id),Message::Command(1)) if id=="a"));
    assert!(matches!(&batch.frames[1], (Target::Board(id),Message::Command(2)) if id=="b"));
    assert_eq!(
        frame(&batch, 2, Target::Board("b".into())),
        &json!({"type":"activity","kind":"attachment_updated","id":"edit",
            "boardId":"b","cardId":"other","actorId":"owner","at":1})
    );
    Ok(())
}

#[tokio::test]
async fn drafts_and_last_references_refresh_the_file_owner_once_per_card() -> Test {
    let mut db = media().await?;
    sqlx::query(
        "INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,
                uploadedById,isInline,descriptionEmbed,descriptionDetached)
           VALUES('f','shared','a','private','f','text/plain',1,'owner',1,0,1),
                 ('g','shared','a','private','g','text/plain',1,'owner',0,1,1),
                 ('h','peer','a','private','h','text/plain',1,'owner',0,1,1),
                 ('wrong','other','a','private','wrong','text/plain',1,'owner',1,0,1)",
    )
    .execute(&mut db)
    .await?;
    let drafts = drain(&mut db).await?;
    assert_eq!(drafts.frames.len(), 2);
    for (index, card) in ["shared", "peer"].into_iter().enumerate() {
        let event = frame(&drafts, index, Target::Board("a".into()));
        assert_eq!(event["kind"], "attachment_updated");
        assert_eq!(event["cardId"], card);
        assert!(!event.to_string().contains("private"));
    }
    let edit = |id: &str, action: Value| {
        Write::Single(
            Command {
                actor: owner(),
                board_id: "a".into(),
                command_id: id.into(),
                action,
                if_match: None,
                if_match_versions: Default::default(),
            },
            None,
        )
    };
    let changed = apply(
        &mut db,
        edit(
            "link",
            json!({
                "type":"UPDATE_CARD","boardId":"a","cardId":"peer","at":10,
                "description":"/attachments/f/content /attachments/g/content /attachments/h/content"
            }),
        ),
    )
    .await?;
    assert_eq!(changed.frames.len(), 3);
    assert!(matches!(changed.frames[0].1, Message::Command(1)));
    let mut cards: Vec<_> = (1..=2)
        .map(|i| {
            frame(&changed, i, Target::Board("a".into()))["cardId"]
                .as_str()
                .unwrap()
        })
        .collect();
    cards.sort_unstable();
    assert_eq!(cards, ["peer", "shared"]);
    let removed = apply(
        &mut db,
        edit(
            "remove",
            json!({
                "type":"DELETE_CARD","boardId":"a","cardId":"peer","at":11
            }),
        ),
    )
    .await?;
    let signals = removed
        .frames
        .iter()
        .filter(|(target, message)| {
            *target == Target::Board("a".into())
                && matches!(message, Message::Json(value)
            if value["kind"]=="attachment_updated" && value["cardId"]=="shared")
        })
        .count();
    assert_eq!(signals, 1);
    Ok(())
}

#[tokio::test]
async fn inline_retirement_releases_quota_while_regular_activity_already_covers_deletion() -> Test {
    let mut db = media().await?;
    sqlx::raw_sql(
        "INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,isInline)
           VALUES('inline','shared','a','private','inline','text/plain',1,'owner',1),
                 ('normal','peer','a','private','normal','text/plain',1,'owner',0),
                 ('draft','peer','a','private','draft','text/plain',1,'owner',1);
         INSERT INTO Activity(id,boardId,cardId,type,actorId) VALUES('add','a','peer','attachment_added','owner');"
    ).execute(&mut db).await?;
    let added = drain(&mut db).await?;
    assert_eq!(added.frames.len(), 1);
    assert_eq!(
        frame(&added, 0, Target::Board("a".into()))["kind"],
        "attachment_added"
    );
    sqlx::raw_sql(
        "UPDATE Attachment SET deletedAt=3 WHERE id IN ('inline','draft');
         INSERT INTO Activity(id,boardId,cardId,type,actorId) VALUES('del','a','peer','attachment_deleted','owner');"
    ).execute(&mut db).await?;
    let removed = drain(&mut db).await?;
    assert_eq!(removed.frames.len(), 2);
    assert_eq!(
        frame(&removed, 0, Target::Board("a".into()))["kind"],
        "attachment_deleted"
    );
    let retired = frame(&removed, 1, Target::Board("a".into()));
    assert_eq!(retired["kind"], "attachment_updated");
    assert_eq!(retired["cardId"], "shared");
    Ok(())
}

#[tokio::test]
async fn activity_exposes_only_ids_and_notification_reads_use_the_recipient_scope() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        r#"INSERT INTO Activity(id,boardId,actorId,actorType,apiTokenId,agentSessionId,agentName,
                type,commentId,details,createdAt)
            VALUES('e','a','owner','agent','token','s','Agent','comment_updated','c',
                '{"revisionId":"r","text":"secret","before":"private"}',10);
           INSERT INTO AttentionNotification(id,userId,boardId,type,dedupKey,title,createdAt)
            VALUES('one','owner','a','comment.mention','one','Mention',10),
                  ('two','owner','b','approval.requested','two','Approval',10);"#,
    )
    .execute(&mut db)
    .await?;
    let batch = drain(&mut db).await?;
    assert_eq!(batch.frames.len(), 3);
    assert_eq!(
        frame(&batch, 0, Target::Board("a".into())),
        &json!({
            "type":"activity","id":"e","boardId":"a","kind":"comment_updated","at":10,
            "actorId":"owner","actorType":"agent","apiTokenId":"token","agentSessionId":"s",
            "agentName":"Agent","commentId":"c","detail":"c","revisionId":"r"
        })
    );
    let recipient = Target::User("owner".into());
    let event = frame(&batch, 1, recipient.clone());
    assert_eq!(event["type"], "notification.created");
    assert_eq!(event["item"]["category"], "mention");
    assert_eq!(event["item"]["boardId"], "a");
    assert_eq!(frame(&batch, 2, recipient.clone())["item"]["boardId"], "b");

    let single = |read| {
        Write::Inbox(inbox::Update::Single {
            actor: owner(),
            id: "one".into(),
            read,
        })
    };
    let read = apply(&mut db, single(true)).await?;
    assert_eq!(
        frame(&read, 0, recipient.clone()),
        &json!({
            "type":"notification.read","id":"one","unreadCount":1
        })
    );
    assert!(apply(&mut db, single(true)).await?.frames.is_empty());
    assert!(apply(&mut db, single(false)).await?.frames.is_empty());

    for updated in [1, 0] {
        let all = apply(
            &mut db,
            Write::Inbox(inbox::Update::All {
                actor: owner(),
                board: Some("b".into()),
                category: inbox::Category::Approvals,
            }),
        )
        .await?;
        assert_eq!(all.frames.len(), 1);
        assert_eq!(
            frame(&all, 0, recipient.clone()),
            &json!({
                "type":"notification.read_all","updated":updated,"category":"approvals",
                "counts":{"all":0,"mentions":0,"approvals":0,"system":0}
            })
        );
    }
    Ok(())
}

#[tokio::test]
async fn control_plane_transitions_publish_no_plan_token_or_comment_text() -> Test {
    let mut db = setup().await?;
    sqlx::raw_sql(
        "INSERT INTO AgentSession(id,userId,apiTokenId,boardId,startedAt)
           VALUES('s','owner','token','a',2);
         UPDATE AgentSession SET lastHeartbeatAt=3;
         UPDATE AgentSession SET lastHeartbeatPublishedAt=3;
         UPDATE ApiToken SET individualPausedAt=4,individualPausedReason='secret';
         INSERT INTO AgentRun(id,boardId,actorId,kind,createdAt) VALUES('x','b','owner','batch',5);
         INSERT INTO AgentRun(id,boardId,actorId,kind,revertsRunId,appliedAt)
           VALUES('y','b','owner','revert','x',6);
         INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,kind,
             actionType,summary,plan,planHash,expiresAt,createdAt)
           VALUES('p','b','owner','token','destructive','DELETE_CARD','secret','{}','hash',99,7);
         UPDATE ApprovalRequest SET status='approved',decidedAt=8,decisionComment='secret';",
    )
    .execute(&mut db)
    .await?;
    let batch = drain(&mut db).await?;
    assert!(batch.access_changed);
    let expected = [
        (
            "a",
            json!({"type":"agent","op":"started","sessionId":"s","at":2}),
        ),
        (
            "a",
            json!({"type":"agent","op":"heartbeat","scope":"session","sessionId":"s","at":3}),
        ),
        (
            "a",
            json!({"type":"agent","op":"paused","scope":"token","at":4}),
        ),
        ("b", json!({"type":"run","op":"created","runId":"x","at":5})),
        (
            "b",
            json!({"type":"run","op":"reverted","runId":"x","revertRunId":"y","at":6}),
        ),
        (
            "b",
            json!({"type":"approval","approvalId":"p","status":"approved","at":8}),
        ),
    ];
    assert_eq!(batch.frames.len(), expected.len());
    for (index, (board, event)) in expected.into_iter().enumerate() {
        assert_eq!(frame(&batch, index, Target::Board(board.into())), &event);
    }
    sqlx::query("UPDATE ApprovalRequest SET status='expired' WHERE id='p'")
        .execute(&mut db)
        .await?;
    let expired = drain(&mut db).await?;
    assert_eq!(frame(&expired, 0, Target::Board("b".into()))["at"], 99);
    Ok(())
}

#[tokio::test]
async fn overflow_resyncs_after_commit_without_truncating_the_write_or_losing_revocation() -> Test {
    let mut db = setup().await?;
    let hub = Hub::default();
    let mut receiver = hub.subscribe(Target::Board("a".into()))?;
    let mut tx = db.begin().await?;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<700)
         INSERT INTO Activity(id,boardId,actorId,type,createdAt)
           SELECT 'id'||i,'a','owner','comment_updated',i FROM n;
         UPDATE ApiToken SET revokedAt=9;",
    )
    .execute(&mut *tx)
    .await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM temp.writerHints")
            .fetch_one(&mut *tx)
            .await?,
        513
    );
    let batch = drain(&mut tx).await?;
    assert!(batch.frames.is_empty());
    assert!(!receiver.access_changed());
    tx.commit().await?;
    batch.publish(&hub);
    assert!(receiver.access_changed());
    assert_eq!(
        timeout(Duration::from_secs(1), receiver.recv()).await?,
        Delivery::Resync
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Activity")
            .fetch_one(&mut db)
            .await?,
        700
    );
    let next = drain(&mut db).await?;
    assert!(!next.overflow && !next.access_changed && next.frames.is_empty());
    Ok(())
}
