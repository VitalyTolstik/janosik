use super::*;
use crate::api::access_tests::{value, Site};
use axum::{
    body::Body,
    http::{Method, Request},
};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

fn request(mut request: Request<Body>, method: Method, path: &str, body: &str) -> Request<Body> {
    *request.uri_mut() = format!("/api/v1/users/me/notifications{path}")
        .parse()
        .unwrap();
    *request.method_mut() = method;
    *request.body_mut() = Body::from(body.to_owned());
    request
}

async fn get(site: &Site, query: &str) -> Value {
    let response = site
        .send(request(site.owner(), Method::GET, query, ""))
        .await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    value(response).await
}

async fn send(site: &Site, path: &str, body: &str) -> Value {
    let response = site
        .send(request(site.owner(), Method::POST, path, body))
        .await;
    assert_eq!(response.status(), 200);
    value(response).await
}

async fn seed(site: &Site) -> Test {
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt,deletedAt,archivedAt)
            VALUES('b','Board',0,NULL,10),('x','Hidden',0,1,NULL),('z','Other',0,NULL,NULL);
         INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt)
            VALUES('list','b','List',0,0,NULL),('old','b','Deleted',1,0,20),('elsewhere','z','Elsewhere',0,0,NULL);
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,deletedAt,archivedAt,acceptanceCriteria,definitionOfDone)
           VALUES('live','list','Current','B-001',0,0,NULL,NULL,'[]','[]'),
                 ('archived','old','Archived','B-002',0,0,NULL,15,'[]','[]'),
                 ('deleted','list','Gone','B-003',1,0,30,NULL,'[]','[]'),
                 ('other','elsewhere','Private','Z-001',0,0,NULL,NULL,'[]','[]');
         WITH notices(id,board,kind,card,data,stamp) AS (VALUES
            ('a',NULL,'unknown',NULL,NULL,NULL),
            ('b','z','approval.requested',NULL,NULL,NULL),
            ('c','b','comment.mention','deleted',NULL,4),
            ('d','b','claim.expired','archived',NULL,NULL),
            ('e','b','agent.blocked','other',json_object('cardId','live'),NULL),
            ('f','b','comment.mention',NULL,json_object('cardId','live'),NULL),
            ('hidden','x','token.revoked',NULL,NULL,NULL),
            ('foreign','b','token.revoked',NULL,NULL,NULL))
         INSERT INTO AttentionNotification(id,userId,boardId,type,cardId,data,readAt,createdAt,dedupKey,title)
         SELECT n.id,iif(n.id='foreign','someone-else',p.ownerId),n.board,n.kind,n.card,n.data,n.stamp,100,
                'secret-'||n.id,'Title' FROM notices n CROSS JOIN DesktopProfile p;"
    ).execute(&site.profile.pool).await?;
    Ok(())
}

