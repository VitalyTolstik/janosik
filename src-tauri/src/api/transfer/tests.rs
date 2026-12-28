use super::*;
use crate::api::{
    access_tests::Site,
    create_tests::{add, with},
};
use axum::{
    body::to_bytes,
    http::{Method, Request as HttpRequest},
};
use tempfile::tempdir;
type Test = Result<(), Box<dyn std::error::Error>>;

fn files(s: &Site) -> usize {
    std::fs::read_dir(s.profile.root().join("uploads"))
        .unwrap()
        .count()
}

// Valid framing and checksum must never stand in for validation of the
// manifest, declared length or media content.
fn repack(bytes: &[u8], change: impl FnOnce(&mut Value)) -> Vec<u8> {
    let len = u64::from_be_bytes(bytes[8..16].try_into().unwrap()) as usize;
    let mut manifest: Value = serde_json::from_slice(&bytes[16..16 + len]).unwrap();
    assert!(manifest["attachments"][0].get("storedName").is_none());
    assert!(manifest["attachments"][0].get("thumbnailName").is_none());
    change(&mut manifest);
    let header = serde_json::to_vec(&manifest).unwrap();
    let mut copy = bytes[..8].to_vec();
    copy.extend_from_slice(&(header.len() as u64).to_be_bytes());
    copy.extend_from_slice(&header);
    copy.extend_from_slice(&bytes[16 + len..bytes.len() - 32]);
    copy.extend_from_slice(&Sha256::digest(&copy));
    copy
}

