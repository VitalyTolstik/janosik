use super::*;
use crate::db::MIGRATIONS;
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Row};

type Test = Result<(), Box<dyn std::error::Error>>;

fn actor(token: Option<&str>) -> Actor {
    Actor {
        token_hash: token.map(|_| "test".into()),
        user_id: "owner".into(),
        token_id: token.map(str::to_owned),
        session_id: None,
    }
}

async fn setup() -> Result<SqliteConnection, Box<dyn std::error::Error>> {
    let mut db = SqliteConnectOptions::new()
        .in_memory(true)
        .connect()
        .await?;
    MIGRATIONS.run_direct(None, &mut db, false).await?;
    sqlx::raw_sql(
        "INSERT INTO User(id,email,locale) VALUES('owner','owner@local.invalid','en');
         INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
         INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('c','b','To do',0,1);
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('card','c','Example','ABC-001',0,5,'[]','[]');
         INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,trustedCi)
           VALUES('token','owner','Agent','test','admin',1);"
    ).execute(&mut db).await?;
    Ok(db)
}

#[test]
fn excerpts_keep_unicode_labels_without_reserved_urls_or_markup() {
    let sample="Ping [@Анна](https://janosik.invalid/mention/owner) — **see** [the plan](https://example.com) <img src=x>";
    assert_eq!(comments::excerpt(sample), "Ping @Анна — see the plan");
    assert_eq!(
        comments::excerpt("hello https://janosik.invalid/mention/hidden and ![text](image)"),
        "hello @member and text"
    );
    assert_eq!(comments::excerpt(&"💡".repeat(160)), "💡".repeat(160));
    assert_eq!(
        comments::excerpt(&"💡".repeat(161)),
        format!("{}…", "💡".repeat(159))
    );
}

#[tokio::test]
async fn comment_sync_keeps_one_flag_and_one_current_mention_and_removes_both_on_delete() -> Test {
    let mut db = setup().await?;
    let agent = actor(Some("token"));
    let owner = actor(None);
    let text="Ping [@Owner](https://janosik.invalid/mention/owner) and [@Owner](https://janosik.invalid/mention/owner)";
    sqlx::query(
        "INSERT INTO Comment(id,cardId,authorId,actorType,agentName,kind,text,updatedAt) VALUES
          ('a_b','card','owner','agent','Reviewer','blocker',?1,10),
          ('axb','card','owner','agent','Reviewer','note',?1,10),
          ('self','card','owner','human',NULL,'blocker',?1,10)",
    )
    .bind(text)
    .execute(&mut db)
    .await?;
    for id in ["a_b", "axb"] {
        sync_comment(&mut db, "b", id, 10, &agent, None).await?;
    }
    sync_comment(&mut db, "b", "self", 10, &owner, None).await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM AttentionNotification")
            .fetch_one(&mut db)
            .await?,
        3
    );
    let (mention_id, Json(snapshot)) = sqlx::query_as::<_, (String,Json<Value>)>(
        "SELECT id,data FROM AttentionNotification WHERE type='comment.mention' AND commentId='a_b'",
    )
    .fetch_one(&mut db)
    .await?;
    assert_eq!(
        snapshot,
        json!({
            "actorId":"owner","authorId":"owner","actorName":"Reviewer","authorName":"Reviewer",
            "boardTitle":"Board","cardTitle":"Example","commentId":"a_b","cardId":"card",
            "excerpt":"Ping @Owner and @Owner"
        })
    );
    sqlx::raw_sql(
        "UPDATE AttentionNotification SET readAt=11 WHERE commentId='a_b';
         UPDATE Comment SET kind='handoff' WHERE id IN ('a_b','axb');",
    )
    .execute(&mut db)
    .await?;
    for (id, kind) in [("a_b", "blocker"), ("axb", "note"), ("a_b", "handoff")] {
        sync_comment(&mut db, "b", id, 12, &agent, Some((kind, text))).await?;
    }
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT (SELECT count(*)=2 FROM AttentionNotification WHERE commentId='a_b')
          AND (SELECT count(*)=2 FROM AttentionNotification WHERE commentId='a_b' AND createdAt=10 AND readAt=11)
          AND (SELECT count(*)=1 FROM AttentionNotification WHERE commentId='axb' AND type='agent.needs_human')
          AND (SELECT count(*)=0 FROM AttentionNotification WHERE commentId='self')"
    ).fetch_one(&mut db).await?);
    sqlx::query("UPDATE Comment SET text='removed' WHERE id='a_b'")
        .execute(&mut db)
        .await?;
    sync_comment(&mut db, "b", "a_b", 13, &owner, Some(("handoff", text))).await?;
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT type FROM AttentionNotification WHERE commentId='a_b'"
        )
        .fetch_one(&mut db)
        .await?,
        "agent.blocked"
    );
    sqlx::query("UPDATE Comment SET text=? WHERE id='a_b'")
        .bind(text)
        .execute(&mut db)
        .await?;
    sync_comment(
        &mut db,
        "b",
        "a_b",
        14,
        &agent,
        Some(("handoff", "removed")),
    )
    .await?;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT id<>? AND readAt IS NULL AND createdAt=14 FROM AttentionNotification
         WHERE commentId='a_b' AND type='comment.mention'",
        )
        .bind(mention_id)
        .fetch_one(&mut db)
        .await?
    );
    sqlx::query("UPDATE Comment SET deletedAt=15 WHERE id='a_b'")
        .execute(&mut db)
        .await?;
    sync_comment(&mut db, "b", "a_b", 15, &owner, None).await?;
    let remaining: Vec<String> = sqlx::query_scalar("SELECT commentId FROM AttentionNotification")
        .fetch_all(&mut db)
        .await?;
    assert_eq!(remaining, ["axb", "axb"]);
    Ok(())
}

