use super::tests::get;
use crate::api::access_tests::{value, Site};
use axum::{
    body::Body,
    http::{
        header::{ETAG, IF_NONE_MATCH},
        Request,
    },
};
use serde_json::{json, Value};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;
const CARD: &str = "cards/focus/activity";

async fn fixture(root: &std::path::Path) -> Result<Site, sqlx::Error> {
    let site = Site::new(root).await;
    sqlx::raw_sql(
        "UPDATE User SET displayName='Fixture Owner';
         INSERT INTO Card(id,columnId,title,position,updatedAt,deletedAt,acceptanceCriteria,definitionOfDone)
           SELECT CASE position WHEN 0 THEN 'focus' WHEN 1 THEN 'neighbor' ELSE 'gone' END,
                  id,'Local',0,1,CASE WHEN position=2 THEN 1 END,'[]','[]' FROM [Column];
         INSERT INTO Board(id,title,updatedAt) VALUES('other','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('away','other','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,archivedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','away','Other card',0,1,100,'[]','[]');",
    )
    .execute(&site.profile.pool)
    .await?;
    Ok(site)
}

async fn history(site: &Site) -> Test {
    // Both sources deliberately reference focus from the wrong board as well.
    sqlx::raw_sql(
        r#"WITH log(key,seq,at,kind,touches) AS (VALUES
             ('old',1,99,'ADD_CARD',json_array('card:focus')),
             ('multi',9,100,'DELETE_COLUMN',json_array('card:focus','card:neighbor')),
             ('edit',10,100,'UPDATE_CARD',json_array('column:c','card:focus')),
             ('board',11,101,'RENAME_BOARD',json_array('board:b')),
             ('noop',12,102,'UPDATE_CARD','[]'),
             ('outside',13,103,'UPDATE_CARD',json_array('card:focus')))
           INSERT INTO Command(id,boardId,actorId,seq,createdAt,type,touches,payload,result,
                               actorType,apiTokenId,agentSessionId,runId,agentName)
           SELECT key,iif(seq=13,'other',boardId),userId,seq,at,kind,touches,
                  '{"private":true}','{"private":true}',iif(seq=10,'agent','human'),
                  iif(seq=10,id,NULL),iif(seq=10,'session',NULL),iif(seq=10,'run',NULL),iif(seq=10,'Bot',NULL)
           FROM log,ApiToken;
         UPDATE DesktopProfile SET commandSeq=13;
         INSERT INTO CommandDetail(commandId,boardId,createdAt,data)
           SELECT 'edit',boardId,100,'{"detail":"Title","private":true,"changes":[null,{"field":"title",
             "from":"Old","to":"New","private":true}]}' FROM ApiToken
           UNION ALL SELECT 'multi','other',100,'{"detail":"private"}';
         WITH photos(key) AS (VALUES('a'),('z'),('wrong-board'),('sibling'))
           INSERT INTO Activity(id,boardId,cardId,type,actorId,actorType,createdAt,details,
                                apiTokenId,agentSessionId,runId,agentName)
           SELECT key,iif(key='wrong-board','other',boardId),iif(key='sibling','neighbor','focus'),
                  'attachment_added',userId,iif(key='z','agent','human'),100,
                  '{"attachmentId":"file","fileName":"photo.jpg","storedName":"private"}',
                  iif(key='z',id,NULL),iif(key='z','session',NULL),iif(key='z','run',NULL),iif(key='z','Bot',NULL)
           FROM photos,ApiToken;"#,
    )
    .execute(&site.profile.pool)
    .await?;
    Ok(())
}

async fn page(site: &Site, path: &str) -> Value {
    let res = site.send(get(site.agent(), path)).await;
    assert_eq!(res.status(), 200, "{path}");
    value(res).await
}

async fn expect_status(site: &Site, request: Request<Body>, path: &str, status: u16) {
    assert_eq!(
        site.send(get(request, path)).await.status(),
        status,
        "{path}"
    );
}

