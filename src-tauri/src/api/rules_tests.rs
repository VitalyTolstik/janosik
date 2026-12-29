use super::{
    access_tests::{value, Site},
    create_tests::{add, with},
};
use axum::{body::Body, http::Method};
use serde_json::{json, Value};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

async fn post(s: &Site, agent: bool, key: &str, mut action: Value, status: u16) -> Value {
    action["at"] = json!(100);
    let req = if agent { s.agent() } else { s.owner() };
    let response = s
        .send(with(req, &json!({"commandId":key,"action":action})))
        .await;
    let actual = response.status();
    let data = value(response).await;
    assert_eq!(actual, status, "{key}: {data}");
    data
}

async fn get(s: &Site, path: &str, status: u16) -> Value {
    let mut req = s.agent();
    *req.uri_mut() = format!("/api/v1/boards/{}/{}", s.board, path)
        .parse()
        .unwrap();
    *req.method_mut() = Method::GET;
    *req.body_mut() = Body::empty();
    let response = s.send(req).await;
    assert_eq!(response.status(), status, "{path}");
    value(response).await
}

fn block(id: &str, source: &str, target: &str) -> Value {
    json!({"type":"ADD_CARD_LINK","cardId":source,"linkId":id,"targetCardId":target,"linkType":"blocks"})
}

async fn graph_state(s: &Site) -> Result<(i64, i64, i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT commandSeq, (SELECT count(*) FROM Command),
           (SELECT count(*) FROM CardLink WHERE deletedAt IS NULL),
           (SELECT count(*) FROM AgentRun) FROM DesktopProfile",
    )
    .fetch_one(&s.profile.pool)
    .await
}

#[tokio::test]
async fn block_graph_is_acyclic_idempotent_and_resolves_unloaded_keys() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    for id in ["a", "b", "c"] {
        assert_eq!(
            s.send(with(s.owner(), &add(&s, 0, id).await))
                .await
                .status(),
            200
        );
    }
    assert_eq!(
        get(&s, "cards/by-key/jan-002", 200).await,
        json!({"cardId":"b"})
    );
    get(&s, "cards/by-key/JAN-2", 404).await;
    get(&s, "cards/by-key/JAN-000", 404).await;
    let edge = block("ab", "a", "b");
    let first = post(&s, false, "first", edge.clone(), 200).await;
    assert_eq!(first["versions"]["card:a"], 2);
    assert!(first["versions"].get("card:b").is_none());
    assert_eq!(post(&s, false, "first", edge.clone(), 200).await, first);
    post(&s, false, "next", block("bc", "b", "c"), 200).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(&s.profile.pool)
        .await?;
    let before = graph_state(&s).await?;
    for (name, agent, cmd) in [
        ("back", true, block("ba", "b", "a")),
        ("cycle", false, block("ca", "c", "a")),
    ] {
        for _ in 0..2 {
            let err = post(&s, agent, name, cmd.clone(), 409).await;
            assert_eq!(err["code"], "link_cycle");
            assert_eq!(err["field"], "action.targetCardId");
            assert_eq!(graph_state(&s).await?, before);
        }
    }
    for (name, cmd) in [
        ("self", block("aa", "a", "a")),
        (
            "other-kind",
            json!({"linkType":"duplicates","linkId":"dup","cardId":"a","targetCardId":"b","type":"ADD_CARD_LINK"}),
        ),
    ] {
        assert_eq!(post(&s, false, name, cmd, 200).await["versions"], json!({}));
    }
    assert_eq!(
        post(&s, false, "hijack", block("ab", "c", "b"), 409).await["code"],
        "id_conflict"
    );
    let second = get(&s, "cards/b", 200).await;
    assert_eq!(second["blocked"], true);
    assert_eq!(second["linkCount"], 2);
    assert_eq!(second["incomingLinks"][0]["id"], "ab");
    post(
        &s,
        false,
        "archive",
        json!({"type":"ARCHIVE_CARD","cardId":"a"}),
        200,
    )
    .await;
    assert_eq!(get(&s, "cards/b", 200).await["blocked"], false);
    let before = graph_state(&s).await?;
    assert_eq!(
        post(&s, false, "cycle-archived", block("ca", "c", "a"), 409).await["code"],
        "link_cycle"
    );
    assert_eq!(graph_state(&s).await?, before);
    post(
        &s,
        false,
        "unarchive",
        json!({"type":"UNARCHIVE_CARD","cardId":"a"}),
        200,
    )
    .await;
    assert_eq!(get(&s, "cards/b", 200).await["blocked"], true);
    let mut remove = edge.clone();
    remove["type"] = json!("REMOVE_CARD_LINK");
    post(&s, false, "remove", remove, 200).await;
    assert_eq!(get(&s, "cards/b", 200).await["blocked"], false);
    post(&s, false, "revive", edge, 200).await;
    assert_eq!(get(&s, "cards/b", 200).await["blocked"], true);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM CardLink")
            .fetch_one(&s.profile.pool)
            .await?,
        2
    );
    post(
        &s,
        false,
        "delete",
        json!({"type":"DELETE_CARD","cardId":"b"}),
        200,
    )
    .await;
    get(&s, "cards/by-key/JAN-002", 404).await;
    let first = get(&s, "cards/a", 200).await;
    assert_eq!(first["linkCount"], 0);
    assert_eq!(first["card"]["links"][0]["targetCardId"], "b");
    assert_eq!(get(&s, "cards/c", 200).await["blocked"], false);
    Ok(())
}

