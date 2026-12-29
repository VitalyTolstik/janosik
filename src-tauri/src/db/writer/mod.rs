//! Sole write queue for one open profile. No HTTP or IPC types reach the worker.

pub(crate) mod approvals;
pub(crate) mod attachments;
pub(crate) mod batch;
pub(crate) mod board_lifecycle;
mod cards;
pub(crate) use cards::at_capacity;
mod checklists;
mod claims;
mod columns;
mod command;
pub(crate) mod comments;
pub(crate) use command::{done_columns, known_action, meets_definition_of_done};
mod create;
mod duplicate;
mod epics;
mod events;
mod input;
pub(crate) use input::trim;
pub(crate) mod inbox;
pub(crate) mod intents;
mod labels;
mod links;
#[cfg(test)]
mod replay_tests;
mod restore;
pub(crate) mod runs;
pub(crate) mod sessions;
#[cfg(test)]
mod tests;
pub(crate) mod tokens;
pub(crate) mod transfer;
pub(crate) mod workflow;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{pool::PoolConnection, Connection, Sqlite};
use std::{collections::BTreeMap, fs::File, sync::Arc};
use tokio::{
    sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
};

const MAX_PENDING: usize = 64;
const BYTE_BUDGET: usize = 16 * 1024 * 1024;
const MAX_ACTION: usize = 2 * 1024 * 1024;
pub(crate) const MAX_BATCH: usize = 100;
pub(crate) const MAX_VERSIONS: usize = 100;
const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

/// Supplied by trusted authentication code. Never deserialize from a request body.
#[derive(Clone, Serialize, Deserialize, Eq, PartialEq)]
pub struct Actor {
    pub user_id: String,
    pub token_id: Option<String>,
    /// Internal FIFO only. A rotated key cannot lend its grant to queued work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_hash: Option<String>,
    pub session_id: Option<String>,
}

impl Actor {
    fn kind(&self) -> &'static str {
        if self.token_id.is_some() {
            "agent"
        } else {
            "human"
        }
    }
}

/// Internal envelope. The path supplies board_id even when the action names another board.
#[derive(Clone, Serialize, Deserialize)]
pub struct Command {
    pub actor: Actor,
    pub board_id: String,
    pub command_id: String,
    pub action: Value,
    pub if_match: Option<i64>,
    pub if_match_versions: BTreeMap<String, i64>,
}

