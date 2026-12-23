//! Epic headers and the lazily loaded detail use the same live card counts.
use super::*;
use axum::extract::Path;
use sqlx::SqliteConnection;

pub(super) async fn detail(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((id, epic_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Read {
    let mut snap = snapshot(&state, &principal, &id).await?;
    let done = done_columns(&mut snap.tx, &id, false).await?;
    let mut epic = load(&mut snap.tx, &id, Some(&epic_id), &done)
        .await?
        .pop()
        .ok_or(WriteError::NotFound)?;
    let progress = epic
        .as_object_mut()
        .and_then(|row| row.remove("progress"))
        .ok_or(WriteError::Corrupt)?;
    finish(
        snap,
        &headers,
        json!({"boardId":id,"epic":epic,"progress":progress}),
    )
    .await
}

/// A summary never selects description bodies. Count all live placements,
/// even on unread pages. Match card_summaries.sql for stale Done settings.
pub(super) async fn load(
    conn: &mut SqliteConnection,
    board: &str,
    epic: Option<&str>,
    done: &[String],
) -> Result<Vec<Value>, WriteError> {
    let rows = sqlx::query_scalar::<_, SqlJson<Value>>(
        "WITH done_columns(id) AS (SELECT value FROM json_each(?3)), progress AS (
            SELECT e.id, count(*) AS total,
                   sum(EXISTS(SELECT 1 FROM done_columns WHERE id=c.id)) AS done
            FROM Epic e CROSS JOIN Card k INDEXED BY Card_epicId_idx ON k.epicId=e.id
            CROSS JOIN [Column] c ON c.id=k.columnId AND c.boardId=e.boardId
            WHERE e.boardId=?1 AND e.deletedAt IS NULL AND (?2 IS NULL OR e.id=?2)
              AND k.archivedAt IS NULL AND k.deletedAt IS NULL AND c.deletedAt IS NULL
            GROUP BY e.id
         )
         SELECT json_object('id',e.id,'issueNumber',e.issueNumber,'title',e.title,
            'description',CASE WHEN ?2 IS NOT NULL THEN e.description END,
            'color',e.color,'status',e.status,'ownerId',e.ownerId,
            'startDate',e.startDate,'dueDate',e.dueDate,'completedAt',e.completedAt,
            'position',e.position,'createdAt',e.createdAt,'updatedAt',e.updatedAt,
            'progress',json_object('total',coalesce(p.total,0),'done',coalesce(p.done,0),'open',coalesce(p.total-p.done,0)))
         FROM Epic e LEFT JOIN progress p ON p.id=e.id
         WHERE e.boardId=?1 AND e.deletedAt IS NULL AND (?2 IS NULL OR e.id=?2)
         ORDER BY e.position,e.createdAt,e.id",
    )
    .bind(board)
    .bind(epic)
    .bind(SqlJson(done))
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|SqlJson(v)| omit_nulls(v)).collect())
}

#[cfg(test)]
mod tests {
    use crate::api::access_tests::{value, Site};
    use axum::{
        body::Body,
        http::{Method, Request},
    };
    use serde_json::json;
    use tempfile::tempdir;

    fn get(mut request: Request<Body>, board: &str, path: &str) -> Request<Body> {
        *request.uri_mut() = format!("/api/v1/boards/{board}/{path}").parse().unwrap();
        *request.method_mut() = Method::GET;
        *request.body_mut() = Body::empty();
        request
    }

