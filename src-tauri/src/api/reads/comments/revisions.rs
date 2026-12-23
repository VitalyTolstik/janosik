use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

/// A revision cursor is the base64url spelling of { c: commentId, r: lastNumber }.
fn bound(raw: Option<&str>, id: &str) -> Option<i64> {
    let Some(raw) = raw else {
        return Some(i64::MAX);
    };
    let cursor: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(raw).ok()?).ok()?;
    let number = cursor["r"].as_i64()?;
    (cursor["c"].as_str()? == id && (1..=9_007_199_254_740_991).contains(&number)).then_some(number)
}

#[derive(sqlx::FromRow, serde::Serialize)]
#[sqlx(rename_all = "camelCase")]
#[serde(rename_all = "camelCase")]
struct Revision {
    id: String,
    revision_number: i64,
    created_at: i64,
    editor_id: Option<String>,
    editor_name: Option<String>,
    actor_type: String,
    agent_name: Option<String>,
    cause: String,
    before_text: String,
    after_text: String,
}

pub(super) async fn page(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(path): Path<CommentPath>,
    headers: HeaderMap,
    query: PageQuery,
) -> Read {
    let (mut snap, parent) = comment_snapshot(&state, &principal, &path).await?;
    let Ok(Query(params)) = query else {
        return Ok(invalid());
    };
    let id = &path.comment_id;
    let (None, Some(limit), Some(before)) =
        (&params.kind, params.limit(20), bound(params.cursor(), id))
    else {
        return Ok(invalid());
    };
    // The verified pair can drift before a sweep records the reason. Never
    // return snapshots from an unverified chain, even on a continuation page.
    if !writer::verified(&mut snap.tx, id).await? {
        return conditional(
            snap,
            &headers,
            json!({
                "items":[], "nextCursor":null, "historyIncomplete":true,
                "historyIncompleteReason":"writer_gap"
            }),
        )
        .await;
    }
    let mut rows = sqlx::query_as::<_, Revision>(
        "SELECT r.id,r.revisionNumber,r.createdAt,r.editorId,u.displayName AS editorName,
                CASE WHEN r.actorType IN ('agent','admin') THEN r.actorType ELSE 'human' END AS actorType,
                r.agentName,r.cause,r.beforeText,r.afterText
         FROM CommentRevision r LEFT JOIN User u ON u.id=r.editorId
         WHERE r.commentId=? AND r.revisionNumber<? ORDER BY r.revisionNumber DESC LIMIT ?",
    )
    .bind(id)
    .bind(before)
    .bind(limit as i64 + 1)
    .fetch_all(&mut *snap.tx)
    .await?;
    let next = if rows.len() > limit {
        rows.truncate(limit);
        let last = rows.last().ok_or(WriteError::Corrupt)?;
        Some(URL_SAFE_NO_PAD.encode(json!({"c":id,"r":last.revision_number}).to_string()))
    } else {
        None
    };
    for row in &mut rows {
        row.editor_name = row
            .editor_name
            .as_deref()
            .map(crate::db::writer::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
    }
    conditional(
        snap,
        &headers,
        json!({
            "items":rows,"nextCursor":next,
            "historyIncomplete":parent.reason.is_some(),"historyIncompleteReason":parent.reason
        }),
    )
    .await
}
