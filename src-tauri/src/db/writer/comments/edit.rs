use super::*;

const REVISION_LIMIT: i64 = 50;

#[derive(sqlx::FromRow)]
struct Stored {
    author: String,
    token: Option<String>,
    text: String,
    kind: String,
    edited: Option<i64>,
    cutover: i64,
    number: i64,
}

async fn revise(
    db: &mut SqliteConnection,
    ctx: &Context,
    id: &str,
    old: &Stored,
    text: &str,
    kind: &str,
    cause: &str,
) -> Result<String, WriteError> {
    // Millisecond clocks can tie. The verification fence is strictly after
    // both the migration cutover and the previously recorded edit.
    let at = ctx.now.max(
        old.edited
            .unwrap_or(0)
            .max(old.cutover)
            .checked_add(1)
            .ok_or(WriteError::Exhausted)?,
    );
    let next = old.number + 1;
    if !(1..=i32::MAX as i64).contains(&next) {
        return Err(WriteError::Exhausted);
    }
    let revision = cuid2::create_id();
    sqlx::query(
        "INSERT INTO CommentRevision(id,commentId,revisionNumber,beforeText,afterText,createdAt,
             editorId,actorType,apiTokenId,agentSessionId,agentName,cause)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&revision)
    .bind(id)
    .bind(next)
    .bind(&old.text)
    .bind(text)
    .bind(at)
    .bind(&ctx.actor.user_id)
    .bind(ctx.actor.kind())
    .bind(&ctx.actor.token_id)
    .bind(&ctx.actor.session_id)
    .bind(&ctx.name)
    .bind(cause)
    .execute(&mut *db)
    .await?;
    let mut trimmed = false;
    if next > REVISION_LIMIT {
        let cutoff = next - REVISION_LIMIT;
        sqlx::query(
            "DELETE FROM Activity WHERE boardId=?1 AND cardId=?2 AND commentId=?3
             AND type='comment_updated' AND details->>'revisionId' IN
               (SELECT id FROM CommentRevision WHERE commentId=?3 AND revisionNumber<=?4)",
        )
        .bind(&ctx.board)
        .bind(&ctx.card)
        .bind(id)
        .bind(cutoff)
        .execute(&mut *db)
        .await?;
        trimmed =
            sqlx::query("DELETE FROM CommentRevision WHERE commentId=? AND revisionNumber<=?")
                .bind(id)
                .bind(cutoff)
                .execute(&mut *db)
                .await?
                .rows_affected()
                > 0;
    }
    sqlx::query(
        "UPDATE Comment SET text=?1,kind=?2,updatedAt=?3,editedAt=?3,historyVerifiedEditedAt=?3,
            lastRevisionNumber=?4,historyVerifiedRevisionNumber=?4,
            historyIncompleteReason=CASE WHEN ?5 AND (historyIncompleteReason IS NULL
                OR historyIncompleteReason='legacy_cutover') THEN 'revision_limit' ELSE historyIncompleteReason END
         WHERE id=?6"
    ).bind(text).bind(kind).bind(at).bind(next).bind(trimmed).bind(id).execute(db).await?;
    Ok(revision)
}

