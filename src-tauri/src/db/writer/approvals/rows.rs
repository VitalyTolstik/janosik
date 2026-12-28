use super::{Actor, Decision, Operation, Plan, PolicyGate, WriteError};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Filter {
    status: Option<String>,
    kind: Option<String>,
    card_id: Option<String>,
    limit: Option<i64>,
}

const DTO: &str = r#"
json_patch(json_object('id',r.id,'boardId',r.boardId,'cardId',r.cardId,
    'requestedBy',r.requestedBy,'requestedByTokenId',r.requestedByTokenId,
    'agentSessionId',r.agentSessionId,'kind',r.kind,'actionType',r.actionType,
    'summary',r.summary,'risk',r.risk,'planHash',r.planHash,
    'status',CASE WHEN r.status IN ('pending','approved') AND r.expiresAt<=?3
                  THEN 'expired' ELSE r.status END,
    'expiresAt',r.expiresAt,'decidedBy',r.decidedBy,'decidedAt',r.decidedAt,
    'decisionComment',r.decisionComment,'runId',r.runId,'consumedAt',r.consumedAt,
    'createdAt',r.createdAt), json_object('cardIssueKey',k.issueKey))
"#;

const APPROVAL_WITH_CARD: &str = r#"
FROM ApprovalRequest r
LEFT JOIN Card k ON k.id=r.cardId AND k.deletedAt IS NULL
  AND EXISTS(SELECT 1 FROM [Column] c WHERE c.id=k.columnId AND c.boardId=r.boardId)
"#;

fn invalid_status(status: &str) -> bool {
    !matches!(
        status,
        "pending" | "approved" | "rejected" | "cancelled" | "expired" | "consumed"
    )
}

async fn visible_token(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    now: i64,
) -> Result<Option<String>, WriteError> {
    PolicyGate::check(db, actor, Some(board), Operation::ReadBoard, now).await?;
    if let Some(token) = &actor.token_id {
        let admin: bool = sqlx::query_scalar(
            "SELECT scopePreset='admin' AND NOT readOnly FROM ApiToken WHERE id=?",
        )
        .bind(token)
        .fetch_one(db)
        .await?;
        if !admin {
            return Ok(Some(token.clone()));
        }
    }
    Ok(None)
}

pub(crate) async fn list(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    filter: Filter,
    now: i64,
) -> Result<Vec<Value>, WriteError> {
    let token = visible_token(db, actor, board, now).await?;
    let limit = filter.limit.unwrap_or(50);
    if !(1..=100).contains(&limit)
        || filter.status.as_deref().is_some_and(invalid_status)
        || filter
            .kind
            .as_deref()
            .is_some_and(|kind| !matches!(kind, "destructive" | "done" | "custom"))
        || filter
            .card_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 128)
    {
        return Err(WriteError::Invalid);
    }
    let sql = format!("SELECT {DTO} {APPROVAL_WITH_CARD} WHERE r.boardId=?1
        AND (?2 IS NULL OR r.requestedByTokenId=?2)
        AND (?4 IS NULL OR CASE WHEN r.status IN ('pending','approved') AND r.expiresAt<=?3 THEN 'expired'
                               ELSE r.status END = ?4)
        AND (?5 IS NULL OR r.kind=?5) AND (?6 IS NULL OR r.cardId=?6)
        ORDER BY r.createdAt DESC,r.id DESC LIMIT ?7");
    Ok(
        sqlx::query_scalar::<_, Json<Value>>(sqlx::AssertSqlSafe(sql))
            .bind(board)
            .bind(token)
            .bind(now)
            .bind(filter.status)
            .bind(filter.kind)
            .bind(filter.card_id)
            .bind(limit)
            .fetch_all(db)
            .await?
            .into_iter()
            .map(|Json(row)| row)
            .collect(),
    )
}

pub(crate) async fn get(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    id: &str,
    now: i64,
) -> Result<Value, WriteError> {
    let token = visible_token(db, actor, board, now).await?;
    row(db, board, token.as_deref(), id, now).await
}

