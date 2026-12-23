use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const KEY_TTL: i64 = 24 * 60 * MINUTE;

pub(super) async fn apply(
    db: &mut SqliteConnection,
    update: &Update,
    key: Option<&str>,
    now: i64,
) -> Reply {
    let token = update
        .actor
        .token_id
        .as_deref()
        .ok_or(WriteError::PatRequired)?;
    let actor = format!("token:{token}");
    let mut fields: BTreeMap<_, _> = update
        .data
        .as_object()
        .ok_or(WriteError::Invalid)?
        .iter()
        .map(|(k, v)| (k.as_str(), v))
        .collect();
    let board = json!(update.board);
    fields.insert("boardId", &board);
    let hash = hex::encode(Sha256::digest(
        serde_json::to_vec(&fields).map_err(|_| WriteError::Invalid)?,
    ));
    if let Some(key) = key {
        let prior = sqlx::query_as::<_, (String, Option<Json<Value>>)>(
            "SELECT requestHash, responseBody FROM IdempotencyRecord
             WHERE scope='start_agent_session' AND actorKey=? AND key=? AND expiresAt>?",
        )
        .bind(&actor)
        .bind(key)
        .bind(now)
        .fetch_optional(&mut *db)
        .await?;
        if let Some((saved, response)) = prior {
            let Json(response) = response
                .filter(|v| {
                    saved == hash
                        && v["boardId"] == update.board
                        && v["apiTokenId"] == token
                        && v["userId"] == update.actor.user_id
                })
                .ok_or(WriteError::IdentityConflict)?;
            return Ok(Receipt {
                response,
                replayed: true,
            });
        }
    }

    let id = cuid2::create_id();
    sqlx::query(
        "INSERT INTO AgentSession(id,userId,apiTokenId,boardId,name,clientName,model,startedAt,lastHeartbeatAt)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)",
    )
    .bind(&id).bind(&update.actor.user_id).bind(token).bind(&update.board)
    .bind(update.clean("name")).bind(update.clean("clientName")).bind(update.clean("model"))
    .bind(now).execute(&mut *db).await?;
    let response = Session::load(db, &update.board, &id).await?.dto(now);
    update.log(db, "agent_session_started", Some(&id), json!({
        "sessionId":id, "name":response["name"], "clientName":response["clientName"], "model":response["model"]
    }), now).await?;
    if let Some(key) = key {
        sqlx::query(
            "DELETE FROM IdempotencyRecord WHERE id IN (SELECT id FROM IdempotencyRecord
             WHERE scope='start_agent_session' AND expiresAt<=? ORDER BY expiresAt LIMIT 64)",
        )
        .bind(now)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "INSERT INTO IdempotencyRecord(id,scope,actorKey,key,requestHash,status,responseStatus,responseBody,resourceId,createdAt,expiresAt)
             VALUES(?1,'start_agent_session',?2,?3,?4,'completed',201,?5,?6,?7,?8)
             ON CONFLICT(scope,actorKey,key) DO UPDATE SET requestHash=excluded.requestHash,
                status='completed',responseStatus=201,responseBody=excluded.responseBody,
                resourceId=excluded.resourceId,createdAt=excluded.createdAt,expiresAt=excluded.expiresAt
             WHERE expiresAt<=?7",
        )
        .bind(cuid2::create_id()).bind(actor).bind(key).bind(hash).bind(Json(&response))
        .bind(&id).bind(now).bind(now + KEY_TTL).execute(db).await?;
    }
    Ok(Receipt {
        response,
        replayed: false,
    })
}
