use crate::api::{access_tests::Site, reads::tests::get};
use axum::{
    body::to_bytes,
    http::header::{AUTHORIZATION, ETAG, IF_NONE_MATCH},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sqlx::Row;
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;
const LIST: &str = "cards/k/comments";
const REVISIONS: &str = "comments/z/revisions";
const SCOPED: &str = "cards/k/comments/z/revisions";

async fn fixture(base: &std::path::Path) -> Result<Site, sqlx::Error> {
    let site = Site::new(base).await;
    sqlx::raw_sql(
        "UPDATE User SET displayName='Fixture Owner';
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT iif(position=0,'k','neighbor'),id,'Card',0,1,'[]','[]' FROM [Column] WHERE position<2;
         INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('away','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','away','Other card',0,1,'[]','[]');
         WITH messages(key,card,kind,at) AS (VALUES
            ('z','k','blocker',100),('y','k','note',100),('a','k','blocker',100),
            ('old','k','status',99),('gone','k','note',101),('sibling','neighbor','note',101),
            ('outside','foreign','note',101))
         INSERT INTO Comment(id,cardId,authorId,text,kind,createdAt,updatedAt,historyCutoverAt,deletedAt)
           SELECT key,card,userId,'Now',kind,at,at,at,iif(key='gone',102,NULL) FROM messages,ApiToken;
         UPDATE Comment SET actorType='agent',apiTokenId='author-token',agentSessionId='session',
           agentName='Builder',editedAt=130,historyVerifiedEditedAt=130,lastRevisionNumber=5,
           historyVerifiedRevisionNumber=5,historyIncompleteReason='revision_limit' WHERE id='z';
         INSERT INTO CommentRevision(id,commentId,revisionNumber,beforeText,afterText,createdAt,
                                     editorId,actorType,apiTokenId,agentSessionId,agentName,cause)
           SELECT 'latest','z',5,'Before','Now',130,userId,'agent','private','private','Builder','author_edit'
           FROM ApiToken
           UNION ALL SELECT 'a','z',4,'Older','Before',110,userId,'admin',NULL,NULL,NULL,'attachment_deleted'
           FROM ApiToken
           UNION ALL SELECT 'b','z',3,'Start','Older',110,NULL,'legacy',NULL,NULL,NULL,'system';",
    )
    .execute(&site.profile.pool).await?;
    Ok(site)
}

async fn page(site: &Site, path: &str) -> Value {
    let response = site.send(get(site.agent(), path)).await;
    assert_eq!(response.status(), 200, "{path}");
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn status(site: &Site, path: &str, expected: u16) {
    assert_eq!(
        site.send(get(site.agent(), path)).await.status(),
        expected,
        "{path}"
    );
}

fn ids(page: &Value) -> Vec<&str> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn comments_filter_before_paging_and_preserve_distinct_authors_and_mentions() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    let owner = site.profile.owner_id();
    let link = format!("[@Owner](https://janosik.invalid/mention/{owner})");
    let text = format!("@plain {link} {link}");
    sqlx::query("UPDATE Comment SET text=? WHERE id='y'")
        .bind(&text)
        .execute(&site.profile.pool)
        .await?;
    let first = page(&site, "cards/k/comments?limit=2").await;
    assert_eq!(ids(&first), ["z", "y"]);
    assert_eq!(first["nextCursor"], "100:y");
    assert_eq!(
        first["items"][0],
        json!({
            "id":"z","cardId":"k","text":"Now","kind":"blocker","createdAt":100,"editedAt":130,
            "authorId":owner,"authorName":"Fixture Owner","authorEmail":"owner@janosik.invalid",
            "actorType":"agent","apiTokenId":"author-token","agentSessionId":"session",
            "agentName":"Builder","mentionedUserIds":[]
        })
    );
    let human = &first["items"][1];
    assert_eq!(human["actorType"], "human");
    assert_eq!(human["text"], text);
    assert_eq!(human["mentionedUserIds"], json!([owner]));
    assert!(human.get("editedAt").is_none());
    let next = page(&site, "cards/k/comments?cursor=100%3Ay&limit=2").await;
    assert_eq!(ids(&next), ["a", "old"]);
    assert_eq!(next.get("nextCursor"), Some(&Value::Null));
    let blockers = page(&site, "cards/k/comments?kind=blocker&limit=1").await;
    assert_eq!(blockers["nextCursor"], "100:z");
    let tail = page(&site, "cards/k/comments?kind=blocker&cursor=100:z").await;
    assert_eq!(tail, json!({"items":[next["items"][0]],"nextCursor":null}));
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn comment_pages_seek_inside_a_tie_and_apply_the_default_limit() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
         INSERT INTO Comment(id,cardId,authorId,text,createdAt,updatedAt)
           SELECT printf('c%04d',i),'k',userId,'Note',200,200 FROM n,ApiToken;
         ANALYZE;",
    )
    .execute(&site.profile.pool)
    .await?;
    let plan = sqlx::query(super::LIST_PLAN)
        .bind("k")
        .bind(200_i64)
        .bind("c2000")
        .bind("note")
        .bind(51_i64)
        .fetch_all(&site.profile.pool)
        .await?
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("Comment_cardId_createdAt_id_idx") && plan.contains("(createdAt,id)<(?,?)"),
        "{plan}"
    );
    assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    let data = page(&site, "cards/k/comments?cursor=200:c2000&limit=&kind=note").await;
    assert_eq!(ids(&data).len(), 50);
    assert_eq!(data["items"][0]["id"], "c1999");
    assert_eq!(data["nextCursor"], "200:c1950");
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn revision_cursors_survive_edits_and_reveal_only_public_editor_identity() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    sqlx::query("UPDATE User SET displayName=char(65279)||'  Editor  '")
        .execute(&site.profile.pool)
        .await?;
    let first = page(&site, &format!("{REVISIONS}?limit=1")).await;
    assert_eq!(
        first,
        json!({
            "items":[{"id":"latest","revisionNumber":5,"createdAt":130,"editorId":site.profile.owner_id(),
              "editorName":"Editor","actorType":"agent","agentName":"Builder","cause":"author_edit",
              "beforeText":"Before","afterText":"Now"}],
            "nextCursor":"eyJjIjoieiIsInIiOjV9","historyIncomplete":true,"historyIncompleteReason":"revision_limit"
        })
    );
    let cursor = first["nextCursor"].as_str().unwrap();
    status(&site, &format!("comments/y/revisions?cursor={cursor}"), 400).await;
    sqlx::raw_sql(
        "UPDATE User SET displayName=char(9)||'  ';
         INSERT INTO CommentRevision(id,commentId,revisionNumber,beforeText,afterText,createdAt,cause)
           VALUES('new','z',6,'Now','New',140,'system');
         UPDATE Comment SET text='New',editedAt=140,historyVerifiedEditedAt=140,
             lastRevisionNumber=6,historyVerifiedRevisionNumber=6 WHERE id='z';",
    ).execute(&site.profile.pool).await?;
    let rest = page(&site, &format!("{SCOPED}?cursor={cursor}&limit=2")).await;
    assert_eq!(ids(&rest), ["a", "b"]);
    assert_eq!(rest.get("nextCursor"), Some(&Value::Null));
    assert_eq!(rest["historyIncomplete"], true);
    assert_eq!(rest["historyIncompleteReason"], "revision_limit");
    assert_eq!(rest["items"][0]["actorType"], "admin");
    assert_eq!(rest["items"][0].get("editorName"), Some(&Value::Null));
    assert_eq!(rest["items"][1]["actorType"], "human");
    assert_eq!(rest["items"][1].get("editorId"), Some(&Value::Null));
    assert_eq!(rest["items"][1].get("editorName"), Some(&Value::Null));
    assert_eq!(page(&site, REVISIONS).await, page(&site, SCOPED).await);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn reconciliation_hides_unverified_text_and_preserves_cutover_markers() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    let plain = "comments/y/revisions";
    assert_eq!(
        page(&site, plain).await,
        json!({
            "items":[],"nextCursor":null,"historyIncomplete":false,"historyIncompleteReason":null
        })
    );
    sqlx::query(
        "UPDATE Comment SET editedAt=99,historyVerifiedEditedAt=99,
         historyIncompleteReason='legacy_cutover' WHERE id='y'",
    )
    .execute(&site.profile.pool)
    .await?;
    assert_eq!(
        page(&site, plain).await,
        json!({
            "items":[],"nextCursor":null,"historyIncomplete":true,"historyIncompleteReason":"legacy_cutover"
        })
    );
    for damage in [
        "UPDATE Comment SET historyVerifiedEditedAt=NULL WHERE id='z'",
        "UPDATE Comment SET lastRevisionNumber=6 WHERE id='z'",
        "UPDATE Comment SET historyCutoverAt=130 WHERE id='z'",
        "UPDATE Comment SET text='unexpected' WHERE id='z'",
        "DELETE FROM CommentRevision WHERE id='latest'",
    ] {
        sqlx::query(
            "UPDATE Comment SET historyVerifiedEditedAt=130,lastRevisionNumber=5,
           historyCutoverAt=100,text='Now' WHERE id='z'",
        )
        .execute(&site.profile.pool)
        .await?;
        sqlx::query(damage).execute(&site.profile.pool).await?;
        assert_eq!(
            page(&site, SCOPED).await,
            json!({
                "items":[],"nextCursor":null,"historyIncomplete":true,"historyIncompleteReason":"writer_gap"
            }),
            "{damage}"
        );
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn card_and_comment_lookups_check_live_ancestry_and_pat_scope_before_cursors() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    let local = ["cards/k/board-context", "comments/z/board-context"];
    for path in local {
        assert_eq!(page(&site, path).await, json!({"boardId":site.board}));
        let mut anonymous = get(site.owner(), path);
        anonymous.headers_mut().remove(AUTHORIZATION);
        assert_eq!(site.send(anonymous).await.status(), 401);
    }
    for path in [
        "cards/foreign/board-context",
        "comments/outside/board-context",
        "cards/foreign/comments",
        "comments/outside/revisions",
        "cards/foreign/comments/outside/revisions",
    ] {
        status(&site, path, 404).await;
        assert_eq!(
            site.send(get(site.owner(), path)).await.status(),
            200,
            "{path}"
        );
    }
    for path in [
        "comments/gone/board-context",
        "comments/missing/revisions?limit=0",
        "comments/gone/revisions?cursor=bad",
        "comments/outside/revisions?cursor=bad",
        "cards/k/comments/sibling/revisions?cursor=bad",
        "cards/k/comments/outside/revisions",
        "cards/foreign/comments?kind=wrong",
        "cards/missing/comments?limit=0",
    ] {
        status(&site, path, 404).await;
    }
    for deletion in [
        "UPDATE Card SET deletedAt=1 WHERE id='k'",
        "UPDATE [Column] SET deletedAt=1 WHERE id=(SELECT columnId FROM Card WHERE id='k')",
        "UPDATE Board SET deletedAt=1",
    ] {
        sqlx::raw_sql("UPDATE Card SET deletedAt=NULL; UPDATE [Column] SET deletedAt=NULL;")
            .execute(&site.profile.pool)
            .await?;
        sqlx::query(deletion).execute(&site.profile.pool).await?;
        for path in [local[0], local[1], LIST, REVISIONS, SCOPED] {
            status(&site, path, 404).await;
        }
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn archived_card_reads_survive_column_removal_but_cached_revisions_do_not() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    sqlx::query("UPDATE Card SET archivedAt=110 WHERE id='k'")
        .execute(&site.profile.pool)
        .await?;
    let response = site.send(get(site.agent(), SCOPED)).await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["x-board-seq"], "0");
    let cached = || {
        let mut req = get(site.agent(), SCOPED);
        req.headers_mut()
            .insert(IF_NONE_MATCH, response.headers()[ETAG].clone());
        req
    };
    assert_eq!(site.send(cached()).await.status(), 304);
    sqlx::query("UPDATE [Column] SET deletedAt=120 WHERE position=0")
        .execute(&site.profile.pool)
        .await?;
    assert_eq!(site.send(cached()).await.status(), 404);
    status(&site, "comments/z/board-context", 404).await;
    status(&site, REVISIONS, 404).await;
    assert_eq!(
        page(&site, "cards/k/board-context").await,
        json!({"boardId":site.board})
    );
    assert_eq!(ids(&page(&site, LIST).await), ["z", "y", "a", "old"]);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn query_bounds_and_the_twenty_revision_default_match_the_wire_contract() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    for path in [LIST, SCOPED, REVISIONS] {
        for query in ["limit=0", "limit=101", "limit=1.5", "cursor=bad"] {
            status(&site, &format!("{path}?{query}"), 400).await;
        }
        status(&site, &format!("{path}?cursor=&limit=100"), 200).await;
    }
    for query in [
        "kind=x",
        "cursor=0:",
        "cursor=8640000000000001:k",
        "cursor=-1:k",
    ] {
        status(&site, &format!("{LIST}?{query}"), 400).await;
    }
    for query in ["limit=1e2", "limit=%2B20", "limit=%2020", "limit=0x14"] {
        status(&site, &format!("{REVISIONS}?{query}"), 400).await;
    }
    for malformed in [
        json!(["z", 2]),
        json!({"c":"z","r":0}),
        json!({"c":"z","r":1.5}),
        json!({"c":"z","r":9007199254740992_i64}),
    ] {
        let cursor = URL_SAFE_NO_PAD.encode(malformed.to_string());
        status(&site, &format!("{SCOPED}?cursor={cursor}"), 400).await;
    }
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<21)
         INSERT INTO CommentRevision(id,commentId,revisionNumber,createdAt,beforeText,afterText,cause)
           SELECT 'r'||i,'y',i,100+i,'v'||(i-1),'v'||i,'system' FROM n;
         UPDATE Comment SET text='v21',editedAt=121,historyVerifiedEditedAt=121,
             lastRevisionNumber=21,historyVerifiedRevisionNumber=21 WHERE id='y';",
    ).execute(&site.profile.pool).await?;
    let path = "comments/y/revisions";
    let first = page(&site, path).await;
    assert_eq!(ids(&first).len(), 20);
    assert_eq!(first["items"][0]["id"], "r21");
    let cursor = first["nextCursor"].as_str().unwrap();
    let last = page(&site, &format!("{path}?cursor={cursor}")).await;
    assert_eq!(ids(&last), ["r1"]);
    assert_eq!(last.get("nextCursor"), Some(&Value::Null));
    site.close().await;
    Ok(())
}
