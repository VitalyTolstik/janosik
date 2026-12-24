use crate::api::access_tests::{value, Site};
use axum::{
    body::Body,
    http::{header::*, Method, Request},
};
use serde_json::json;
use tempfile::tempdir;

type Test = Result<(), Box<dyn std::error::Error>>;

#[tokio::test]
async fn card_summary_plan_starts_from_the_page_and_probes_related_rows_by_card() -> Test {
    use sqlx::Row;
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let rows = sqlx::query(concat!(
        "EXPLAIN QUERY PLAN ",
        include_str!("../../../queries/card_summaries.sql")
    ))
    .bind(&site.board)
    .bind("[\"first\",\"second\"]")
    .bind("[]")
    .fetch_all(&site.profile.pool)
    .await?;
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>(3))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(plan.starts_with("SCAN selected"), "{plan}");
    assert!(
        plan.lines()
            .any(|line| line.starts_with("SEARCH k ") && line.contains("(id=?")),
        "{plan}"
    );
    for key in [
        "Checklist_cardId_position_idx",
        "ChecklistItem_checklistId_position_idx",
        "CardLink_fromCardId_position_idx",
        "CardLink_toCardId_idx",
    ] {
        assert!(plan.contains(key), "{plan}");
    }
    site.close().await;
    Ok(())
}

pub(super) fn get(mut request: Request<Body>, route: &str) -> Request<Body> {
    *request.uri_mut() = format!("/api/v1/{route}").parse().unwrap();
    *request.method_mut() = Method::GET;
    *request.body_mut() = Body::empty();
    request
}