#[tokio::test]
async fn pages_scope_badges_by_board_and_resolve_only_visible_card_fields() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    seed(&site).await?;
    let first = get(&site, "?limit=2").await;
    assert_eq!(first["nextCursor"], "100:e");
    assert_eq!(
        first["counts"],
        json!({"all":5,"mentions":1,"approvals":2,"system":2})
    );
    assert_eq!(first["unreadCount"], 5);
    assert_eq!(
        first["items"][0],
        json!({
            "id":"f","boardId":"b","type":"comment.mention","category":"mention",
            "cardId":"live","cardIssueKey":"B-001","cardTitle":"Current","cardState":"live",
            "boardArchived":true,"title":"Title","body":null,"data":{"cardId":"live"},
            "readAt":null,"createdAt":100
        })
    );
    let other = &first["items"][1];
    assert_eq!(other["cardState"], "deleted");
    assert_eq!(other["cardId"], "other");
    assert!(other.get("cardTitle").is_none() && other.get("cardIssueKey").is_none());
    let second = get(&site, "?cursor=100%3Ae&limit=2").await;
    assert_eq!(second["nextCursor"], "100:c");
    assert_eq!(second["counts"], first["counts"]);
    assert_eq!(second["items"][0]["id"], "d");
    assert_eq!(second["items"][0]["cardIssueKey"], "B-002");
    assert_eq!(second["items"][1]["cardState"], "deleted");
    assert!(second["items"][1].get("cardTitle").is_none());
    let last = get(&site, "?cursor=100:c&limit=2").await;
    assert!(last["nextCursor"].is_null());
    assert_eq!(last["items"][0]["id"], "b");
    assert_eq!(last["items"][1]["id"], "a");
    assert_eq!(last["items"][1]["category"], "system");
    assert!(last["items"][1]["cardState"].is_null());
    let scoped = get(
        &site,
        "?category=mentions&boardId=b&unreadOnly=yes&limit=999",
    )
    .await;
    assert_eq!(scoped["items"], json!([first["items"][0]]));
    assert_eq!(scoped["unreadCount"], 1);
    assert_eq!(
        scoped["counts"],
        json!({"all":3,"mentions":1,"approvals":1,"system":1})
    );
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn read_unread_and_scoped_read_all_are_idempotent_and_persistent() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    seed(&site).await?;
    assert_eq!(send(&site, "/c/read", "").await["readAt"], 4);
    let seen = send(&site, "/f/read", "").await;
    assert!(seen["readAt"].as_i64().is_some_and(|at| at > 0));
    assert_eq!(seen, send(&site, "/f/read", "").await);
    assert_eq!(seen["cardIssueKey"], "B-001");
    let undone = send(&site, "/f/unread", "").await;
    assert!(undone["readAt"].is_null());
    assert_eq!(undone, send(&site, "/f/unread", "").await);
    let scope = json!({"boardId":"b","category":"approvals"}).to_string();
    let changed = send(&site, "/read-all", &scope).await;
    assert_eq!(
        changed,
        json!({"updated":1,"counts":{"all":2,"mentions":1,"approvals":0,"system":1}})
    );
    assert_eq!(send(&site, "/read-all", &scope).await["updated"], 0);
    site.close().await;
    let site = Site::reopen(dir.path()).await;
    let approvals = get(&site, "?category=approvals&unreadOnly=true").await;
    assert_eq!(approvals["unreadCount"], 1);
    assert_eq!(approvals["items"][0]["boardId"], "z");
    let all = send(&site, "/read-all", "").await;
    assert_eq!(
        all,
        json!({"updated":4,"counts":{"all":0,"mentions":0,"approvals":0,"system":0}})
    );
    assert_eq!(send(&site, "/read-all", "{}").await["updated"], 0);
    assert!(sqlx::query_scalar::<_,bool>(
        "SELECT count(*)=2 FROM AttentionNotification WHERE readAt IS NULL AND id IN ('foreign','hidden')"
    ).fetch_one(&site.profile.pool).await?);
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn even_trusted_admin_pats_and_inaccessible_rows_cannot_use_the_inbox() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    seed(&site).await?;
    sqlx::query("UPDATE ApiToken SET boardId=NULL,scopePreset='admin',trustedCi=1")
        .execute(&site.profile.pool)
        .await?;
    for (method, path) in [
        (Method::GET, ""),
        (Method::POST, "/read-all"),
        (Method::POST, "/f/read"),
        (Method::POST, "/c/unread"),
    ] {
        let response = site.send(request(site.agent(), method, path, "")).await;
        assert_eq!(response.status(), 403);
    }
    for path in [
        "/foreign/read",
        "/hidden/read",
        "/hidden/unread",
        "/missing/unread",
    ] {
        let response = site
            .send(request(site.owner(), Method::POST, path, ""))
            .await;
        assert_eq!(response.status(), 404);
        assert_eq!(value(response).await["resource"], "notification");
    }
    for query in [
        "?category=",
        "?category=approval",
        "?category=system&category=system",
        "?unreadOnly=maybe",
        "?limit=0",
        "?limit=-1",
        "?cursor=abc",
        "?cursor=1:",
        "?cursor=253402300800000:x",
    ] {
        assert_eq!(
            site.send(request(site.owner(), Method::GET, query, ""))
                .await
                .status(),
            400,
            "{query}"
        );
    }
    for body in [
        "[]",
        "{",
        "null",
        r#"{"category":null}"#,
        r#"{"category":{"all":null}}"#,
        r#"{"category":["mentions"]}"#,
        r#"{"category":"mention"}"#,
        r#"{"boardId":42}"#,
    ] {
        assert_eq!(
            site.send(request(site.owner(), Method::POST, "/read-all", body))
                .await
                .status(),
            400,
            "{body}"
        );
    }
    assert_eq!(
        site.send(request(site.owner(), Method::GET, "?boardId=x", ""))
            .await
            .status(),
        403
    );
    assert_eq!(
        site.send(request(
            site.owner(),
            Method::POST,
            "/read-all",
            r#"{"boardId":"x"}"#
        ))
        .await
        .status(),
        403
    );
    assert_eq!(
        site.send(request(
            site.owner(),
            Method::POST,
            "/read-all",
            &" ".repeat(256 * 1024 + 1)
        ))
        .await
        .status(),
        413
    );
    assert_eq!(get(&site, "").await["unreadCount"], 5);
    site.close().await;
    Ok(())
}
