use super::*;
use crate::api::access_tests::{value, Site};
use axum::{body::Body, http::Method};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

async fn get(site: &Site, query: &str, status: u16) -> Value {
    let mut request = site.owner();
    *request.method_mut() = Method::GET;
    *request.body_mut() = Body::empty();
    *request.uri_mut() = format!("/api/v1/agents/overview{query}").parse().unwrap();
    let response = site.send(request).await;
    assert_eq!(response.status(), status, "{query}");
    value(response).await
}

#[tokio::test]
async fn owner_overview_pages_are_scoped_and_expiry_is_read_only() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let db = &site.profile.pool;
    let mut denied = site.agent();
    *denied.method_mut() = Method::GET;
    *denied.uri_mut() = "/api/v1/agents/overview?section=invalid".parse()?;
    assert_eq!(site.send(denied).await.status(), 403);
    sqlx::raw_sql(r#"
        INSERT INTO AgentSession(id,userId,apiTokenId,boardId,name,startedAt,lastHeartbeatAt,pausedAt)
        SELECT 'session',userId,id,boardId,'Клиент',1,1,1 FROM ApiToken;
        INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,agentSessionId,kind,actionType,summary,plan,planHash,expiresAt)
        SELECT x,s.boardId,s.userId,s.apiTokenId,s.id,'custom','UPDATE_CARD','Change','{"commands":[{"private":"not returned"}]}','hash',expiry
        FROM AgentSession s CROSS JOIN (SELECT 'p' AS x,9007199254740991 AS expiry UNION ALL SELECT 'e',1);
        INSERT INTO AgentRun(id,boardId,apiTokenId,agentSessionId,actorId,kind,createdAt,appliedAt)
        SELECT 'run',boardId,apiTokenId,id,userId,'plan',1,5 FROM AgentSession;
    "#).execute(db).await?;
    let page = get(&site, "?limit=1", 200).await;
    assert_eq!(page["items"][0]["id"], "p");
    assert_eq!(page["items"][0]["commandCount"], 1);
    assert_eq!(
        page["matchingCounts"],
        json!({"total":2,"decided":1,"pending":1})
    );
    assert!(!page.to_string().contains("not returned"));
    let cursor = page["nextCursor"].as_str().unwrap();
    let next = get(&site, &format!("?status=all&cursor={cursor}"), 200).await;
    assert_eq!(next["items"][0]["status"], "expired");
    assert_eq!(next["items"][0]["storedStatus"], "pending");
    assert_eq!(next["total"], 2);
    assert!(next["nextCursor"].is_null());
    assert_eq!(
        get(&site, &format!("?section=runs&cursor={cursor}"), 400).await["code"],
        "invalid_cursor"
    );
    assert_eq!(
        get(&site, "?section=sessions&kind=plan", 400).await["code"],
        "invalid_filter"
    );
    get(&site, "?boardId=unknown", 404).await;
    let sessions = get(&site, "?section=sessions&q=%D0%BA%D0%BB&status=paused", 200).await;
    assert_eq!(sessions["items"][0]["pauseScope"], "session");
    assert_eq!(sessions["items"][0]["stale"], true);
    assert_eq!(sessions["counts"]["approvals"]["total"], 2);
    let runs = get(&site, "?section=runs&sessionId=session", 200).await;
    assert_eq!(runs["items"][0]["durationMs"], 4);
    assert_eq!(runs["facets"]["tokens"][0]["own"], true);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM ApprovalRequest WHERE status='pending'")
            .fetch_one(db)
            .await?,
        2
    );
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn aggregate_checks_access_before_conditional_reads() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let request = || {
        let mut req = site.agent();
        *req.method_mut() = Method::GET;
        *req.uri_mut() = format!("/api/v1/boards/{}", site.board).parse().unwrap();
        *req.body_mut() = Body::empty();
        req
    };
    let res = site.send(request()).await;
    assert_eq!(res.status(), 200);
    let tag = res.headers()[header::ETAG].clone();
    assert_eq!(res.headers()["x-board-seq"], "0");
    let board = value(res).await;
    assert_eq!(board["role"], "ADMIN");
    assert!(board["columns"].is_array() && board["cards"].is_object());
    let mut same = request();
    same.headers_mut().insert(header::IF_NONE_MATCH, tag);
    let res = site.send(same).await;
    assert_eq!(res.status(), 304);
    assert_eq!(res.headers()["x-board-seq"], "0");
    site.close().await;
    Ok(())
}

async fn search(site: &Site, path: &str, status: u16) -> Value {
    let mut request = site.agent();
    *request.method_mut() = Method::GET;
    *request.body_mut() = Body::empty();
    *request.uri_mut() = format!("/api/v1/boards/{path}").parse().unwrap();
    let result = site.send(request).await;
    assert_eq!(result.status(), status, "{path}");
    value(result).await
}

