use super::access_tests::{value, Site};
use axum::{body::Body, http::Request};
use serde_json::{json, Value};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn with(mut req: Request<Body>, body: &Value) -> Request<Body> {
    *req.body_mut() = Body::from(body.to_string());
    req
}

async fn add(s: &Site, pos: i64, id: &str) -> Value {
    let col: String = sqlx::query_scalar("SELECT id FROM [Column] WHERE boardId=? AND position=?")
        .bind(&s.board)
        .bind(pos)
        .fetch_one(&s.profile.pool)
        .await
        .unwrap();
    json!({"commandId":format!("cmd-{id}"),"action":{"type":"ADD_CARD","newCardId":id,
        "columnId":col,"title":"  Первая карточка  ","activityIds":["a"],"boardId":"elsewhere",
        "actorId":"fake","inverse":true,"at":1}})
}

#[tokio::test]
async fn create_replay_and_rejection_are_atomic() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let mut input = add(&s, 0, "new").await;
    input["ifMatch"] = json!(0);
    let response = s.send(with(s.owner(), &input)).await;
    assert_eq!(response.status(), 200);
    let created = value(response).await;
    let col = input["action"]["columnId"].as_str().unwrap();
    assert_eq!(
        created,
        json!({"seq":1,"versions":{
        (format!("board:{}",s.board)):1,(format!("column:{col}")):1,"card:new":1},
        "issueKeys":{"new":"JAN-001"}})
    );
    input["action"]["at"] = json!(8);
    assert_eq!(value(s.send(with(s.owner(), &input)).await).await, created);
    input["action"]["title"] = json!("Another");
    assert_eq!(s.send(with(s.owner(), &input)).await.status(), 409);
    input["commandId"] = json!("new-request");
    input["ifMatch"] = json!(1);
    let conflict = s.send(with(s.owner(), &input)).await;
    assert_eq!(conflict.status(), 409);
    assert_eq!(value(conflict).await["currentVersion"], 1);
    let (title, actor, key, rev, touches, payload): (
        String,
        String,
        String,
        i64,
        i64,
        sqlx::types::Json<Value>,
    ) = sqlx::query_as(
        "SELECT k.title,k.lastActorId,k.issueKey,b.aggregateRevision,
         (SELECT count(*) FROM CommandCardTouch WHERE touch='card:new'),c.payload
         FROM Card k JOIN [Column] p ON p.id=k.columnId JOIN Board b ON b.id=p.boardId
         JOIN Command c ON c.boardId=b.id AND c.seq=1 WHERE k.id='new'",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(title, "Первая карточка");
    assert_eq!(actor, s.profile.owner_id());
    assert_eq!(key, "JAN-001");
    assert_eq!((rev, touches), (1, 1));
    assert_eq!(payload.0["boardId"], s.board);
    assert!(payload.0.get("inverse").is_none() && payload.0.get("actorId").is_none());
    sqlx::raw_sql(
        "CREATE TRIGGER reject_command BEFORE INSERT ON Command
        BEGIN SELECT RAISE(ABORT,'write failure'); END;",
    )
    .execute(db)
    .await?;
    assert_eq!(
        s.send(with(s.owner(), &add(&s, 0, "rollback").await))
            .await
            .status(),
        500
    );
    let totals: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT commandSeq,lastNumber,(SELECT count(*) FROM Card),
        (SELECT count(*) FROM Command) FROM DesktopProfile,BoardCardKeyNamespace",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(totals, (1, 1, 1, 1));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn local_creation_uses_the_real_column_and_scope_before_issuing_a_key() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let mut a = add(&s, 0, "first").await;
    assert_eq!(s.send(with(s.agent(), &a)).await.status(), 403);
    sqlx::raw_sql("UPDATE ApiToken SET scopePreset='worker';
      INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',1);
      INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('other','outside','Other',0,1);
      INSERT INTO Label(id,boardId,name,color,position) SELECT 'l',boardId,'Label','rose',0 FROM ApiToken;
      INSERT INTO Label(id,boardId,name,color,position) VALUES('x','outside','Other','rose',0)").execute(db).await?;
    let done = add(&s, 2, "done").await;
    assert_eq!(s.send(with(s.agent(), &done)).await.status(), 403);
    for (field, val) in [
        ("newCardId", json!("__proto__")),
        ("title", json!(" ")),
        ("title", json!("😀".repeat(151))),
        ("labelIds", json!(["l", "l"])),
        ("labelIds", json!(["x"])),
        ("epicId", json!("other")),
        ("columnId", json!("other")),
    ] {
        let mut bad = a.clone();
        bad["action"][field] = val;
        assert_eq!(s.send(with(s.owner(), &bad)).await.status(), 400, "{field}");
    }
    a["action"]["labelIds"] = json!(["l"]);
    assert_eq!(s.send(with(s.agent(), &a)).await.status(), 200);
    assert_eq!(s.send(with(s.owner(), &a)).await.status(), 409);
    sqlx::query(
        "INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt) VALUES('roadmap',?,'Plan',1,1)",
    )
    .bind(&s.board)
    .execute(db)
    .await?;
    let unchanged: (i64, i64) =
        sqlx::query_as("SELECT updatedAt,version FROM Card WHERE id='first'")
            .fetch_one(db)
            .await?;
    let mut b = add(&s, 0, "second").await;
    b["action"]["epicId"] = json!("roadmap");
    b["action"]["atIndex"] = json!(0);
    assert_eq!(s.send(with(s.owner(), &b)).await.status(), 200);
    let order: Vec<String> = sqlx::query_scalar("SELECT id FROM Card ORDER BY position")
        .fetch_all(db)
        .await?;
    assert_eq!(order, ["second", "first"]);
    assert_eq!(
        sqlx::query_as::<_, (i64, i64)>("SELECT updatedAt,version FROM Card WHERE id='first'")
            .fetch_one(db)
            .await?,
        unchanged
    );
    let sqlx::types::Json(detail) = sqlx::query_scalar::<_, sqlx::types::Json<Value>>(
        "SELECT data FROM CommandDetail WHERE commandId='cmd-second'",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(
        detail["changes"][0],
        json!({"field":"epic","from":null,"to":"Plan"})
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM CommandDetail WHERE commandId='cmd-first'"
        )
        .fetch_one(db)
        .await?,
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT labelId FROM CardLabel WHERE cardId='first'")
            .fetch_one(db)
            .await?,
        "l"
    );
    sqlx::query("UPDATE [Column] SET wipLimit=2 WHERE position=0")
        .execute(db)
        .await?;
    let rejected = s.send(with(s.owner(), &add(&s, 0, "full").await)).await;
    assert_eq!(rejected.status(), 409);
    let conflict = value(rejected).await;
    assert_eq!(conflict["conflict"], "wip");
    assert_eq!(conflict["currentVersion"], 2);
    assert_eq!(s.send(with(s.owner(), &done)).await.status(), 200);
    let unsupported = json!({"commandId":"x","action":{"type":"NOT_PORTED","at":1}});
    let response = s.send(with(s.owner(), &unsupported)).await;
    assert_eq!(response.status(), 400);
    assert_eq!(value(response).await["code"], "unsupported_command");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT lastNumber FROM BoardCardKeyNamespace")
            .fetch_one(db)
            .await?,
        3
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn stale_or_foreign_entity_versions_do_not_consume_keys() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let first = add(&s, 0, "first").await;
    let res = value(s.send(with(s.owner(), &first)).await).await;
    let mut second = add(&s, 0, "second").await;
    sqlx::raw_sql("INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',1);
      INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('outside-col','outside','Other',0,1)").execute(db).await?;
    let col = format!("column:{}", first["action"]["columnId"].as_str().unwrap());
    for (key, n, status) in [
        (col, 0, 409),
        ("card:missing".into(), 0, 409),
        ("column:outside-col".into(), 0, 409),
        ("board:outside".into(), 0, 400),
        ("unknown:x".into(), 1, 400),
    ] {
        second["ifMatchVersions"] = json!({(key):n});
        let response = s.send(with(s.owner(), &second)).await;
        assert_eq!(response.status(), status);
        if status == 409 {
            assert_eq!(value(response).await["currentVersion"], 1);
        }
    }
    second["ifMatchVersions"] = res["versions"].clone();
    let result = s.send(with(s.owner(), &second)).await;
    assert_eq!(result.status(), 200);
    assert_eq!(value(result).await["issueKeys"]["second"], "JAN-002");
    s.close().await;
    Ok(())
}
#[tokio::test]
async fn http_limits_the_envelope_separately_from_the_bound_action() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let mut input = add(&s, 0, "boundary").await;
    input["action"]["boardId"] = json!(s.board);
    input["action"]["extra"] = json!("");
    let padding = 2 * 1024 * 1024 - serde_json::to_vec(&input["action"])?.len();
    input["action"]["extra"] = json!("a".repeat(padding + 1));
    let too_large = s.send(with(s.owner(), &input)).await;
    assert_eq!(too_large.status(), 413);
    assert_eq!(value(too_large).await["code"], "payload_too_large");
    input["action"]["extra"] = json!("a".repeat(padding));
    let mut body = serde_json::to_vec(&input)?;
    body.resize(10 * 1024 * 1024, b' ');
    let mut request = s.owner();
    *request.body_mut() = Body::from(body.clone());
    assert_eq!(s.send(request).await.status(), 200);
    body.push(b' ');
    let mut request = s.owner();
    *request.body_mut() = Body::from(body);
    assert_eq!(s.send(request).await.status(), 413);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM Command")
        .fetch_one(&s.profile.pool)
        .await?;
    assert_eq!(count, 1);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn incomplete_and_exhausted_namespaces_never_issue_a_new_key() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let input = add(&s, 0, "fresh").await;
    sqlx::query("UPDATE BoardCardKeyNamespace SET backfillCompletedAt=NULL")
        .execute(db)
        .await?;
    let response = s.send(with(s.owner(), &input)).await;
    assert_eq!(response.status(), 409);
    let issue = value(response).await;
    assert_eq!(issue["code"], "card_keys_backfilling");
    assert_eq!(issue["retryable"], true);
    sqlx::query("UPDATE BoardCardKeyNamespace SET backfillCompletedAt=1,lastNumber=2147483647")
        .execute(db)
        .await?;
    assert_eq!(s.send(with(s.owner(), &input)).await.status(), 500);
    let state:(i64,i64,i64)=sqlx::query_as("SELECT commandSeq,(SELECT count(*) FROM Command),(SELECT count(*) FROM Card) FROM DesktopProfile").fetch_one(db).await?;
    assert_eq!(state, (0, 0, 0));
    s.close().await;
    Ok(())
}
