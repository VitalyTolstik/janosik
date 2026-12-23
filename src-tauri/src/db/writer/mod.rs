//! Sole write queue for one open profile. No HTTP or IPC types reach the worker.

mod cards;
mod checklists;
mod columns;
mod command;
pub(crate) use command::done_columns;
mod create;
mod duplicate;
mod epics;
mod input;
mod labels;
mod links;
#[cfg(test)]
mod replay_tests;
#[cfg(test)]
mod tests;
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
const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

/// Supplied by trusted authentication code. Never deserialize from a request body.
#[derive(Clone, Serialize, Deserialize)]
pub struct Actor {
    pub user_id: String,
    pub token_id: Option<String>,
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
    #[error("agent_paused")]
    Paused,
    #[error("agent_session_invalid")]
    InvalidSession,
    #[error("board_not_found")]
    NotFound,
    #[error("restore_target_missing")]
    RestoreTargetMissing,
    #[error("board_archived")]
    Archived,
    #[error("id_conflict")]
    IdConflict(i64),
    #[error("idempotency_conflict")]
    IdentityConflict,
    #[error("version_conflict")]
    VersionConflict(i64),
    #[error("sequence_exhausted")]
    Exhausted,
    #[error("storage_error")]
    Storage(#[from] sqlx::Error),
    #[error("invalid_command_log")]
    Corrupt,
}

impl WriteError {
    pub fn status(&self) -> u16 {
        match self {
            Self::TooLarge => 413,
            Self::Busy | Self::Closed => 503,
            Self::InvalidWorkflow(_)
            | Self::Invalid
            | Self::Unsupported
            | Self::InvalidLabel(_) => 400,
            Self::Forbidden
            | Self::ScopeDenied
            | Self::DestructiveDenied
            | Self::Paused
            | Self::InvalidSession => 403,
            Self::Workflow(_) | Self::ApprovalRequired | Self::Archived => 409,
            Self::NotFound | Self::RestoreTargetMissing => 404,
            Self::IdConflict(_)
            | Self::IdentityConflict
            | Self::VersionConflict(_)
            | Self::Wip(..)
            | Self::CardKeysBackfilling => 409,
            Self::Exhausted | Self::Storage(_) | Self::Corrupt => 500,
        }
    }

    pub fn retry_after_seconds(&self) -> Option<u32> {
        matches!(self, Self::Busy).then_some(1)
    }
}

type Reply = Result<Receipt, WriteError>;

struct Pending {
    encoded: Box<[u8]>,
    reply: oneshot::Sender<Reply>,
    _bytes: OwnedSemaphorePermit,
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
            _bytes: bytes,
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
    worker: JoinHandle<()>,
}

impl Writer {
    pub(crate) fn start(mut conn: PoolConnection<Sqlite>, lock: Arc<File>) -> Self {
        let (queue, mut receiver) = Queue::new();
        let worker = tokio::spawn(async move {
            while let Some(job) = receiver.recv().await {
                match job {
                    Job::Command(pending) => {
                        // Never interrupt a commit when a caller disconnects.
                        let reply = execute(&mut conn, &pending.encoded).await;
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
        Self { queue, worker }
    }

    fn encode(mut command: Command) -> Result<Box<[u8]>, WriteError> {
        command
            .action
            .as_object_mut()
            .ok_or(WriteError::Invalid)?
            .insert("boardId".into(), Value::String(command.board_id.clone()));
        let encoded = serde_json::to_vec(&command).map_err(|_| WriteError::Invalid)?;
        if encoded.len() > MAX_ACTION
            && serde_json::to_vec(&command.action)
                .map_err(|_| WriteError::Invalid)?
                .len()
                > MAX_ACTION
        {
            return Err(WriteError::TooLarge);
        }
        Ok(encoded.into_boxed_slice())
    }

    pub async fn submit(&self, command: Command) -> Reply {
        // Drop the input tree before waiting. Only the budgeted bytes remain queued.
        self.queue
            .enqueue(Self::encode(command)?)?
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

async fn execute(conn: &mut sqlx::SqliteConnection, encoded: &[u8]) -> Reply {
    let request: Command = serde_json::from_slice(encoded).map_err(|_| WriteError::Invalid)?;
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    match command::apply(&mut tx, request).await {
        Ok(receipt) => {
            tx.commit().await?;
            Ok(receipt)
        }
        Err(error) => {
            tx.rollback().await?;
            Err(error)
        }
    }
}