#[tokio::test]
async fn fresh_profile_has_an_owner_and_a_complete_first_summary() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let language = crate::locale::system_language();
    let (name, title, columns) = if language == "ru" {
        ("Владелец", "Моя доска", ["План", "В работе", "Готово"])
    } else {
        ("Owner", "My board", ["To do", "In progress", "Done"])
    };
    let mut config = get(site.owner(), "auth/config");
    config.headers_mut().remove(AUTHORIZATION);
    let flags = value(site.send(config).await).await;
    assert_eq!(flags["allowRegistration"], false);
    assert_eq!(flags["allowPublicShares"], false);
    let owner = value(site.send(get(site.owner(), "auth/me")).await).await;
    assert_eq!(owner["id"], site.profile.owner_id());
    assert_eq!(owner["locale"], language);
    assert_eq!(owner["displayName"], name);
    assert!(owner["token"].is_null());
    let boards = value(site.send(get(site.owner(), "boards")).await).await;
    assert_eq!(
        boards,
        json!([{"id":site.board,"title":title,"role":"ADMIN","counters":{"cards":0,"columns":3}}])
    );
    let path = format!("boards/{}/summary?limit=50", site.board);
    let response = site.send(get(site.owner(), &path)).await;
    assert_eq!(response.status(), 200);
    let tag = response.headers()[ETAG].clone();
    let data = value(response).await;
    assert_eq!(data["readModel"], "v1");
    assert_eq!(data["board"]["cardKeyPrefix"], "JAN");
    assert_eq!(data["atSeq"], 0);
    for (position, title) in columns.into_iter().enumerate() {
        assert_eq!(data["columns"][position]["title"], title);
    }
    assert_eq!(
        data["board"]["workflow"]["doneColumnIds"][0],
        data["columns"][2]["id"]
    );
    let mut cached = get(site.owner(), &path);
    cached.headers_mut().insert(IF_NONE_MATCH, tag.clone());
    let fresh = site.send(cached).await;
    assert_eq!(fresh.status(), 304);
    assert_eq!(fresh.headers()["x-board-seq"], "0");
    assert_eq!(site.send(site.owner()).await.status(), 200);
    let mut stale = get(site.owner(), &path);
    stale.headers_mut().insert(IF_NONE_MATCH, tag);
    let changed = site.send(stale).await;
    assert_eq!(changed.status(), 200);
    assert_eq!(changed.headers()["x-board-seq"], "1");
    assert_eq!(value(changed).await["board"]["title"], "Test");
    for path in ["admin", "auth/refresh", "agent-diagnostics/logs", "unknown"] {
        assert_eq!(site.send(get(site.owner(), path)).await.status(), 404);
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn scoped_identity_and_board_reads_never_return_foreign_rows_or_secrets() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('other','Other',2),('gone','Gone',1);
         UPDATE Board SET deletedAt=1 WHERE id='gone';
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('outside','other','Outside',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','outside','Other card',0,1,'[]','[]')"
    ).execute(&site.profile.pool).await?;
    let who = value(site.send(get(site.agent(), "auth/me")).await).await;
    assert_eq!(who["token"]["effectiveTokenScope"], "observer");
    assert_eq!(who["token"]["journalRead"], false);
    assert!(!who.to_string().contains("tokenHash"));
    let list = value(site.send(get(site.agent(), "boards")).await).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], site.board);
    assert_eq!(
        value(site.send(get(site.owner(), "boards")).await)
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let route = format!("boards/{}/summary", site.board);
    assert_eq!(site.send(get(site.agent(), &route)).await.status(), 200);
    assert_eq!(
        site.send(get(site.agent(), "boards/other/summary"))
            .await
            .status(),
        403
    );
    assert_eq!(
        site.send(get(site.owner(), "boards/gone/summary"))
            .await
            .status(),
        404
    );
    let foreign = format!("boards/{}/cards?columnId=outside", site.board);
    assert_eq!(site.send(get(site.agent(), &foreign)).await.status(), 404);
    let foreign_card = format!("boards/{}/cards/foreign", site.board);
    assert_eq!(
        site.send(get(site.agent(), &foreign_card)).await.status(),
        404
    );
    assert_eq!(
        site.send(get(site.agent(), "boards/other/cards/foreign"))
            .await
            .status(),
        403
    );
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn visible_cards_have_bounded_pages_and_scoped_cursors_with_ties() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let db = &site.profile.pool;
    sqlx::raw_sql(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<14)
         INSERT INTO Card(id,columnId,title,description,position,updatedAt,archivedAt,deletedAt,acceptanceCriteria,definitionOfDone)
           SELECT printf('k%02d',i),c.id,'Card','private body',1,1,
             CASE WHEN i>6 THEN 42 END,CASE WHEN i>12 THEN 1 END,'[]','[]' FROM n,[Column] c WHERE c.position=0;
         INSERT INTO Checklist(id,cardId,title,position) VALUES('list','k01','test',1);
         INSERT INTO ChecklistItem(id,checklistId,text,done,position) VALUES('item','list','done',1,0);
         INSERT INTO Label(id,boardId,name,color,position) SELECT 'lbl',id,'Label','rose',0 FROM Board;
         INSERT INTO CardLabel(cardId,labelId,position) VALUES('k01','lbl',0);
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type,position)
           SELECT 'link',id,'k02','k01','blocks',1 FROM Board;"
    ).execute(db).await?;
    let root = format!("boards/{}", site.board);
    let res = site
        .send(get(site.owner(), &format!("{root}/summary?limit=2")))
        .await;
    assert_eq!(res.status(), 200);
    let data = value(res).await;
    assert!(!data.to_string().contains("private body"));
    let col = &data["columns"][0];
    assert_eq!(col["count"], 6);
    assert_eq!(col["archivedCount"], 6);
    assert_eq!(col["cards"].as_array().unwrap().len(), 2);
    assert_eq!(col["cardIds"].as_array().unwrap().len(), 6);
    let first = &col["cards"][0];
    assert_eq!(first["id"], "k01");
    assert_eq!(first["checklistDoneCount"], 1);
    assert_eq!(first["labelIds"], json!(["lbl"]));
    assert_eq!(first["linkCount"], 1);
    assert_eq!(first["blocked"], true);
    let detail_path = format!("{root}/cards/k01");
    let full = site.send(get(site.agent(), &detail_path)).await;
    assert_eq!(full.status(), 200);
    let tag = full.headers()[ETAG].clone();
    let detail = value(full).await;
    assert_eq!(detail["card"]["description"], "private body");
    assert_eq!(detail["card"]["labelIds"], json!(["lbl"]));
    assert_eq!(detail["card"]["checklists"][0]["items"][0]["done"], true);
    assert_eq!(detail["columnId"], col["id"]);
    assert_eq!(detail["seq"], data["seq"]);
    assert_eq!(detail["version"], first["version"]);
    assert_eq!(detail["blocked"], true);
    assert_eq!(detail["incomingLinks"][0]["fromCardId"], "k02");
    assert_eq!(detail["incomingLinks"][0]["fromArchived"], false);
    let mut cached = get(site.owner(), &detail_path);
    cached.headers_mut().insert(IF_NONE_MATCH, tag);
    assert_eq!(site.send(cached).await.status(), 304);
    let source = value(
        site.send(get(site.owner(), &format!("{root}/cards/k02")))
            .await,
    )
    .await;
    assert_eq!(source["card"]["links"][0]["targetCardId"], "k01");
    let batch = value(
        site.send(get(
            site.agent(),
            &format!("{root}/cards?ids=k02%2Ck01%2Ck02&detail=full"),
        ))
        .await,
    )
    .await;
    assert_eq!(batch["cards"], json!([source, detail]));
    assert_eq!(batch["seq"], data["seq"]);
    assert_eq!(batch["aggregateRevision"], data["aggregateRevision"]);
    for (query, status) in [
        ("ids=k01&detail=summary".to_owned(), 400),
        ("ids=k01&detail=full&archived=1".to_owned(), 400),
        ("ids=k01,,k02&detail=full".to_owned(), 400),
        ("ids=k01,k14&detail=full".to_owned(), 404),
        (
            format!("ids={}&detail=full", vec!["k01"; 51].join(",")),
            400,
        ),
    ] {
        assert_eq!(
            site.send(get(site.owner(), &format!("{root}/cards?{query}")))
                .await
                .status(),
            status
        );
    }
    assert_eq!(
        site.send(get(site.owner(), &format!("{root}/cards/k14")))
            .await
            .status(),
        404
    );
    assert_eq!(data["archivedCards"][0]["id"], "k12");
    let next = col["nextCursor"].as_str().unwrap();
    let archived = data["archivedNextCursor"].as_str().unwrap();
    let column = col["id"].as_str().unwrap();
    for (selector, cursor, expected) in [
        (format!("columnId={column}"), next, "k03"),
        ("archived=1".into(), archived, "k10"),
    ] {
        let route = format!("{root}/cards?{selector}&cursor={cursor}&limit=100");
        let page = value(site.send(get(site.owner(), &route)).await).await;
        assert_eq!(page["total"], 6);
        assert_eq!(page["cards"][0]["id"], expected);
        assert_eq!(page["cards"].as_array().unwrap().len(), 4);
        assert_eq!(page["hasMore"], false);
    }
    for query in [
        "archived=1&cursor=%%%".to_owned(),
        format!("columnId={column}&cursor={archived}"),
        format!("archived=1&cursor={next}"),
        format!("columnId={column}&archived=1"),
    ] {
        assert_eq!(
            site.send(get(site.owner(), &format!("{root}/cards?{query}")))
                .await
                .status(),
            400
        );
    }
    site.close().await;
    Ok(())
}