#[tokio::test]
async fn native_save_writes_both_importable_formats_without_overwriting_profile_files() -> Test {
    let profile = tempdir()?;
    let destination = tempdir()?;
    let s = Site::new(profile.path()).await;
    data(
        s.send(with(s.owner(), &add(&s, 0, "native-file-card").await))
            .await,
        200,
    )
    .await;
    let mut upload = s.owner();
    *upload.uri_mut() = "/api/v1/cards/native-file-card/attachments".parse()?;
    upload.headers_mut().insert(
        header::CONTENT_TYPE,
        "multipart/form-data; boundary=TEST".parse()?,
    );
    *upload.body_mut() = Body::from(concat!(
        "--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\n",
        "Content-Type: text/plain\r\n\r\nlocal notes\r\n--TEST--\r\n"
    ));
    data(s.send(upload).await, 201).await;

    for (local, name, key) in [
        (true, "board.janosik", "save-archive"),
        (false, "board.json", "save-json"),
    ] {
        let target = destination.path().join(name);
        native::persist_export(s.profile.clone(), &s.board, &target, local)
            .await
            .unwrap();
        let bytes = std::fs::read(&target)?;
        let imported = data(s.send(submit(s.owner(), bytes, local, key)).await, 201).await;
        assert_eq!(
            imported[0]["columns"][0]["cardIds"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(files(&s), 2);
    }
    let protected = s.profile.root().join("protected.json");
    std::fs::write(&protected, "before")?;
    assert!(matches!(
        native::persist_export(s.profile.clone(), &s.board, &protected, false).await,
        Err(SaveError::Unavailable)
    ));
    assert_eq!(std::fs::read_to_string(protected)?, "before");

    let missing_parent = destination.path().join("missing/board.json");
    assert!(
        native::persist_export(s.profile.clone(), &s.board, &missing_parent, false)
            .await
            .is_err()
    );
    assert!(!missing_parent.exists());
    assert_eq!(std::fs::read_dir(destination.path())?.count(), 2);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn local_copy_checks_integrity_rolls_back_media_and_reopens_new_ids() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    data(s.send(with(s.owner(), &add(&s, 0, "a").await)).await, 200).await;
    let mut upload = s.owner();
    *upload.uri_mut() = "/api/v1/cards/a/attachments?description=1".parse()?;
    upload.headers_mut().insert(
        header::CONTENT_TYPE,
        "multipart/form-data; boundary=TEST".parse()?,
    );
    *upload.body_mut() = Body::from(concat!(
        "--TEST\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\n",
        "Content-Type: text/plain\r\n\r\nlocal notes\r\n--TEST--\r\n"
    ));
    let old = data(s.send(upload).await, 201).await;
    let url = format!(
        "/api/v1/attachments/{}/content",
        old["id"].as_str().unwrap()
    );
    let examples = format!(
        "https://example.org/attachments/123/content\n[remote](https://example.org{url})\n\
         `пример 🙂 {url}`\n```md\n[code]({url})\n[@Test](https://janosik.invalid/mention/test)\n```\n\
         > ~~~\n> {url}\n> ~~~\n{url}-suffix"
    );
    let description = |target: &str| format!("{examples}\n[notes]({target})");
    let edit = json!({"commandId":"write","action":{"type":"UPDATE_CARD","cardId":"a","at":1,
        "description":description(&url)}});
    data(s.send(with(s.owner(), &edit)).await, 200).await;
    let db = &s.profile.pool;
    sqlx::query("INSERT INTO Comment(id,cardId,authorId,text,updatedAt) VALUES('reply','a',?,?,1)")
        .bind(s.profile.owner_id())
        .bind(format!("{examples}\n{url}"))
        .execute(db)
        .await?;
    let response = s.send(export_request(&s, s.owner(), true)).await;
    assert_eq!(response.status(), 200);
    // The slot lasts until response consumption, not just snapshot creation.
    assert_eq!(
        s.send(export_request(&s, s.owner(), true)).await.status(),
        503
    );
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await?.to_vec();
    let count = files(&s);
    let mut broken = bytes.clone();
    broken[20] ^= 1;
    data(
        s.send(submit(s.owner(), broken, true, "import-01")).await,
        400,
    )
    .await;
    assert_eq!(files(&s), count);
    for (field, value) in [
        ("storedName", json!("../../janosik.db")),
        ("fileName", json!("D:\\secrets\\private.txt")),
        ("id", json!("../relative")),
        ("sizeBytes", json!(1)),
        ("mimeType", json!("image/png")),
    ] {
        let changed = repack(&bytes, |manifest| manifest["attachments"][0][field] = value);
        let res = s.send(submit(s.owner(), changed, true, "import-01")).await;
        assert_eq!(res.status(), 400, "{field}");
        assert_eq!(files(&s), count);
    }
    sqlx::query("CREATE TRIGGER reject_attachment BEFORE INSERT ON Attachment BEGIN SELECT raise(ABORT,'test'); END")
        .execute(db).await?;
    data(
        s.send(submit(s.owner(), bytes.clone(), true, "import-01"))
            .await,
        500,
    )
    .await;
    sqlx::query("DROP TRIGGER reject_attachment")
        .execute(db)
        .await?;
    assert_eq!(files(&s), count);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Board")
            .fetch_one(db)
            .await?,
        1
    );
    let result = data(
        s.send(submit(s.owner(), bytes.clone(), true, "import-01"))
            .await,
        201,
    )
    .await;
    let replay = data(
        s.send(submit(s.owner(), bytes, true, "import-01")).await,
        201,
    )
    .await;
    assert_eq!(replay, result);
    assert_eq!(files(&s), count + 1);
    let board = result[0]["id"].as_str().unwrap();
    let card = result[0]["columns"][0]["cardIds"][0].as_str().unwrap();
    let new = sqlx::query_scalar::<_, String>(
        "SELECT id FROM Attachment WHERE boardId=? AND cardId=? AND descriptionDetached=0",
    )
    .bind(board)
    .bind(card)
    .fetch_one(db)
    .await?;
    let endpoint = format!("/api/v1/attachments/{new}/content");
    assert_ne!(url, endpoint);
    assert_eq!(
        result[0]["cards"][card]["description"],
        description(&endpoint)
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT text FROM Comment WHERE cardId=?")
            .bind(card)
            .fetch_one(db)
            .await?,
        format!("{examples}\n{endpoint}")
    );
    let json_copy = round_trip(&s, false, "mixed-links-json").await?;
    let copied = json_copy["columns"][0]["cardIds"][0].as_str().unwrap();
    assert_eq!(
        json_copy["cards"][copied]["description"],
        description("/api/v1/attachments/unavailable")
    );
    s.close().await;
    let s = Site::reopen(root.path()).await;
    let mut get = s.owner();
    *get.method_mut() = Method::GET;
    *get.uri_mut() = endpoint.parse()?;
    *get.body_mut() = Body::empty();
    let response = s.send(get).await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        to_bytes(response.into_body(), 1024).await?.as_ref(),
        b"local notes"
    );
    s.close().await;
    Ok(())
}