async fn row(
    db: &mut SqliteConnection,
    board: &str,
    token: Option<&str>,
    id: &str,
    now: i64,
) -> Result<Value, WriteError> {
    let sql = format!(
        "SELECT {DTO},r.plan {APPROVAL_WITH_CARD}
        WHERE r.boardId=?1 AND (?2 IS NULL OR r.requestedByTokenId=?2) AND r.id=?4"
    );
    let (Json(mut dto), Json(plan)): (Json<Value>, Json<Value>) =
        sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .bind(board)
            .bind(token)
            .bind(now)
            .bind(id)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::ApprovalNotFound)?;
    if dto["actionType"] == "DELETE_CARD" {
        if let Some(card) = dto["cardId"].as_str() {
            let impact: (i64,i64) = sqlx::query_as(
                "SELECT (SELECT count(*) FROM Comment WHERE cardId=?1 AND deletedAt IS NULL),
                    (SELECT count(*) FROM Attachment WHERE cardId=?1 AND deletedAt IS NULL AND isInline=0)"
            ).bind(card).fetch_one(db).await?;
            dto["impact"] = json!({"comments":impact.0,"attachments":impact.1});
        }
    }
    dto["plan"] = plan;
    Ok(dto)
}

pub(super) async fn create(
    db: &mut SqliteConnection,
    actor: &Actor,
    plan: &Plan,
    requirement: &Value,
    target: Option<&str>,
    ttl: i64,
    now: i64,
) -> Result<Value, WriteError> {
    let token = actor.token_id.as_deref().ok_or(WriteError::PatRequired)?;
    let (revision, max_ttl): (i64, Option<i64>) = sqlx::query_as(
        "SELECT aggregateRevision,json_extract(agentPolicy,'$.approvalTtlMinutes')
         FROM Board WHERE id=? AND deletedAt IS NULL",
    )
    .bind(&plan.board)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::NotFound)?;
    let card = if let Some(id) = target.or(plan.target.as_deref()) {
        if target.is_some() && plan.target.as_deref().is_some_and(|known| known != id) {
            return Err(WriteError::ApprovalMismatch);
        }
        let found: Option<String> = sqlx::query_scalar(
            "SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId
             WHERE c.boardId=? AND k.id=? AND k.deletedAt IS NULL",
        )
        .bind(&plan.board)
        .bind(id)
        .fetch_optional(&mut *db)
        .await?;
        if target.is_some() && found.is_none() {
            return Err(WriteError::ApprovalMismatch);
        }
        found
    } else {
        None
    };
    if let Some(id) = sqlx::query_scalar::<_, String>(
        "SELECT id FROM ApprovalRequest WHERE boardId=? AND requestedByTokenId=?
         AND agentSessionId IS ? AND planHash=? AND expectedBoardRevision=?
         AND status IN ('pending','approved') AND expiresAt>?
         ORDER BY createdAt DESC,id DESC LIMIT 1",
    )
    .bind(&plan.board)
    .bind(token)
    .bind(&actor.session_id)
    .bind(&plan.hash)
    .bind(revision)
    .bind(now)
    .fetch_optional(&mut *db)
    .await?
    {
        return row(db, &plan.board, Some(token), &id, now).await;
    }
    sqlx::query(
        "UPDATE ApprovalRequest SET status='expired'
         WHERE boardId=? AND status IN ('pending','approved') AND expiresAt<=?",
    )
    .bind(&plan.board)
    .bind(now)
    .execute(&mut *db)
    .await?;
    let active: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ApprovalRequest WHERE requestedByTokenId=? AND boardId=?
         AND status IN ('pending','approved')",
    )
    .bind(token)
    .bind(&plan.board)
    .fetch_one(&mut *db)
    .await?;
    if active >= 100 {
        return Err(WriteError::RunLimit(100, active as usize));
    }
    let id = cuid2::create_id();
    let ttl = ttl.clamp(5, max_ttl.unwrap_or(60).clamp(5, 1440));
    sqlx::query(
        "INSERT INTO ApprovalRequest(id,boardId,cardId,requestedBy,requestedByTokenId,agentSessionId,
        kind,actionType,summary,risk,plan,planHash,expiresAt,createdAt,expectedBoardRevision)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).bind(&id).bind(&plan.board).bind(&card).bind(&actor.user_id).bind(token)
        .bind(&actor.session_id).bind(requirement["kind"].as_str()).bind(requirement["action"].as_str())
        .bind(requirement["summary"].as_str()).bind(requirement["risk"].as_str()).bind(Json(&plan.value))
        .bind(&plan.hash).bind(now.saturating_add(ttl*60_000)).bind(now).bind(revision)
        .execute(&mut *db).await?;
    let expires = now.saturating_add(ttl * 60_000);
    sqlx::query(
        "INSERT INTO AttentionNotification(id,userId,boardId,cardId,type,dedupKey,title,data,createdAt)
         SELECT ?1,u.id,?2,?3,'approval.requested','approval.requested:'||?4,
             CASE WHEN u.locale LIKE 'ru%' THEN 'Агент ждёт согласования' ELSE 'An agent is waiting for approval' END,
             json_object('approvalId',?4,'action',?5,'risk',?6,'expiresAt',?7),?8
         FROM User u WHERE u.id=?9",
    ).bind(cuid2::create_id()).bind(&plan.board).bind(&card).bind(&id)
        .bind(requirement["action"].as_str()).bind(requirement["risk"].as_str()).bind(expires)
        .bind(now).bind(&actor.user_id).execute(&mut *db).await?;
    row(db, &plan.board, Some(token), &id, now).await
}

