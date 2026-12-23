use super::*;
use regex::Regex;
use std::sync::LazyLock;

static REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"(?:^|[\s(<"'])/api/v1/attachments/([A-Za-z0-9_-]{1,128})/(content|thumbnail)"#,
        r"|\[@[^\]\n]{1,120}\]\(https://janosik\.invalid/mention/([A-Za-z0-9_-]{1,128})\)",
    ))
    .unwrap()
});

pub(super) fn rewrite(t: &mut Target, text: &str, limit: usize) -> Result<String> {
    if text.contains('\0') || text.encode_utf16().count() > limit {
        return Err(WriteError::Invalid);
    }
    if !text.contains("/attachments/") && !text.contains("https://janosik.invalid/mention/") {
        return Ok(text.to_owned());
    }
    // Keep byte offsets into the original UTF-8 document, including when
    // a masked code span contains non-ASCII characters.
    let mut chars: Vec<_> = text.chars().collect();
    comments::mask_markdown(&mut chars);
    let mut visible = String::with_capacity(text.len());
    for (original, masked) in text.chars().zip(chars) {
        if original == masked {
            visible.push(original);
        } else {
            visible.push_str(&"    "[..original.len_utf8()]);
        }
    }

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for m in REFERENCE.captures_iter(&visible) {
        if let Some(user) = m.get(3) {
            out.push_str(&text[cursor..user.start()]);
            out.push_str(&t.actor.user_id);
            cursor = user.end();
            continue;
        }
        let id = m.get(1).unwrap();
        let end = m.get(2).unwrap().end();
        if text[end..].starts_with(|c: char| !c.is_whitespace() && !")]>\"'".contains(c)) {
            continue;
        }
        out.push_str(&text[cursor..id.start()]);
        if let Some(new) = t.attachments.0.get(id.as_str()) {
            t.referenced.insert(new.clone());
            out.push_str(new);
            cursor = id.end();
        } else {
            // JSON omits files. Never bind a copy to an unrelated local id.
            out.push_str("unavailable");
            cursor = end;
        }
    }
    out.push_str(&text[cursor..]);
    if out.encode_utf16().count() > limit {
        return Err(WriteError::Invalid);
    }
    Ok(out)
}

pub(super) async fn write(
    db: &mut SqliteConnection,
    t: &mut Target,
    thread: Vec<Comment>,
    files: Vec<Stored>,
) -> Result<()> {
    for comment in thread {
        if !comments::valid_kind(&comment.kind) || input::trim(&comment.text).is_empty() {
            return Err(WriteError::InvalidField("comments"));
        }
        let text = rewrite(t, &comment.text, 10_000)?;
        let card = t.cards.get(&comment.card_id)?;
        // A copy starts history at its imported revision. It never sends a
        // new mention notification or revives an agent session.
        sqlx::query(
            "INSERT INTO Comment(id,cardId,authorId,text,kind,historyCutoverAt,createdAt,updatedAt)
             VALUES(?1,?2,?3,?4,?5,?6,?6,?6)",
        )
        .bind(create_id())
        .bind(card)
        .bind(&t.actor.user_id)
        .bind(text)
        .bind(comment.kind)
        .bind(date(&json!(comment.created_at))?)
        .execute(&mut *db)
        .await?;
    }
    let mut counts = BTreeMap::<&str, i64>::new();
    for stored in files {
        let file = stored.original;
        let card = t.cards.get(&file.card_id)?;
        let count = counts.entry(card).or_default();
        *count += 1;
        if *count > attachments::LIMIT {
            return Err(WriteError::AttachmentLimit);
        }
        let id = t.attachments.get(&file.id)?;
        let detached = (file.is_inline || file.description_embed) && !t.referenced.contains(id);
        sqlx::query(
            "INSERT INTO Attachment(id,cardId,boardId,fileName,storedName,mimeType,mimeFamily,
                sizeBytes,uploadedById,isInline,descriptionEmbed,descriptionDetached,thumbnailName,createdAt)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        ).bind(id).bind(card).bind(&t.id).bind(crate::media::display_name(&file.file_name,&file.mime_type))
         .bind(stored.name).bind(file.mime_type).bind(stored.family).bind(file.size_bytes)
         .bind(&t.actor.user_id).bind(file.is_inline).bind(file.description_embed).bind(detached)
         .bind(stored.thumbnail).bind(date(&json!(file.created_at))?).execute(&mut *db).await?;
    }
    for card in counts.keys() {
        sqlx::query(
            "UPDATE Card SET attachmentCount=(SELECT count(*) FROM Attachment
             WHERE cardId=?1 AND boardId=?2 AND deletedAt IS NULL AND isInline=0 AND descriptionDetached=0)
             WHERE id=?1"
        ).bind(card).bind(&t.id).execute(&mut *db).await?;
    }
    Ok(())
}
