use super::*;

pub(super) struct Plan {
    pub conflicts: Vec<Value>,
    pub inverses: Vec<Value>,
    pub diff: Value,
}

impl Plan {
    pub fn can_revert(&self, run: &Value) -> bool {
        run["status"] == "applied"
            && run["kind"] != "revert"
            && !self.inverses.is_empty()
            && self.conflicts.is_empty()
    }
}

fn conflict(touch: &str, expected: i64, current: i64, reason: &str) -> Value {
    json!({"touch":touch,"expectedVersion":expected,"currentVersion":current,"reason":reason})
}

pub(super) async fn inspect(
    db: &mut SqliteConnection,
    board: &str,
    id: &str,
    run: &Value,
    full: bool,
) -> Result<Plan, WriteError> {
    let entries = read::saved(db, board, id).await?;
    if run["commandCount"].as_u64() != Some(entries.len() as u64) || entries.is_empty() {
        return Err(WriteError::RunExpired);
    }
    let board_key = format!("board:{board}");
    // All ordinary edits also bump the board. An unrelated edit should not
    // prevent reverting a card-only run. A board edit does need that guard.
    let board_edit = entries.iter().any(|e| inverse::board_level(&e.kind));
    let mut last = BTreeMap::new();
    let mut tombstones = std::collections::BTreeSet::new();
    let mut conflicts = Vec::new();
    let mut inverses = Vec::new();
    let mut preimages = json!({});
    let mut revision = None;
    for entry in entries {
        let data = entry.before.ok_or(WriteError::RunExpired)?;
        revision = data.post_board_revision;
        if full {
            preimages[&entry.command_id] = data.public();
        }
        let mut wrote = false;
        for entity in data.entities {
            if entity.touch != board_key || board_edit {
                if entity.post_deleted_at.is_some()
                    && ((entry.kind == "DELETE_COLUMN" && entity.touch.starts_with("column:"))
                        || (matches!(entry.kind.as_str(), "DELETE_CARD" | "DELETE_COLUMN")
                            && entity.touch.starts_with("card:")))
                {
                    tombstones.insert(entity.touch.clone());
                }
                last.insert(entity.touch.clone(), entity);
                wrote = true;
            }
        }
        if wrote {
            match data.inverse {
                Some(action) if action["boardId"] == board && action["type"].is_string() => {
                    inverses.push(action)
                }
                _ => conflicts.push(conflict(
                    &format!("command:{}", entry.command_id),
                    0,
                    0,
                    "not_revertable",
                )),
            }
        }
    }
    inverses.reverse();
    if inverses.iter().any(|action| {
        matches!(
            action["type"].as_str(),
            Some(
                "DELETE_CARD"
                    | "DELETE_COLUMN"
                    | "DELETE_LABEL"
                    | "DELETE_EPIC"
                    | "DELETE_CHECKLIST"
            )
        )
    }) {
        // Deleting an object created by a run can remove dependencies that
        // were added later. Comments and files advance the aggregate revision
        // without changing the card version. Fail closed if anything on this
        // board changed after a run with a cascading inverse.
        let expected = revision.ok_or(WriteError::RunExpired)?;
        let current: i64 = sqlx::query_scalar("SELECT aggregateRevision FROM Board WHERE id=?")
            .bind(board)
            .fetch_one(&mut *db)
            .await?;
        if current != expected {
            conflicts.push(conflict(
                &board_key,
                expected,
                current,
                "dependent_state_changed",
            ));
        }
    }
    let current = capture::states(db, board, last.keys(), false).await?;
    let now = if tombstones.is_empty() {
        None
    } else {
        Some(
            sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
                .fetch_one(&mut *db)
                .await?,
        )
    };
    let mut entities = Vec::new();
    for (touch, before) in last {
        let actual = current.get(&touch);
        let deleted = actual.and_then(|s| s.deleted_at);
        let expected = before.post_version.unwrap_or(0);
        let version = actual.map_or(0, |s| s.version);
        let reason = if tombstones.contains(&touch)
            && deleted
                .zip(now)
                .is_some_and(|(at, clock)| super::super::restore::retention_expired(at, clock))
        {
            Some("retention_expired")
        } else if deleted != before.post_deleted_at {
            Some(if before.post_deleted_at.is_none() {
                "deleted"
            } else if deleted.is_none() {
                "restored"
            } else {
                "deleted_at_changed"
            })
        } else if actual.map(|s| s.version) != before.post_version {
            // A seeded column can have version zero. It must not compare
            // equal to an absent row just because the DTO uses 0 for both.
            Some(if before.post_version.is_none() {
                "recreated"
            } else if actual.is_none() {
                "missing"
            } else {
                "version_changed"
            })
        } else {
            None
        };
        if let Some(reason) = reason {
            conflicts.push(conflict(&touch, expected, version, reason));
        }
        if full {
            entities.push(
                json!({"touch":touch,"before":before.snapshot,"postVersion":before.post_version,
                "postDeletedAt":before.post_deleted_at,"currentVersion":actual.map(|s|s.version)}),
            );
        }
    }
    if conflicts.is_empty() {
        conditions(db, board, &inverses, &mut conflicts).await?;
    }
    let diff = if full {
        let commands = inverses
            .iter()
            .map(|action| json!({"action":action}))
            .collect::<Vec<_>>();
        json!({"schemaVersion":1,"runId":id,"commands":commands,"entities":entities,"preimages":preimages})
    } else {
        Value::Null
    };
    Ok(Plan {
        conflicts,
        inverses,
        diff,
    })
}

