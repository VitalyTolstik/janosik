use super::{Fault, Http, Principal, Value};
use axum::http::HeaderValue;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    sync::{oneshot, watch, OwnedSemaphorePermit, Semaphore},
    time::Instant,
};

const MAX_SESSIONS: usize = 32;
const PER_TOKEN: usize = 4;
const IDLE: Duration = Duration::from_secs(30 * 60);
const MAX_CALLS: usize = 4;

pub(super) struct Registry {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    posts: Arc<Semaphore>,
    cancellations: Arc<Semaphore>,
    streams: Arc<Semaphore>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            sessions: Mutex::default(),
            posts: Arc::new(Semaphore::new(16)),
            cancellations: Arc::new(Semaphore::new(4)),
            streams: Arc::new(Semaphore::new(MAX_SESSIONS)),
        }
    }
}

pub(super) struct Admission {
    _profile: OwnedSemaphorePermit,
    _session: Option<OwnedSemaphorePermit>,
    pub(super) cancel_only: bool,
}

impl Registry {
    fn active(&self) -> Http<MutexGuard<'_, HashMap<String, Arc<Session>>>> {
        let mut sessions = self.sessions.lock().map_err(|_| Fault::Internal)?;
        // Lazy eviction bounds idle sessions without a task keeping the
        // profile alive. Open streams additionally enforce their own expiry.
        sessions.retain(|_, session| session.active());
        Ok(sessions)
    }

    // A disconnected client may have no live stream watching revocations.
    // Recover its slot on key rotation or when the profile would be full.
    // Never hold the registry lock across database access or remove a
    // session created after the candidate list was captured.
    pub(super) async fn reap_invalid(&self, ctx: &super::Context) -> Http<()> {
        let Principal::Pat {
            token_id,
            token_hash,
            board,
            user_id,
            ..
        } = &ctx.principal
        else {
            return Err(Fault::Forbidden);
        };
        let candidates: Vec<_> = {
            let sessions = self.active()?;
            sessions
                .values()
                .filter(|s| {
                    sessions.len() >= MAX_SESSIONS
                        || (s.token_id == *token_id
                            && (s.token_hash != *token_hash
                                || s.user_id != *user_id
                                || s.board != *board))
                })
                .cloned()
                .collect()
        };
        if candidates.is_empty() {
            return Ok(());
        }
        let mut tx = ctx
            .state
            .profile
            .pool
            .begin()
            .await
            .map_err(|_| Fault::Internal)?;
        for stale in candidates {
            let old = Principal::Pat {
                user_id: stale.user_id.clone(),
                board: stale.board.clone(),
                token_id: stale.token_id.clone(),
                token_hash: stale.token_hash.clone(),
                session_id: None,
                budget: None,
            };
            match old.check_credential(&mut tx).await {
                Ok(()) => {}
                Err(crate::db::writer::WriteError::Forbidden) => stale.close(),
                Err(_) => return Err(Fault::Internal),
            }
        }
        tx.commit().await.map_err(|_| Fault::Internal)
    }

    pub(super) fn open(&self, principal: &Principal, version: &'static str) -> Http<HeaderValue> {
        let Principal::Pat {
            token_id,
            token_hash,
            user_id,
            board,
            ..
        } = principal
        else {
            return Err(Fault::Forbidden);
        };
        let mut random = [0; 32];
        getrandom::fill(&mut random).map_err(|_| Fault::Internal)?;
        let id = URL_SAFE_NO_PAD.encode(random);
        let header = HeaderValue::try_from(id.as_str()).map_err(|_| Fault::Internal)?;
        let mut sessions = self.active()?;
        if sessions.len() >= MAX_SESSIONS
            || sessions
                .values()
                .filter(|s| s.token_id == *token_id)
                .count()
                >= PER_TOKEN
            || sessions.contains_key(&id)
        {
            return Err(Fault::Busy);
        }
        sessions.insert(
            id,
            Arc::new(Session {
                connection: Arc::default(),
                token_id: token_id.clone(),
                token_hash: token_hash.clone(),
                user_id: user_id.clone(),
                board: board.clone(),
                version,
                state: Mutex::new(State {
                    ready: false,
                    deadline: Instant::now() + IDLE,
                    calls: HashMap::new(),
                }),
                closed: watch::Sender::default(),
                stream: Arc::new(Semaphore::new(1)),
                posts: Arc::new(Semaphore::new(MAX_CALLS)),
                cancellations: Arc::new(Semaphore::new(1)),
            }),
        );
        Ok(header)
    }

    pub(super) fn lookup(
        &self,
        id: &str,
        principal: &Principal,
        version: Option<&str>,
    ) -> Http<Arc<Session>> {
        if id.is_empty() || id.len() > 128 || !id.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Fault::Invalid);
        }
        let session = self.active()?.get(id).cloned().ok_or(Fault::NotFound)?;
        let Principal::Pat {
            token_id,
            token_hash,
            user_id,
            board,
            ..
        } = principal
        else {
            return Err(Fault::Forbidden);
        };
        if session.token_id != *token_id
            || session.token_hash != *token_hash
            || session.user_id != *user_id
            || session.board != *board
        {
            return Err(Fault::Forbidden);
        }
        if version.unwrap_or("2025-03-26") != session.version {
            return Err(Fault::Version);
        }
        Ok(session)
    }

    pub(super) fn stream(
        &self,
        session: &Session,
    ) -> Http<(OwnedSemaphorePermit, OwnedSemaphorePermit)> {
        let local = session
            .stream
            .clone()
            .try_acquire_owned()
            .map_err(|_| Fault::Conflict)?;
        let global = self
            .streams
            .clone()
            .try_acquire_owned()
            .map_err(|_| Fault::Busy)?;
        Ok((local, global))
    }

    pub(super) fn admit(&self, session: Option<&Session>) -> Http<Admission> {
        let reserve = |global: &Arc<Semaphore>, local: Option<&Arc<Semaphore>>, cancel_only| {
            Ok(Admission {
                _profile: global
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| Fault::Busy)?,
                _session: local
                    .map(|s| s.clone().try_acquire_owned())
                    .transpose()
                    .map_err(|_| Fault::Busy)?,
                cancel_only,
            })
        };
        let slot: Http<Admission> = reserve(&self.posts, session.map(|s| &s.posts), false);
        match (slot, session) {
            (Err(Fault::Busy), Some(s)) => {
                reserve(&self.cancellations, Some(&s.cancellations), true)
            }
            (result, _) => result,
        }
    }
}

