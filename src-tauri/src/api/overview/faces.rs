//! Bounded card faces shared by MCP and GET /boards/{id}/search/cards.
use super::*;
use futures_util::TryStreamExt;
use std::collections::BTreeSet;

// Use the same board, placement and user filters for both indexed lookups
// and text search. A deleted column can still hold an archived card.
macro_rules! visible {
    () => { "c.boardId=?1 AND k.deletedAt IS NULL
        AND ((c.deletedAt IS NULL AND k.archivedAt IS NULL) OR (?2 AND k.archivedAt IS NOT NULL))
        AND (?3 IS NULL OR coalesce(k.priority,'medium')=?3)
        AND (?4 IS NULL OR k.assigneeId=?4)
        AND (?5 IS NULL OR EXISTS(
          SELECT 1 FROM CardLabel kl JOIN Label l ON l.id=kl.labelId
          WHERE kl.cardId=k.id AND kl.labelId=?5 AND l.boardId=?1 AND l.deletedAt IS NULL))" };
}

macro_rules! lookup {
    ($column:literal) => {
        concat!(
            "SELECT k.id FROM Card k CROSS JOIN [Column] c ON c.id=k.columnId WHERE ",
            $column,
            "=?6 AND ",
            visible!()
        )
    };
}

pub(in crate::api) enum Exact {
    Key(String),
    Id(String),
}

impl Exact {
    pub(in crate::api) fn parse(query: &str, reference: &Value) -> Option<Self> {
        if let Some(id) = reference["cardId"].as_str() {
            return Some(Self::Id(id.to_owned()));
        }
        if let Some(key) = reference["cardKey"].as_str() {
            return Some(Self::Key(key.to_uppercase()));
        }
        if query.is_empty() {
            return None;
        }
        // shared/card-keys.ts cardIssueKeyNumber. A key-shaped query
        // cannot fall back to an unrelated card with a matching raw id.
        let key = query.to_uppercase();
        if key.split_once('-').is_some_and(|(prefix, digits)| {
            (1..=12).contains(&prefix.len())
                && prefix.bytes().all(|c| c.is_ascii_alphanumeric())
                && digits.bytes().all(|c| c.is_ascii_digit())
                && matches!(digits.parse::<u64>(), Ok(1..=9_007_199_254_740_991))
        }) {
            Some(Self::Key(key))
        } else {
            Some(Self::Id(query.to_owned()))
        }
    }

    pub(in crate::api) async fn lookup(
        &self,
        db: &mut SqliteConnection,
        board: &str,
        args: &Value,
        direct: bool,
    ) -> Result<Option<Value>, WriteError> {
        let (sql, needle) = match self {
            Self::Key(key) => (lookup!("k.issueKey"), key),
            Self::Id(id) => (lookup!("k.id"), id),
        };
        let id = sqlx::query_scalar::<_, String>(sql)
            .bind(board)
            .bind(direct || args["include_archived"] == true)
            .bind(args["priority"].as_str())
            .bind(args["assigneeId"].as_str())
            .bind(args["labelId"].as_str())
            .bind(needle)
            .fetch_optional(&mut *db)
            .await?;
        let Some(id) = id else { return Ok(None) };
        Ok(faces(db, board, vec![id], args["detail"] == "full")
            .await?
            .pop())
    }
}

// Keep documents out of the candidate set and sort keys.
macro_rules! eligible {
    () => {
        concat!(
            "
    WITH eligible AS MATERIALIZED (
      SELECT k.archivedAt IS NOT NULL AS archived,c.position AS col_pos,k.position AS pos,k.id
      FROM [Column] c CROSS JOIN Card k ON k.columnId=c.id
      WHERE ",
            visible!(),
            " AND (?6 IS NULL OR k.id<>?6)
    ) "
        )
    };
}

const FILTERED: &str = concat!(
    eligible!(),
    "SELECT e.*,'' FROM eligible e ORDER BY archived,col_pos,pos,id LIMIT ?7"
);

// SQLite's built-in lower() is ASCII only. Stream one field at a time
// without sorting or concatenating entire card documents in SQLite.
const TEXT: &str = concat!(eligible!(), "
    SELECT e.*,k.title FROM eligible e CROSS JOIN Card k ON k.id=e.id
    UNION ALL SELECT e.*,k.description FROM eligible e CROSS JOIN Card k ON k.id=e.id
      WHERE k.description IS NOT NULL
    UNION ALL SELECT e.*,i.text FROM eligible e CROSS JOIN Checklist l ON l.cardId=e.id
      CROSS JOIN ChecklistItem i ON i.checklistId=l.id WHERE l.deletedAt IS NULL AND i.deletedAt IS NULL
    UNION ALL SELECT e.*,m.text FROM eligible e CROSS JOIN Comment m ON m.cardId=e.id
      WHERE m.deletedAt IS NULL
    UNION ALL SELECT e.*,a.fileName FROM eligible e CROSS JOIN Attachment a ON a.cardId=e.id
      WHERE a.boardId=?1 AND a.deletedAt IS NULL AND NOT a.isInline AND NOT a.descriptionDetached");

pub(in crate::api) async fn keys(
    db: &mut SqliteConnection,
    board: &str,
    args: &Value,
    exclude: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<Vec<String>, WriteError> {
    let sql = if query.is_empty() { FILTERED } else { TEXT };
    let mut stmt = sqlx::query_as::<_, (bool, i64, i64, String, String)>(sql)
        .bind(board)
        .bind(args["include_archived"] == true)
        .bind(args["priority"].as_str())
        .bind(args["assigneeId"].as_str())
        .bind(args["labelId"].as_str())
        .bind(exclude);
    if query.is_empty() {
        stmt = stmt.bind(limit as i64);
    }
    let needle = query.to_lowercase();
    let mut stream = stmt.fetch(db);
    let mut selected = BTreeSet::new();
    while let Some((archived, column, pos, key, text)) = stream.try_next().await? {
        let rank = (archived, column, pos, key);
        if selected.len() == limit && selected.last().is_some_and(|last| last <= &rank) {
            continue;
        }
        if !selected.contains(&rank) && (needle.is_empty() || text.to_lowercase().contains(&needle))
        {
            selected.insert(rank);
            if selected.len() > limit {
                selected.pop_last();
            }
        }
    }
    Ok(selected.into_iter().map(|(_, _, _, key)| key).collect())
}

pub(in crate::api) fn snippet(value: &str) -> String {
    let mut remaining = 280;
    for (index, ch) in value.char_indices() {
        if ch.len_utf16() > remaining {
            return format!("{}…", &value[..index]);
        }
        remaining -= ch.len_utf16();
    }
    value.to_owned()
}

pub(in crate::api) async fn faces(
    db: &mut SqliteConnection,
    board: &str,
    ids: Vec<String>,
    full: bool,
) -> Result<Vec<Value>, WriteError> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let found=sqlx::query_scalar::<_,SqlJson<Value>>(
        "SELECT json_object('id',k.id,'title',k.title,'issueKey',k.issueKey,
          'boardId',b.id,'boardTitle',b.title,'column',iif(k.archivedAt IS NULL,c.title,'(archived)'),
          'priority',iif(k.priority IN ('blocker','highest','high','low','lowest'),k.priority,'medium'),'assigneeId',k.assigneeId,'dueDate',k.dueDate,
          'archived',json(iif(k.archivedAt IS NULL,'false','true')),'descriptionChars',k.descriptionLength,
          'description',CASE WHEN ?3 THEN substr(k.description,1,281) END)
         FROM json_each(?2) pick CROSS JOIN Card k ON k.id=pick.value
         CROSS JOIN [Column] c ON c.id=k.columnId CROSS JOIN Board b ON b.id=c.boardId
         WHERE b.id=?1 AND k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)
         ORDER BY pick.key"
    ).bind(board).bind(SqlJson(ids)).bind(full).fetch_all(db).await?;
    let mut hits = Vec::with_capacity(found.len());
    for SqlJson(mut item) in found {
        let fields = item.as_object_mut().ok_or(WriteError::Corrupt)?;
        if fields["issueKey"].is_null() {
            fields.remove("issueKey");
        }
        if !full {
            fields.remove("description");
            fields.remove("descriptionChars");
        } else if let Some(text) = fields["description"].as_str() {
            fields.insert("description".to_owned(), json!(snippet(text)));
        }
        hits.push(item);
    }
    Ok(hits)
}