// Walk the inverse order: a column deleted by this same run can become
// available again before an earlier archive is undone.
async fn conditions(
    db: &mut SqliteConnection,
    board: &str,
    actions: &[Value],
    conflicts: &mut Vec<Value>,
) -> Result<(), WriteError> {
    if actions
        .first()
        .is_some_and(|a| a["type"] != "UNARCHIVE_BOARD")
    {
        let archived = sqlx::query_scalar::<_, i64>(
            "SELECT version FROM Board WHERE id=? AND archivedAt IS NOT NULL",
        )
        .bind(board)
        .fetch_optional(&mut *db)
        .await?;
        if let Some(version) = archived {
            conflicts.push(conflict(&format!("board:{board}"), 0, version, "archived"));
            return Ok(());
        }
    }
    let mut restored = std::collections::BTreeSet::new();
    let mut removed = std::collections::BTreeSet::new();
    let mut deltas = BTreeMap::<String, i64>::new();
    let mut locations = BTreeMap::<&str, &str>::new();
    let mut limits = BTreeMap::<&str, i64>::new();
    for a in actions {
        let target = match a["type"].as_str() {
            Some("RESTORE_COLUMN") => {
                if let Some(id) = a["column"]["id"].as_str() {
                    restored.insert(id);
                }
                continue;
            }
            Some("DELETE_COLUMN") => {
                if let Some(id) = a["columnId"].as_str() {
                    removed.insert(id);
                }
                continue;
            }
            Some("SET_COLUMN_WIP_LIMIT") => {
                if let Some(id) = a["columnId"].as_str() {
                    limits.insert(id, a["wipLimit"].as_i64().unwrap_or(1000));
                }
                continue;
            }
            Some("MOVE_CARD") if a["fromColumnId"] != a["toColumnId"] => {
                if let Some(id) = a["fromColumnId"].as_str() {
                    *deltas.entry(id.to_owned()).or_default() -= 1;
                }
                a["toColumnId"].as_str()
            }
            Some("RESTORE_CARD" | "RESTORE_COLUMN_CARDS" | "UNARCHIVE_CARD") => {
                a["columnId"].as_str()
            }
            Some("DELETE_CARD" | "ARCHIVE_CARD") => {
                let column = if let Some(current) =
                    a["cardId"].as_str().and_then(|card| locations.remove(card))
                {
                    Some(current.to_owned())
                } else {
                    sqlx::query_scalar::<_, String>(
                        "SELECT k.columnId FROM Card k JOIN [Column] c ON c.id=k.columnId
                     WHERE k.id=? AND c.boardId=? AND k.archivedAt IS NULL AND k.deletedAt IS NULL",
                    )
                    .bind(a["cardId"].as_str())
                    .bind(board)
                    .fetch_optional(&mut *db)
                    .await?
                };
                if let Some(column) = column {
                    *deltas.entry(column).or_default() -= 1;
                }
                continue;
            }
            _ => continue,
        };
        let Some(id) = target else { continue };
        if let Some(card) = a["cardId"].as_str().or_else(|| a["card"]["id"].as_str()) {
            locations.insert(card, id);
        }
        if restored.contains(id) && !removed.contains(id) {
            continue;
        }
        let row=sqlx::query_as::<_,(i64,bool,i64,i64)>(
            "SELECT version,deletedAt IS NOT NULL,coalesce(wipLimit,1000),
                    (SELECT count(*) FROM Card WHERE columnId=c.id AND archivedAt IS NULL AND deletedAt IS NULL)
             FROM [Column] c WHERE c.boardId=? AND c.id=?"
        ).bind(board).bind(id).fetch_optional(&mut *db).await?;
        let (version, deleted, limit, count) = row.unwrap_or((0, true, 0, 0));
        let incoming = a["cardIds"].as_array().map_or(1, |ids| ids.len() as i64);
        let delta = deltas.entry(id.to_owned()).or_default();
        *delta += incoming;
        let reason = if deleted || removed.contains(id) {
            Some(if row.is_some() { "deleted" } else { "missing" })
        } else if count + *delta > limits.get(id).copied().unwrap_or(limit) {
            Some("wip")
        } else {
            None
        };
        if let Some(reason) = reason {
            conflicts.push(conflict(&format!("column:{id}"), 0, version, reason));
            break;
        }
    }
    Ok(())
}
