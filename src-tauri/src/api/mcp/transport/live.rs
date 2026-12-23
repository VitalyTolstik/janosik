use super::{session::Call, Context, Fault, Http, Principal, Registry, RpcResult, Session};
use crate::{
    db::writer::{cancel_writes_on_drop, WriteError},
    policy::{Operation, PolicyGate},
};
use axum::response::{
    sse::{Event, KeepAlive},
    IntoResponse, Response, Sse,
};
use futures_util::{stream, StreamExt};
use serde_json::Value;
use std::{convert::Infallible, sync::Arc, time::Duration};
use tokio::{
    sync::watch,
    time::{sleep_until, timeout, Instant},
};

const RECHECK: Duration = Duration::from_secs(15);
const TOOL_TIMEOUT: Duration = Duration::from_secs(30);

/// Recheck the exact PAT after body reads and during long-lived requests.
/// A profile-wide key has no target on which to call FollowBoard.
pub(super) async fn check(ctx: &Context, live: bool) -> Http<Duration> {
    timeout(Duration::from_secs(5), authorize(ctx, live))
        .await
        .map_err(|_| Fault::Timeout)?
        .map_err(|e| match e {
            WriteError::Storage(_) => Fault::Internal,
            _ => Fault::Forbidden,
        })
}

async fn authorize(ctx: &Context, live: bool) -> Result<Duration, WriteError> {
    let Principal::Pat {
        token_id, board, ..
    } = &ctx.principal
    else {
        return Err(WriteError::Forbidden);
    };
    let mut tx = ctx.state.profile.pool.begin().await?;
    ctx.principal.check_credential(&mut tx).await?;
    let (now, expires, paused): (i64, Option<i64>, bool) = sqlx::query_as(
        "SELECT CAST(unixepoch('subsec')*1000 AS INTEGER), expiresAt,
                individualPausedAt IS NOT NULL OR stopAllPausedAt IS NOT NULL
         FROM ApiToken WHERE id=?",
    )
    .bind(token_id)
    .fetch_one(&mut *tx)
    .await?;
    let mut delay = RECHECK;
    if let Some(at) = expires {
        if at <= now {
            return Err(WriteError::Forbidden);
        }
        delay = delay.min(Duration::from_millis((at - now) as u64));
    }
    if live {
        if paused {
            return Err(WriteError::Paused);
        }
        if let Some(board) = board {
            PolicyGate::check(
                &mut tx,
                &ctx.principal.actor(),
                Some(board),
                Operation::FollowBoard,
                now,
            )
            .await?;
        }
    }
    tx.commit().await?;
    Ok(delay)
}

async fn ended(
    ctx: &Context,
    session: &Session,
    mut access: watch::Receiver<()>,
    mut delay: Duration,
) {
    let mut closed = session.closed.subscribe();
    loop {
        let next = session.deadline().min(Instant::now() + delay);
        tokio::select! {
            biased;
            _ = closed.wait_for(|v| *v) => return,
            event = access.changed() => if event.is_err() { break; },
            _ = sleep_until(next) => {}
        }
        if !session.active() {
            return;
        }
        let Ok(next) = check(ctx, true).await else {
            break;
        };
        delay = next;
    }
    session.close();
}

pub(super) async fn stream(
    ctx: Context,
    session: Arc<Session>,
    registry: &Registry,
) -> Http<Response> {
    let permits = registry.stream(&session)?;
    let access = ctx.state.profile.writer().events().watch_access();
    let delay = check(&ctx, true).await?;
    session.touch()?;
    // The standalone GET never carries replies or board events. No SQLite
    // transaction or producer task lives behind a slow reader.
    let stream = stream::once(async { Ok::<_, Infallible>(Event::default().comment("connected")) })
        .chain(stream::pending())
        .take_until(async move {
            let _permits = permits;
            ended(&ctx, &session, access, delay).await;
        });
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(RECHECK))
        .into_response())
}

pub(super) async fn invoke(
    mut ctx: Context,
    mut call: Call,
    params: Value,
) -> Http<Option<RpcResult>> {
    ctx.connection = call.session.connection.clone();
    let waiting = params["name"] == "janosik_wait_for_decision";
    let deadline = if waiting {
        Duration::from_secs(65)
    } else {
        TOOL_TIMEOUT
    };
    let access = ctx.state.profile.writer().events().watch_access();
    // The operation decides whether a paused key can read a snapshot.
    // A long-running call is rechecked like a live stream.
    let delay = check(&ctx, false).await?;
    // A disconnected request can still own queued writes. On application
    // shutdown interrupt only the read-only approval wait, never a mutation.
    let tool = cancel_writes_on_drop(super::super::call(&ctx, &params));
    let result = tokio::select! {
        biased;
        () = ctx.state.lifecycle.stop.cancelled(), if waiting => return Ok(None),
        _ = &mut call.cancelled => return Ok(None),
        _ = ended(&ctx, &call.session, access, delay) => return Err(Fault::NotFound),
        result = timeout(deadline, tool) =>
            result.unwrap_or(Err((-32001, "Tool timeout"))),
    };
    // Revocation can race the last action. Check before returning any result.
    check(&ctx, false).await?;
    if !call.session.active() {
        return Err(Fault::NotFound);
    }
    Ok(Some(result))
}
