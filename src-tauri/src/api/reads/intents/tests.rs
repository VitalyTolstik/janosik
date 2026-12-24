use crate::api::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{
    body::Body,
    http::{Method, Request},
};
use serde_json::{json, Value};
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

fn request(
    mut req: Request<Body>,
    method: Method,
    board: &str,
    card: &str,
    body: &Value,
) -> Request<Body> {
    let suffix = match method {
        Method::GET => "/context",
        Method::PATCH => "",
        Method::POST => "/move",
        _ => unreachable!(),
    };
    *req.uri_mut() = format!("/api/v1/boards/{board}/cards/{card}{suffix}")
        .parse()
        .unwrap();
    *req.body_mut() = if method == Method::GET {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    *req.method_mut() = method;
    req
}

async fn send(s: &Site, method: Method, card: &str, body: &Value, status: u16) -> Value {
    let res = s
        .send(request(s.owner(), method, &s.board, card, body))
        .await;
    let actual = res.status();
    let data = value(res).await;
    assert_eq!(actual, status, "{data}");
    data
}

async fn create(s: &Site, column: i64, id: &str) -> String {
    let command = add(s, column, id).await;
    assert_eq!(s.send(with(s.owner(), &command)).await.status(), 200);
    command["action"]["columnId"].as_str().unwrap().to_owned()
}

async fn site_with_column_titles(root: &std::path::Path) -> Result<Site, sqlx::Error> {
    let site = Site::new(root).await;
    sqlx::query(
        "UPDATE [Column] SET title=CASE position WHEN 0 THEN 'Queue'
         WHEN 1 THEN 'Active Work' WHEN 2 THEN 'Finished' END WHERE boardId=?",
    )
    .bind(&site.board)
    .execute(&site.profile.pool)
    .await?;
    Ok(site)
}

#[tokio::test]
async fn context_matches_the_live_order_and_only_exposes_target_versions() -> Test {
    let dir = tempdir()?;
    let s = site_with_column_titles(dir.path()).await?;
    let first = create(&s, 0, "focus").await;
    sqlx::raw_sql(
        "UPDATE Card SET position=42, description='Target' WHERE id='focus';
         INSERT INTO Card(id,columnId,title,description,position,updatedAt,archivedAt,deletedAt,acceptanceCriteria,definitionOfDone)
           SELECT n,c.id,'Other','Private body',p,1,a,d,'[]','[]' FROM [Column] c,
           (SELECT 'earlier' n,-7 p,NULL a,NULL d UNION ALL SELECT 'a',42,NULL,NULL
            UNION ALL SELECT 'later',42,NULL,NULL UNION ALL SELECT 'archived',1,5,NULL
            UNION ALL SELECT 'deleted',2,NULL,5) WHERE c.position=0;
         UPDATE [Column] SET version=8 WHERE position=1;
         UPDATE Board SET version=17,workflow=json_set(workflow,'$.doneColumnIds',
           json_array((SELECT id FROM [Column] WHERE position=1)))"
    ).execute(&s.profile.pool).await?;
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM [Column] ORDER BY position")
        .fetch_all(&s.profile.pool)
        .await?;
    let res = s
        .send(request(
            s.agent(),
            Method::GET,
            &s.board,
            "focus",
            &Value::Null,
        ))
        .await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["x-janosik-intent-api"], "1");
    assert_eq!(res.headers()["x-board-seq"], "1");
    let data = value(res).await;
    assert_eq!(data["boardId"], s.board);
    assert_eq!(data["seq"], 1);
    assert_eq!(data["card"]["description"], "Target");
    assert_eq!(data["card"]["issueKey"], "JAN-001");
    assert_eq!(data["columnId"], first);
    assert_eq!(data["cardIndex"], 2);
    assert_eq!(
        data["columns"],
        json!([
            {"id":ids[0],"title":"Queue"},{"id":ids[1],"title":"Active Work"},{"id":ids[2],"title":"Finished"}
        ])
    );
    assert_eq!(data["doneColumnIds"], json!([ids[1]]));
    assert_eq!(data["workflow"]["doneColumnIds"], data["doneColumnIds"]);
    assert_eq!(
        data["versions"],
        json!({
            (format!("board:{}",s.board)):17,"card:focus":1,(format!("column:{first}")):1,
            (format!("column:{}",ids[1])):8,(format!("column:{}",ids[2])):0
        })
    );
    assert!(!data.to_string().contains("Private body"));

    // An archived card survives the loss of its column, without a live slot.
    sqlx::raw_sql(
        "UPDATE Board SET workflow=NULL;
         UPDATE [Column] SET deletedAt=1 WHERE position=0",
    )
    .execute(&s.profile.pool)
    .await?;
    let archived = send(&s, Method::GET, "archived", &Value::Null, 200).await;
    assert_eq!(archived["card"]["archivedAt"], 5);
    for key in ["columnId", "cardIndex"] {
        assert_eq!(archived.get(key), Some(&Value::Null));
    }
    assert!(archived.get("workflow").is_none());
    assert_eq!(archived["doneColumnIds"], json!([ids[2]]));
    assert!(archived["versions"]
        .get(format!("column:{first}"))
        .is_none());
    send(&s, Method::POST, "archived", &json!({}), 400).await;
    send(&s, Method::GET, "focus", &Value::Null, 404).await;
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn context_misses_advertise_support_without_disclosing_foreign_cards() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    create(&s, 0, "live").await;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('away','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','away','Other card',0,1,'[]','[]')"
    ).execute(&s.profile.pool).await?;
    for id in ["missing", "foreign"] {
        let res = s
            .send(request(s.agent(), Method::GET, &s.board, id, &Value::Null))
            .await;
        assert_eq!(res.status(), 404);
        assert_eq!(res.headers()["x-janosik-intent-api"], "1");
        assert!(res.headers().contains_key("x-request-id"));
        assert_eq!(value(res).await["code"], "not_found");
        send(&s, Method::PATCH, id, &json!({"title":"Denied"}), 404).await;
    }
    for (method, body) in [
        (Method::GET, Value::Null),
        (Method::PATCH, json!({"title":"Denied"})),
        (Method::POST, json!({"position":0})),
    ] {
        let res = s
            .send(request(
                s.agent(),
                method.clone(),
                "outside",
                "foreign",
                &body,
            ))
            .await;
        assert_eq!(res.status(), 403);
        if method != Method::GET {
            assert_eq!(
                s.send(request(s.agent(), method, &s.board, "live", &body))
                    .await
                    .status(),
                403
            );
        }
    }
    send(&s, Method::POST, "live", &json!({"toColumnId":"away"}), 404).await;
    let check = send(&s, Method::GET, "live", &Value::Null, 200).await;
    assert_eq!(check["seq"], 1);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn patch_returns_one_result_and_replays_before_description_cas() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let column = create(&s, 0, "k").await;
    let patch = json!({"commandId":"edit","title":"Edited","description":"Draft",
        "expectedDescription":"","ifMatch":1,"ifMatchVersions":{"card:k":1}});
    let written = send(&s, Method::PATCH, "k", &patch, 200).await;
    assert_eq!(written["seq"], 2);
    assert_eq!(written["columnId"], column);
    assert_eq!(written["card"]["title"], "Edited");
    assert_eq!(written["card"]["description"], "Draft");
    assert_eq!(written["versions"]["card:k"], 2);
    assert_eq!(
        written["results"],
        json!([{"seq":2,"versions":written["versions"]}])
    );
    assert_eq!(send(&s, Method::PATCH, "k", &patch, 200).await, written);
    let stale = send(
        &s,
        Method::PATCH,
        "k",
        &json!({
            "expectedDescription":"Old","description":"Lost update"
        }),
        409,
    )
    .await;
    assert_eq!(stale["code"], "version_conflict");
    assert_eq!(stale["field"], "description");
    assert_eq!(stale["currentVersion"], 2);
    let context = send(&s, Method::GET, "k", &Value::Null, 200).await;
    assert_eq!(stale["versions"], context["versions"]);
    assert_eq!(written["card"], context["card"]);
    let mut changed = patch.clone();
    changed["description"] = json!("Another");
    assert_eq!(
        send(&s, Method::PATCH, "k", &changed, 409).await["code"],
        "idempotency_conflict"
    );
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&s.profile.pool)
        .await?;
    let res = s
        .send(request(s.agent(), Method::PATCH, &s.board, "k", &patch))
        .await;
    assert_eq!(res.status(), 409);
    assert_eq!(value(res).await["code"], "idempotency_conflict");
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn concurrent_patches_can_only_commit_one_write_per_seen_version() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    create(&s, 0, "k").await;
    let update = |title: &str| {
        request(
            s.owner(),
            Method::PATCH,
            &s.board,
            "k",
            &json!({"commandId":title,"title":title,"ifMatchVersions":{"card:k":1}}),
        )
    };
    let (a, b) = tokio::join!(s.send(update("one")), s.send(update("two")));
    let (won, lost) = if a.status() == 200 { (a, b) } else { (b, a) };
    assert_eq!(won.status(), 200);
    assert_eq!(lost.status(), 409);
    let (written, conflict) = (value(won).await, value(lost).await);
    assert_eq!(conflict["code"], "version_conflict");
    assert_eq!(conflict["currentVersion"], written["seq"]);
    assert_eq!(conflict["versions"]["card:k"], 2);
    let check = send(&s, Method::GET, "k", &Value::Null, 200).await;
    assert_eq!(check["card"], written["card"]);
    assert_eq!(check["seq"], 2);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn moves_resolve_live_slots_and_keep_the_original_result_on_replay() -> Test {
    let dir = tempdir()?;
    let s = site_with_column_titles(dir.path()).await?;
    let source = create(&s, 0, "k").await;
    create(&s, 0, "neighbor").await;
    let target = create(&s, 1, "other").await;
    let reordered = send(&s, Method::POST, "k", &json!({}), 200).await;
    assert_eq!(reordered["fromColumnId"], source);
    assert_eq!(reordered["toColumnId"], source);
    assert_eq!(reordered["toIndex"], 1);
    let body = json!({"commandId":"move","toColumnId":target,"position":50});
    let moved = send(&s, Method::POST, "k", &body, 200).await;
    assert_eq!(moved["seq"], 5);
    assert_eq!(moved["fromColumnId"], source);
    assert_eq!(moved["columnId"], target);
    assert_eq!(moved["toColumnId"], target);
    assert_eq!(moved["columnTitle"], "Active Work");
    assert_eq!(moved["toIndex"], 1);
    assert_eq!(
        moved["results"],
        json!([{"seq":5,"versions":moved["versions"]}])
    );
    let context = send(&s, Method::GET, "k", &Value::Null, 200).await;
    assert_eq!(context["cardIndex"], moved["toIndex"]);
    assert_eq!(context["card"], moved["card"]);
    let back = send(
        &s,
        Method::POST,
        "k",
        &json!({"toColumnId":source,"position":0}),
        200,
    )
    .await;
    let replay = send(&s, Method::POST, "k", &body, 200).await;
    assert_eq!(replay["results"], moved["results"]);
    assert_eq!(replay["columnId"], target);
    assert_eq!(replay["card"], back["card"]);
    let changed = json!({"commandId":"move","toColumnId":target,"position":51});
    assert_eq!(
        send(&s, Method::POST, "k", &changed, 409).await["code"],
        "idempotency_conflict"
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn card_id_equal_to_the_key_lookup_prefix_can_still_be_targeted() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    create(&s, 0, "by-key").await;
    let target = create(&s, 1, "other").await;
    send(&s, Method::PATCH, "by-key", &json!({"title":"Target"}), 200).await;
    send(
        &s,
        Method::POST,
        "by-key",
        &json!({"toColumnId":target}),
        200,
    )
    .await;
    let context = send(&s, Method::GET, "by-key", &Value::Null, 200).await;
    assert_eq!(context["card"]["title"], "Target");
    assert_eq!(context["columnId"], target);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn invalid_dtos_and_oversized_intents_never_enter_the_log() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    create(&s, 0, "k").await;
    for body in [
        Value::Null,
        json!([]),
        json!({}),
        json!({"expectedDescription":"x"}),
        json!({"title":" "}),
        json!({"description":null}),
        json!({"title":"x","expectedDescription":42}),
        json!({"title":"x","actor":"spoof"}),
        json!({"title":"x","commandId":"invalid id"}),
        json!({"title":"x","commandId":null}),
        json!({"title":"x","ifMatch":-1}),
        json!({"title":"x","ifMatchVersions":{"card:k":"1"}}),
        json!({"title":"x".repeat(301)}),
        json!({"description":"x".repeat(64_001)}),
    ] {
        let err = send(&s, Method::PATCH, "k", &body, 400).await;
        assert_eq!(err["code"], "validation_failed");
    }
    for body in [
        json!({"toColumnId":null}),
        json!({"position":-1}),
        json!({"position":0.5}),
        json!({"toColumnId":"x".repeat(129)}),
        json!({"fromColumnId":"spoof"}),
    ] {
        send(&s, Method::POST, "k", &body, 400).await;
    }
    for method in [Method::PATCH, Method::POST] {
        let mut req = request(s.owner(), method, &s.board, "k", &Value::Null);
        *req.body_mut() = Body::from(" ".repeat(256 * 1024 + 1));
        let res = s.send(req).await;
        assert_eq!(res.status(), 413);
        assert_eq!(value(res).await["code"], "payload_too_large");
    }
    let check = send(&s, Method::GET, "k", &Value::Null, 200).await;
    assert_eq!(check["seq"], 1);
    let mut req = request(s.owner(), Method::PATCH, &s.board, "k", &Value::Null);
    let mut body = serde_json::to_vec(&json!({"title":"Accepted at limit"}))?;
    body.resize(256 * 1024, b' ');
    *req.body_mut() = Body::from(body);
    assert_eq!(s.send(req).await.status(), 200);
    s.close().await;
    Ok(())
}
