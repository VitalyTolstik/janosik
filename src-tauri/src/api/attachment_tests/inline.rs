use super::{
    add, describe, files, fixture, json_req, multipart, png, send, totals, with, Site, Test,
};
use axum::{
    body::Body,
    http::{Method, Request},
};
use serde_json::{json, Value};
use tempfile::tempdir;

async fn upload(s: &Site, req: Request<Body>, flags: &str) -> String {
    let req = multipart(req, flags, "paste.png", "image/png", &png(), None);
    let dto = send(s, req, 201).await;
    format!(
        "/api/v1/attachments/{}/content",
        dto["id"].as_str().unwrap()
    )
}

async fn comment(s: &Site, card: &str, id: &str, text: &str) {
    let body = json!({"commandId":id,"text":text});
    let path = format!("cards/{card}/comments");
    send(s, json_req(s.agent(), Method::POST, &path, body), 201).await;
}

async fn content(s: &Site, url: &str, expected: u16) {
    let path = url.strip_prefix("/api/v1/").unwrap();
    let res = s
        .send(json_req(s.owner(), Method::GET, path, Value::Null))
        .await;
    assert_eq!(res.status(), expected, "{url}");
}

#[tokio::test]
async fn only_the_last_live_reference_retires_an_inline_upload_in_the_comment_transaction() -> Test
{
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    send(&s, with(s.owner(), &add(&s, 0, "other").await), 200).await;
    let shared = upload(&s, s.agent(), "?inline=1").await;
    let embedded = upload(&s, s.agent(), "?inline=1").await;
    let single = upload(&s, s.agent(), "?inline=1").await;
    let saved = files(&s);
    describe(&s, "embed", &embedded).await;
    let text = format!("![one]({single}) {single} {shared} {embedded}");
    comment(&s, "c", "one", &text).await;
    comment(&s, "other", "two", &shared).await;

    let mut expected = totals(&s).await;
    let edit = || {
        json_req(
            s.agent(),
            Method::PATCH,
            "comments/one",
            json!({"text":"Edited"}),
        )
    };
    sqlx::query(
        "CREATE TRIGGER stop_edit BEFORE INSERT ON Activity WHEN new.type='comment_updated'
         BEGIN SELECT raise(ABORT,'test'); END",
    )
    .execute(&s.profile.pool)
    .await?;
    send(&s, edit(), 500).await;
    assert_eq!(totals(&s).await, expected);
    content(&s, &single, 200).await;
    sqlx::query("DROP TRIGGER stop_edit")
        .execute(&s.profile.pool)
        .await?;

    send(&s, edit(), 200).await;
    expected.0 -= 1;
    expected.1 += 1;
    expected.4 += 1;
    assert_eq!(totals(&s).await, expected);
    content(&s, &single, 404).await;
    content(&s, &shared, 200).await;
    content(&s, &embedded, 200).await;

    let delete = json_req(s.agent(), Method::DELETE, "comments/two", Value::Null);
    send(&s, delete, 200).await;
    content(&s, &shared, 404).await;
    content(&s, &embedded, 200).await;
    let list = json_req(s.agent(), Method::GET, "cards/c/attachments", Value::Null);
    assert_eq!(s.send(list).await.headers()["x-attachment-count"], "1");
    assert_eq!(files(&s), saved);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn a_pat_cannot_retire_an_owner_upload_by_editing_or_deleting_its_own_comment() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let owner = upload(&s, s.owner(), "?inline=1").await;
    comment(&s, "c", "edited", &owner).await;
    let edit = json_req(
        s.agent(),
        Method::PATCH,
        "comments/edited",
        json!({"text":"No link"}),
    );
    send(&s, edit, 200).await;
    content(&s, &owner, 200).await;
    comment(&s, "c", "deleted", &owner).await;
    let delete = json_req(s.agent(), Method::DELETE, "comments/deleted", Value::Null);
    send(&s, delete, 200).await;
    content(&s, &owner, 200).await;
    assert_eq!(totals(&s).await.0, 1);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn inline_cleanup_respects_card_board_and_token_attribution() -> Test {
    let dir = tempdir()?;
    let s = fixture(dir.path()).await;
    let own = upload(&s, s.agent(), "?inline=1").await;
    let regular = upload(&s, s.agent(), "").await;
    sqlx::raw_sql(
        "INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',2);
         INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('away','outside','Other',0,1);
         INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           VALUES('foreign','away','Other card',0,1,'[]','[]');
         WITH files(key) AS (VALUES('other-token'),('mismatch'),('other-board'))
         INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,sizeBytes,
                                uploadedById,uploadedByTokenId,isInline)
         SELECT key,iif(key='other-token','c','foreign'),iif(key='other-board','outside',t.boardId),
           key,key,'image/png',1,t.userId,iif(key='other-token','another',t.id),1
         FROM files,ApiToken t;",
    ).execute(&s.profile.pool).await?;
    let links = "/attachments/other-token/content /attachments/mismatch/content /attachments/other-board/content";
    comment(&s, "c", "agent", &format!("{links} {own} {regular}")).await;
    let remove = json_req(s.agent(), Method::DELETE, "comments/agent", Value::Null);
    send(&s, remove, 200).await;
    content(&s, &own, 404).await;
    content(&s, &regular, 200).await;
    assert_eq!(totals(&s).await.0, 4);

    // The local owner can clean up another PAT's upload for the same user.
    comment(&s, "c", "owner", links).await;
    let remove = json_req(s.owner(), Method::DELETE, "comments/owner", Value::Null);
    send(&s, remove, 200).await;
    let protected: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM Attachment WHERE isInline=1 AND deletedAt IS NULL ORDER BY id",
    )
    .fetch_all(&s.profile.pool)
    .await?;
    assert_eq!(protected, ["mismatch", "other-board"]);
    assert_eq!(totals(&s).await.3, 1);
    s.close().await;
    Ok(())
}
