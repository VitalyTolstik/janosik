//! A comment edit or deletion need not advance the card version. Recheck
//! the contract in the writer transaction even after a successful MCP read.
use super::{Command, SqliteConnection, WriteError};
use crate::db::writer::trim;
use serde_json::json;

#[derive(sqlx::FromRow)]
struct Contract {
    has_spec: bool,
    title: Option<String>,
    unchecked: bool,
}

pub(super) async fn check(db: &mut SqliteConnection, cmd: &Command) -> Result<(), WriteError> {
    let card = cmd.action["cardId"].as_str().ok_or(WriteError::Invalid)?;
    let from = cmd.action["fromColumnId"]
        .as_str()
        .ok_or(WriteError::Invalid)?;
    if !meets_definition_of_done(db, &cmd.board_id, card, from).await? {
        return Err(WriteError::Workflow(json!({
            "statusCode":409, "code":"definition_of_done", "field":"definitionOfDone",
            "message":"Finish the Definition of Done checklist and provide evidence.",
            "retryable":false
        })));
    }
    Ok(())
}

/// Check the active card on the caller's authorized board snapshot.
pub(crate) async fn meets_definition_of_done(
    db: &mut SqliteConnection,
    board: &str,
    card: &str,
    from: &str,
) -> Result<bool, WriteError> {
    // Match the first named checklist in the same order as card detail.
    // The left join also covers a task spec without a checklist.
    let rows = sqlx::query_as::<_, Contract>(
        "SELECT json_array_length(k.definitionOfDone)>0 AS has_spec, l.title, EXISTS(
           SELECT 1 FROM ChecklistItem i
           WHERE i.checklistId=l.id AND i.deletedAt IS NULL AND NOT i.done
         ) AS unchecked
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         LEFT JOIN Checklist l ON l.cardId=k.id AND l.deletedAt IS NULL
         WHERE k.id=? AND c.boardId=? AND c.id=? AND c.deletedAt IS NULL
           AND k.deletedAt IS NULL AND k.archivedAt IS NULL
         ORDER BY l.position,l.id",
    )
    .bind(card)
    .bind(board)
    .bind(from)
    .fetch_all(&mut *db)
    .await?;
    let checklist = rows.iter().find(|row| {
        row.title
            .as_deref()
            .is_some_and(|s| trim(s).eq_ignore_ascii_case("definition of done"))
    });
    if checklist.is_none() && !rows.first().is_some_and(|row| row.has_spec) {
        return Ok(true);
    }
    if checklist.is_some_and(|row| row.unchecked) {
        return Ok(false);
    }
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM Comment INDEXED BY Comment_cardId_createdAt_id_idx
         WHERE cardId=? AND deletedAt IS NULL AND kind='evidence')",
    )
    .bind(card)
    .fetch_one(db)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{
        writer::{command::apply_at, Actor, Reply},
        MIGRATIONS,
    };
    use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};

    fn movement(key: &str, card: &str, agent: bool) -> Command {
        Command {
            actor: Actor {
                user_id: "owner".into(),
                token_id: agent.then(|| "agent".into()),
                session_id: None,
                token_hash: agent.then(|| "test".into()),
            },
            board_id: "b".into(),
            command_id: key.into(),
            action: json!({"type":"MOVE_CARD","cardId":card,"fromColumnId":"todo","toColumnId":"done","fromIndex":0,"toIndex":0,"at":100}),
            if_match: None,
            if_match_versions: Default::default(),
        }
    }

    async fn submit(db: &mut SqliteConnection, cmd: Command) -> Reply {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        let reply = apply_at(&mut tx, cmd, 100, None).await;
        if reply.is_ok() {
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }
        reply
    }

    #[tokio::test]
    async fn fresh_pat_moves_use_live_evidence_but_replays_and_owner_moves_do_not(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let mut db = SqliteConnectOptions::new()
            .in_memory(true)
            .connect()
            .await?;
        MIGRATIONS.run_direct(None, &mut db, false).await?;
        sqlx::raw_sql(
            r#"INSERT INTO User(id,email) VALUES('owner','owner@example.invalid');
            INSERT INTO DesktopProfile(id,ownerId) VALUES(1,'owner');
            INSERT INTO Board(id,title,updatedAt) VALUES('b','Board',1);
            INSERT INTO [Column](id,boardId,title,position,updatedAt) VALUES('todo','b','To do',0,1),('done','b','Done',1,1);
            INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
             VALUES('a','todo','Checklist',0,1,'[]','[]'),('b','todo','Spec',1,1,'[]','["Reviewed"]'),('free','todo','Free',2,1,'[]','[]');
            INSERT INTO ApiToken(id,userId,name,tokenHash,scopePreset,boardId,trustedCi)
             VALUES('agent','owner','Agent','test','reviewer','b',1);
            INSERT INTO Checklist(id,cardId,title,position) VALUES('list','a','  DEFINITION of Done ',0);
            INSERT INTO ChecklistItem(id,checklistId,text,position,done) VALUES('x','list','Check',0,0);
            INSERT INTO Comment(id,cardId,authorId,text,kind,updatedAt) VALUES('proof','a','owner','Test','evidence',1);"#
        ).execute(&mut db).await?;

        let cmd = movement("to-done", "a", true);
        assert!(
            matches!(submit(&mut db,cmd.clone()).await,Err(WriteError::Workflow(e)) if e["code"]=="definition_of_done")
        );
        sqlx::raw_sql("UPDATE ChecklistItem SET done=1; UPDATE Comment SET deletedAt=2;")
            .execute(&mut db)
            .await?;
        assert!(
            matches!(submit(&mut db,cmd.clone()).await,Err(WriteError::Workflow(e)) if e["code"]=="definition_of_done")
        );
        sqlx::query("UPDATE Comment SET deletedAt=NULL")
            .execute(&mut db)
            .await?;
        assert!(!submit(&mut db, cmd.clone()).await?.replayed);
        // Evidence on a different card cannot fulfil this card's task spec.
        assert!(
            matches!(submit(&mut db,movement("spec","b",true)).await,Err(WriteError::Workflow(e)) if e["code"]=="definition_of_done")
        );
        sqlx::query("UPDATE Comment SET deletedAt=3")
            .execute(&mut db)
            .await?;
        assert!(submit(&mut db, cmd).await?.replayed);
        submit(&mut db, movement("human", "b", false)).await?;
        submit(&mut db, movement("no-contract", "free", true)).await?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM Card WHERE columnId='done'")
            .fetch_one(&mut db)
            .await?;
        assert_eq!(count, 3);
        Ok(())
    }
}
