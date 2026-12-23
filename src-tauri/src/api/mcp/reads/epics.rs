//! Resolve short keys only among boards visible to the caller. A pasted
//! link supplies identifiers, never the origin or route used for a read.
use super::*;

fn missing() -> Value {
    let mut reply = error(
        "not_found",
        "This epic was not found on the accessible board(s). Check its ID or board link.",
    );
    reply["structuredContent"]["resource"] = json!("epic");
    reply
}

fn selectors(args: &Value) -> Result<Value, Value> {
    let Some(link) = args["link"].as_str() else {
        return Ok(args.clone());
    };
    let invalid = || {
        error(
            "validation_failed",
            "Use either a link that identifies one epic, or the epic ID/short key.",
        )
    };
    if args.get("epicId").is_some() || args.get("epicKey").is_some() {
        return Err(invalid());
    }
    let reference = search::board_reference(link, "epic")?.ok_or_else(invalid)?;
    if reference.get("epicId").is_none() && reference.get("epicKey").is_none() {
        return Err(invalid());
    }
    if args
        .get("boardId")
        .is_some_and(|board| *board != reference["boardId"])
    {
        return Err(error(
            "validation_failed",
            "The link and boardId must refer to the same board.",
        ));
    }
    Ok(reference)
}

fn issue_number(key: &str) -> Option<u64> {
    let (prefix, digits) = key.split_once('-')?;
    if !prefix.eq_ignore_ascii_case("EP")
        || digits.starts_with('0')
        || !digits.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    digits.parse().ok().filter(|n| *n <= 9_007_199_254_740_991)
}

async fn by_key(
    ctx: &Context,
    scope: Option<&str>,
    number: u64,
) -> Result<(String, String), Value> {
    // Desktop has no workspace search endpoint. Resolve only headers and
    // stop as soon as the first twenty results are known to be truncated.
    let boards = if let Some(board) = scope {
        json!([{"id":board}])
    } else {
        ctx.get("/boards").await?
    };
    let mut candidates: Vec<_> = rows(&boards).iter().collect();
    candidates.sort_by(|a, b| s(&a["id"]).cmp(s(&b["id"])));
    let mut matches = Vec::new();
    for candidate in candidates {
        let board = arg(candidate, "id")?;
        let mut snap = snapshot(&ctx.state, &ctx.principal, board)
            .await
            .map_err(denied)?;
        let row = sqlx::query_as::<_, (String, String, String)>(
            "SELECT e.id,e.title,b.title FROM Epic e JOIN Board b ON b.id=e.boardId
             WHERE e.boardId=? AND e.issueNumber=? AND e.deletedAt IS NULL AND b.deletedAt IS NULL",
        )
        .bind(board)
        .bind(number as i64)
        .fetch_optional(&mut *snap.tx)
        .await
        .map_err(|e| denied(e.into()))?;
        snap.tx.commit().await.map_err(|e| denied(e.into()))?;
        if let Some((epic, title, board_title)) = row {
            matches.push(json!({"kind":"epic","id":id(&epic)?,"title":title,"issueNumber":number,
                "boardId":board,"boardTitle":board_title,"epicPath":format!("/board/{board}?epicKey=EP-{number}")}));
            if matches.len() > 20 {
                break;
            }
        }
    }
    if matches.len() > 1 {
        let truncated = matches.len() > 20;
        matches.truncate(20);
        let mut text =
            "This epic key exists on several accessible boards. Pass boardId or use a direct link."
                .to_owned();
        for choice in &matches {
            text.push_str(&format!(
                "\n- {} · {} — {}",
                s(&choice["boardTitle"]),
                s(&choice["title"]),
                s(&choice["epicPath"])
            ));
        }
        let mut reply = error("ambiguous_epic_key", text);
        reply["structuredContent"]["matches"] = Value::Array(matches);
        reply["structuredContent"]["truncated"] = json!(truncated);
        return Err(reply);
    }
    let selected = matches.pop().ok_or_else(missing)?;
    Ok((
        s(&selected["boardId"]).to_owned(),
        s(&selected["id"]).to_owned(),
    ))
}