#[tokio::test]
async fn cap_rejects_only_new_pairs_and_cross_board_references_never_leak() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    assert_eq!(
        s.send(with(s.owner(), &add(&s, 0, "a").await))
            .await
            .status(),
        200
    );
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',1);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('elsewhere','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,issueKey,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','elsewhere','Other','OUT-001',0,1,'[]','[]');
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<51)
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
          SELECT 'k'||i,columnId,'Card',i,1,'[]','[]' FROM n,Card WHERE Card.id='a';
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type,position)
          SELECT 'l'||k.id,c.boardId,'a',k.id,'blocks',1000+k.rowid
          FROM Card k JOIN [Column] c ON c.id=k.columnId WHERE k.id LIKE 'k%' AND k.id<>'k51';",
    )
    .execute(db)
    .await?;
    get(&s, "cards/by-key/OUT-001", 404).await;
    assert_eq!(
        post(&s, false, "foreign", block("foreign", "a", "foreign"), 200).await["versions"],
        json!({})
    );
    assert_eq!(
        post(&s, false, "again", block("duplicate", "a", "k1"), 200).await["versions"],
        json!({})
    );
    let mut new = block("new", "a", "k51");
    new["inverse"] = json!(true);
    assert_eq!(
        post(&s, false, "one-more", new.clone(), 409).await["conflict"],
        "wip"
    );
    let mut remove = block("lk1", "a", "k1");
    remove["type"] = json!("REMOVE_CARD_LINK");
    post(&s, false, "delete", remove, 200).await;
    post(&s, false, "one-more", new, 200).await;
    assert_eq!(sqlx::query_as::<_,(i64,i64,i64)>("SELECT count(DISTINCT position),min(position),max(position) FROM CardLink WHERE deletedAt IS NULL").fetch_one(db).await?,(50,0,49));
    Ok(())
}

#[tokio::test]
async fn workflow_changes_and_metadata_deletes_require_the_right_grant() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let db = &s.profile.pool;
    let card = add(&s, 0, "card").await;
    let col = &card["action"]["columnId"];
    assert_eq!(s.send(with(s.owner(), &card)).await.status(), 200);
    let workflow = json!({"type":"SET_BOARD_WORKFLOW","workflow":{"schemaVersion":1,"enabled":false,"transitions":[],"doneColumnIds":[col]}});
    let policy =
        json!({"schemaVersion":1,"destructive":"approval","requireApprovalFor":["move_to_done"]});
    sqlx::query("UPDATE Board SET agentPolicy=?")
        .bind(sqlx::types::Json(policy))
        .execute(db)
        .await?;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker'")
        .execute(db)
        .await?;
    assert_eq!(
        post(&s, true, "change", workflow.clone(), 403).await["code"],
        "scope_denied"
    );
    assert_eq!(
        post(
            &s,
            true,
            "del-epic",
            json!({"type":"DELETE_EPIC","epicId":"epic"}),
            403
        )
        .await["code"],
        "scope_denied"
    );
    for action in [
        json!({"type":"DELETE_LABEL","labelId":"label"}),
        json!({"type":"DELETE_CHECKLIST","cardId":"card","checklistId":"list"}),
        json!({"type":"DELETE_CHECKLIST_ITEM","cardId":"card","checklistId":"list","itemId":"item"}),
    ] {
        assert_eq!(
            post(&s, true, "delete", action, 409).await["code"],
            "approval_required"
        );
    }
    sqlx::query("UPDATE ApiToken SET scopePreset='admin'")
        .execute(db)
        .await?;
    // Only the post-mutation guard catches promotion of a populated column.
    assert_eq!(
        post(&s, true, "change", workflow.clone(), 409).await["code"],
        "approval_required"
    );
    let raw: String = sqlx::query_scalar("SELECT workflow FROM Board")
        .fetch_one(db)
        .await?;
    assert_ne!(
        serde_json::from_str::<Value>(&raw)?["doneColumnIds"][0],
        *col
    );
    sqlx::query("UPDATE ApiToken SET trustedCi=1")
        .execute(db)
        .await?;
    assert_eq!(post(&s, true, "change", workflow, 200).await["seq"], 2);
    let restore = json!({"type":"RESTORE_LABEL","index":0,"label":{"id":"label","name":"Design","color":"brand"},"inverse":true});
    assert_eq!(
        post(&s, true, "restore", restore, 403).await["code"],
        "scope_denied"
    );
    assert_eq!(
        post(
            &s,
            false,
            "wip",
            json!({"type":"SET_COLUMN_WIP_LIMIT","columnId":col,"wipLimit":100}),
            400
        )
        .await["field"],
        "action.wipLimit"
    );
    post(
        &s,
        false,
        "wip",
        json!({"type":"SET_COLUMN_WIP_LIMIT","columnId":col,"wipLimit":1}),
        200,
    )
    .await;
    assert_eq!(
        s.send(with(s.owner(), &add(&s, 0, "too-many").await))
            .await
            .status(),
        409
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT commandSeq FROM DesktopProfile")
            .fetch_one(db)
            .await?,
        3
    );
    Ok(())
}