#[derive(Debug)]
pub struct Receipt {
    pub response: Value,
    pub replayed: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum WriteError {
    #[error("payload_too_large")]
    TooLarge,
    #[error("writer_busy")]
    Busy,
    #[error("writer_unavailable")]
    Closed,
    #[error("invalid_command")]
    Invalid,
    #[error("mention_not_member")]
    UnknownMention(Vec<String>),
    #[error("validation_failed")]
    InvalidField(&'static str),
    #[error("comment_history_gap")]
    HistoryGap,
    #[error("unsupported_command")]
    Unsupported,
    #[error("workflow_conflict")]
    Workflow(Value),
    #[error("validation_failed")]
    InvalidWorkflow(Value),
    #[error("wip_limit")]
    Wip(String, i64),
    #[error("card_keys_backfilling")]
    CardKeysBackfilling,
    #[error("invalid_label")]
    InvalidLabel(usize),
    #[error("forbidden")]
    Forbidden,
    #[error("scope_denied")]
    ScopeDenied,
    #[error("destructive_denied")]
    DestructiveDenied,
    #[error("approval_required")]
    ApprovalRequired,
    #[error("approval_required")]
    PendingApproval(Value),
    #[error("approval_not_found")]
    ApprovalNotFound,
    #[error("approval_owner_mismatch")]
    ApprovalOwner,
    #[error("approval_mismatch")]
    ApprovalMismatch,
    #[error("approval_conflict")]
    ApprovalConflict,
    #[error("approval_consumed")]
    ApprovalConsumed,
    #[error("approval_mismatch")]
    PlanHashMismatch,
    #[error("agent_paused")]
    Paused,
    #[error("agent_session_invalid")]
    InvalidSession,
    #[error("agent_session_closed")]
    SessionClosed,
    #[error("agent_session_required")]
    SessionRequired,
    #[error("agent_session_stale")]
    SessionStale,
    #[error("pat_required")]
    PatRequired,
    #[error("pat_forbidden")]
    PatForbidden,
    #[error("board_not_found")]
    NotFound,
    #[error("token_not_found")]
    TokenNotFound,
    #[error("token_inactive")]
    TokenInactive,
    #[error("token_revoked")]
    TokenRevoked,
    #[error("restore_target_missing")]
    RestoreTargetMissing,
    #[error("attachment_original_unavailable")]
    AttachmentOriginalUnavailable,
    #[error("retention_expired")]
    RetentionExpired,
    #[error("column_deleted")]
    ColumnDeleted,
    #[error("board_archived")]
    Archived,
    #[error("id_conflict")]
    IdConflict(i64),
    #[error("link_cycle")]
    LinkCycle,
    #[error("idempotency_conflict")]
    IdentityConflict,
    #[error("idempotency_conflict")]
    DuplicateCommand,
    #[error("version_conflict")]
    StaleEntities(i64, BTreeMap<String, i64>),
    #[error("limit_exceeded")]
    RunLimit(usize, usize),
    #[error("run_conflict")]
    RunConflict,
    #[error("run_not_found")]
    RunNotFound,
    #[error("run_expired")]
    RunExpired,
    #[error("run_conflict")]
    RevertConflict(Value),
    #[error("description_conflict")]
    DescriptionConflict(Value),
    #[error("comment_edit_conflict")]
    CommentEditConflict(Value),
    #[error("version_conflict")]
    VersionConflict(i64),
    #[error("sequence_exhausted")]
    Exhausted,
    #[error("attachment_limit")]
    AttachmentLimit,
    #[error("attachment_in_use")]
    AttachmentInUse,
    #[error("attachment_unavailable")]
    FileIo,
    #[error("storage_error")]
    Storage(#[from] sqlx::Error),
    #[error("invalid_command_log")]
    Corrupt,
}

impl WriteError {
    pub fn status(&self) -> u16 {
        match self {
            Self::TooLarge => 413,
            Self::RetentionExpired => 410,
            Self::Busy | Self::Closed => 503,
            Self::DuplicateCommand
            | Self::AttachmentLimit
            | Self::UnknownMention(_)
            | Self::InvalidField(_)
            | Self::InvalidWorkflow(_)
            | Self::Invalid
            | Self::Unsupported
            | Self::InvalidLabel(_) => 400,
            Self::Forbidden
            | Self::ScopeDenied
            | Self::DestructiveDenied
            | Self::Paused
            | Self::SessionRequired
            | Self::PatRequired
            | Self::PatForbidden
            | Self::ApprovalOwner
            | Self::InvalidSession => 403,
            Self::Workflow(_) | Self::ApprovalRequired | Self::Archived => 409,
            Self::NotFound
            | Self::TokenNotFound
            | Self::RestoreTargetMissing
            | Self::AttachmentOriginalUnavailable
            | Self::ApprovalNotFound
            | Self::RunNotFound => 404,
            Self::StaleEntities(..)
            | Self::TokenInactive
            | Self::TokenRevoked
            | Self::AttachmentInUse
            | Self::HistoryGap
            | Self::RunLimit(..)
            | Self::RunConflict
            | Self::RunExpired
            | Self::ColumnDeleted
            | Self::RevertConflict(_)
            | Self::PendingApproval(_)
            | Self::ApprovalMismatch
            | Self::ApprovalConflict
            | Self::ApprovalConsumed
            | Self::PlanHashMismatch
            | Self::SessionClosed
            | Self::SessionStale
            | Self::DescriptionConflict(_)
            | Self::CommentEditConflict(_)
            | Self::IdConflict(_)
            | Self::LinkCycle
            | Self::IdentityConflict
            | Self::VersionConflict(_)
            | Self::Wip(..)
            | Self::CardKeysBackfilling => 409,
            Self::Exhausted | Self::FileIo | Self::Storage(_) | Self::Corrupt => 500,
        }
    }

    pub fn retry_after_seconds(&self) -> Option<u32> {
        matches!(self, Self::Busy).then_some(1)
    }
}

type Reply = Result<Receipt, WriteError>;

tokio::task_local! {
    static CANCEL_ON_DROP: ();
}

/// Opt in only for callers whose lifetime tracks the operation itself.
/// Ordinary request disconnects must leave accepted writes in the FIFO.
pub(crate) async fn cancel_writes_on_drop<T>(task: impl std::future::Future<Output = T>) -> T {
    CANCEL_ON_DROP.scope((), task).await
}

pub(crate) fn valid_client_run_id(key: &str) -> bool {
    (8..=64).contains(&key.len())
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

// Only trusted adapters construct these jobs. Keep a single serialized buffer
// per pending write so that a batch counts against the same FIFO byte budget.
#[derive(Serialize, Deserialize)]
enum Write {
    Single(Command, Option<String>),
    Batch(batch::Batch),
    Intent(intents::Intent),
    Comment(comments::Update),
    Inbox(inbox::Update),
    Attachment(attachments::Update),
    Token(tokens::Update),
    Approval(approvals::Update),
    Authorized(approvals::Submission),
    Session(sessions::Update),
    Revert(runs::Revert),
    Transfer(transfer::Import),
    BoardLifecycle(board_lifecycle::Update),
    PurgeAttachments,
}

impl Write {
    fn encode(mut self) -> Result<Box<[u8]>, WriteError> {
        let commands = match &mut self {
            Write::Single(cmd, key) => {
                if key.as_deref().is_some_and(|k| !valid_client_run_id(k)) {
                    return Err(WriteError::Invalid);
                }
                std::slice::from_mut(cmd)
            }
            Write::Batch(batch) => {
                if !(1..=MAX_BATCH).contains(&batch.commands.len())
                    || batch
                        .client_run_id
                        .as_deref()
                        .is_some_and(|k| !valid_client_run_id(k))
                {
                    return Err(WriteError::Invalid);
                }
                batch.commands.as_mut_slice()
            }
            Write::Authorized(submission) => &mut submission.batch.commands,
            Write::Intent(_)
            | Write::Comment(_)
            | Write::Inbox(_)
            | Write::Attachment(_)
            | Write::Token(_)
            | Write::Approval(_)
            | Write::Session(_)
            | Write::Revert(_)
            | Write::Transfer(_)
            | Write::PurgeAttachments
            | Write::BoardLifecycle(_) => &mut [],
        };
        for command in commands {
            command
                .action
                .as_object_mut()
                .ok_or(WriteError::Invalid)?
                .insert("boardId".into(), Value::String(command.board_id.clone()));
        }
        let bytes = serde_json::to_vec(&self).map_err(|_| WriteError::Invalid)?;
        // Fast path: no individual action can exceed its enclosing job.
        if bytes.len() > MAX_ACTION {
            match &self {
                Self::Single(cmd, _) => check_action_bytes(&cmd.action)?,
                Self::Batch(batch) => {
                    for cmd in &batch.commands {
                        check_action_bytes(&cmd.action)?;
                    }
                }
                Self::Authorized(submission) => {
                    for cmd in &submission.batch.commands {
                        check_action_bytes(&cmd.action)?;
                    }
                }
                Self::Intent(intent) => check_action_bytes(&intent.body)?,
                Self::Approval(update) => update.check_size()?,
                Self::Transfer(_) if bytes.len() <= BYTE_BUDGET => {}
                Self::Transfer(_) => return Err(WriteError::TooLarge),
                Self::Comment(_)
                | Self::Inbox(_)
                | Self::Attachment(_)
                | Self::Token(_)
                | Self::Session(_)
                | Self::Revert(_)
                | Self::PurgeAttachments
                | Self::BoardLifecycle(_) => return Err(WriteError::TooLarge),
            }
        }
        Ok(bytes.into_boxed_slice())
    }

    async fn apply(self, db: &mut sqlx::SqliteConnection) -> Reply {
        let now: i64 = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
            .fetch_one(&mut *db)
            .await?;
        match self {
            Self::Single(cmd, run) => batch::single(db, cmd, run, now).await,
            Self::Batch(batch) => batch::apply(db, batch, now).await,
            Self::Intent(intent) => intents::apply(db, intent, now).await,
            Self::Comment(update) => comments::apply(db, update, now).await,
            Self::Attachment(update) => attachments::apply(db, update, now).await,
            Self::Inbox(update) => inbox::apply(db, update, now).await,
            Self::Token(update) => tokens::apply(db, update, now).await,
            Self::Approval(update) => approvals::manage(db, update, now).await,
            Self::Authorized(submission) => approvals::submit(db, submission, now).await,
            Self::Session(update) => sessions::apply(db, update, now).await,
            Self::Revert(revert) => runs::apply(db, revert, now).await,
            Self::Transfer(import) => transfer::apply(db, import, now).await,
            Self::BoardLifecycle(update) => board_lifecycle::apply(db, update, now).await,
            Self::PurgeAttachments => attachments::purge_expired(db, now).await,
        }
    }
}

fn check_action_bytes(action: &Value) -> Result<(), WriteError> {
    if serde_json::to_vec(action)
        .map_err(|_| WriteError::Invalid)?
        .len()
        > MAX_ACTION
    {
        return Err(WriteError::TooLarge);
    }
    Ok(())
}

struct Pending {
    encoded: Box<[u8]>,
    reply: oneshot::Sender<Reply>,
    cancel_on_drop: bool,
    _bytes: OwnedSemaphorePermit,
    files: Vec<crate::media::Published>,
}

enum Job {
    Command(Pending),
    Snapshot {
        ready: oneshot::Sender<()>,
        resume: oneshot::Receiver<()>,
    },
}

struct Queue {
    sender: mpsc::Sender<Job>,
    bytes: Arc<Semaphore>,
}

impl Queue {
    fn new() -> (Self, mpsc::Receiver<Job>) {
        let (sender, receiver) = mpsc::channel(MAX_PENDING);
        (
            Self {
                sender,
                bytes: Arc::new(Semaphore::new(BYTE_BUDGET)),
            },
            receiver,
        )
    }

    fn enqueue(&self, encoded: Box<[u8]>) -> Result<oneshot::Receiver<Reply>, WriteError> {
        self.enqueue_files(encoded, Vec::new())
    }

    fn enqueue_files(
        &self,
        encoded: Box<[u8]>,
        files: Vec<crate::media::Published>,
    ) -> Result<oneshot::Receiver<Reply>, WriteError> {
        if encoded.len() > BYTE_BUDGET {
            return Err(WriteError::TooLarge);
        }
        let bytes = self
            .bytes
            .clone()
            .try_acquire_many_owned(encoded.len() as u32)
            .map_err(|_| WriteError::Busy)?;
        let (reply, result) = oneshot::channel();
        self.send(Job::Command(Pending {
            encoded,
            reply,
            cancel_on_drop: CANCEL_ON_DROP.try_with(|_| ()).is_ok(),
            _bytes: bytes,
            files,
        }))?;
        Ok(result)
    }

    fn send(&self, job: Job) -> Result<(), WriteError> {
        self.sender.try_send(job).map_err(|e| match e {
            mpsc::error::TrySendError::Full(_) => WriteError::Busy,
            mpsc::error::TrySendError::Closed(_) => WriteError::Closed,
        })
    }
}

pub struct Writer {
    queue: Queue,
    hub: crate::events::Hub,
    worker: JoinHandle<()>,
}

impl Writer {
    pub(crate) async fn start(
        mut conn: PoolConnection<Sqlite>,
        lock: Arc<File>,
    ) -> Result<Self, WriteError> {
        events::install(&mut conn).await?;
        let hub = crate::events::Hub::default();
        let publisher = hub.clone();
        let (queue, mut receiver) = Queue::new();
        let worker = tokio::spawn(async move {
            while let Some(job) = receiver.recv().await {
                match job {
                    Job::Command(pending) => {
                        let reply = execute_and_publish(
                            &mut conn,
                            &pending.encoded,
                            &publisher,
                            pending.cancel_on_drop.then_some(&pending.reply),
                        )
                        .await;
                        for files in pending.files {
                            attachments::settle(&mut conn, files, &reply).await;
                        }
                        let _ = pending.reply.send(reply);
                    }
                    Job::Snapshot { ready, resume } => {
                        if ready.send(()).is_ok() {
                            let _ = resume.await;
                        }
                    }
                }
            }
            drop(conn);
            drop(lock);
        });
        Ok(Self { queue, worker, hub })
    }

    pub(crate) fn events(&self) -> &crate::events::Hub {
        &self.hub
    }

    pub(crate) async fn purge_expired_attachments(
        &self,
    ) -> Result<Vec<(String, Option<String>)>, WriteError> {
        let reply = self.queue.enqueue(Write::PurgeAttachments.encode()?)?;
        let receipt = reply.await.map_err(|_| WriteError::Closed)??;
        serde_json::from_value(receipt.response).map_err(|_| WriteError::Corrupt)
    }

    #[cfg(test)]
    pub(crate) fn queued(&self) -> usize {
        MAX_PENDING - self.queue.sender.capacity()
    }

    pub async fn submit(&self, command: Command) -> Reply {
        self.submit_single(command, None).await
    }

    pub(crate) async fn submit_single(&self, command: Command, run: Option<String>) -> Reply {
        self.enqueue(Write::Single(command, run)).await
    }

    pub(crate) async fn submit_intent(&self, intent: intents::Intent) -> Reply {
        self.enqueue(Write::Intent(intent)).await
    }

    pub(crate) async fn submit_authorized(&self, submission: approvals::Submission) -> Reply {
        self.enqueue(Write::Authorized(submission)).await
    }

    pub(crate) async fn submit_approval(&self, update: approvals::Update) -> Reply {
        self.enqueue(Write::Approval(update)).await
    }

    pub(crate) async fn submit_session(&self, update: sessions::Update) -> Reply {
        self.enqueue(Write::Session(update)).await
    }

    pub(crate) async fn submit_revert(&self, revert: runs::Revert) -> Reply {
        self.enqueue(Write::Revert(revert)).await
    }

    pub(crate) async fn submit_board_lifecycle(&self, update: board_lifecycle::Update) -> Reply {
        self.enqueue(Write::BoardLifecycle(update)).await
    }

    pub(crate) async fn submit_comment(&self, update: comments::Update) -> Reply {
        self.enqueue(Write::Comment(update)).await
    }

    pub(crate) async fn submit_inbox(&self, update: inbox::Update) -> Reply {
        self.enqueue(Write::Inbox(update)).await
    }

    pub(crate) async fn submit_token(&self, update: tokens::Update) -> Reply {
        self.enqueue(Write::Token(update)).await
    }

    /// Best effort. An authenticated request never waits for a usage stamp.
    pub(crate) fn record_token_use(&self, actor: Actor) {
        let Some(id) = actor.token_id.clone() else {
            return;
        };
        let write = Write::Token(tokens::Update {
            actor,
            change: tokens::Change::Used(id),
        });
        if let Ok(bytes) = write.encode() {
            drop(self.queue.enqueue(bytes));
        }
    }

    pub(crate) async fn submit_attachment(
        &self,
        update: attachments::Update,
        files: Option<crate::media::Published>,
    ) -> Reply {
        self.queue
            .enqueue_files(
                Write::Attachment(update).encode()?,
                files.into_iter().collect(),
            )?
            .await
            .map_err(|_| WriteError::Closed)?
    }

    pub(crate) async fn submit_transfer(
        &self,
        import: transfer::Import,
        files: Vec<crate::media::Published>,
    ) -> Reply {
        self.queue
            .enqueue_files(Write::Transfer(import).encode()?, files)?
            .await
            .map_err(|_| WriteError::Closed)?
    }

    async fn enqueue(&self, write: Write) -> Reply {
        self.queue
            .enqueue(write.encode()?)?
            .await
            .map_err(|_| WriteError::Closed)?
    }

    /// Drain earlier writes, then hold the queue without a database transaction.
    /// Dropping the sender resumes writes, including on failure or cancellation.
    pub(crate) async fn pause(&self) -> Result<oneshot::Sender<()>, WriteError> {
        let (ready, wait) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        self.queue.send(Job::Snapshot { ready, resume })?;
        wait.await.map_err(|_| WriteError::Closed)?;
        Ok(release)
    }

    pub(crate) async fn shutdown(self) {
        drop(self.queue);
        let _ = self.worker.await;
    }
}

// Transaction fixtures use a standalone connection without starting the
// profile worker. Give them the same temporary triggers as production.
#[cfg(test)]
async fn execute(conn: &mut sqlx::SqliteConnection, encoded: &[u8]) -> Reply {
    events::install(conn).await?;
    execute_and_publish(conn, encoded, &crate::events::Hub::default(), None).await
}

async fn execute_and_publish(
    conn: &mut sqlx::SqliteConnection,
    encoded: &[u8],
    hub: &crate::events::Hub,
    cancel_on_drop: Option<&oneshot::Sender<Reply>>,
) -> Reply {
    let cancelled = || cancel_on_drop.is_some_and(oneshot::Sender::is_closed);
    if cancelled() {
        return Err(WriteError::Closed);
    }
    let request: Write = serde_json::from_slice(encoded).map_err(|_| WriteError::Invalid)?;
    let checking_history = matches!(
        &request,
        Write::Comment(comments::Update {
            change: comments::Change::Edit { .. },
            ..
        }) | Write::Attachment(attachments::Update {
            change: attachments::Change::Delete { .. },
            ..
        })
    );
    let batch_board = match &request {
        Write::Batch(batch) if batch.commands.len() > 1 => Some(batch.commands[0].board_id.clone()),
        Write::Authorized(submission) if submission.batch.commands.len() > 1 => {
            Some(submission.batch.commands[0].board_id.clone())
        }
        _ => None,
    };
    let capture = events::Capture::new(&request);
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    let (result, events) = match request.apply(&mut tx).await {
        Ok(receipt) => {
            let events = capture.collect(&mut tx, &receipt).await?;
            (Ok(receipt), Some(events))
        }
        Err(error @ WriteError::PendingApproval(_)) => {
            // The plan executor rolled back the attempted command before
            // recording the request. Publish its hint only after commit.
            let receipt = Receipt {
                response: Value::Null,
                replayed: false,
            };
            let events = capture.collect(&mut tx, &receipt).await?;
            (Err(error), Some(events))
        }
        // The authorized preflight on an edit can persist a broken history
        // marker before any domain changes. Report that conflict after commit.
        Err(WriteError::HistoryGap) if checking_history => (Err(WriteError::HistoryGap), None),
        Err(error) => {
            tx.rollback().await?;
            if let Some(board) = batch_board {
                return Err(command::after_rollback(conn, &board, error).await?);
            }
            return Err(error);
        }
    };
    // Cancellation during execution also rolls back the sequence and hints.
    // Once COMMIT starts, finish it and publish even if the caller goes away.
    if cancelled() {
        tx.rollback().await?;
        return Err(WriteError::Closed);
    }
    tx.commit().await?;
    if let Some(events) = events {
        events.publish(hub);
    }
    result
}