#[derive(Default, serde::Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Params {
    q: String,
    card_id: Option<String>,
    issue_key: Option<String>,
    assignee_id: Option<String>,
    label_id: Option<String>,
    priority: Option<String>,
    include_archived: Option<String>,
    include_description: Option<String>,
    limit: Option<String>,
}

fn flag(value: Option<&str>, field: &'static str) -> Result<bool, WriteError> {
    match value {
        None | Some("false" | "0") => Ok(false),
        Some("true" | "1") => Ok(true),
        _ => Err(WriteError::InvalidField(field)),
    }
}

pub(super) async fn get(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(board): Path<String>,
    query: Result<Query<Params>, QueryRejection>,
) -> Read {
    let mut snap = reads::snapshot(&state, &principal, &board).await?;
    let Query(params) = query.map_err(|_| WriteError::InvalidField("query"))?;
    let q = params.q.trim();
    let direct = params.card_id.is_some() || params.issue_key.is_some();
    if q.encode_utf16().count() > 200
        || q.contains('\0')
        || direct && !q.is_empty()
        || params.card_id.is_some() && params.issue_key.is_some()
        || [
            &params.card_id,
            &params.issue_key,
            &params.assignee_id,
            &params.label_id,
        ]
        .into_iter()
        .flatten()
        .any(|id| id.is_empty())
    {
        return Err(WriteError::InvalidField("query"));
    }
    if !matches!(
        params.priority.as_deref(),
        None | Some("blocker" | "highest" | "high" | "medium" | "low" | "lowest")
    ) {
        return Err(WriteError::InvalidField("priority"));
    }
    let limit = result_limit(params.limit.as_deref())?;
    let full = flag(params.include_description.as_deref(), "includeDescription")?;
    let args = json!({"priority":params.priority,"assigneeId":params.assignee_id,"labelId":params.label_id,
        "include_archived":flag(params.include_archived.as_deref(),"includeArchived")?,
        "detail":if full{"full"}else{"summary"}});
    let reference = json!({"cardId":params.card_id,"cardKey":params.issue_key});
    let mut hits = Vec::new();
    if let Some(target) = Exact::parse(q, &reference) {
        hits.extend(target.lookup(&mut snap.tx, &board, &args, false).await?);
    }
    if !direct && hits.len() < limit {
        let exclude = hits.first().and_then(|hit| hit["id"].as_str());
        let ids = keys(&mut snap.tx, &board, &args, exclude, q, limit - hits.len()).await?;
        hits.extend(faces(&mut snap.tx, &board, ids, full).await?);
    }
    snap.tx.commit().await?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"results":hits})),
    )
        .into_response())
}
