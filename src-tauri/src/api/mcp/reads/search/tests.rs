use super::*;
use crate::api::{access_tests::Site, mcp::testing::worker};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

async fn results(ctx: &Context, args: Value, ready: bool) -> Vec<Value> {
    let reply = find(ctx, &args, ready).await.unwrap();
    assert!(reply.get("isError").is_none());
    reply["structuredContent"]["results"]
        .as_array()
        .unwrap()
        .clone()
}

#[tokio::test]
async fn search_prefers_keys_and_matches_live_unicode_fields_without_returning_the_text() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let db = &site.profile.pool;
    sqlx::raw_sql(
        "INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,description,acceptanceCriteria,definitionOfDone)
           SELECT 'a',id,'Text contains JAN-002','JAN-001',0,1,'Intro','[]','[]' FROM [Column] WHERE position=0;
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,description,acceptanceCriteria,definitionOfDone)
           SELECT 'b',id,'ПРИВЕТ','JAN-002',1,1,'ЧЕРНОВИК','[]','[]' FROM [Column] WHERE position=0;
         INSERT INTO Checklist(id,cardId,title,position) VALUES('steps','b','Test',0);
         INSERT INTO ChecklistItem(id,checklistId,text,position) VALUES('step','steps','ПРОВЕРКА',0);
         INSERT INTO Comment(id,cardId,authorId,text,updatedAt) SELECT 'note','b',id,'КОММЕНТАРИЙ',1 FROM User;
         INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById)
           SELECT 'file','b',b.id,'ОТЧЁТ.txt','report','text/plain',1,u.id FROM Board b, User u;
         INSERT INTO Label(id,boardId,name,color) SELECT 'urgent',id,'Urgent','red' FROM Board;
         INSERT INTO CardLabel(cardId,labelId) VALUES('b','urgent');
         INSERT INTO Board(id,title,updatedAt) VALUES('hidden','Private',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('secret','hidden','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('private','secret','ПРИВЕТ',0,1,'[]','[]')"
    ).execute(db).await?;
    for query in [
        "привет",
        "  черновик ",
        "проверка",
        "комментарий",
        "отчёт",
        "b",
    ] {
        let hits = results(&ctx, json!({"query":query}), false).await;
        assert_eq!(hits.len(), 1, "{query}");
        assert_eq!(hits[0]["id"], "b");
        assert!(hits[0].get("description").is_none());
        assert_eq!(
            hits[0]["cardPath"],
            format!("/board/{}?cardKey=JAN-002", site.board)
        );
    }
    let hits = results(
        &ctx,
        json!({"query":"jan-002","limit":1,"detail":"full"}),
        false,
    )
    .await;
    assert_eq!(hits[0]["description"], "ЧЕРНОВИК");
    let hits = results(&ctx, json!({"priority":"medium","labelId":"urgent"}), false).await;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], "b");
    assert!(
        find(&ctx, &json!({"query":"/board/hidden?card=private"}), false)
            .await
            .is_err()
    );
    sqlx::raw_sql("UPDATE Attachment SET isInline=1; UPDATE Comment SET deletedAt=1; UPDATE Checklist SET deletedAt=1")
        .execute(db).await?;
    for query in ["проверка", "комментарий", "отчёт"] {
        assert!(results(&ctx, json!({"query":query}), false)
            .await
            .is_empty());
    }
    sqlx::query("UPDATE Card SET archivedAt=4 WHERE id='b'")
        .execute(db)
        .await?;
    assert!(results(&ctx, json!({"query":"привет"}), false)
        .await
        .is_empty());
    let hits = results(
        &ctx,
        json!({"query":format!("https://ignored.invalid/app/board/{}?cardKey=jan-002",site.board)}),
        false,
    )
    .await;
    assert_eq!(hits[0]["column"], "(archived)");
    drop(ctx);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn issue_keys_beat_lookalike_ids_but_links_can_explicitly_address_them() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let mut ctx = worker(&site).await;
    let db = &site.profile.pool;
    sqlx::raw_sql(
        "INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT 'JAN-002',id,'First','JAN-001',0,1,'[]','[]' FROM [Column] WHERE position=0;
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT 'real',id,'Second','JAN-002',1,1,'[]','[]' FROM [Column] WHERE position=0;
         INSERT INTO Board(id,title,createdAt,updatedAt) VALUES('earlier','Earlier',1,1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('col','earlier','Queue',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('mention','col','Related to JAN-002',0,1,'[]','[]'),
                 ('other','col','See JAN-002',1,1,'[]','[]')"
    ).execute(db).await?;
    let one = json!({"query":"JAN-002","limit":1});
    assert_eq!(results(&ctx, one.clone(), false).await[0]["id"], "real");
    for field in ["card", "cardId"] {
        let query = format!("/board/{}?{field}=JAN-002", site.board);
        assert_eq!(
            results(&ctx, json!({"query":query}), false).await[0]["id"],
            "JAN-002"
        );
    }
    for mut filter in [
        json!({"priority":"high"}),
        json!({"assigneeId":"other"}),
        json!({"labelId":"other"}),
    ] {
        filter["query"] = json!("JAN-002");
        assert!(results(&ctx, filter, false).await.is_empty());
    }
    sqlx::query("UPDATE Card SET archivedAt=1 WHERE id='real'")
        .execute(db)
        .await?;
    assert!(results(&ctx, one.clone(), false).await.is_empty());
    let archived = results(
        &ctx,
        json!({"query":"jan-002","include_archived":true}),
        false,
    )
    .await;
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0]["id"], "real");
    sqlx::query("UPDATE Card SET archivedAt=NULL,issueKey=NULL WHERE id='real'")
        .execute(db)
        .await?;
    assert!(results(&ctx, one.clone(), false).await.is_empty());

    // The earlier board can fill every slot with text matches. Its results
    // must yield the first slot to the exact key on the later board.
    sqlx::raw_sql(
        "UPDATE Card SET issueKey='JAN-002',title='JAN-002' WHERE id='real';
                   UPDATE ApiToken SET boardId=NULL WHERE id='token'",
    )
    .execute(db)
    .await?;
    if let crate::api::access::Principal::Pat { board, .. } = &mut ctx.principal {
        *board = None;
    }
    let hits = results(&ctx, json!({"query":"JAN-002","limit":2}), false).await;
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["id"], "real");
    assert_eq!(hits[1]["id"], "mention");
    let hits = results(&ctx, json!({"query":"JAN-002"}), false).await;
    assert_eq!(hits.len(), 3);
    assert_eq!(hits[2]["id"], "other");

    // The SQLite TEXT sentinel cannot be decoded as a Rust String. Any
    // scan of unrelated bodies on either board would fail this lookup.
    sqlx::query(
        "UPDATE Card SET description=CAST(X'FF' AS TEXT) WHERE id IN ('mention','JAN-002')",
    )
    .execute(db)
    .await?;
    assert_eq!(results(&ctx, one, false).await[0]["id"], "real");
    drop(ctx);
    site.close().await;
    Ok(())
}

