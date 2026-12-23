//! Evaluate current column membership and live card facts under the board
//! lock. An archived card can have a different storage and workflow origin.

use super::{columns, input, Command, Config, WriteError};
use crate::db::writer::command::current_version;
use serde_json::{json, Value};
use sqlx::SqliteConnection;

#[derive(sqlx::FromRow)]
struct Card {
    column_id: String,
    archived_from: Option<String>,
    archived: bool,
    assigned: bool,
    dated: bool,
    description: Option<String>,
    checklists_done: bool,
}

impl Card {
    fn satisfies(&self, condition: &str) -> bool {
        match condition {
            "requireAssignee" => self.assigned,
            "requireDueDate" => self.dated,
            "requireDescription" => self
                .description
                .as_deref()
                .is_some_and(|s| !input::trim(s).is_empty()),
            "requireChecklistsDone" => self.checklists_done,
            _ => false,
        }
    }
}

/// Shape validation guarantees at most one enabled edge per pair. Prefer a
/// specific edge even if the global edge permits more roles or fewer checks.
fn denial(workflow: &Config<'_>, card: &Card, from: &str, to: &str, role: &str) -> Option<Value> {
    let edge = workflow
        .transitions
        .iter()
        .filter(|edge| edge.enabled != Some(false) && edge.to_column_id == to)
        .filter(|edge| edge.from_column_id.is_none_or(|source| source == from))
        .max_by_key(|edge| edge.from_column_id.is_some());
    let Some(edge) = edge else {
        return Some(json!({"code":"transition_not_allowed"}));
    };
    if !edge.allowed_roles.is_empty() && !edge.allowed_roles.contains(&role) {
        return Some(json!({"code":"role_not_allowed","requiredRoles":edge.allowed_roles}));
    }
    let failed: Vec<_> = edge
        .conditions
        .iter()
        .copied()
        .filter(|condition| !card.satisfies(condition))
        .collect();
    (!failed.is_empty()).then(|| json!({"code":"condition_failed","failedConditions":failed}))
}

pub(super) async fn check(
    db: &mut SqliteConnection,
    cmd: &Command,
    workflow: &Config<'_>,
) -> Result<(), WriteError> {
    let action = &cmd.action;
    let board = &cmd.board_id;
    let recovering = action["type"] == "UNARCHIVE_CARD";
    let Some(card) = sqlx::query_as::<_, Card>(
        "SELECT k.columnId AS column_id,k.archivedFromColumnId AS archived_from,
                k.archivedAt IS NOT NULL AS archived,coalesce(k.assigneeId,'')<>'' AS assigned,
                k.dueDate IS NOT NULL AS dated,k.description,
                NOT EXISTS (
                    SELECT 1 FROM Checklist cl JOIN ChecklistItem i ON i.checklistId=cl.id
                    WHERE cl.cardId=k.id AND cl.deletedAt IS NULL AND i.deletedAt IS NULL AND NOT i.done
                ) AS checklists_done
         FROM Card k JOIN [Column] c ON c.id=k.columnId
         WHERE k.id=? AND c.boardId=? AND k.deletedAt IS NULL
           AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    ).bind(input::id(&action["cardId"])?).bind(board).fetch_optional(&mut *db).await? else {
        // The card writer owns missing-target and retained-row semantics.
        return Ok(());
    };
    if recovering != card.archived {
        return Ok(());
    }
    if !recovering && action["fromColumnId"] != card.column_id {
        return Err(WriteError::VersionConflict(
            current_version(db, board).await?,
        ));
    }
    let columns = columns::column_ids(db, board).await?;
    let (from, to) = if recovering {
        let source = card.archived_from.as_deref().unwrap_or(&card.column_id);
        let target = action["columnId"]
            .as_str()
            .or_else(|| columns.first().map(String::as_str));
        (source, target)
    } else {
        (card.column_id.as_str(), action["toColumnId"].as_str())
    };
    let Some(to) = to else {
        return Ok(());
    };
    if !columns.iter().any(|id| id == to) {
        return if recovering {
            Err(WriteError::VersionConflict(
                current_version(db, board).await?,
            ))
        } else {
            Ok(())
        };
    }
    // Same-column sorting never changes status. A deleted origin no longer
    // has an enforceable status and may be recovered to any live column.
    if from == to || !columns.iter().any(|id| id == from) {
        return Ok(());
    }

    // Desktop has one board member. A PAT acts with that member's role and
    // separate token restrictions enforced by PolicyGate before this check.
    let role = "ADMIN";
    let Some(mut workflow_error) = denial(workflow, &card, from, to, role) else {
        return Ok(());
    };
    let allowed: Vec<_> = columns
        .iter()
        .filter(|id| id.as_str() != from && denial(workflow, &card, from, id, role).is_none())
        .collect();
    workflow_error["fromColumnId"] = json!(from);
    workflow_error["toColumnId"] = json!(to);
    workflow_error["allowedToColumnIds"] = json!(allowed);
    let version = current_version(db, board).await?;
    Err(WriteError::Workflow(json!({
        "code":"workflow_conflict", "message":"Conflict", "retryable":false,
        "requestId":"", "statusCode":409, "conflict":"workflow",
        "currentVersion":version, "workflow":workflow_error, "allowedToColumnIds":allowed
    })))
}
