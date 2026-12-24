//! Authority for both transport handlers and the SQLite writer. Classify
//! domain operations after resolving their targets, never by HTTP verb.
use crate::db::writer::{Actor, WriteError};
use serde::Deserialize;
use sqlx::{sqlite::SqliteConnection, types::Json};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Operation {
    ReadBoard,
    FollowBoard,
    Edit,
    EnterDone,
    ChangeWorkflow,
    ArchiveBoard,
    UnarchiveBoard,
    DeleteBoard,
    DeleteCard,
    DeleteCardMetadata,
    DeleteEpic,
    Restore,
    DeleteColumn,
    ArchiveColumn,
    DeleteAttachment,
    PreviewRevert,
    ApplyRevert,
    StartSession,
    HeartbeatSession,
    EndSession,
    OwnerOnly,
    CreateBoard,
    ImportBoard,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Scope {
    Observer,
    Worker,
    Reviewer,
    Admin,
}

#[derive(sqlx::FromRow)]
struct Grant {
    preset: String,
    read_only: bool,
    trusted: bool,
    board: Option<String>,
    paused: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rules {
    schema_version: i64,
    destructive: String,
    require_approval_for: Vec<String>,
}

impl Grant {
    fn scope(&self) -> Result<Scope, WriteError> {
        let scope = match self.preset.as_str() {
            "observer" => Scope::Observer,
            "worker" => Scope::Worker,
            "reviewer" => Scope::Reviewer,
            "admin" => Scope::Admin,
            _ => return Err(WriteError::ScopeDenied),
        };
        Ok(if self.read_only {
            Scope::Observer
        } else {
            scope
        })
    }
}

impl Operation {
    fn read(self) -> bool {
        matches!(
            self,
            Self::ReadBoard | Self::FollowBoard | Self::PreviewRevert
        )
    }
    // Paused agents may still inspect a snapshot, but not keep a live stream.
    fn blocked_by_pause(self) -> bool {
        (!self.read() && !matches!(self, Self::HeartbeatSession | Self::EndSession))
            || self == Self::FollowBoard
    }
    fn account(self) -> bool {
        matches!(
            self,
            Self::CreateBoard | Self::ImportBoard | Self::OwnerOnly
        )
    }
    fn scope(self) -> Result<Scope, WriteError> {
        Ok(match self {
            Self::OwnerOnly | Self::Restore | Self::ApplyRevert => {
                return Err(WriteError::ScopeDenied)
            }
            Self::ReadBoard
            | Self::FollowBoard
            | Self::PreviewRevert
            | Self::StartSession
            | Self::HeartbeatSession
            | Self::EndSession => Scope::Observer,
            Self::Edit
            | Self::DeleteCard
            | Self::DeleteCardMetadata
            | Self::DeleteColumn
            | Self::ArchiveColumn => Scope::Worker,
            Self::EnterDone => Scope::Reviewer,
            Self::DeleteEpic
            | Self::DeleteAttachment
            | Self::CreateBoard
            | Self::ImportBoard
            | Self::ArchiveBoard
            | Self::UnarchiveBoard
            | Self::ChangeWorkflow
            | Self::DeleteBoard => Scope::Admin,
        })
    }

    fn evaluate(self, rules: Option<&Rules>, trusted: bool) -> Result<(), WriteError> {
        if self.read() {
            return Ok(());
        }
        if let Some(policy) = rules {
            if policy.schema_version != 1
                || !matches!(policy.destructive.as_str(), "approval" | "deny")
            {
                return Err(WriteError::Forbidden);
            }
        }
        let approval = match self {
            Self::DeleteBoard
            | Self::DeleteCard
            | Self::DeleteEpic
            | Self::DeleteCardMetadata
            | Self::DeleteColumn
            | Self::ArchiveColumn
            | Self::DeleteAttachment => {
                if rules.is_some_and(|p| p.destructive == "deny") {
                    return Err(WriteError::DestructiveDenied);
                }
                true
            }
            Self::EnterDone => {
                rules.is_some_and(|p| p.require_approval_for.iter().any(|k| k == "move_to_done"))
            }
            Self::ChangeWorkflow => rules.is_none_or(|p| {
                p.require_approval_for
                    .iter()
                    .any(|k| k == "workflow.update")
            }),
            _ => false,
        };
        let approval = approval && !trusted;
        let authorized = crate::db::writer::approvals::permits(self, self.scope()? as u8, approval);
        if approval && !authorized {
            return Err(WriteError::ApprovalRequired);
        }
        Ok(())
    }
}

pub struct PolicyGate;

/// An archived board still permits authorized reads of existing receipts.
#[must_use]
pub(crate) enum CommandAccess {
    Allowed,
    ReplayOnly,
}

impl CommandAccess {
    pub(crate) fn require_fresh(self) -> Result<(), WriteError> {
        match self {
            Self::Allowed => Ok(()),
            Self::ReplayOnly => Err(WriteError::Archived),
        }
    }
}

impl PolicyGate {
    /// The caller holds a read snapshot or BEGIN IMMEDIATE. Repeat on the same
    /// connection as the mutation, before replay, so queued requests cannot
    /// outlive revocation, a pause, or a board policy change.
    pub async fn check(
        db: &mut SqliteConnection,
        actor: &Actor,
        board: Option<&str>,
        op: Operation,
        now: i64,
    ) -> Result<(), WriteError> {
        Self::authorize(db, actor, board, op, now)
            .await?
            .require_fresh()
    }

    /// Check all grants before returning a stored receipt. The caller must
    /// additionally require fresh access before applying any new mutation.
    pub(crate) async fn authorize(
        db: &mut SqliteConnection,
        actor: &Actor,
        board: Option<&str>,
        op: Operation,
        now: i64,
    ) -> Result<CommandAccess, WriteError> {
        if op.account() != board.is_none() {
            return Err(WriteError::Forbidden);
        }
        let owner: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM DesktopProfile p JOIN User u ON p.ownerId=u.id
                           WHERE p.id=1 AND u.id=? AND u.disabledAt IS NULL)",
        )
        .bind(&actor.user_id)
        .fetch_one(&mut *db)
        .await?;
        if !owner {
            return Err(WriteError::Forbidden);
        }
        if actor.token_id.is_none()
            && matches!(op, Operation::StartSession | Operation::HeartbeatSession)
        {
            return Err(WriteError::PatRequired);
        }

        let grant = if let Some(token) = &actor.token_id {
            let grant = sqlx::query_as::<_, Grant>(
                "SELECT scopePreset AS preset, readOnly AS read_only, trustedCi AS trusted, boardId AS board,
                        individualPausedAt IS NOT NULL OR stopAllPausedAt IS NOT NULL AS paused
                   FROM ApiToken WHERE id=? AND userId=? AND revokedAt IS NULL
                     AND (expiresAt IS NULL OR expiresAt>?)
                     AND tokenHash=?4",
            )
            .bind(token)
            .bind(&actor.user_id)
            .bind(now)
            .bind(&actor.token_hash)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::Forbidden)?;
            if (grant.board.is_some() && grant.board.as_deref() != board)
                || grant.scope()? < op.scope()?
            {
                return Err(WriteError::ScopeDenied);
            }
            if grant.paused && op.blocked_by_pause() {
                return Err(WriteError::Paused);
            }
            if let Some(session) = actor.session_id.as_ref().filter(|_| {
                !matches!(
                    op,
                    Operation::StartSession | Operation::HeartbeatSession | Operation::EndSession
                )
            }) {
                let Some(board) = board else {
                    return Err(WriteError::InvalidSession);
                };
                let active: Option<bool> = sqlx::query_scalar(
                    "SELECT pausedAt IS NULL FROM AgentSession
                      WHERE id=? AND userId=? AND apiTokenId=? AND boardId=?
                        AND endedAt IS NULL AND status IN ('active','idle','waiting_approval') AND lastHeartbeatAt>?",
                )
                .bind(session)
                .bind(&actor.user_id)
                .bind(token)
                .bind(board)
                .bind(now.saturating_sub(300_000))
                .fetch_optional(&mut *db)
                .await?;
                match active {
                    None => return Err(WriteError::InvalidSession),
                    Some(false) if op.blocked_by_pause() => return Err(WriteError::Paused),
                    _ => {}
                }
            }
            Some(grant)
        } else {
            if actor.session_id.is_some() {
                return Err(WriteError::InvalidSession);
            }
            None
        };
        if let Some(id) = board {
            let (paused, raw, archived): (bool, Option<Json<serde_json::Value>>, bool) = sqlx::query_as(
                "SELECT agentsPausedAt IS NOT NULL, agentPolicy, archivedAt IS NOT NULL FROM Board
                 WHERE id=? AND deletedAt IS NULL",
            )
            .bind(id)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::NotFound)?;
            if let Some(grant) = grant {
                if paused && op.blocked_by_pause() {
                    return Err(WriteError::Paused);
                }
                let policy = raw
                    .map(|Json(v)| serde_json::from_value::<Rules>(v))
                    .transpose()
                    .map_err(|_| WriteError::Forbidden)?;
                op.evaluate(policy.as_ref(), grant.trusted)?;
            }
            // The board switcher offers deletion from the archive to the owner.
            let owner_deleting = op == Operation::DeleteBoard && actor.token_id.is_none();
            if archived
                && !op.read()
                && !owner_deleting
                && !matches!(
                    op,
                    Operation::UnarchiveBoard | Operation::EndSession | Operation::ApplyRevert
                )
            {
                return Ok(CommandAccess::ReplayOnly);
            }
        }
        Ok(CommandAccess::Allowed)
    }
}
