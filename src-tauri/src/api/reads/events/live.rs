use super::{authorize, delta, snapshot_for, AppState, Operation, Principal, WriteError};
use crate::events::{Delivery, Subscription};
use axum::http::{header, HeaderMap};
use axum::response::{
    sse::{Event, Sse},
    IntoResponse, Response,
};
use std::{convert::Infallible, sync::Arc, time::Duration};
use tokio::time::Instant;

const HEARTBEAT: Duration = Duration::from_secs(25);
const AUTH_WINDOW: Duration = Duration::from_millis(500);
const FLUSH_DELAY: Duration = Duration::from_millis(80);

enum End {
    Close,
    Resync,
}

impl From<WriteError> for End {
    fn from(error: WriteError) -> Self {
        match error {
            WriteError::Busy | WriteError::Corrupt | WriteError::Storage(_) => Self::Resync,
            _ => Self::Close,
        }
    }
}

pub(super) struct Feed {
    state: Arc<AppState>,
    principal: Principal,
    subscription: Subscription,
    board: Option<String>,
    // The highest seq covered by the pending page. The next bus message is
    // consumed only after all frames in that page have been yielded.
    through: i64,
    page: Option<delta::Delta>,
    resync: bool,
    heartbeat: Instant,
    check: Instant,
    flush_at: Option<Instant>,
}

impl Feed {
    pub(super) fn personal(
        state: Arc<AppState>,
        principal: Principal,
        subscription: Subscription,
    ) -> Self {
        let now = Instant::now();
        Self {
            state,
            principal,
            subscription,
            board: None,
            through: 0,
            page: None,
            resync: false,
            heartbeat: now + HEARTBEAT,
            check: now + AUTH_WINDOW,
            flush_at: None,
        }
    }

    pub(super) fn board(
        state: Arc<AppState>,
        principal: Principal,
        subscription: Subscription,
        board: String,
        through: i64,
        page: Option<delta::Delta>,
    ) -> Self {
        Self {
            board: Some(board),
            through,
            resync: page.is_none(),
            page,
            ..Self::personal(state, principal, subscription)
        }
    }

