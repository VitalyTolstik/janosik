use super::*;
use crate::api::{
    access_tests::Site,
    create_tests::{add, with},
};
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request},
};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn route(mut request: Request<Body>, method: Method, path: &str) -> Request<Body> {
    *request.uri_mut() = format!("/api/v1/{path}").parse().unwrap();
    *request.method_mut() = method;
    *request.body_mut() = Body::empty();
    request
}

async fn checked(s: &Site, request: Request<Body>, expected: u16) -> Value {
    let response = s.send(request).await;
    let status = response.status();
    let data = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(status, expected, "{value}");
    value
}

async fn upload_text(s: &Site, query: &str) -> String {
    let mut upload = route(
        s.owner(),
        Method::POST,
        &format!("cards/a/attachments{query}"),
    );
    upload.headers_mut().insert(
        header::CONTENT_TYPE,
        "multipart/form-data; boundary=TEST".parse().unwrap(),
    );
    *upload.body_mut() = Body::from(concat!(
        "--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\n",
        "Content-Type: text/plain\r\n\r\nlocal notes\r\n--TEST--\r\n"
    ));
    checked(s, upload, 201).await["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn upload_image(s: &Site) -> String {
    let mut upload = route(s.owner(), Method::POST, "cards/a/attachments");
    upload.headers_mut().insert(
        header::CONTENT_TYPE,
        "multipart/form-data; boundary=TEST".parse().unwrap(),
    );
    let mut data = b"--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"file.png\"\r\nContent-Type: image/png\r\n\r\n".to_vec();
    data.extend(crate::api::attachment_tests::png());
    data.extend(b"\r\n--TEST--\r\n");
    *upload.body_mut() = Body::from(data);
    checked(s, upload, 201).await["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn board_creation_uses_shared_plans_local_dates_and_a_scoped_retry_key() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let create = |body: Value| {
        let mut req = with(route(s.owner(), Method::POST, "boards"), &body);
        req.headers_mut()
            .insert("idempotency-key", "create-1".parse().unwrap());
        req
    };
    let body = json!({"title":"  New  ","template":"sprint","templateLocale":"ru",
        "templateDate":"2028-02-29","templateUtcOffsetMinutes":180});
    checked(
        &s,
        with(route(s.agent(), Method::POST, "boards"), &body),
        403,
    )
    .await;
    checked(
        &s,
        create(json!({"title":"A","template":"sprint","templateDate":"2027-02-29"})),
        400,
    )
    .await;
    checked(&s, create(json!({"title":"A","templateLocale":"ru"})), 400).await;
    checked(&s, create(json!({"title":"A","actor":"spoof"})), 400).await;
    let board = checked(&s, create(body.clone()), 201).await;
    assert_eq!(board["title"], "New");
    assert_eq!(checked(&s, create(body), 201).await, board);
    checked(&s, create(json!({"title":"Another"})), 409).await;
    let id = board["id"].as_str().unwrap();
    let cards = board["cards"].as_object().unwrap();
    assert!(cards.values().all(|c| c["issueKey"].is_string()));
    assert!(cards.values().any(|c| c["dueDate"]
        .as_i64()
        .is_some_and(|at| at % 86_400_000 == 9 * 3_600_000)));
    let card = cards
        .values()
        .find(|c| c["labelIds"][0].is_string())
        .unwrap();
    let label = card["labelIds"][0].as_str().unwrap();
    let path = format!("boards/{id}/labels/{label}/assignments");
    let rows = checked(&s, route(s.owner(), Method::GET, &path), 200).await;
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["cardId"] == card["id"]
            && x["index"] == 0
            && x["updatedAt"] == card["updatedAt"]));
    let foreign = format!("boards/{}/labels/{label}/assignments", s.board);
    checked(&s, route(s.agent(), Method::GET, &foreign), 404).await;
    let empty = checked(
        &s,
        with(
            route(s.owner(), Method::POST, "boards"),
            &json!({"title":"Empty"}),
        ),
        201,
    )
    .await;
    assert_eq!(empty["columns"], json!([]));
    let starter = checked(
        &s,
        with(
            route(s.owner(), Method::POST, "boards"),
            &json!({"title":"Starter","template":"starter"}),
        ),
        201,
    )
    .await;
    assert_eq!(starter["columns"].as_array().unwrap().len(), 3);
    assert_eq!(starter["cards"].as_object().unwrap().len(), 1);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn restore_uses_real_preimages_and_soft_delete_is_owner_only() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let base = format!("boards/{}", s.board);
    let list = format!("{base}/deleted");
    let restore = format!("{list}/cards/a/restore");
    let add = add(&s, 0, "a").await;
    let column = add["action"]["columnId"].as_str().unwrap();
    let column_restore = format!("{list}/columns/{column}/restore");
    let remove =
        |key: &str, action: Value| with(s.owner(), &json!({"commandId":key,"action":action}));
    checked(&s, with(s.owner(), &add), 200).await;
    checked(
        &s,
        remove("del", json!({"type":"DELETE_CARD","cardId":"a","at":1})),
        200,
    )
    .await;
    checked(&s, route(s.agent(), Method::GET, &list), 403).await;
    checked(&s, route(s.agent(), Method::POST, &restore), 403).await;
    let deleted = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    assert_eq!(deleted["items"][0]["id"], "a");
    assert_eq!(deleted["items"][0]["type"], "cards");
    for _ in 0..2 {
        checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Command WHERE type='RESTORE_CARD'")
            .fetch_one(db)
            .await?,
        1
    );
    checked(
        &s,
        remove(
            "remove-column",
            json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        ),
        200,
    )
    .await;
    let deleted = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    assert_eq!(deleted["items"].as_array().unwrap().len(), 1);
    assert_eq!(deleted["items"][0]["type"], "columns");
    checked(&s, route(s.owner(), Method::POST, &restore), 409).await;
    checked(&s, route(s.owner(), Method::POST, &column_restore), 200).await;
    assert_eq!(
        checked(&s, route(s.owner(), Method::GET, &list), 200).await["items"],
        json!([])
    );
    sqlx::query("UPDATE Card SET deletedAt=1 WHERE id='a'")
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 410).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin' WHERE id='token'")
        .execute(db)
        .await?;
    checked(&s, route(s.agent(), Method::DELETE, &base), 403).await;
    checked(&s, route(s.owner(), Method::DELETE, &base), 200).await;
    checked(&s, route(s.owner(), Method::GET, &base), 404).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT deletedAt FROM Card WHERE id='a'")
            .fetch_one(db)
            .await?,
        1
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT revokedAt IS NOT NULL FROM ApiToken WHERE id='token'"
        )
        .fetch_one(db)
        .await?
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn owner_can_delete_an_archived_board_without_reopening_it() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let start = add(&s, 0, "archive-card").await;
    checked(&s, with(s.owner(), &start), 200).await;

    let archive = json!({"commandId":"archive","action":{"type":"ARCHIVE_BOARD","at":1}});
    checked(&s, with(s.owner(), &archive), 200).await;
    let edit =
        json!({"commandId":"edit","action":{"type":"RENAME_BOARD","title":"Changed","at":2}});
    assert_eq!(
        checked(&s, with(s.owner(), &edit), 409).await["code"],
        "board_archived"
    );

    let path = format!("boards/{}", s.board);
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1 WHERE id='token'")
        .execute(&s.profile.pool)
        .await?;
    checked(&s, route(s.agent(), Method::DELETE, &path), 403).await;
    checked(&s, route(s.owner(), Method::DELETE, &path), 200).await;
    checked(&s, route(s.owner(), Method::GET, &path), 404).await;
    let state: (bool, bool) = sqlx::query_as(
        "SELECT Board.archivedAt IS NOT NULL, Board.deletedAt=Card.deletedAt
         FROM Board CROSS JOIN Card WHERE Board.id=? AND Card.id='archive-card'",
    )
    .bind(&s.board)
    .fetch_one(&s.profile.pool)
    .await?;
    assert_eq!(state, (true, true));
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn board_trash_restores_only_its_cascade_and_rejects_stale_requests() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let board = format!("boards/{}", s.board);
    let restore_url = format!("boards/deleted/{}/restore", s.board);
    for id in ["a", "independent"] {
        checked(&s, with(s.owner(), &add(&s, 0, id).await), 200).await;
    }
    checked(
        &s,
        with(
            s.owner(),
            &json!({"commandId":"old-delete","action":{
                "type":"DELETE_CARD","cardId":"independent","at":1
            }}),
        ),
        200,
    )
    .await;
    sqlx::raw_sql(
        "INSERT INTO AgentSession(id,userId,apiTokenId,boardId,currentCardId)
            SELECT 'old-session',userId,id,boardId,'a' FROM ApiToken WHERE id='token';
         INSERT INTO ApprovalRequest(id,boardId,requestedBy,requestedByTokenId,agentSessionId,
             kind,actionType,summary,plan,planHash,expiresAt,status)
            SELECT 'old-approval',boardId,userId,id,'old-session','commands','DELETE_CARD',
                'Fixture','{}','fixture',9999999999999,'approved' FROM ApiToken WHERE id='token';
         UPDATE Card SET claimedBy=(SELECT ownerId FROM DesktopProfile),
            claimedByTokenId='token',claimedBySessionId='old-session',leaseUntil=9999999999999 WHERE id='a';
         INSERT INTO Checklist(id,cardId,title,position) VALUES('list','a','Keep',0);
         INSERT INTO ChecklistItem(id,checklistId,text,position) VALUES('check','list','Keep',0);",
    )
    .execute(db)
    .await?;
    let file = upload_text(&s, "").await;
    let listed = || route(s.owner(), Method::GET, "boards/deleted");
    let restore = |revision: &Value| {
        with(
            route(s.owner(), Method::POST, &restore_url),
            &json!({"revision":revision}),
        )
    };
    checked(&s, route(s.agent(), Method::GET, "boards/deleted"), 403).await;
    checked(
        &s,
        with(
            route(s.agent(), Method::POST, &restore_url),
            &json!({"revision":0}),
        ),
        403,
    )
    .await;
    checked(&s, route(s.owner(), Method::DELETE, &board), 200).await;
    let trash = checked(&s, listed(), 200).await;
    let row = &trash["items"][0];
    assert_eq!(row["id"], s.board);
    assert_eq!(row["restorable"], true);
    let stamp = row["deletedAt"].as_i64().unwrap();
    // Even if an independent tombstone has the same SQLite millisecond,
    // it is outside the recorded cascade membership.
    sqlx::query("UPDATE Card SET deletedAt=? WHERE id='independent'")
        .bind(stamp)
        .execute(db)
        .await?;
    for _ in 0..2 {
        checked(&s, restore(&row["revision"]), 200).await;
    }
    assert_eq!(checked(&s, listed(), 200).await["items"], json!([]));
    let restored: bool = sqlx::query_scalar(
        "SELECT (SELECT deletedAt IS NULL AND claimedBy IS NULL AND claimedByTokenId IS NULL
                        AND claimedBySessionId IS NULL AND leaseUntil IS NULL FROM Card WHERE id='a')
              AND (SELECT deletedAt IS NOT NULL FROM Card WHERE id='independent')
              AND (SELECT deletedAt IS NULL FROM Checklist WHERE id='list')
              AND (SELECT deletedAt IS NULL FROM ChecklistItem WHERE id='check')
              AND (SELECT revokedAt IS NOT NULL FROM ApiToken WHERE id='token')
              AND (SELECT endedAt IS NOT NULL AND currentCardId IS NULL FROM AgentSession WHERE id='old-session')
              AND (SELECT status='cancelled' FROM ApprovalRequest WHERE id='old-approval')",
    )
    .fetch_one(db)
    .await?;
    assert!(restored);
    let retained = s
        .send(route(
            s.owner(),
            Method::GET,
            &format!("attachments/{file}/content"),
        ))
        .await;
    assert_eq!(retained.status(), 200);
    checked(&s, route(s.owner(), Method::DELETE, &board), 200).await;
    assert_eq!(
        checked(&s, restore(&row["revision"]), 409).await["code"],
        "version_conflict"
    );
    sqlx::query("UPDATE Board SET deletedAt=1 WHERE id=?")
        .bind(&s.board)
        .execute(db)
        .await?;
    assert_eq!(checked(&s, listed(), 200).await["items"], json!([]));
    checked(&s, restore(&row["revision"]), 410).await;
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn legacy_board_trash_does_not_guess_when_a_deletion_stamp_is_ambiguous() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    checked(&s, with(s.owner(), &add(&s, 0, "a").await), 200).await;
    checked(
        &s,
        route(s.owner(), Method::DELETE, &format!("boards/{}", s.board)),
        200,
    )
    .await;
    let list = || route(s.owner(), Method::GET, "boards/deleted");
    let stamp = sqlx::query_scalar::<_, i64>("SELECT deletedAt FROM Board")
        .fetch_one(&s.profile.pool)
        .await?;
    // Mirror the legacy schema's retained state. First, a collision makes
    // the board visible but cannot safely enable the restore action.
    sqlx::raw_sql(
        "DELETE FROM BoardDeletion;
         UPDATE Command SET payload=json_set(payload,'$.at',createdAt-1);
         UPDATE Board SET deletedAt=(SELECT max(payload->>'at') FROM Command);",
    )
    .execute(&s.profile.pool)
    .await?;
    let ambiguous = checked(&s, list(), 200).await;
    let row = &ambiguous["items"][0];
    assert_eq!(row["restorable"], false);
    let restore = || {
        with(
            route(
                s.owner(),
                Method::POST,
                &format!("boards/deleted/{}/restore", s.board),
            ),
            &json!({"revision":row["revision"]}),
        )
    };
    checked(&s, restore(), 404).await;
    // Keep a timestamp with no command at that instant for the legacy
    // successful case. All cascade members still have exactly that stamp.
    let clear =
        sqlx::query_scalar::<_, i64>("SELECT max(?1,(SELECT max(createdAt) FROM Command))+1")
            .bind(stamp)
            .fetch_one(&s.profile.pool)
            .await?;
    for table in ["Board", "[Column]", "Card"] {
        let query = format!("UPDATE {table} SET deletedAt=?");
        sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(clear)
            .execute(&s.profile.pool)
            .await?;
    }
    assert_eq!(
        checked(&s, list(), 200).await["items"][0]["restorable"],
        true
    );
    checked(&s, restore(), 200).await;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT deletedAt IS NULL FROM Card WHERE id='a'")
            .fetch_one(&s.profile.pool)
            .await?
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn deleted_comment_on_an_archived_card_with_a_deleted_origin_can_be_restored() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let create = add(&s, 0, "a").await;
    let column = create["action"]["columnId"].as_str().unwrap();
    checked(&s, with(s.owner(), &create), 200).await;
    checked(
        &s,
        with(
            route(s.owner(), Method::POST, "cards/a/comments"),
            &json!({"text":"Keep this comment","commandId":"parked"}),
        ),
        201,
    )
    .await;
    checked(&s, route(s.owner(), Method::DELETE, "comments/parked"), 200).await;
    for (id, action) in [
        (
            "archive-card",
            json!({"type":"ARCHIVE_CARD","cardId":"a","at":1}),
        ),
        (
            "delete-origin",
            json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        ),
    ] {
        checked(
            &s,
            with(s.owner(), &json!({"commandId":id,"action":action})),
            200,
        )
        .await;
    }
    let list = format!("boards/{}/deleted", s.board);
    let items = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    assert!(items["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == "parked"));
    let restore = format!("{list}/comments/parked/restore");
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT m.deletedAt IS NULL AND k.archivedAt IS NOT NULL AND c.deletedAt IS NOT NULL
         FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
         WHERE m.id='parked'"
        )
        .fetch_one(&s.profile.pool)
        .await?
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn board_delete_preserves_deleted_card_preimages_and_clears_scoped_and_global_leases() -> Test
{
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let command =
        |id: &str, action: Value| with(s.owner(), &json!({"commandId":id,"action":action}));
    for id in ["scoped-card", "global-card"] {
        checked(&s, with(s.owner(), &add(&s, 0, id).await), 200).await;
    }
    sqlx::raw_sql(
        "INSERT INTO ApiToken(id,userId,name,tokenHash)
            SELECT 'global',ownerId,'Global fixture','global-fixture' FROM DesktopProfile;
         INSERT INTO AgentSession(id,userId,apiTokenId,boardId,currentCardId)
            SELECT 'scoped-session',userId,id,boardId,'scoped-card' FROM ApiToken WHERE id='token';
         INSERT INTO AgentSession(id,userId,apiTokenId,boardId,currentCardId)
            SELECT 'global-session',userId,'global',boardId,'global-card' FROM ApiToken WHERE id='token';
         UPDATE Card SET claimedBy=(SELECT ownerId FROM DesktopProfile),
            claimedByTokenId=CASE id WHEN 'scoped-card' THEN 'token' ELSE 'global' END,
            claimedBySessionId=CASE id WHEN 'scoped-card' THEN 'scoped-session' ELSE 'global-session' END,
            leaseUntil=9999999999999;",
    )
    .execute(db)
    .await?;
    for (cmd, card) in [
        ("drop-scoped", "scoped-card"),
        ("drop-global", "global-card"),
    ] {
        checked(
            &s,
            command(cmd, json!({"type":"DELETE_CARD","cardId":card,"at":1})),
            200,
        )
        .await;
    }
    let tombstones = || {
        sqlx::query_as::<_, (String, i64, i64)>(
            "SELECT id,version,updatedAt FROM Card WHERE deletedAt IS NOT NULL ORDER BY id",
        )
        .fetch_all(db)
    };
    let before = tombstones().await?;
    assert_eq!(before.len(), 2);
    checked(
        &s,
        command("archive", json!({"type":"ARCHIVE_BOARD","at":1})),
        200,
    )
    .await;
    checked(
        &s,
        route(s.owner(), Method::DELETE, &format!("boards/{}", s.board)),
        200,
    )
    .await;
    assert_eq!(before, tombstones().await?);
    assert!(sqlx::query_scalar::<_, bool>(
        "SELECT (SELECT revokedAt IS NOT NULL FROM ApiToken WHERE id='token')
             AND (SELECT revokedAt IS NULL FROM ApiToken WHERE id='global')
             AND (SELECT count(*)=2 FROM AgentSession WHERE endedAt IS NOT NULL)
             AND NOT EXISTS(SELECT 1 FROM Card WHERE claimedBy IS NOT NULL OR claimedByTokenId IS NOT NULL
                 OR claimedBySessionId IS NOT NULL OR leaseUntil IS NOT NULL)",
    ).fetch_one(db).await?);
    let trash = checked(&s, route(s.owner(), Method::GET, "boards/deleted"), 200).await;
    checked(
        &s,
        with(
            route(
                s.owner(),
                Method::POST,
                &format!("boards/deleted/{}/restore", s.board),
            ),
            &json!({"revision":trash["items"][0]["revision"]}),
        ),
        200,
    )
    .await;
    checked(
        &s,
        command("reopen", json!({"type":"UNARCHIVE_BOARD","at":1})),
        200,
    )
    .await;
    for card in ["scoped-card", "global-card"] {
        checked(
            &s,
            route(
                s.owner(),
                Method::POST,
                &format!("boards/{}/deleted/cards/{card}/restore", s.board),
            ),
            200,
        )
        .await;
    }
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT count(*)=2 FROM Card WHERE deletedAt IS NULL AND claimedBy IS NULL
          AND claimedByTokenId IS NULL AND claimedBySessionId IS NULL AND leaseUntil IS NULL",
        )
        .fetch_one(db)
        .await?
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn standalone_claim_resets_preserve_deleted_card_restore_preimages() -> Test {
    for path in ["backup", "token", "session"] {
        let dir = tempdir()?;
        let mut s = Site::new(dir.path()).await;
        for id in ["retained", "live"] {
            checked(&s, with(s.owner(), &add(&s, 0, id).await), 200).await;
        }
        sqlx::raw_sql(
            "INSERT INTO AgentSession(id,userId,apiTokenId,boardId)
               SELECT 'fixture-session',userId,id,boardId FROM ApiToken WHERE id='token';
             UPDATE Card SET claimedBy=(SELECT ownerId FROM DesktopProfile),
                claimedByTokenId='token',claimedBySessionId='fixture-session',
                leaseUntil=9999999999999,updatedAt=777;",
        )
        .execute(&s.profile.pool)
        .await?;
        checked(
            &s,
            with(
                s.owner(),
                &json!({"commandId":"drop","action":{
                    "type":"DELETE_CARD","cardId":"retained","at":1
                }}),
            ),
            200,
        )
        .await;
        let stamps = |id: &'static str| {
            sqlx::query_as::<_, (i64, i64)>("SELECT version,updatedAt FROM Card WHERE id=?")
                .bind(id)
        };
        let tombstone = stamps("retained").fetch_one(&s.profile.pool).await?;
        let live = stamps("live").fetch_one(&s.profile.pool).await?;
        match path {
            "backup" => {
                let copy = s.profile.backup().await?;
                s.close().await;
                crate::profile::Profile::restore(dir.path(), &copy).await?;
                s = Site::reopen(dir.path()).await;
            }
            "token" => {
                let response = s
                    .send(route(s.owner(), Method::DELETE, "users/me/tokens/token"))
                    .await;
                assert!(response.status().is_success());
            }
            _ => {
                checked(
                    &s,
                    with(
                        route(
                            s.owner(),
                            Method::POST,
                            &format!("boards/{}/agent-sessions/fixture-session/end", s.board),
                        ),
                        &json!({"status":"completed"}),
                    ),
                    200,
                )
                .await;
            }
        }
        assert_eq!(
            stamps("retained").fetch_one(&s.profile.pool).await?,
            tombstone,
            "{path}"
        );
        let after = stamps("live").fetch_one(&s.profile.pool).await?;
        assert_eq!(after.0, live.0 + 1, "{path}");
        assert!(after.1 > live.1, "{path}");
        assert!(sqlx::query_scalar::<_, bool>(
            "SELECT NOT EXISTS(SELECT 1 FROM Card WHERE claimedBy IS NOT NULL OR claimedByTokenId IS NOT NULL
               OR claimedBySessionId IS NOT NULL OR leaseUntil IS NOT NULL)"
        ).fetch_one(&s.profile.pool).await?);
        checked(
            &s,
            route(
                s.owner(),
                Method::POST,
                &format!("boards/{}/deleted/cards/retained/restore", s.board),
            ),
            200,
        )
        .await;
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT deletedAt IS NULL AND claimedBy IS NULL AND claimedByTokenId IS NULL
                    AND claimedBySessionId IS NULL AND leaseUntil IS NULL
             FROM Card WHERE id='retained'"
            )
            .fetch_one(&s.profile.pool)
            .await?
        );
        s.close().await;
    }
    Ok(())
}