#[tokio::test]
async fn board_and_workspace_search_explain_visible_matches_without_crossing_pat_scope() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::raw_sql(r#"
        INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,description,acceptanceCriteria,definitionOfDone)
           SELECT 'a',id,'Alpha','JAN-001',0,1,'Alpha [@Dev](https://janosik.invalid/mention/local-id)','[]','[]' FROM [Column] WHERE position=0;
        INSERT INTO Comment(id,cardId,authorId,text,createdAt,updatedAt)
           SELECT 'old','a',id,'alpha',1,1 FROM User;
        INSERT INTO Comment(id,cardId,authorId,text,createdAt,updatedAt)
           SELECT 'new','a',id,'ALPHA',2,2 FROM User;
        INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,uploadedById,isInline)
           SELECT 'file','a',b.id,'Alpha.txt','report','text/plain',1,u.id,1 FROM Board b, User u;
        INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt) SELECT 'e',id,'АЛЬФА',5,1 FROM Board;
        INSERT INTO Board(id,title,updatedAt) VALUES('hidden','Private',1);
        INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('secret','hidden','Other',0,1);
        INSERT INTO Card(id,columnId,title,position,updatedAt,description,acceptanceCriteria,definitionOfDone)
           VALUES('private','secret','Alpha',0,1,'ALPHA','[]','[]');
    "#).execute(&site.profile.pool).await?;
    let board = format!("{}/search?q=alpha", site.board);
    let response = search(&site, &board, 200).await;
    assert_eq!(response["cardIds"], json!(["a"]));
    assert_eq!(response["matchesTotal"], 3);
    assert_eq!(response["matches"][1]["text"], "Alpha @Dev");
    assert_eq!(response["matches"][2]["commentId"], "new");
    let ids = search(&site, &format!("{board}&includeMatches=0"), 200).await;
    assert_eq!(ids["matches"], json!([]));
    assert_eq!(ids["cardIds"], response["cardIds"]);
    search(&site, &format!("{board}&q=another"), 400).await;
    let all = search(&site, "search?q=alpha", 200).await;
    assert_eq!(all["total"], 2);
    assert_eq!(all["matches"][0]["commentId"], "new");
    assert!(!all.to_string().contains("private"));
    let key = search(&site, "search?q=jan-001", 200).await;
    assert_eq!(key["matches"][0]["issueKey"], "JAN-001");
    let links = search(&site, "search?q=alpha&references=1", 200).await;
    assert_eq!(links["referenceMatches"].as_array().unwrap().len(), 1);
    assert_eq!(links["referenceMatches"][0]["kind"], "card");
    assert!(!links.to_string().contains("@Dev"));
    let epic = search(&site, "search?q=%D0%B0%D0%BB&references=1", 200).await;
    assert_eq!(epic["referenceMatches"][0]["issueNumber"], 5);
    assert_eq!(
        search(&site, "search?q=EP-5", 200).await["epicKeyMatches"][0]["id"],
        "e"
    );
    let path = format!("{}/search/cards", site.board);
    let faces = search(&site, &format!("{path}?issueKey=jan-001&limit=1"), 200).await;
    assert_eq!(faces["results"][0]["id"], "a");
    assert!(faces["results"][0].get("description").is_none());
    assert!(faces["results"][0].get("cardPath").is_none());
    let full = search(&site, &format!("{path}?q=alpha&includeDescription=1"), 200).await;
    assert!(full["results"][0]["descriptionChars"].as_i64().unwrap() > 5);
    search(&site, &format!("{path}?issueKey=JAN-001&cardId=a"), 400).await;
    search(&site, &format!("{path}?limit=101"), 400).await;
    let work = search(&site, "ready?limit=1", 200).await;
    assert_eq!(work["boards"].as_array().unwrap().len(), 1);
    assert_eq!(work["cards"][0]["id"], "a");
    assert!(work["cards"][0].get("description").is_none());
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn ready_poll_holds_no_reader_and_releases_the_subscription_after_commit() -> Test {
    use tokio::time::{timeout, Duration};
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let poll = |query: &str| {
        let mut req = site.agent();
        *req.method_mut() = Method::GET;
        *req.body_mut() = Body::empty();
        *req.uri_mut() = format!("/api/v1/boards/{}/ready?{query}", site.board)
            .parse()
            .unwrap();
        site.send(req)
    };
    for query in ["wait=60001", "limit=0", "since=1&since=0", "since=%2B1"] {
        assert_eq!(poll(query).await.status(), 400);
    }
    let expired = poll("wait=3&since=0").await;
    assert_eq!(expired.status(), 204);
    assert_eq!(expired.headers()["x-board-seq"], "0");
    assert_eq!(expired.headers()["x-ready-held"], "1");
    let changed = poll("wait=5000&since=1").await;
    assert_eq!(changed.status(), 200);
    assert!(!changed.headers().contains_key("x-ready-held"));
    let hub = site.profile.writer().events();
    assert_eq!(hub.count(), 0);
    let create = async {
        timeout(Duration::from_secs(3), async {
            while hub.count() == 0 {
                tokio::task::yield_now().await
            }
        })
        .await
        .unwrap();
        let column: String = sqlx::query_scalar("SELECT id FROM [Column] WHERE position=0")
            .fetch_one(&site.profile.pool)
            .await
            .unwrap();
        let mut req = site.owner();
        *req.body_mut()=Body::from(json!({"commandId":"write","action":{"type":"ADD_CARD","newCardId":"new","columnId":column,"title":"Ready","at":1}}).to_string());
        assert_eq!(site.send(req).await.status(), 200);
    };
    let (wake, ()) = tokio::join!(poll("wait=5000&since=0"), create);
    assert_eq!(wake.status(), 200);
    assert_eq!(wake.headers()["x-board-seq"], "1");
    assert_eq!(wake.headers()["x-ready-held"], "1");
    assert_eq!(value(wake).await["cards"][0]["id"], "new");
    assert_eq!(hub.count(), 0);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn ready_poll_wakes_for_a_lease_expiry_without_a_command() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::query(
        "INSERT INTO Card(id,columnId,title,position,claimedBy,leaseUntil,updatedAt,acceptanceCriteria,definitionOfDone)
         SELECT 'leased',c.id,'Waiting',0,p.ownerId,CAST(unixepoch('subsec')*1000 AS INTEGER)+1200,1,'[]','[]'
         FROM [Column] c CROSS JOIN DesktopProfile p WHERE c.boardId=? AND c.position=0",
    )
    .bind(&site.board)
    .execute(&site.profile.pool)
    .await?;
    let mut req = site.agent();
    *req.method_mut() = Method::GET;
    *req.body_mut() = Body::empty();
    *req.uri_mut() = format!("/api/v1/boards/{}/ready?wait=5000&since=0", site.board).parse()?;
    let wake = tokio::time::timeout(std::time::Duration::from_secs(4), site.send(req)).await?;
    assert_eq!(wake.status(), 200);
    assert_eq!(wake.headers()["x-board-seq"], "0");
    assert_eq!(wake.headers()["x-ready-held"], "1");
    assert_eq!(value(wake).await["cards"][0]["id"], "leased");
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn workspace_reads_bind_unscoped_keys_to_the_authenticated_session_board() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::raw_sql(
        "INSERT INTO AgentSession(id,userId,apiTokenId,boardId) SELECT 'active',userId,id,boardId FROM ApiToken;
         UPDATE ApiToken SET boardId=NULL;
         INSERT INTO Board(id,title,updatedAt) VALUES('outside','Another board',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('remote','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,description,acceptanceCriteria,definitionOfDone)
           VALUES('remote-card','remote','Private',0,1,'outside','[]','[]')",
    ).execute(&site.profile.pool).await?;
    let request = |suffix: &str, session: &'static str| {
        let mut req = site.agent();
        *req.method_mut() = Method::GET;
        *req.body_mut() = Body::empty();
        *req.uri_mut() = format!("/api/v1/boards{suffix}").parse().unwrap();
        if !session.is_empty() {
            req.headers_mut()
                .insert("x-agent-session", session.parse().unwrap());
        }
        site.send(req)
    };
    for suffix in [
        "",
        "/ready",
        "/search?q=outside",
        "/search?q=Private&references=1",
    ] {
        let any = request(suffix, "").await;
        assert_eq!(any.status(), 200);
        assert!(value(any).await.to_string().contains("outside"), "{suffix}");
        let scoped = request(suffix, "active").await;
        assert_eq!(scoped.status(), 200);
        assert!(
            !value(scoped).await.to_string().contains("outside"),
            "{suffix}"
        );
        assert_eq!(request(suffix, "unknown").await.status(), 403, "{suffix}");
    }
    sqlx::query("UPDATE AgentSession SET lastHeartbeatAt=1")
        .execute(&site.profile.pool)
        .await?;
    assert_eq!(request("/ready", "active").await.status(), 403);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn excluded_web_routes_are_absent_for_both_local_principals() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let document = include_str!("../../../../docs/desktop-api.md");
    let mut checked = 0;
    for line in document.lines().filter(|line| line.contains("| OFF |")) {
        let mut fields = line.split('|').skip(1).map(str::trim);
        let method = fields.next().unwrap();
        let path = fields
            .next()
            .unwrap()
            .trim_matches('`')
            .split('/')
            .map(|segment| match segment {
                "{boardId}" | "{id}" => site.board.as_str(),
                s if s.starts_with('{') => "sample",
                s => s,
            })
            .collect::<Vec<_>>()
            .join("/");
        for mut request in [site.owner(), site.agent()] {
            *request.method_mut() = method.parse()?;
            *request.uri_mut() = format!("/api/v1{path}").parse()?;
            *request.body_mut() = Body::empty();
            assert_eq!(site.send(request).await.status(), 404, "{line}");
        }
        checked += 1;
    }
    assert_eq!(checked, 149);
    site.close().await;
    Ok(())
}