pub(super) async fn apply(
    db: &mut SqliteConnection,
    ctx: &Context,
    id: &str,
    data: Option<Edit>,
) -> Reply {
    let old = sqlx::query_as::<_, Stored>(
        "SELECT authorId author,apiTokenId token,text,kind,editedAt edited,
                historyCutoverAt cutover,lastRevisionNumber number
         FROM Comment WHERE id=? AND cardId=? AND deletedAt IS NULL",
    )
    .bind(id)
    .bind(&ctx.card)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::NotFound)?;
    // A PAT shares the profile's user id. It may edit only its own rows,
    // never a human comment or a comment belonging to a different PAT.
    if old.author != ctx.actor.user_id
        || (ctx.actor.token_id.is_some() && ctx.actor.token_id != old.token)
    {
        return Err(WriteError::ScopeDenied);
    }
    let Some(data) = data else {
        sqlx::query("UPDATE Comment SET deletedAt=?1,updatedAt=?1 WHERE id=?2")
            .bind(ctx.now)
            .bind(id)
            .execute(&mut *db)
            .await?;
        super::super::attachments::reconcile(db, &ctx.board, &old.text, "").await?;
        inline::retire(db, ctx, &old.text, "").await?;
        ctx.publish(db, id, "comment_deleted", json!({"commentId":id}), None)
            .await?;
        return Ok(Receipt {
            response: json!({"status":"ok"}),
            replayed: false,
        });
    };
    if data.text.is_none() && data.kind.is_none() {
        return Err(WriteError::InvalidField("body"));
    }
    if (data.expected_text.is_some() && data.text.is_none())
        || (data.expected_kind.is_some() && data.kind.is_none())
    {
        return Err(WriteError::InvalidField("body"));
    }
    let kind = data.kind.as_deref().unwrap_or(&old.kind);
    if !valid_kind(kind) {
        return Err(WriteError::InvalidField("kind"));
    }
    let text = match &data.text {
        Some(text) => content(text, &ctx.actor.user_id)?,
        None => &old.text,
    };
    if !verified(db, id).await? {
        // This is the first and only write on the gap path. Persist the
        // integrity marker, not an edit that would hide the broken chain.
        sqlx::query("UPDATE Comment SET historyIncompleteReason='writer_gap' WHERE id=?")
            .bind(id)
            .execute(&mut *db)
            .await?;
        return Err(WriteError::HistoryGap);
    }
    if data
        .expected_text
        .as_ref()
        .is_some_and(|base| base != &old.text)
        || data
            .expected_kind
            .as_ref()
            .is_some_and(|base| base != &old.kind)
    {
        return Err(WriteError::CommentEditConflict(json!({
            "code":"comment_edit_conflict","text":old.text,"kind":old.kind,
        })));
    }
    let mut details = json!({"commentId":id});
    if kind != old.kind {
        details["beforeKind"] = json!(old.kind);
        details["afterKind"] = json!(kind);
    }
    let unchanged = text == old.text && kind == old.kind;
    if text != old.text {
        let revision = revise(db, ctx, id, &old, text, kind, "author_edit").await?;
        super::super::attachments::reconcile(db, &ctx.board, &old.text, text).await?;
        inline::retire(db, ctx, &old.text, text).await?;
        // Only a scoped, verified revision can supply text to the feed.
        details["revisionId"] = json!(revision);
        details["cause"] = json!("author_edit");
    } else if !unchanged {
        sqlx::query("UPDATE Comment SET kind=?,updatedAt=max(updatedAt,?) WHERE id=?")
            .bind(kind)
            .bind(ctx.now)
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    if !unchanged {
        ctx.publish(
            db,
            id,
            "comment_updated",
            details,
            Some((&old.kind, &old.text)),
        )
        .await?;
    }
    Ok(Receipt {
        response: dto(db, id).await?,
        replayed: unchanged,
    })
}
pub(in crate::db::writer) async fn remove_reference(
    db: &mut SqliteConnection,
    actor: &Actor,
    board: &str,
    card: &str,
    id: &str,
    text: &str,
    now: i64,
) -> Result<(), WriteError> {
    let old = sqlx::query_as::<_, Stored>(
        "SELECT authorId author,apiTokenId token,text,kind,editedAt edited,
            historyCutoverAt cutover,lastRevisionNumber number FROM Comment
         WHERE id=? AND cardId=? AND deletedAt IS NULL",
    )
    .bind(id)
    .bind(card)
    .fetch_one(&mut *db)
    .await?;
    let name = sqlx::query_scalar("SELECT name FROM ApiToken WHERE id=?")
        .bind(&actor.token_id)
        .fetch_optional(&mut *db)
        .await?;
    let ctx = Context {
        actor: actor.clone(),
        board: board.into(),
        card: card.into(),
        name,
        now,
    };
    let revision = revise(db, &ctx, id, &old, text, &old.kind, "attachment_deleted").await?;
    super::super::attachments::reconcile(db, board, &old.text, text).await?;
    ctx.publish(
        db,
        id,
        "comment_updated",
        json!({
            "commentId":id,"revisionId":revision,"cause":"attachment_deleted"
        }),
        Some((&old.kind, &old.text)),
    )
    .await
}