pub(super) async fn get(ctx: &Context, args: &Value) -> Result<Value, Value> {
    let query = selectors(args)?;
    let scope = query["boardId"].as_str().map(id).transpose()?;
    let invalid = || {
        error(
            "validation_failed",
            "Pass boardId and epicId, or a valid epicKey (e.g. EP-8), or an epic link.",
        )
    };
    let (board, epic_id) = match (scope, query["epicId"].as_str(), query["epicKey"].as_str()) {
        (Some(board), Some(epic), None) => (board.to_owned(), id(epic)?.to_owned()),
        (_, None, Some(key)) => by_key(ctx, scope, issue_number(key).ok_or_else(invalid)?).await?,
        _ => return Err(invalid()),
    };
    let data = ctx
        .get(&format!("/boards/{board}/epics/{epic_id}"))
        .await
        .map_err(|reply| {
            if reply["structuredContent"]["status"] == 404 {
                missing()
            } else {
                reply
            }
        })?;
    let epic = &data["epic"];
    if let Some(key) = query["epicKey"].as_str() {
        // A retained key can disappear between resolution and the fresh detail.
        if issue_number(key) != epic["issueNumber"].as_u64() {
            return Err(stale());
        }
    }
    let progress = &data["progress"];
    let (title, path) = match epic["issueNumber"].as_u64() {
        Some(n) => (
            format!("EP-{n} · {}", s(&epic["title"])),
            format!("/board/{board}?epicKey=EP-{n}"),
        ),
        None => (
            s(&epic["title"]).to_owned(),
            format!("/board/{board}?epic={epic_id}"),
        ),
    };
    let mut text=format!("# {title}\n- status: {} · done: {}/{}\n- id: `{epic_id}` · board: `{board}` · version: {}\n- app path: {path}",
        s(&epic["status"]),progress["done"],progress["total"],data["seq"]);
    if let Some(description) = epic["description"].as_str().filter(|v| !v.is_empty()) {
        text.push_str("\n\n");
        text.push_str(description);
    }
    let mut payload = json!({"boardId":board,"epic":epic,"progress":progress,"seq":data["seq"],"epicPath":path,"aggregateRevision":data["aggregateRevision"]});
    if let Some(n) = epic["issueNumber"].as_u64() {
        payload["issueKey"] = json!(format!("EP-{n}"));
    }
    Ok(respond(args, payload, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{access::Principal, access_tests::Site, mcp::testing::worker};

    #[test]
    fn links_supply_only_one_checked_local_target() {
        assert_eq!(
            selectors(&json!({"link":"https://other.invalid/app/board/%62/?epicKey=ep-8"}))
                .unwrap(),
            json!({"boardId":"b","epicKey":"ep-8"})
        );
        for args in [
            json!({"link":"//other.invalid/board/a?epic=b"}),
            json!({"link":"/board/a?epic=b&epic=c"}),
            json!({"link":"/board/a?epic=b&epicKey=EP-1"}),
            json!({"link":"/board/a?epic=b","boardId":"other"}),
            json!({"link":"/board/a?epic=b","epicKey":"EP-1"}),
            json!({"link":"/board/%2F?epic=b"}),
            json!({"link":"/board/a?epic=..%2Fother"}),
        ] {
            assert!(selectors(&args).is_err());
        }
        assert_eq!(issue_number("ep-8"), Some(8));
        for key in ["EP-0", "EP-01", "EP-9007199254740992", "EP-+1"] {
            assert_eq!(issue_number(key), None);
        }
    }

    #[tokio::test]
    async fn repeated_keys_respect_token_scope_and_live_rows(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let site = Site::new(dir.path()).await;
        let mut ctx = worker(&site).await;
        let db = &site.profile.pool;
        sqlx::raw_sql(
            "INSERT INTO Epic(id,boardId,title,description,issueNumber,updatedAt)
             SELECT 'e',id,'Launch','Notes',8,1 FROM Board;
             INSERT INTO Board(id,title,updatedAt) VALUES('other','Other',2);
             INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt) VALUES('elsewhere','other','Private',8,2)"
        ).execute(db).await?;
        let key = json!({"epicKey":"ep-8"});
        let answer = get(&ctx, &key).await.unwrap();
        assert_eq!(answer["structuredContent"]["epic"]["description"], "Notes");
        assert_eq!(
            answer["structuredContent"]["epicPath"],
            format!("/board/{}?epicKey=EP-8", site.board)
        );
        assert!(!answer.to_string().contains("Private"));
        let link = json!({"link":format!("/app/board/{}?epic=e",site.board)});
        assert_eq!(get(&ctx, &link).await.unwrap(), answer);
        sqlx::query("UPDATE ApiToken SET boardId=NULL WHERE id='token'")
            .execute(db)
            .await?;
        if let Principal::Pat { board, .. } = &mut ctx.principal {
            *board = None;
        }
        let ambiguous = get(&ctx, &key).await.unwrap_err();
        assert_eq!(ambiguous["structuredContent"]["code"], "ambiguous_epic_key");
        assert_eq!(rows(&ambiguous["structuredContent"]["matches"]).len(), 2);
        sqlx::query("UPDATE Epic SET deletedAt=3 WHERE id='elsewhere'")
            .execute(db)
            .await?;
        assert_eq!(
            get(&ctx, &key).await.unwrap()["structuredContent"]["epic"]["id"],
            "e"
        );
        drop(ctx);
        site.close().await;
        Ok(())
    }
}