pub(super) async fn decide(
    db: &mut SqliteConnection,
    decision: Decision,
    now: i64,
) -> Result<Value, WriteError> {
    let Decision {
        actor,
        board,
        id,
        approve,
        hash,
        comment,
    } = decision;
    let (board, id) = (board.as_str(), id.as_str());
    if actor.token_id.is_some() {
        return Err(WriteError::PatForbidden);
    }
    PolicyGate::check(db, &actor, None, Operation::OwnerOnly, now).await?;
    PolicyGate::check(db, &actor, Some(board), Operation::ReadBoard, now).await?;
    let saved = row(db, board, None, id, now).await?;
    if saved["planHash"] != hash {
        return Err(WriteError::ApprovalMismatch);
    }
    let status = if approve { "approved" } else { "rejected" };
    if saved["status"] == status
        && saved["decidedBy"] == actor.user_id
        && saved["decisionComment"] == json!(comment)
    {
        return Ok(saved);
    }
    let count = sqlx::query(
        "UPDATE ApprovalRequest SET status=?,decidedBy=?,decidedAt=?,decisionComment=?
         WHERE id=? AND boardId=? AND status='pending' AND expiresAt>? AND
           (NOT ? OR expectedBoardRevision=(SELECT aggregateRevision FROM Board WHERE id=?))",
    )
    .bind(status)
    .bind(&actor.user_id)
    .bind(now)
    .bind(comment)
    .bind(id)
    .bind(board)
    .bind(now)
    .bind(approve)
    .bind(board)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if count != 1 {
        return Err(WriteError::ApprovalConflict);
    }
    row(db, board, None, id, now).await
}

pub(super) async fn cancel(
    db: &mut SqliteConnection,
    actor: Actor,
    board: &str,
    id: &str,
    now: i64,
) -> Result<Value, WriteError> {
    let op = if actor.token_id.is_some() {
        Operation::Edit
    } else {
        Operation::ReadBoard
    };
    PolicyGate::check(db, &actor, Some(board), op, now).await?;
    let saved = row(db, board, actor.token_id.as_deref(), id, now).await?;
    if saved["status"] == "cancelled" {
        return Ok(saved);
    }
    let count = sqlx::query(
        "UPDATE ApprovalRequest SET status='cancelled',decidedBy=?,decidedAt=?
         WHERE id=? AND boardId=? AND status IN ('pending','approved') AND expiresAt>?",
    )
    .bind(&actor.user_id)
    .bind(now)
    .bind(id)
    .bind(board)
    .bind(now)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if count != 1 {
        return Err(WriteError::ApprovalConflict);
    }
    row(db, board, actor.token_id.as_deref(), id, now).await
}