    async fn seed(site: &Site) -> Result<(), sqlx::Error> {
        let db = &site.profile.pool;
        sqlx::raw_sql(
            "INSERT INTO Epic(id,boardId,title,description,issueNumber,updatedAt)
               SELECT 'e',id,'Launch','Private notes',1,1 FROM Board;
             INSERT INTO [Column](id,boardId,title,position,updatedAt,deletedAt)
               SELECT 'removed',id,'Removed',10,1,1 FROM Board;
             UPDATE Board SET workflow=json_set(workflow,'$.doneColumnIds',json_array('removed'));
             INSERT INTO Card(id,columnId,epicId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
               SELECT 'k'||position,id,'e','Card',0,1,'[]','[]' FROM [Column] WHERE position<>1;
             INSERT INTO Card(id,columnId,epicId,title,position,updatedAt,archivedAt,deletedAt,acceptanceCriteria,definitionOfDone)
               SELECT 'more'||n,id,'e','Another',n,1,iif(n=2,1,NULL),iif(n=3,1,NULL),'[]','[]'
               FROM [Column],(SELECT 1 n UNION ALL SELECT 2 UNION ALL SELECT 3) WHERE position=2;
             INSERT INTO Board(id,title,updatedAt) VALUES('other','Other',2);
             INSERT INTO Epic(id,boardId,title,issueNumber,updatedAt) VALUES('foreign','other','Foreign',1,2)"
        ).execute(db).await?;
        Ok(())
    }

    #[tokio::test]
    async fn summary_and_detail_share_live_progress_across_pages_and_scopes(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempdir()?;
        let site = Site::new(dir.path()).await;
        let db = &site.profile.pool;
        seed(&site).await?;
        let board = &site.board;
        let summary = value(site.send(get(site.owner(), board, "summary?limit=1")).await).await;
        let header = &summary["epics"][0];
        assert!(header.get("description").is_none());
        assert_eq!(header["progress"], json!({"total":3,"done":2,"open":1}));
        let detail = value(site.send(get(site.agent(), board, "epics/e")).await).await;
        assert_eq!(detail["boardId"], *board);
        assert_eq!(detail["epic"]["issueNumber"], 1);
        assert_eq!(detail["epic"]["description"], "Private notes");
        assert!(detail["epic"].get("progress").is_none());
        assert_eq!(detail["progress"], header["progress"]);
        assert_eq!(detail["atSeq"], summary["seq"]);
        assert_eq!(detail["aggregateRevision"], summary["aggregateRevision"]);
        assert_eq!(
            site.send(get(site.agent(), board, "epics/foreign"))
                .await
                .status(),
            404
        );
        assert_eq!(
            site.send(get(site.agent(), "other", "epics/foreign"))
                .await
                .status(),
            403
        );

        sqlx::query(
            "UPDATE Board SET workflow=json_set(workflow,'$.doneColumnIds',
           json_array((SELECT id FROM [Column] WHERE boardId=?1 AND position=0))) WHERE id=?1",
        )
        .bind(board)
        .execute(db)
        .await?;
        let changed = value(site.send(get(site.owner(), board, "epics/e")).await).await;
        assert_eq!(changed["progress"], json!({"total":3,"done":1,"open":2}));
        sqlx::query("UPDATE Epic SET deletedAt=1 WHERE id='e'")
            .execute(db)
            .await?;
        assert_eq!(
            site.send(get(site.owner(), board, "epics/e"))
                .await
                .status(),
            404
        );
        site.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn scoped_cards_hide_foreign_epics_and_unplaced_blockers(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempdir()?;
        let site = Site::new(dir.path()).await;
        seed(&site).await?;
        let db = &site.profile.pool;
        let board = &site.board;
        sqlx::raw_sql(
            "UPDATE Epic SET deletedAt=1 WHERE id='e';
             UPDATE Card SET epicId='foreign' WHERE id='k0';
             INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type)
               SELECT 'incoming',boardId,'k10','k0','blocks' FROM Epic WHERE id='e'
               UNION ALL SELECT 'outgoing',boardId,'k2','k10','relates_to' FROM Epic WHERE id='e'",
        )
        .execute(db)
        .await?;

        let summary = value(site.send(get(site.agent(), board, "summary?limit=1")).await).await;
        let first = &summary["columns"][0];
        let path = format!("cards?columnId={}", first["id"].as_str().unwrap());
        let page = value(site.send(get(site.agent(), board, &path)).await).await;
        let detail = value(site.send(get(site.agent(), board, "cards/k0")).await).await;
        for card in [&first["cards"][0], &page["cards"][0], &detail["card"]] {
            assert_eq!(card["id"], "k0");
            assert!(card.get("epicId").is_none());
        }
        for row in [&first["cards"][0], &page["cards"][0], &detail] {
            assert_eq!(row["linkCount"], 0);
            assert_eq!(row["blocked"], false);
        }
        assert_eq!(detail["incomingLinks"], json!([]));
        assert_eq!(
            site.send(get(site.agent(), board, "cards/k10"))
                .await
                .status(),
            404
        );

        // A deleted epic on this board and a dangling outgoing link survive undo.
        let source = &summary["columns"][2]["cards"][0];
        let outgoing = value(site.send(get(site.agent(), board, "cards/k2")).await).await;
        assert_eq!(source["epicId"], "e");
        assert_eq!(outgoing["card"]["epicId"], "e");
        assert_eq!(source["linkCount"], 0);
        assert_eq!(outgoing["linkCount"], 0);
        assert_eq!(outgoing["card"]["links"][0]["targetCardId"], "k10");

        // An archived card survives its old column. Its links count but cannot block.
        sqlx::query("UPDATE Card SET archivedAt=90 WHERE id='k10'")
            .execute(db)
            .await?;
        let summary = value(site.send(get(site.agent(), board, "summary?limit=1")).await).await;
        let detail = value(site.send(get(site.agent(), board, "cards/k0")).await).await;
        for row in [&summary["columns"][0]["cards"][0], &detail] {
            assert_eq!(row["linkCount"], 1);
            assert_eq!(row["blocked"], false);
        }
        assert_eq!(summary["columns"][2]["cards"][0]["linkCount"], 1);
        assert_eq!(detail["incomingLinks"][0]["fromArchived"], true);
        assert_eq!(detail["incomingLinks"][0]["fromCardId"], "k10");
        site.close().await;
        Ok(())
    }
}