#[test]
fn only_safe_positive_key_numbers_reserve_the_key_namespace() {
    for query in ["a-1", "AA12-00001", "123456789012-9007199254740991"] {
        assert!(matches!(
            Exact::parse(query, &Value::Null),
            Some(Exact::Key(_))
        ));
    }
    for query in [
        "-3",
        "ABCDEFGHIJKLM-123",
        "AA-000",
        "AA-+1",
        "AA-9007199254740992",
    ] {
        assert!(matches!(
            Exact::parse(query, &Value::Null),
            Some(Exact::Id(_))
        ));
    }
}

#[tokio::test]
async fn ready_respects_workflow_priority_blockers_assignments_and_expiring_claims() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let ctx = worker(&site).await;
    let db = &site.profile.pool;
    sqlx::raw_sql(
        "UPDATE Board SET workflow=json_set(workflow,'$.initialColumnId',(SELECT id FROM [Column] WHERE position=1));
         INSERT INTO Card(id,columnId,title,position,updatedAt,priority,acceptanceCriteria,definitionOfDone)
           SELECT 'card'||n,c.id,'Test',n,1,p,'[]','[]' FROM [Column] c,
             (SELECT 0 n,'low' p UNION ALL SELECT 1,'highest' UNION ALL SELECT 2,'blocker'
              UNION ALL SELECT 3,'high' UNION ALL SELECT 4,'medium') WHERE c.position=1;
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT 'source',id,'Source',0,1,'[]','[]' FROM [Column] WHERE position=0;
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type)
           SELECT 'link',id,'source','card2','blocks' FROM Board;
         UPDATE Card SET assigneeId=(SELECT id FROM User) WHERE id='card3';
         UPDATE Card SET claimedBy='agent',leaseUntil=9999999999999 WHERE id='card4';
         UPDATE Card SET claimedBy='agent',leaseUntil=1 WHERE id='card0'"
    ).execute(db).await?;
    let hits = results(&ctx, json!({}), true).await;
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["id"], "card1");
    assert_eq!(hits[1]["id"], "card0");
    assert!(hits[0].get("description").is_none());
    sqlx::query(
        "UPDATE Card SET columnId=(SELECT id FROM [Column] WHERE position=2) WHERE id='source'",
    )
    .execute(db)
    .await?;
    let hits = results(&ctx, json!({"boardId":site.board,"limit":1}), true).await;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], "card2");
    sqlx::query("UPDATE Board SET archivedAt=8")
        .execute(db)
        .await?;
    assert!(results(&ctx, json!({}), true).await.is_empty());
    drop(ctx);
    site.close().await;
    Ok(())
}

#[test]
fn clipping_keeps_valid_unicode_and_whole_rows() {
    let prefix = "x".repeat(279);
    assert_eq!(snippet(&format!("{prefix}💡y")), format!("{prefix}…"));
    let hits = vec![json!({"title":"x".repeat(300),"description":"y".repeat(280),"id":"a"}); 100];
    let reply = render(&json!({"response_format":"json"}), false, hits);
    let page = &reply["structuredContent"];
    assert_eq!(page["truncated"], true);
    assert!(!rows(&page["results"]).is_empty());
    assert_eq!(
        serde_json::from_str::<Value>(s(&reply["content"][0]["text"])).unwrap(),
        *page
    );
}