pub(super) async fn verify(
    db: &mut SqliteConnection,
    id: &str,
    actor: &Actor,
    plan: &Plan,
    now: i64,
) -> Result<Option<String>, WriteError> {
    let token = actor.token_id.as_deref().ok_or(WriteError::PatRequired)?;
    PolicyGate::check(db, actor, Some(&plan.board), Operation::ReadBoard, now).await?;
    #[derive(sqlx::FromRow)]
    struct UseState {
        status: String,
        hash: String,
        expires: i64,
        run: Option<String>,
        owned: bool,
        fresh: bool,
    }
    let saved: UseState = sqlx::query_as(
        "SELECT r.status, r.planHash AS hash, r.expiresAt AS expires, r.runId AS run,
                (r.requestedBy=?3 AND r.requestedByTokenId=?4 AND r.agentSessionId IS ?5) AS owned,
                coalesce(r.expectedBoardRevision=b.aggregateRevision,0) AS fresh
         FROM ApprovalRequest r JOIN Board b ON b.id=r.boardId
         WHERE r.id=?1 AND r.boardId=?2",
    )
    .bind(id)
    .bind(&plan.board)
    .bind(&actor.user_id)
    .bind(token)
    .bind(&actor.session_id)
    .fetch_optional(db)
    .await?
    .ok_or(WriteError::ApprovalNotFound)?;
    if !saved.owned {
        return Err(WriteError::ApprovalOwner);
    }
    if saved.hash != plan.hash {
        return Err(WriteError::ApprovalMismatch);
    }
    if saved.status == "consumed" {
        return saved.run.map(Some).ok_or(WriteError::ApprovalConsumed);
    }
    if saved.status != "approved" || saved.expires <= now || !saved.fresh {
        return Err(WriteError::ApprovalConflict);
    }
    Ok(None)
}

pub(super) async fn verify_replay(
    db: &mut SqliteConnection,
    id: &str,
    actor: &Actor,
    board: &str,
    run: &str,
) -> Result<(), WriteError> {
    let same: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ApprovalRequest WHERE id=? AND boardId=?
         AND requestedBy=? AND requestedByTokenId=? AND agentSessionId IS ?
         AND runId=? AND status='consumed')",
    )
    .bind(id)
    .bind(board)
    .bind(&actor.user_id)
    .bind(&actor.token_id)
    .bind(&actor.session_id)
    .bind(run)
    .fetch_one(db)
    .await?;
    if !same {
        return Err(WriteError::ApprovalConflict);
    }
    Ok(())
}

pub(super) async fn consume(
    db: &mut SqliteConnection,
    id: &str,
    plan: &Plan,
    run: Option<&str>,
    as_plan: bool,
    now: i64,
) -> Result<(), WriteError> {
    let result = sqlx::query(
        "UPDATE ApprovalRequest SET status='consumed',consumedAt=?,runId=?
         WHERE id=? AND boardId=? AND status='approved' AND planHash=? AND expiresAt>?",
    )
    .bind(now)
    .bind(run)
    .bind(id)
    .bind(&plan.board)
    .bind(&plan.hash)
    .bind(now)
    .execute(&mut *db)
    .await?;
    if result.rows_affected() != 1 {
        return Err(WriteError::ApprovalConflict);
    }
    let Some(run) = run else {
        return Ok(());
    };
    let updated = sqlx::query(
        "UPDATE AgentRun SET approvalId=?,planHash=?,kind=CASE WHEN ? THEN 'plan' ELSE kind END
        WHERE id=? AND boardId=? AND approvalId IS NULL",
    )
    .bind(id)
    .bind(&plan.hash)
    .bind(as_plan)
    .bind(run)
    .bind(&plan.board)
    .execute(db)
    .await?
    .rows_affected();
    if updated != 1 {
        return Err(WriteError::ApprovalConflict);
    }
    Ok(())
}

pub(super) async fn stamp(
    db: &mut SqliteConnection,
    plan: &Plan,
    run: &str,
    replayed: bool,
) -> Result<(), WriteError> {
    if replayed {
        let matches: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM AgentRun WHERE id=? AND boardId=? AND kind='plan'
              AND approvalId IS NULL AND planHash=?)",
        )
        .bind(run)
        .bind(&plan.board)
        .bind(&plan.hash)
        .fetch_one(db)
        .await?;
        if !matches {
            return Err(WriteError::RunConflict);
        }
        return Ok(());
    }
    let result = sqlx::query(
        "UPDATE AgentRun SET kind='plan',planHash=?1 WHERE id=?2 AND boardId=?3
          AND approvalId IS NULL AND (planHash IS NULL OR planHash=?1)",
    )
    .bind(&plan.hash)
    .bind(run)
    .bind(&plan.board)
    .execute(db)
    .await?;
    if result.rows_affected() != 1 {
        return Err(WriteError::RunConflict);
    }
    Ok(())
}