#[tokio::test]
async fn human_edits_to_an_agent_note_do_not_raise_flags_or_self_mentions() -> Test {
    let mut db = setup().await?;
    sqlx::query(
        "INSERT INTO Comment(id,cardId,authorId,actorType,apiTokenId,agentName,kind,text,updatedAt)
         VALUES('note','card','owner','agent','token','Reviewer','note','Quiet',1)",
    )
    .execute(&mut db)
    .await?;
    let agent = actor(Some("token"));
    sync_comment(&mut db, "b", "note", 1, &agent, None).await?;
    let text = "Ping [@Owner](https://janosik.invalid/mention/owner)";
    sqlx::query("UPDATE Comment SET kind='blocker', text=? WHERE id='note'")
        .bind(text)
        .execute(&mut db)
        .await?;
    sync_comment(
        &mut db,
        "b",
        "note",
        2,
        &actor(None),
        Some(("note", "Quiet")),
    )
    .await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM AttentionNotification")
            .fetch_one(&mut db)
            .await?,
        0
    );
    let edited = format!("{text}!");
    sqlx::query("UPDATE Comment SET text=? WHERE id='note'")
        .bind(&edited)
        .execute(&mut db)
        .await?;
    sync_comment(&mut db, "b", "note", 3, &agent, Some(("blocker", text))).await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM AttentionNotification")
            .fetch_one(&mut db)
            .await?,
        0
    );
    sqlx::query("UPDATE Comment SET kind='handoff' WHERE id='note'")
        .execute(&mut db)
        .await?;
    sync_comment(&mut db, "b", "note", 4, &agent, Some(("blocker", &edited))).await?;
    let types: Vec<String> = sqlx::query_scalar("SELECT type FROM AttentionNotification")
        .fetch_all(&mut db)
        .await?;
    assert_eq!(types, ["agent.needs_human"]);
    Ok(())
}

#[tokio::test]
async fn writer_rechecks_owner_and_pages_use_the_recipient_time_id_index() -> Test {
    let mut db = setup().await?;
    let token = actor(Some("token"));
    for update in [
        Update::Single {
            actor: token.clone(),
            id: "missing".into(),
            read: true,
        },
        Update::All {
            actor: token,
            board: None,
            category: Category::All,
        },
    ] {
        assert!(matches!(
            apply(&mut db, update, 20).await,
            Err(WriteError::ScopeDenied)
        ));
    }
    let plan = sqlx::query(rows::PLAN)
        .bind("owner")
        .bind("b")
        .bind("mention")
        .bind(99)
        .bind("id")
        .bind(true)
        .bind(11)
        .fetch_all(&mut db)
        .await?
        .iter()
        .map(|r| r.get::<String, _>(3))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("SEARCH n USING INDEX attentionPage")
            && !plan.contains("TEMP B-TREE")
            && !plan.contains("SCAN n"),
        "{plan}"
    );
    Ok(())
}