#[tokio::test]
async fn restores_a_parked_cards_attachment_without_its_thumbnail_but_requires_the_original() -> Test
{
    let valid = crate::api::attachment_tests::png();
    for (derivative, keep) in [
        (None, false),
        (Some(b"".as_slice()), false),
        (Some(b"\x89PNG\r\n\x1a\ntruncated".as_slice()), false),
        (Some(valid.as_slice()), true),
    ] {
        parked_attachment_restore(derivative, keep).await?;
    }
    Ok(())
}

async fn parked_attachment_restore(derivative: Option<&[u8]>, keep_thumbnail: bool) -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let create = add(&s, 0, "a").await;
    let column = create["action"]["columnId"].as_str().unwrap();
    checked(&s, with(s.owner(), &create), 200).await;
    let id = upload_image(&s).await;
    checked(
        &s,
        route(s.owner(), Method::DELETE, &format!("attachments/{id}")),
        200,
    )
    .await;
    for (key, action) in [
        (
            "archive",
            json!({"type":"ARCHIVE_CARD","cardId":"a","at":1}),
        ),
        (
            "delete-origin",
            json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        ),
    ] {
        checked(
            &s,
            with(s.owner(), &json!({"commandId":key,"action":action})),
            200,
        )
        .await;
    }
    let list = format!("boards/{}/deleted", s.board);
    let items = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    assert!(items["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["type"] == "attachments" && row["id"] == id));
    let (original, thumbnail): (String, String) =
        sqlx::query_as("SELECT storedName,thumbnailName FROM Attachment WHERE id=?")
            .bind(&id)
            .fetch_one(db)
            .await?;
    let uploads = s.profile.root().join("uploads");
    let path = uploads.join(&original);
    let bytes = std::fs::read(&path)?;
    let restore_url = format!("{list}/attachments/{id}/restore");
    let restore = || route(s.owner(), Method::POST, &restore_url);
    checked(&s, route(s.agent(), Method::POST, &restore_url), 403).await;
    let thumbnail_path = uploads.join(&thumbnail);
    if derivative.is_none() {
        let alias = uploads.join("thumbnail-fixture-alias");
        std::fs::hard_link(&thumbnail_path, &alias)?;
        assert_eq!(
            checked(&s, restore(), 500).await["code"],
            "attachment_unavailable"
        );
        std::fs::remove_file(alias)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let locked = std::fs::File::options()
                .read(true)
                .share_mode(0)
                .open(&thumbnail_path)?;
            assert_eq!(
                checked(&s, restore(), 500).await["code"],
                "attachment_unavailable"
            );
            drop(locked);
        }
    }
    match derivative {
        None => std::fs::remove_file(&thumbnail_path)?,
        Some(data) => std::fs::write(&thumbnail_path, data)?,
    }
    std::fs::remove_file(&path)?;
    assert_eq!(
        checked(&s, restore(), 404).await["code"],
        "attachment_original_unavailable"
    );
    std::fs::write(&path, vec![0; bytes.len()])?;
    assert_eq!(
        checked(&s, restore(), 404).await["code"],
        "attachment_original_unavailable"
    );
    let still_deleted: bool = sqlx::query_scalar(
        "SELECT deletedAt IS NOT NULL AND thumbnailName=? FROM Attachment WHERE id=?",
    )
    .bind(&thumbnail)
    .bind(&id)
    .fetch_one(db)
    .await?;
    assert!(still_deleted);
    std::fs::write(&path, &bytes)?;
    checked(&s, restore(), 200).await;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT a.deletedAt IS NULL AND (a.thumbnailName IS NOT NULL)=?1 AND k.attachmentCount=1
          FROM Attachment a JOIN Card k ON k.id=a.cardId WHERE a.id=?2",
        )
        .bind(keep_thumbnail)
        .bind(&id)
        .fetch_one(db)
        .await?
    );
    let content = s
        .send(route(
            s.owner(),
            Method::GET,
            &format!("attachments/{id}/content"),
        ))
        .await;
    assert_eq!(content.status(), 200);
    assert_eq!(
        to_bytes(content.into_body(), 1024 * 1024).await?.as_ref(),
        bytes
    );
    if let Some(data) = derivative {
        assert_eq!(std::fs::read(&thumbnail_path)?, data);
    }
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn comment_and_file_restore_require_matching_deletions_and_available_bytes() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    checked(&s, with(s.owner(), &add(&s, 0, "a").await), 200).await;
    let create = with(
        route(s.owner(), Method::POST, "cards/a/comments"),
        &json!({"text":"First\n   second","commandId":"comment-1"}),
    );
    checked(&s, create, 201).await;
    checked(
        &s,
        route(s.owner(), Method::DELETE, "comments/comment-1"),
        200,
    )
    .await;
    let file = upload_text(&s, "").await;
    let id = file.as_str();
    checked(
        &s,
        route(s.owner(), Method::DELETE, &format!("attachments/{id}")),
        200,
    )
    .await;
    let list = format!("boards/{}/deleted", s.board);
    let deleted = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    let items = deleted["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items
        .iter()
        .any(|row| row["title"] == "First second" && row["type"] == "comments"));
    assert!(items
        .iter()
        .any(|row| row["title"] == "note.txt" && row["sizeBytes"] == 11));
    let restore = format!("{list}/comments/comment-1/restore");
    sqlx::query("UPDATE Comment SET deletedAt=deletedAt-1 WHERE id='comment-1'")
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 404).await;
    sqlx::query("UPDATE Comment SET deletedAt=deletedAt+1 WHERE id='comment-1'")
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    let restore = format!("{list}/attachments/{id}/restore");
    sqlx::query("UPDATE Attachment SET sizeBytes=sizeBytes+1 WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 404).await;
    sqlx::query("UPDATE Attachment SET sizeBytes=sizeBytes-1 WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT attachmentCount FROM Card WHERE id='a'")
            .fetch_one(db)
            .await?,
        1
    );
    let restored = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM Activity WHERE type IN ('comment_restored','attachment_restored')",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(restored, 2);
    assert_eq!(
        checked(&s, route(s.owner(), Method::GET, &list), 200).await["items"],
        json!([])
    );
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn expired_tombstones_block_raw_commands_and_run_preview() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    sqlx::query("UPDATE ApiToken SET scopePreset='admin',trustedCi=1")
        .execute(db)
        .await?;
    let create = add(&s, 0, "a").await;
    let column = create["action"]["columnId"].as_str().unwrap();
    checked(&s, with(s.owner(), &create), 200).await;
    let batch = route(
        s.agent(),
        Method::POST,
        &format!("boards/{}/commands/batch", s.board),
    );
    let delete = json!({"commandId":"delete","action":{"type":"DELETE_CARD","cardId":"a","at":1}});
    let run = checked(
        &s,
        with(
            batch,
            &json!({"clientRunId":"card-delete","commands":[delete]}),
        ),
        200,
    )
    .await;
    let preview = || {
        with(
            route(
                s.owner(),
                Method::POST,
                &format!(
                    "boards/{}/runs/{}/revert",
                    s.board,
                    run["runId"].as_str().unwrap()
                ),
            ),
            &json!({"dryRun":true}),
        )
    };
    assert_eq!(checked(&s, preview(), 200).await["canRevert"], true);
    sqlx::query("UPDATE Card SET deletedAt=1 WHERE id='a'")
        .execute(db)
        .await?;
    let blocked = checked(&s, preview(), 200).await;
    assert_eq!(blocked["canRevert"], false);
    assert_eq!(blocked["conflicts"][0]["reason"], "retention_expired");
    let command =
        |key: &str, action: Value| with(s.owner(), &json!({"commandId":key,"action":action}));
    checked(
        &s,
        command(
            "restore-card",
            json!({"type":"RESTORE_CARD","card":{"id":"a"},"at":1}),
        ),
        410,
    )
    .await;
    checked(
        &s,
        command(
            "delete-column",
            json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        ),
        200,
    )
    .await;
    sqlx::query("UPDATE [Column] SET deletedAt=1 WHERE id=?")
        .bind(column)
        .execute(db)
        .await?;
    checked(
        &s,
        command(
            "restore-column",
            json!({"type":"RESTORE_COLUMN","column":{"id":column},"at":1}),
        ),
        410,
    )
    .await;
    let count =
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Command WHERE type LIKE 'RESTORE_%'")
            .fetch_one(db)
            .await?;
    assert_eq!(count, 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn deleting_an_archived_card_parked_after_column_deletion_is_reversible() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let create = add(&s, 0, "a").await;
    let column = create["action"]["columnId"].as_str().unwrap();
    checked(&s, with(s.owner(), &create), 200).await;
    for action in [
        json!({"type":"ARCHIVE_CARD","cardId":"a","at":1}),
        json!({"type":"DELETE_COLUMN","columnId":column,"at":1}),
        json!({"type":"DELETE_CARD","cardId":"a","at":1}),
    ] {
        let body = json!({"commandId":action["type"],"action":action});
        checked(&s, with(s.owner(), &body), 200).await;
    }
    let list = format!("boards/{}/deleted", s.board);
    let items = checked(&s, route(s.owner(), Method::GET, &list), 200).await;
    let rows = items["items"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .any(|r| r["type"] == "cards" && r["id"] == "a" && r.get("columnTitle").is_none()));
    assert!(rows
        .iter()
        .any(|r| r["type"] == "columns" && r["id"] == column));
    checked(
        &s,
        route(s.owner(), Method::POST, &format!("{list}/cards/a/restore")),
        200,
    )
    .await;
    let parked = sqlx::query_scalar::<_,bool>(
        "SELECT deletedAt IS NULL AND archivedAt IS NOT NULL AND columnId='orphan:'||? FROM Card WHERE id='a'"
    ).bind(&s.board).fetch_one(db).await?;
    assert!(parked);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn restoring_retains_comment_text_but_never_revives_retired_inline_media() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    checked(&s, with(s.owner(), &add(&s, 0, "a").await), 200).await;
    let file = upload_text(&s, "?inline=1").await;
    let live = upload_text(&s, "").await;
    let text=format!("Notes [inline](/api/v1/attachments/{file}/content) [live](/api/v1/attachments/{live}/content)");
    let post = with(
        route(s.owner(), Method::POST, "cards/a/comments"),
        &json!({"text":text,"commandId":"linked"}),
    );
    checked(&s, post, 201).await;
    let before =
        sqlx::query_as::<_, (String, i64)>("SELECT text,createdAt FROM Comment WHERE id='linked'")
            .fetch_one(db)
            .await?;
    checked(&s, route(s.owner(), Method::DELETE, "comments/linked"), 200).await;
    let restore = format!("boards/{}/deleted/comments/linked/restore", s.board);
    let response = checked(&s, route(s.owner(), Method::POST, &restore), 200).await;
    assert_eq!(
        response,
        json!({"status":"ok","unavailableAttachmentIds":[file]})
    );
    let after = sqlx::query_as::<_, (String, i64)>(
        "SELECT text,createdAt FROM Comment WHERE id='linked' AND deletedAt IS NULL",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(after, before);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT deletedAt IS NOT NULL FROM Attachment WHERE id=?")
            .bind(file)
            .fetch_one(db)
            .await?
    );
    s.close().await;
    Ok(())
}
