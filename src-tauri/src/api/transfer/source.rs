use super::*;
use crate::{
    api::reads::card_details,
    db::writer::{done_columns, workflow},
};
use sqlx::types::Json as SqlJson;
use std::collections::BTreeSet;

pub(in crate::api) async fn aggregate(
    db: &mut SqliteConnection,
    board: &str,
    export: bool,
) -> Result<Value, WriteError> {
    let SqlJson(mut view) = sqlx::query_scalar::<_, SqlJson<Value>>(include_str!("board.sql"))
        .bind(board)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(WriteError::NotFound)?;
    workflow::normalize_board(&mut view);
    view.as_object_mut()
        .ok_or(WriteError::Corrupt)?
        .retain(|_, v| !v.is_null());
    let keys = sqlx::query_scalar::<_, String>(
        "SELECT k.id FROM Card k JOIN [Column] c ON c.id=k.columnId WHERE c.boardId=?
         AND k.deletedAt IS NULL AND (k.archivedAt IS NOT NULL OR c.deletedAt IS NULL)
         ORDER BY c.position,c.id,k.position,k.id",
    )
    .bind(board)
    .fetch_all(&mut *db)
    .await?;
    let ids = keys.iter().map(String::as_str).collect::<BTreeSet<_>>();
    let epics = view["epics"]
        .as_array()
        .ok_or(WriteError::Corrupt)?
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect::<BTreeSet<_>>();
    let done = done_columns(db, board, false).await?;
    let mut budget = MAX_MANIFEST;
    let mut cards = serde_json::Map::new();
    for chunk in keys.chunks(64) {
        let selected = chunk.iter().map(String::as_str).collect::<Vec<_>>();
        let mut rows = card_details(db, board, &selected, &done).await?;
        for row in &mut rows {
            let mut card = row["card"].take();
            let fields = card.as_object_mut().ok_or(WriteError::Corrupt)?;
            if export {
                for key in [
                    "claimedBy",
                    "claimedByTokenId",
                    "claimedBySessionId",
                    "leaseUntil",
                    "attachmentCount",
                    "lastActorId",
                    "issueKey",
                ] {
                    fields.remove(key);
                }
                if fields
                    .get("epicId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !epics.contains(id))
                {
                    fields.remove("epicId");
                }
                if let Some(links) = fields.get_mut("links").and_then(Value::as_array_mut) {
                    links.retain(|l| {
                        l["targetCardId"]
                            .as_str()
                            .is_some_and(|id| ids.contains(id))
                    });
                }
                budget = budget
                    .checked_sub(
                        serde_json::to_vec(&card)
                            .map_err(|_| WriteError::Corrupt)?
                            .len(),
                    )
                    .ok_or(WriteError::TooLarge)?;
            }
            let id = card["id"].as_str().ok_or(WriteError::Corrupt)?.to_owned();
            cards.insert(id, card);
        }
    }
    view["cards"] = Value::Object(cards);
    Ok(view)
}

pub(super) struct Source {
    pub bundle: Bundle,
    pub names: Vec<String>,
}

pub(super) async fn collect(
    db: &mut SqliteConnection,
    board: &str,
    local: bool,
) -> Result<Source, WriteError> {
    let view = aggregate(db, board, true).await?;
    let exported_at = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    let mut bundle = Bundle {
        data: Envelope {
            app: "janosik".into(),
            schema_version: 4,
            exported_at,
            boards: vec![view],
        },
        comments: Vec::new(),
        attachments: Vec::new(),
    };
    let mut names = Vec::new();
    if local {
        let mut files=sqlx::query_as::<_,(String,SqlJson<Attachment>)>(
            "SELECT a.storedName,json_object('id',a.id,'cardId',a.cardId,
                 'fileName',a.fileName,'mimeType',a.mimeType,'sizeBytes',a.sizeBytes,'createdAt',a.createdAt,
                 'isInline',json(iif(a.isInline,'true','false')),
                 'descriptionEmbed',json(iif(a.descriptionEmbed,'true','false')))
             FROM Attachment a JOIN Card k ON k.id=a.cardId JOIN [Column] c ON c.id=k.columnId
             WHERE a.boardId=?1 AND c.boardId=?1 AND a.deletedAt IS NULL AND k.deletedAt IS NULL
               AND (k.archivedAt IS NOT NULL OR c.deletedAt IS NULL) ORDER BY a.id"
        ).bind(board).fetch(&mut *db);
        while let Some((name, SqlJson(mut file))) = files.try_next().await? {
            if bundle.attachments.len() >= MAX_FILES {
                return Err(WriteError::TooLarge);
            }
            file.file_name = media::display_name(&file.file_name, &file.mime_type);
            bundle.attachments.push(file);
            names.push(name);
        }
        drop(files);
        let mut budget = MAX_MANIFEST;
        let mut thread = sqlx::query_as::<_, (String, String, String, i64)>(
            "SELECT m.cardId,m.text,m.kind,m.createdAt FROM Comment m
             JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
             WHERE c.boardId=? AND k.deletedAt IS NULL AND m.deletedAt IS NULL
               AND (k.archivedAt IS NOT NULL OR c.deletedAt IS NULL) ORDER BY m.createdAt,m.id",
        )
        .bind(board)
        .fetch(db);
        while let Some((card_id, text, kind, created_at)) = thread.try_next().await? {
            budget = budget
                .checked_sub(text.len() + card_id.len() + kind.len() + 64)
                .ok_or(WriteError::TooLarge)?;
            bundle.comments.push(Comment {
                card_id,
                text,
                kind,
                created_at,
            });
        }
    }
    Ok(Source { bundle, names })
}
