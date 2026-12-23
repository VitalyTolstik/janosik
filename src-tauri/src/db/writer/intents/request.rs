//! Validate the public DTO independently from the reducer action it produces.
use super::{command, Command, Intent, Kind, WriteError};
use crate::db::writer::{input, MAX_VERSIONS};
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::BTreeMap;

impl Intent {
    pub(super) fn validate(&self) -> Result<(), WriteError> {
        input::id(&json!(self.card_id))?;
        let body = self.body.as_object().ok_or(WriteError::Invalid)?;
        for (key, value) in body {
            match (self.operation, key.as_str()) {
                (_, "commandId") => {
                    let id = input::text(value, 64)?;
                    if !id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                    {
                        return Err(WriteError::Invalid);
                    }
                }
                (_, "ifMatchVersions") => {
                    let map = value.as_object().ok_or(WriteError::Invalid)?;
                    // Reserve a slot for the implicit card guard, even on a retry.
                    if map.len() > MAX_VERSIONS
                        || (map.len() == MAX_VERSIONS
                            && !map.contains_key(&format!("card:{}", self.card_id)))
                    {
                        return Err(WriteError::Invalid);
                    }
                    for (key, expected) in map {
                        let (kind, id) = key.split_once(':').ok_or(WriteError::Invalid)?;
                        if id.is_empty()
                            || (kind == "board" && id != self.board_id)
                            || !matches!(
                                kind,
                                "board"
                                    | "column"
                                    | "card"
                                    | "epic"
                                    | "label"
                                    | "checklist"
                                    | "checklistItem"
                            )
                        {
                            return Err(WriteError::Invalid);
                        }
                        input::index(expected)?;
                    }
                }
                (_, "ifMatch") | (Kind::Move, "position") => {
                    input::index(value)?;
                }
                (Kind::Move, "toColumnId") => {
                    input::id(value)?;
                }
                (Kind::Claim, "leaseMs") if input::index(value)? > 0 => {}
                (Kind::Claim, "release") if value.is_boolean() => {}
                (Kind::Patch, "title") => {
                    input::text(value, 300)?;
                }
                (Kind::Patch, "description" | "expectedDescription") => {
                    value
                        .as_str()
                        .filter(|s| s.encode_utf16().count() <= 64_000)
                        .ok_or(WriteError::Invalid)?;
                }
                _ => return Err(WriteError::Invalid),
            }
        }
        if matches!(self.operation, Kind::Patch)
            && !body.contains_key("title")
            && !body.contains_key("description")
        {
            return Err(WriteError::Invalid);
        }
        Ok(())
    }

    pub(super) fn command(&self, now: i64) -> Result<Command, WriteError> {
        self.validate()?;
        let versions: BTreeMap<String, i64> = match self.body.get("ifMatchVersions") {
            None => BTreeMap::new(),
            Some(value) => {
                serde_json::from_value(value.clone()).map_err(|_| WriteError::Invalid)?
            }
        };
        Ok(Command {
            actor: self.actor.clone(),
            board_id: self.board_id.clone(),
            command_id: self.body["commandId"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(cuid2::create_id),
            action: json!({"type":self.operation.action(),"boardId":self.board_id,
                           "cardId":self.card_id,"at":now}),
            if_match: self.body["ifMatch"].as_i64(),
            if_match_versions: versions,
        })
    }

    /// The caller holds BEGIN IMMEDIATE and has already excluded a replay.
    pub(super) async fn resolve(
        &self,
        db: &mut SqliteConnection,
        cmd: &mut Command,
    ) -> Result<(), WriteError> {
        let (source, position, version, archived, matches): (String, i64, i64, bool, bool) =
            sqlx::query_as(
                "SELECT c.id,k.position,k.version,k.archivedAt IS NOT NULL,
                    ?3 IS NULL OR coalesce(k.description,'')=?3
             FROM Card k JOIN [Column] c ON c.id=k.columnId
             WHERE c.boardId=?1 AND k.id=?2 AND k.deletedAt IS NULL
               AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
            )
            .bind(&self.board_id)
            .bind(&self.card_id)
            .bind(self.body["expectedDescription"].as_str())
            .fetch_optional(&mut *db)
            .await?
            .ok_or(WriteError::NotFound)?;
        cmd.if_match_versions
            .entry(format!("card:{}", self.card_id))
            .or_insert(version);

        match self.operation {
            Kind::Claim => {
                if self.body["release"] == true {
                    cmd.action["claimedBy"] = serde_json::Value::Null;
                    cmd.action["leaseUntil"] = serde_json::Value::Null;
                } else {
                    let lease = crate::db::writer::claims::duration(self.body["leaseMs"].as_i64());
                    let at = cmd.action["at"].as_i64().ok_or(WriteError::Invalid)?;
                    cmd.action["claimedBy"] = json!(cmd.actor.user_id);
                    cmd.action["leaseUntil"] = json!(at + lease);
                }
            }
            Kind::Patch => {
                if !matches {
                    return self.description_conflict(db, version).await;
                }
                for field in ["title", "description"] {
                    if let Some(value) = self.body.get(field) {
                        cmd.action[field] = value.clone();
                    }
                }
            }
            Kind::Move => {
                if archived {
                    return Err(WriteError::Invalid);
                }
                let destination = self.body["toColumnId"].as_str().unwrap_or(&source);
                // Rank by the reader's (position,id) order. Excluding this
                // card also removes its old slot during a same-column move.
                let (from_index,slots):(i64,i64) = sqlx::query_as(
                    "SELECT (SELECT count(*) FROM Card WHERE columnId=?3
                             AND archivedAt IS NULL AND deletedAt IS NULL AND (position,id)<(?4,?5)),
                            (SELECT count(*) FROM Card WHERE columnId=c.id AND id<>?5
                             AND archivedAt IS NULL AND deletedAt IS NULL)
                     FROM [Column] c WHERE c.boardId=?1 AND c.id=?2 AND c.deletedAt IS NULL",
                )
                .bind(&self.board_id)
                .bind(destination)
                .bind(&source)
                .bind(position)
                .bind(&self.card_id)
                .fetch_optional(&mut *db)
                .await?
                .ok_or(WriteError::NotFound)?;
                let to_index = self.body["position"].as_i64().unwrap_or(slots).min(slots);
                cmd.action["fromColumnId"] = json!(source);
                cmd.action["fromIndex"] = json!(from_index);
                cmd.action["toColumnId"] = json!(destination);
                cmd.action["toIndex"] = json!(to_index);
            }
        }
        Ok(())
    }

    async fn description_conflict(
        &self,
        db: &mut SqliteConnection,
        version: i64,
    ) -> Result<(), WriteError> {
        let mut versions = json!({ (format!("card:{}",self.card_id)): version });
        for (key,current) in sqlx::query_as::<_,(String,i64)>(
            "SELECT 'board:'||id,version FROM Board WHERE id=?1
             UNION ALL SELECT 'column:'||id,version FROM [Column] WHERE boardId=?1 AND deletedAt IS NULL",
        ).bind(&self.board_id).fetch_all(&mut *db).await? {
            versions[key]=json!(current);
        }
        let current = command::current_version(db, &self.board_id).await?;
        Err(WriteError::DescriptionConflict(json!({
            "message":"Card description changed since it was read",
            "field":"description","code":"version_conflict","conflict":"version",
            "currentVersion":current,"versions":versions
        })))
    }
}
