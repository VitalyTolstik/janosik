//! Only the writer connection sees these hints. SQLite rolls them back with
//! the domain changes, including when a savepoint discards part of a batch.
use super::{inbox, Receipt, Write, WriteError};
use crate::events::{Hub, Message, Target};
use serde_json::{json, Value};
use sqlx::{types::Json, SqliteConnection};

#[cfg(test)]
mod tests;

pub(super) async fn install(db: &mut SqliteConnection) -> Result<(), WriteError> {
    sqlx::raw_sql(include_str!("events/install.sql"))
        .execute(db)
        .await?;
    Ok(())
}

/// Releasing claims during revocation changes card versions without a command.
/// A global key can still own claims on boards with no remaining live session.
pub(super) async fn releasing_claims(
    db: &mut SqliteConnection,
    token: &str,
) -> Result<(), WriteError> {
    sqlx::query(
        "INSERT INTO temp.writerHints(target)
         SELECT DISTINCT c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.claimedByTokenId=? LIMIT 513",
    )
    .bind(token)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn releasing_session_claims(
    db: &mut SqliteConnection,
    session: &str,
) -> Result<(), WriteError> {
    sqlx::query(
        "INSERT INTO temp.writerHints(target)
         SELECT DISTINCT c.boardId FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.claimedBySessionId=? LIMIT 513",
    )
    .bind(session)
    .execute(db)
    .await?;
    Ok(())
}

/// Only the request knows whether the operation was a single read or read-all.
/// Never keep a second copy of a command batch or a comment in the queue.
pub(super) enum Capture {
    Read(String),
    ReadAll(String, inbox::Category),
    Other,
}

#[derive(sqlx::FromRow)]
struct Hint {
    target: String,
    seq: Option<i64>,
    notification: Option<String>,
    frame: Option<Json<Value>>,
}

#[derive(Default)]
pub(super) struct Batch {
    frames: Vec<(Target, Message)>,
    access_changed: bool,
    overflow: bool,
}

impl Capture {
    pub(super) fn new(request: &Write) -> Self {
        match request {
            Write::Inbox(inbox::Update::Single {
                actor, read: true, ..
            }) => Self::Read(actor.user_id.clone()),
            Write::Inbox(inbox::Update::All {
                actor, category, ..
            }) => Self::ReadAll(actor.user_id.clone(), *category),
            _ => Self::Other,
        }
    }

    /// Take the final projections while the transaction still owns its snapshot.
    /// No subscriber, network operation or hub lock is involved in this step.
    pub(super) async fn collect(
        self,
        db: &mut SqliteConnection,
        receipt: &Receipt,
    ) -> Result<Batch, WriteError> {
        let (access_changed, marked, overflow): (bool, bool, bool) = sqlx::query_as(
            "SELECT accessChanged,marked,EXISTS(SELECT 1 FROM temp.writerHints WHERE ordinal>512)
             FROM temp.writerSignals",
        )
        .fetch_one(&mut *db)
        .await?;
        let mut batch = Batch {
            access_changed,
            overflow,
            ..Batch::default()
        };
        if !receipt.replayed && !overflow {
            let hints = sqlx::query_as::<_, Hint>(include_str!("events/frames.sql"))
                .fetch_all(&mut *db)
                .await?;
            for hint in hints {
                if let Some(seq) = hint.seq {
                    batch
                        .frames
                        .push((Target::Board(hint.target), Message::Command(seq)));
                } else if let Some(id) = hint.notification {
                    // A row withdrawn or hidden again before commit has no public DTO.
                    if let Some(item) = inbox::rows::items(db, &hint.target, &[&id]).await?.pop() {
                        batch.frames.push((
                            Target::User(hint.target),
                            Message::Json(json!({"type":"notification.created","item":item})),
                        ));
                    }
                } else {
                    let message = hint
                        .frame
                        .map_or(Message::Resync, |Json(v)| Message::Json(v));
                    batch.frames.push((Target::Board(hint.target), message));
                }
            }

            let result = &receipt.response;
            match self {
                Self::Read(user) if marked => {
                    let counts = inbox::rows::counts(db, &user, None).await?;
                    batch.frames.push((Target::User(user), Message::Json(json!({
                        "type":"notification.read", "id":result["id"], "unreadCount":counts["all"]
                    }))));
                }
                Self::ReadAll(user, category) => {
                    batch.frames.push((
                        Target::User(user),
                        Message::Json(json!({
                            "type":"notification.read_all", "category":category,
                            "updated":result["updated"], "counts":result["counts"]
                        })),
                    ));
                }
                _ => {}
            }
        }
        sqlx::query("DELETE FROM temp.writerHints")
            .execute(&mut *db)
            .await?;
        if access_changed || marked {
            sqlx::query("UPDATE temp.writerSignals SET accessChanged=0,marked=0")
                .execute(db)
                .await?;
        }
        Ok(batch)
    }
}

impl Batch {
    /// Called only after a successful COMMIT, in FIFO order.
    pub(super) fn publish(self, hub: &Hub) {
        if self.access_changed {
            hub.access_changed();
        }
        if self.overflow {
            hub.resync_all();
            return;
        }
        for (target, message) in self.frames {
            hub.publish(target, message);
        }
    }
}