#[tokio::test]
async fn list_and_detail_agree_on_hidden_links_and_default_done_column() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::raw_sql(
        "UPDATE Board SET workflow=NULL;
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT CASE position WHEN 0 THEN 'focus' WHEN 1 THEN 'deleted' ELSE 'done' END,
           id,'Card',0,1,'[]','[]' FROM [Column];
         UPDATE Card SET deletedAt=1 WHERE id='deleted';
         INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('away','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','away','Other card',0,1,'[]','[]');
         INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type,position)
           SELECT 'a',id,'done','focus','blocks',0 FROM Board WHERE id<>'outside'
           UNION ALL SELECT 'b',id,'focus','deleted','relates_to',1 FROM Board WHERE id<>'outside'
           UNION ALL SELECT 'c',id,'foreign','focus','blocks',2 FROM Board WHERE id<>'outside';"
    ).execute(&site.profile.pool).await?;
    let root = format!("boards/{}", site.board);
    let list = value(
        site.send(get(site.agent(), &format!("{root}/summary")))
            .await,
    )
    .await;
    let summary = &list["columns"][0]["cards"][0];
    let detail = value(
        site.send(get(site.agent(), &format!("{root}/cards/focus")))
            .await,
    )
    .await;
    for record in [summary, &detail] {
        assert_eq!(record["blocked"], false);
        assert_eq!(record["linkCount"], 1);
    }
    assert_eq!(detail["incomingLinks"].as_array().unwrap().len(), 1);
    assert_eq!(detail["incomingLinks"][0]["fromDone"], true);
    assert!(!detail.to_string().contains("foreign"));
    site.close().await;
    Ok(())
}