fn export_request(s: &Site, mut req: HttpRequest<Body>, local: bool) -> HttpRequest<Body> {
    *req.uri_mut() = format!(
        "/api/v1/boards/{}/export{}",
        s.board,
        if local { "?attachments=1" } else { "" }
    )
    .parse()
    .unwrap();
    *req.method_mut() = Method::GET;
    *req.body_mut() = Body::empty();
    req
}

fn submit(mut req: HttpRequest<Body>, body: Vec<u8>, local: bool, key: &str) -> HttpRequest<Body> {
    *req.uri_mut() = "/api/v1/boards/import".parse().unwrap();
    if local {
        req.headers_mut().insert(
            header::CONTENT_TYPE,
            "application/octet-stream".parse().unwrap(),
        );
    }
    req.headers_mut()
        .insert("idempotency-key", key.parse().unwrap());
    *req.body_mut() = Body::from(body);
    req
}

async fn data(res: Response, status: u16) -> Value {
    let code = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(code, status, "{value}");
    value
}

async fn round_trip(s: &Site, local: bool, key: &str) -> Result<Value, Box<dyn std::error::Error>> {
    let exported = s.send(export_request(s, s.owner(), local)).await;
    assert_eq!(exported.status(), 200);
    let bytes = to_bytes(exported.into_body(), 1024 * 1024).await?;
    let imported = s.send(submit(s.owner(), bytes.to_vec(), local, key)).await;
    Ok(data(imported, 201).await[0].take())
}

#[tokio::test]
async fn both_formats_preserve_restored_epics_above_the_creation_limit() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    let db = &s.profile.pool;
    sqlx::query(
        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
         INSERT INTO Epic(id,boardId,title,issueNumber,position,updatedAt,deletedAt)
           SELECT 'e'||i,?,iif(i=1,'Restored','Title'),i,i-1,1,iif(i=1,2,NULL) FROM n",
    )
    .bind(&s.board)
    .execute(db)
    .await?;
    sqlx::query("UPDATE Board SET lastEpicNumber=201 WHERE id=?")
        .bind(&s.board)
        .execute(db)
        .await?;
    let restore = json!({"commandId":"restore-epic","action":{"type":"RESTORE_EPIC","at":3,
        "epic":{"id":"e1","title":"Stale","color":"rose","status":"active",
            "position":0,"createdAt":0,"updatedAt":1},"index":0,"inverse":true}});
    data(s.send(with(s.owner(), &restore)).await, 200).await;
    for (local, key) in [(false, "many-epics-json"), (true, "many-epics-local")] {
        let board = round_trip(&s, local, key).await?;
        let epics = board["epics"].as_array().unwrap();
        assert_eq!(epics.len(), 201);
        assert!(epics
            .iter()
            .any(|e| e["title"] == "Restored" && e["id"] != "e1"));
        assert_eq!(epics[200]["issueNumber"], 201);
    }
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn insufficient_disk_returns_the_required_space_without_writing() {
    assert!(shortfall(RESERVE + 1, 1).is_none());
    let result = data(shortfall(RESERVE, 1).unwrap(), 507).await;
    assert_eq!(result["availableBytes"], RESERVE);
    assert_eq!(result["requiredBytes"], RESERVE + 1);
}

async fn import_counts(s: &Site) -> [i64; 10] {
    let (
        boards,
        columns,
        cards,
        labels,
        epics,
        namespaces,
        commands,
        comments,
        attachments,
        receipts,
    ) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM Board), (SELECT count(*) FROM [Column]),
                (SELECT count(*) FROM Card), (SELECT count(*) FROM Label),
                (SELECT count(*) FROM Epic), (SELECT count(*) FROM BoardCardKeyNamespace),
                (SELECT count(*) FROM Command), (SELECT count(*) FROM Comment),
                (SELECT count(*) FROM Attachment),
                (SELECT count(*) FROM IdempotencyRecord)",
    )
    .fetch_one(&s.profile.pool)
    .await
    .unwrap();
    [
        boards,
        columns,
        cards,
        labels,
        epics,
        namespaces,
        commands,
        comments,
        attachments,
        receipts,
    ]
}