fn ids(items: &Value) -> Vec<&str> {
    items
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn both_feeds_page_through_command_and_activity_ties_without_repeating_rows() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    history(&site).await?;
    let board = format!("boards/{}/activity", site.board);
    for path in [board.as_str(), CARD] {
        let is_board = path == board;
        let mut query = format!("{path}?limit=1");
        for (id, cursor) in [
            ("board", Some("101:c:11")),
            ("edit", Some("100:c:10")),
            ("multi", Some("100:c:9")),
            ("z", Some("100:a:z")),
            ("sibling", Some("100:a:sibling")),
            ("a", Some("100:a:a")),
            ("old", None),
        ] {
            if !is_board && matches!(id, "board" | "sibling") {
                continue;
            }
            let data = page(&site, &query).await;
            assert_eq!(ids(&data["items"]), [id], "{query}");
            assert_eq!(data.get("nextCursor"), Some(&json!(cursor)), "{query}");
            if let Some(next) = data["nextCursor"].as_str() {
                query = format!("{path}?limit=1&cursor={next}");
            }
        }
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn history_projects_only_public_snapshots_and_filters_both_sources_before_paging() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    history(&site).await?;
    let board = format!("boards/{}/activity", site.board);
    let response = site.send(get(site.owner(), &board)).await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["x-board-seq"], "12");
    let mut cached = get(site.owner(), &board);
    cached
        .headers_mut()
        .insert(IF_NONE_MATCH, response.headers()[ETAG].clone());
    assert_eq!(site.send(cached).await.status(), 304);
    let data = value(response).await;
    assert!(!data.to_string().contains("private"));
    let items = &data["items"];
    assert_eq!(items[1]["detail"], "Title");
    assert_eq!(
        items[1]["changes"],
        json!([{"field":"title","from":"Old","to":"New"}])
    );
    assert!(items[2].get("cardId").is_none());
    assert_eq!(
        items[3],
        json!({
            "id":"z","at":100,"source":"activity","type":"attachment_added",
            "actorId":site.profile.owner_id(),"actorName":"Fixture Owner","actorEmail":"owner@janosik.invalid",
            "actorType":"agent","apiTokenId":"token","agentSessionId":"session","runId":"run",
            "agentName":"Bot","cardId":"focus","detail":"photo.jpg",
            "details":{"fileName":"photo.jpg","attachmentId":"file"}
        })
    );
    let both = json!({"items":[items[1],items[3]],"nextCursor":null});
    for path in [board.as_str(), CARD] {
        for filter in [
            "actorType=agent",
            "apiTokenId=token",
            "agentSessionId=session",
            "runId=run",
        ] {
            assert_eq!(
                page(&site, &format!("{path}?{filter}&limit=2")).await,
                both,
                "{filter}"
            );
        }
        let query = format!("{path}?actorType=agent&type=attachment_added&limit=1");
        assert_eq!(
            page(&site, &query).await,
            json!({"items":[items[3]],"nextCursor":null})
        );
    }
    let same_time = page(
        &site,
        &format!("{board}?from=100&to=1970-01-01T00:00:00.100Z&limit=100"),
    )
    .await;
    assert_eq!(
        ids(&same_time["items"]),
        ["edit", "multi", "z", "sibling", "a"]
    );
    let tail = page(&site, &format!("{CARD}?from=100&to=100&cursor=100:a:z")).await;
    assert_eq!(ids(&tail["items"]), ["a"]);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn history_rejects_bad_query_bounds_and_hides_cards_outside_token_scope() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    let board = format!("boards/{}/activity", site.board);
    for path in [board.as_str(), CARD] {
        assert_eq!(
            page(&site, path).await,
            json!({"items":[],"nextCursor":null})
        );
        for query in [
            "limit=0",
            "limit=101",
            "limit=1.5",
            "cursor=bad",
            "cursor=1:c:abc",
            "cursor=1:c:9223372036854775808",
            "from=bad",
            "to=bad",
        ] {
            expect_status(&site, site.owner(), &format!("{path}?{query}"), 400).await;
        }
    }
    for card in ["missing", "gone", "foreign"] {
        let path = format!("cards/{card}/activity");
        expect_status(&site, site.agent(), &path, 404).await;
    }
    expect_status(&site, site.agent(), "boards/other/activity", 403).await;
    expect_status(&site, site.owner(), "cards/foreign/activity", 200).await;
    sqlx::query("UPDATE Board SET deletedAt=1 WHERE id='other'")
        .execute(&site.profile.pool)
        .await?;
    for path in ["boards/other/activity", "cards/foreign/activity"] {
        expect_status(&site, site.owner(), path, 404).await;
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn comment_edits_require_live_scoped_rows_before_limit_and_before_revealing_text() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    sqlx::raw_sql(
        r#"INSERT INTO Comment(id,cardId,authorId,text,updatedAt,historyCutoverAt,deletedAt)
             SELECT 'live','focus',userId,'private',1,5,NULL FROM ApiToken
             UNION ALL SELECT 'removed','focus',userId,'private',1,5,8 FROM ApiToken
             UNION ALL SELECT 'elsewhere','foreign',userId,'private',1,5,NULL FROM ApiToken;
           INSERT INTO CommentRevision(id,commentId,revisionNumber,beforeText,afterText,cause)
             VALUES('rev','live',1,'Before','After','author_edit'),
                   ('other-rev','elsewhere',1,'private','private','author_edit');
           WITH events(key,kind,ref,at,details) AS (VALUES
             ('hidden','updated','removed',10,'{}'),
             ('foreign-edit','updated',NULL,9,'{"commentId":"elsewhere"}'),
             ('edit','updated','live',7,'{"revisionId":"rev","text":"private"}'),
             ('mismatch','updated','live',5,'{"revisionId":"other-rev","text":"private"}'),
             ('legacy','updated',NULL,4,'{"commentId":"live","text":"Legacy"}'),
             ('added','added','live',3,'{"text":"Original"}'),
             ('gone','deleted','removed',2,'{"text":"private"}'),
             ('foreign-add','added','elsewhere',1,'{"text":"private"}'))
           INSERT INTO Activity(id,boardId,cardId,actorId,type,commentId,createdAt,details)
             SELECT key,boardId,'focus',userId,'comment_'||kind,ref,at,details FROM events,ApiToken;"#,
    )
    .execute(&site.profile.pool)
    .await?;
    let path = format!("{CARD}?limit=6");
    let response = site.send(get(site.agent(), &path)).await;
    assert_eq!(response.status(), 200);
    let mut cached = get(site.agent(), &path);
    cached
        .headers_mut()
        .insert(IF_NONE_MATCH, response.headers()[ETAG].clone());
    let data = value(response).await;
    let items = &data["items"];
    assert_eq!(
        ids(items),
        ["edit", "mismatch", "legacy", "added", "gone", "foreign-add"]
    );
    assert_eq!(data.get("nextCursor"), Some(&Value::Null));
    assert!(!data.to_string().contains("private"));
    for (index, item) in items.as_array().unwrap().iter().enumerate() {
        assert!(item.get("details").is_none() && item.get("detail").is_none());
        assert_eq!(item["commentId"].as_str(), (index < 4).then_some("live"));
    }
    for (index, from, to) in [
        (0_usize, Some("Before"), "After"),
        (2, None, "Legacy"),
        (3, None, "Original"),
    ] {
        assert_eq!(
            items[index]["changes"],
            json!([{"field":"comment","from":from,"to":to}])
        );
    }
    for index in [1_usize, 4, 5] {
        assert!(items[index].get("changes").is_none());
    }
    // A cached page must lose its text even when the command sequence is unchanged.
    sqlx::query("UPDATE Comment SET deletedAt=11 WHERE id='live'")
        .execute(&site.profile.pool)
        .await?;
    let refreshed = site.send(cached).await;
    assert_eq!(refreshed.status(), 200);
    let hidden = value(refreshed).await;
    assert_eq!(ids(&hidden["items"]), ["added", "gone", "foreign-add"]);
    assert!(!hidden.to_string().contains("Original"));
    assert!(hidden["items"][0].get("commentId").is_none());
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn archive_cursor_stays_on_its_board_across_columns_ties_and_a_new_revision() -> Test {
    let dir = tempdir()?;
    let site = fixture(dir.path()).await?;
    sqlx::raw_sql(
        "WITH archive(key,slot,at) AS (VALUES ('h',1,100),('g',0,100),('d',1,100),('c',0,100),('z',0,99))
         INSERT INTO Card(id,columnId,title,position,updatedAt,archivedAt,acceptanceCriteria,definitionOfDone)
           SELECT key,c.id,'Archived',0,1,at,'[]','[]' FROM archive JOIN [Column] c ON c.position=slot
           WHERE c.boardId<>'other';
         UPDATE Card SET archivedAt=100 WHERE id='gone';",
    )
    .execute(&site.profile.pool)
    .await?;
    let url = format!("boards/{}/cards?archived=1&limit=2", site.board);
    let first = page(&site, &url).await;
    assert_eq!(ids(&first["cards"]), ["h", "g"]);
    assert_eq!(first["total"], 5);
    let cursor = first["nextCursor"].as_str().unwrap();
    let other = "boards/other/cards?archived=1";
    expect_status(&site, site.agent(), other, 403).await;
    let wrong = format!("{other}&cursor={cursor}");
    expect_status(&site, site.owner(), &wrong, 400).await;
    sqlx::raw_sql(
        "UPDATE Card SET archivedAt=101 WHERE id='focus';
         UPDATE Board SET aggregateRevision=aggregateRevision+1 WHERE id<>'other';",
    )
    .execute(&site.profile.pool)
    .await?;
    let second = page(&site, &format!("{url}&cursor={cursor}")).await;
    assert_eq!(ids(&second["cards"]), ["d", "c"]);
    assert_eq!(second["total"], 6);
    let next = second["nextCursor"].as_str().unwrap();
    let last = page(&site, &format!("{url}&cursor={next}")).await;
    assert_eq!(ids(&last["cards"]), ["z"]);
    assert_eq!(last["total"], 6);
    assert_eq!(last["hasMore"], false);
    assert_eq!(last.get("nextCursor"), Some(&Value::Null));
    site.close().await;
    Ok(())
}