    /// The HTTP body owns this state. No detached producer, per-socket
    /// queue or database cursor can outlive a disconnected reader.
    pub(super) fn response(self, headers: &HeaderMap) -> Response {
        let browser = matches!(self.principal, Principal::Owner { .. })
            && headers
                .get(header::ACCEPT)
                .is_some_and(|accept| accept == "text/event-stream");
        let stream = futures_util::stream::unfold(Some(self), move |state| async move {
            let mut feed = state?;
            match feed.next(browser).await {
                Ok(event) => Some((Ok::<_, Infallible>(event), Some(feed))),
                Err(End::Resync) if feed.board.is_some() => {
                    // A terminal hint never carries a partial replay. The
                    // personal stream reconnects and reloads the inbox instead.
                    Some((Ok(Event::default().data(r#"{"type":"resync"}"#)), None))
                }
                Err(_) => None,
            }
        });
        Sse::new(stream).into_response()
    }

    async fn recheck(&mut self) -> Result<(), End> {
        authorize(&self.state, &self.principal, self.board.as_deref()).await?;
        self.check = Instant::now() + AUTH_WINDOW;
        Ok(())
    }

    /// A hint is never the command itself. Every live read has the same
    /// byte ceiling and field projection as the initial catch-up.
    async fn pull(&mut self, hint: Option<i64>) -> Result<(), End> {
        let Some(board) = &self.board else {
            return self.recheck().await;
        };
        let tx = self
            .state
            .profile
            .pool
            .begin()
            .await
            .map_err(WriteError::Storage)?;
        let mut snap = snapshot_for(tx, &self.principal, board, Operation::FollowBoard).await?;
        let upper = hint.unwrap_or(snap.seq);
        if upper > snap.seq || upper < self.through {
            return Err(End::Resync);
        }
        if upper > self.through {
            self.page = Some(
                delta::load(
                    &mut snap.tx,
                    &self.state.replay,
                    board,
                    self.through,
                    upper,
                    &delta::Filters::default(),
                    true,
                )
                .await?
                .ok_or(End::Resync)?,
            );
            self.through = upper;
        }
        snap.tx.commit().await.map_err(WriteError::Storage)?;
        self.check = Instant::now() + AUTH_WINDOW;
        Ok(())
    }

    // WebKitGTK can withhold the end of the last SSE frame until the next
    // write. One ignored comment after a burst releases that tail without
    // polling SQLite, duplicating an event or waking an idle connection.
    fn payload(&mut self, data: &str, browser: bool) -> Event {
        if browser {
            self.flush_at = Some(Instant::now() + FLUSH_DELAY);
        }
        Event::default().data(data)
    }

    async fn next(&mut self, browser: bool) -> Result<Event, End> {
        loop {
            if self.resync {
                return Err(End::Resync);
            }
            // Also covers the case where a slow reader resumes midway
            // through a page, after a token or session has been revoked.
            if self.subscription.access_changed() || Instant::now() >= self.check {
                self.recheck().await?;
                continue;
            }
            if self.page.is_some() && Instant::now() >= self.heartbeat {
                // A slow socket can take more than one heartbeat to drain
                // its snapshot. Keep the remaining page and its exact cursor.
                self.recheck().await?;
                self.heartbeat = Instant::now() + HEARTBEAT;
                return Ok(Event::default().data(r#"{"type":"keepalive"}"#));
            }
            if let Some(page) = &mut self.page {
                if let Some(frame) = page.pop() {
                    return Ok(self.payload(&frame, browser));
                }
                self.page = None;
            }
            let message = tokio::select! {
                biased;
                _=tokio::time::sleep_until(self.heartbeat)=>{
                    self.flush_at = None;
                    self.pull(None).await?;
                    self.heartbeat=Instant::now()+HEARTBEAT;
                    return Ok(Event::default().data(r#"{"type":"keepalive"}"#))
                }
                message=self.subscription.recv()=>message,
                _=tokio::time::sleep_until(self.flush_at.unwrap_or(self.heartbeat)), if self.flush_at.is_some()=>{
                    self.flush_at = None;
                    return Ok(Event::default().comment("flush"));
                }
            };
            match message {
                Delivery::Command(seq) if seq > self.through => self.pull(Some(seq)).await?,
                Delivery::Command(_) => continue,
                Delivery::Access => self.recheck().await?,
                Delivery::Json(frame) => {
                    if self.subscription.access_changed()
                        || Instant::now() >= self.check
                        || matches!(self.principal, Principal::Pat { .. })
                    {
                        self.recheck().await?;
                    }
                    return Ok(self.payload(&frame, browser));
                }
                Delivery::Resync => return Err(End::Resync),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::{access::Access, access_tests::Site},
        events::Target,
        window::DesktopSession,
    };
    use axum::body::to_bytes;
    use tempfile::tempdir;
    type Test = Result<(), Box<dyn std::error::Error>>;

    #[tokio::test]
    async fn a_delayed_replay_keeps_its_page_across_heartbeat_ticks() -> Test {
        let dir = tempdir()?;
        let site = Site::new(dir.path()).await;
        assert_eq!(site.send(site.owner()).await.status(), 200);
        let state = Arc::new(AppState {
            profile: site.profile.clone(),
            access: Access::new(&DesktopSession {
                port: 3848,
                access_token: "test".into(),
            }),
            replay: Default::default(),
            counts: Default::default(),
            uploads: Default::default(),
            lifecycle: Default::default(),
        });
        let owner = Principal::Owner {
            user_id: site.profile.owner_id().to_owned(),
        };
        let channel = state
            .profile
            .writer()
            .events()
            .subscribe(Target::Board(site.board.clone()))?;
        let mut tx = state.profile.pool.begin().await?;
        let page = delta::load(
            &mut tx,
            &state.replay,
            &site.board,
            0,
            1,
            &Default::default(),
            true,
        )
        .await?;
        tx.commit().await?;
        let mut feed = Feed::board(state, owner, channel, site.board.clone(), 1, page);
        // Advance the deadline, rather than waiting on a real socket or timer.
        feed.heartbeat = Instant::now();
        site.profile.writer().events().publish(
            Target::Board(site.board.clone()),
            crate::events::Message::Resync,
        );
        let bytes = to_bytes(feed.response(&HeaderMap::new()).into_body(), 8192).await?;
        let data = std::str::from_utf8(&bytes)?;
        let kinds = data
            .split("\n\n")
            .filter_map(|s| s.strip_prefix("data:"))
            .map(|s| serde_json::from_str::<serde_json::Value>(s).unwrap()["type"].clone())
            .collect::<Vec<_>>();
        assert_eq!(kinds, ["keepalive", "command", "resync"]);
        site.close().await;
        Ok(())
    }
}