pub(super) struct Session {
    pub(super) connection: Arc<super::super::agents::Connection>,
    token_id: String,
    token_hash: String,
    user_id: String,
    board: Option<String>,
    version: &'static str,
    state: Mutex<State>,
    pub(super) closed: watch::Sender<bool>,
    stream: Arc<Semaphore>,
    posts: Arc<Semaphore>,
    cancellations: Arc<Semaphore>,
}

struct State {
    ready: bool,
    deadline: Instant,
    // The JSON spelling keeps numeric id 0 distinct from the string "0".
    calls: HashMap<String, Option<oneshot::Sender<()>>>,
}

impl Session {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn close(&self) {
        self.closed.send_replace(true);
    }

    pub(super) fn active(&self) -> bool {
        if self.deadline() <= Instant::now() {
            self.close();
        }
        !*self.closed.borrow()
    }

    pub(super) fn deadline(&self) -> Instant {
        self.lock().deadline
    }

    pub(super) fn touch(&self) -> Http<()> {
        if !self.active() {
            return Err(Fault::NotFound);
        }
        self.lock().deadline = Instant::now() + IDLE;
        Ok(())
    }

    pub(super) fn ready(&self) -> bool {
        self.lock().ready
    }

    pub(super) fn initialize(&self) {
        self.lock().ready = true;
    }

    pub(super) fn register(self: &Arc<Self>, id: &Value) -> Http<Call> {
        let mut state = self.lock();
        let key = id.to_string();
        if state.calls.contains_key(&key) {
            return Err(Fault::Conflict);
        }
        if state.calls.len() >= MAX_CALLS {
            return Err(Fault::Busy);
        }
        let (sender, cancelled) = oneshot::channel();
        state.calls.insert(key.clone(), Some(sender));
        Ok(Call {
            session: self.clone(),
            key,
            cancelled,
        })
    }

    pub(super) fn cancel(&self, id: &Value) {
        if let Some(tx) = self
            .lock()
            .calls
            .get_mut(&id.to_string())
            .and_then(Option::take)
        {
            let _ = tx.send(());
        }
    }
}

pub(super) struct Call {
    pub(super) session: Arc<Session>,
    key: String,
    pub(super) cancelled: oneshot::Receiver<()>,
}

impl Drop for Call {
    fn drop(&mut self) {
        self.session.lock().calls.remove(&self.key);
    }
}

#[test]
fn typed_request_ids_cancel_independently_and_idle_sessions_expire() {
    let registry = Registry::default();
    let principal = Principal::Pat {
        user_id: "owner".into(),
        token_id: "key".into(),
        token_hash: "digest".into(),
        board: None,
        session_id: None,
        budget: None,
    };
    let sid = registry.open(&principal, "2025-03-26").unwrap();
    let lookup = || registry.lookup(sid.to_str().unwrap(), &principal, None);
    let session = lookup().unwrap();
    let mut numeric = session.register(&Value::from(0)).unwrap();
    let mut text = session.register(&Value::from("0")).unwrap();
    assert!(matches!(
        session.register(&Value::from(0)),
        Err(Fault::Conflict)
    ));
    session.cancel(&Value::from("0"));
    assert!(text.cancelled.try_recv().is_ok());
    assert_eq!(
        numeric.cancelled.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    );
    drop(text);
    assert!(session.register(&Value::from("0")).is_ok());
    session.lock().deadline = Instant::now();
    assert!(matches!(lookup(), Err(Fault::NotFound)));
    assert!(*session.closed.borrow());
}