#[tokio::test]
async fn dry_run_previews_json_without_writing_and_keeps_real_import_idempotent() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    data(s.send(with(s.owner(), &add(&s, 0, "a").await)).await, 200).await;
    let mut envelope = data(s.send(export_request(&s, s.owner(), false)).await, 200).await;
    let board = &mut envelope["boards"][0];
    board["labels"] = json!([{"id":"label","name":"Waiting","color":"blue"}]);
    board["epics"] = json!([{"id":"epic","title":"Launch","color":"rose","status":"active",
        "position":0,"createdAt":1,"updatedAt":1}]);
    let raw = serde_json::to_vec(&envelope)?;
    let key = "preview-0001";
    let archive_response = s.send(export_request(&s, s.owner(), true)).await;
    assert_eq!(archive_response.status(), 200);
    let archive = to_bytes(archive_response.into_body(), 1024 * 1024)
        .await?
        .to_vec();
    let counts = import_counts(&s).await;
    let uploaded = files(&s);
    let with_query = |req, query, body, local, key| {
        let mut req = submit(req, body, local, key);
        *req.uri_mut() = format!("/api/v1/boards/import?{query}").parse().unwrap();
        req
    };
    let summary = json!({"boards":1,"cards":1,"columns":3,"labels":1,"epics":1,"withinLimit":true});
    for query in ["dryRun=1", "dryRun=true"] {
        let response = s
            .send(with_query(s.owner(), query, raw.clone(), false, key))
            .await;
        assert_eq!(
            import_counts(&s).await,
            counts,
            "{query}: {}",
            response.status()
        );
        assert_eq!(data(response, 200).await, summary);
    }
    let encoded = serde_json::to_vec(std::str::from_utf8(&raw)?)?;
    assert_eq!(
        data(
            s.send(with_query(s.owner(), "dryRun=1", encoded, false, "x"))
                .await,
            200
        )
        .await,
        summary
    );
    let mut invalid = envelope.clone();
    invalid["boards"][0]["columns"][0]["cardIds"] = json!(["a", "a"]);
    for (query, body, local) in [
        ("dryRun=ture", raw.clone(), false),
        ("dryrun=true", raw.clone(), false),
        ("dryRun=1&dryRun=false", raw.clone(), false),
        ("dryRun=1", b"{}".to_vec(), false),
        ("dryRun=1", serde_json::to_vec(&invalid)?, false),
        ("dryRun=1", archive, true),
    ] {
        data(
            s.send(with_query(s.owner(), query, body, local, key)).await,
            400,
        )
        .await;
    }
    data(
        s.send(with_query(s.agent(), "dryRun=1", raw.clone(), false, key))
            .await,
        403,
    )
    .await;
    assert_eq!(import_counts(&s).await, counts);
    assert_eq!(files(&s), uploaded);

    let imported = data(
        s.send(submit(s.owner(), raw.clone(), false, key)).await,
        201,
    )
    .await;
    for query in ["dryRun=0", "dryRun=false"] {
        let replay = data(
            s.send(with_query(s.owner(), query, raw.clone(), false, key))
                .await,
            201,
        )
        .await;
        assert_eq!(replay, imported);
    }
    assert_eq!(imported.as_array().unwrap().len(), 1);
    assert_ne!(imported[0]["id"], s.board);
    let counts_after = import_counts(&s).await;
    assert_eq!(
        counts_after
            .iter()
            .zip(counts)
            .map(|(new, old)| new - old)
            .collect::<Vec<_>>(),
        [1, 3, 1, 1, 1, 1, 0, 0, 0, 1]
    );
    envelope["boards"][0]["title"] = json!("Another board");
    let other = serde_json::to_vec(&envelope)?;
    assert_eq!(
        data(
            s.send(with_query(s.owner(), "dryRun=1", other.clone(), false, key))
                .await,
            200
        )
        .await,
        summary
    );
    data(s.send(submit(s.owner(), other, false, key)).await, 409).await;
    assert_eq!(import_counts(&s).await, counts_after);
    assert_eq!(files(&s), uploaded);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn import_remaps_ids_and_never_takes_over_authentication_or_claims() -> Test {
    let root = tempdir()?;
    let s = Site::new(root.path()).await;
    let db = &s.profile.pool;
    data(s.send(with(s.owner(), &add(&s, 0, "a").await)).await, 200).await;
    let mut envelope = data(s.send(export_request(&s, s.owner(), false)).await, 200).await;
    let b = &mut envelope["boards"][0];
    b["labels"] = json!([{"id":"label","name":"Waiting","color":"blue"}]);
    b["epics"] = json!([{"id":"epic","title":"Launch","color":"rose","status":"active","position":0,
        "ownerId":"foreign-user","createdAt":1,"updatedAt":1}]);
    b["cards"]["history"] = json!({"id":"history","title":"Archived","createdAt":1,"updatedAt":1,
        "archivedAt":2,"archivedFromColumnId":b["columns"][0]["id"]});
    let card = &mut envelope["boards"][0]["cards"]["a"];
    card["epicId"] = json!("epic");
    card["labelIds"] = json!(["label"]);
    card["checklists"] = json!([{"id":"list","title":"Release","items":[{"id":"ready","text":"Build","done":true}]}]);
    card["links"] = json!([{"id":"link","type":"relates_to","targetCardId":"history"}]);
    card["claimedBy"] = json!("foreign-user");
    card["claimedByTokenId"] = json!("foreign-token");
    card["claimedBySessionId"] = json!("foreign-session");
    card["leaseUntil"] = json!(9_000_000_000_000_i64);
    card["assigneeId"] = json!("foreign-user");
    card["issueKey"] = json!("JAN-001");
    envelope["boards"][0]["apiTokens"] = json!([{"id":"foreign-token"}]);
    envelope["boards"][0]["approvalRequests"] = json!([{"status":"approved"}]);
    let raw = serde_json::to_vec(&envelope)?;
    let result = data(
        s.send(submit(s.owner(), raw.clone(), false, "transfer-0001"))
            .await,
        201,
    )
    .await;
    let board = &result[0];
    assert_ne!(board["id"], s.board);
    let id = board["columns"][0]["cardIds"][0].as_str().unwrap();
    assert_ne!(id, "a");
    let card = &board["cards"][id];
    assert_eq!(card["epicId"], board["epics"][0]["id"]);
    assert_ne!(card["epicId"], "epic");
    assert_eq!(board["epics"][0]["ownerId"], s.profile.owner_id());
    assert_eq!(card["labelIds"][0], board["labels"][0]["id"]);
    assert_ne!(card["labelIds"][0], "label");
    assert_eq!(card["checklists"][0]["items"][0]["done"], true);
    assert_ne!(card["checklists"][0]["items"][0]["id"], "ready");
    let archived = card["links"][0]["targetCardId"].as_str().unwrap();
    assert_ne!(archived, "history");
    assert_eq!(board["cards"][archived]["archivedAt"], 2);
    assert_eq!(
        board["cards"][archived]["archivedFromColumnId"],
        board["columns"][0]["id"]
    );
    assert_eq!(card["assigneeId"], s.profile.owner_id());
    assert!(card["claimedBy"].is_null());
    assert_ne!(card["issueKey"], "JAN-001");
    assert_eq!(
        board["workflow"]["doneColumnIds"][0],
        board["columns"][2]["id"]
    );
    let replay = data(
        s.send(submit(s.owner(), raw.clone(), false, "transfer-0001"))
            .await,
        201,
    )
    .await;
    assert_eq!(replay, result);
    envelope["boards"][0]["columns"][0]["cardIds"] = json!(["a", "a"]);
    let malformed = serde_json::to_vec(&envelope)?;
    data(
        s.send(submit(s.owner(), malformed.clone(), false, "transfer-0001"))
            .await,
        409,
    )
    .await;
    data(
        s.send(submit(s.owner(), malformed, false, "transfer-0002"))
            .await,
        400,
    )
    .await;
    assert_eq!(
        s.send(export_request(&s, s.agent(), false)).await.status(),
        403
    );
    assert_eq!(
        s.send(submit(s.agent(), raw, false, "transfer-0002"))
            .await
            .status(),
        403
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM Board")
            .fetch_one(db)
            .await?,
        2
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM ApiToken")
            .fetch_one(db)
            .await?,
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM ApprovalRequest")
            .fetch_one(db)
            .await?,
        0
    );
    s.close().await;
    Ok(())
}
