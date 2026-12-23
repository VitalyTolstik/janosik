use super::*;
use regex::{Captures, Regex};
use std::sync::LazyLock;

static CONTENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"/attachments/([A-Za-z0-9_-]{1,128})/(content|thumbnail)").unwrap()
});
static MENTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"https://janosik\.invalid/mention/[A-Za-z0-9_-]{1,128}").unwrap());

pub(super) fn rewrite(t: &mut Target, text: &str, limit: usize) -> Result<String> {
    if text.contains('\0') || text.encode_utf16().count() > limit {
        return Err(WriteError::Invalid);
    }
    let mapped = CONTENT.replace_all(text, |m: &Captures<'_>| {
        if let Some(new) = t.attachments.0.get(&m[1]) {
            t.referenced.insert(new.clone());
            format!("/attachments/{new}/{}", &m[2])
        } else {
            // A plain JSON export does not carry files. Do not retain a
            // reference to an unrelated local attachment with the same id.
            "/attachments/unavailable".to_owned()
        }
    });
    let text = MENTION.replace_all(
        &mapped,
        format!("https://janosik.invalid/mention/{}", t.actor.user_id),
    );
    if text.encode_utf16().count() > limit {
        return Err(WriteError::Invalid);
    }
    Ok(text.into_owned())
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
