use super::*;
use crate::db::writer::comments::mentions;
use regex::Regex;
use std::sync::LazyLock;

#[derive(sqlx::FromRow)]
struct Context {
    owner: String,
    ru: bool,
    board_id: String,
    board: String,
    card_id: String,
    card: String,
    issue_key: Option<String>,
    comment_id: String,
    deleted: bool,
    agent: bool,
    agent_name: Option<String>,
    kind: String,
    text: String,
}

/// Run after the comment write, on its connection. A PAT shares the owner's
/// user ID, so actor type distinguishes an agent's ping from a self-mention.
pub(in crate::db::writer) async fn sync_comment(
    db: &mut SqliteConnection,
    board_id: &str,
    comment_id: &str,
    now: i64,
    actor: &Actor,
    previous: Option<(&str, &str)>,
) -> Result<(), WriteError> {
    let ctx = sqlx::query_as::<_, Context>(
        "SELECT u.id AS owner,u.locale IS 'ru' AS ru,b.id AS board_id,b.title AS board,
             k.id AS card_id,k.title AS card,k.issueKey AS issue_key,m.id AS comment_id,
             m.deletedAt IS NOT NULL AS deleted,m.actorType='agent' AS agent,
             m.agentName AS agent_name,m.kind,m.text
         FROM Comment m JOIN Card k ON k.id=m.cardId JOIN [Column] c ON c.id=k.columnId
         JOIN Board b ON b.id=c.boardId JOIN DesktopProfile p ON p.id=1
         JOIN User u ON u.id=p.ownerId AND u.id=m.authorId
         WHERE b.id=? AND m.id=? AND b.deletedAt IS NULL AND u.disabledAt IS NULL
           AND k.deletedAt IS NULL AND (c.deletedAt IS NULL OR k.archivedAt IS NOT NULL)",
    )
    .bind(board_id)
    .bind(comment_id)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(WriteError::NotFound)?;
    let mentioned = !ctx.deleted && ctx.agent && mentions(&ctx.text).contains(&ctx.owner);
    if !mentioned {
        sqlx::query(
            "DELETE FROM AttentionNotification WHERE userId=? AND boardId=? AND commentId=?
               AND (type='comment.mention' OR (? AND type IN ('agent.blocked','agent.needs_human')))"
        ).bind(&ctx.owner).bind(board_id).bind(comment_id).bind(ctx.deleted).execute(&mut *db).await?;
    }
    // The owner can moderate an agent's comment. A human edit must still
    // withdraw a removed mention, but cannot raise a new flag as that agent.
    if ctx.deleted || !ctx.agent || actor.token_id.is_none() {
        return Ok(());
    }
    // A previous human edit may have added a flag or mention without raising
    // a notification. Only notify for changes made by this agent edit.
    if previous.is_none_or(|(kind, _)| kind != ctx.kind) {
        if let Some((kind, title, body)) = ctx.attention() {
            let data = json!({"cardId":ctx.card_id,"commentId":comment_id,"kind":ctx.kind,"agentName":ctx.agent_name});
            ctx.insert(db, kind, title, &body, data, now).await?;
        }
    }
    if mentioned
        && previous.is_none_or(|(_, text)| text != ctx.text && !mentions(text).contains(&ctx.owner))
    {
        let excerpt = excerpt(&ctx.text);
        let (title, body) = ctx.mention(&excerpt);
        let actor = ctx.agent_name.as_deref().unwrap_or("agent");
        let data = json!({
            "cardId":ctx.card_id,"commentId":comment_id,"actorId":ctx.owner,"authorId":ctx.owner,
            "actorName":actor,"authorName":actor,"boardTitle":ctx.board,"cardTitle":ctx.card,"excerpt":excerpt
        });
        ctx.insert(db, "comment.mention", title, &body, data, now)
            .await?;
    }
    Ok(())
}

impl Context {
    async fn insert(
        &self,
        db: &mut SqliteConnection,
        kind: &str,
        title: &str,
        body: &str,
        data: Value,
        now: i64,
    ) -> Result<(), WriteError> {
        // A kind edit can raise the first flag, but never a second flag.
        // Keep the original snapshot and read stamp on retries. Other
        // constraint failures must abort the whole comment transaction.
        sqlx::query(
            "INSERT INTO AttentionNotification(id,userId,boardId,type,commentId,cardId,dedupKey,title,body,data,createdAt)
             SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
             WHERE NOT EXISTS (
               SELECT 1 FROM AttentionNotification WHERE userId=?2 AND boardId=?3 AND commentId=?5
               AND (type=?4 OR (?4<>'comment.mention' AND type IN ('agent.blocked','agent.needs_human')))
             )"
        )
        .bind(cuid2::create_id())
        .bind(&self.owner)
        .bind(&self.board_id)
        .bind(kind)
        .bind(&self.comment_id)
        .bind(&self.card_id)
        .bind(format!("{kind}:{}:{}", self.comment_id, self.owner))
        .bind(title)
        .bind(body)
        .bind(Json(data))
        .bind(now)
        .execute(db)
        .await?;
        Ok(())
    }

    fn attention(&self) -> Option<(&'static str, &'static str, String)> {
        let board = &self.board;
        let agent = self.agent_name.as_deref().unwrap_or("agent");
        let card = match self.issue_key.as_deref().filter(|s| !s.is_empty()) {
            Some(key) => format!("{key} · {}", self.card),
            None => self.card.clone(),
        };
        Some(match (self.kind.as_str(), self.ru) {
            ("blocker", true) => (
                "agent.blocked",
                "Агент заблокирован",
                format!(
                    "Агент {agent} сообщил о блокере на карточке {card} на доске {board}.\n\n\
                         Откройте доску и комментарий агента, чтобы разблокировать работу."
                ),
            ),
            ("blocker", false) => (
                "agent.blocked",
                "Agent blocked",
                format!(
                    "Agent {agent} reported a blocker on card {card} on board {board}.\n\n\
                         Open the board and the agent's comment to unblock the work."
                ),
            ),
            ("handoff", true) => (
                "agent.needs_human",
                "Агенту нужен человек",
                format!(
                    "Агент {agent} передал карточку {card} на доске {board} человеку.\n\n\
                         Откройте доску и комментарий-передачу, чтобы продолжить."
                ),
            ),
            ("handoff", false) => (
                "agent.needs_human",
                "A human is needed",
                format!(
                    "Agent {agent} handed card {card} on board {board} to a human.\n\n\
                         Open the board and the handoff comment to continue."
                ),
            ),
            _ => return None,
        })
    }

    fn mention(&self, excerpt: &str) -> (&'static str, String) {
        let actor = self
            .agent_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if self.ru { "Агент" } else { "Agent" });
        let card = &self.card;
        let board = &self.board;
        if self.ru {
            let quote = if excerpt.is_empty() {
                String::new()
            } else {
                format!("«{excerpt}»\n\n")
            };
            (
                "Вас упомянули",
                format!("{actor} упомянул(а) вас в комментарии к карточке «{card}» на доске «{board}».\n\n\
                         {quote}Откройте карточку, чтобы ответить в обсуждении."),
            )
        } else {
            let quote = if excerpt.is_empty() {
                String::new()
            } else {
                format!("“{excerpt}”\n\n")
            };
            (
                "You were mentioned",
                format!(
                    "{actor} mentioned you in a comment on card “{card}” on board “{board}”.\n\n\
                         {quote}Open the card to reply in the discussion."
                ),
            )
        }
    }
}

/// Match shared's plain-text preview, which also removes reserved mention
/// links from code samples and malformed Markdown. Count Unicode characters.
pub(super) fn excerpt(text: &str) -> String {
    static MENTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\[@?([^\]\n]+)\]\((?:https?://)?janosik\.invalid/mention/[^)]*\)").unwrap()
    });
    static BARE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)https?://janosik\.invalid/mention/[^\s<>"'\x60)\]]*"#).unwrap()
    });
    static LINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").unwrap());
    static HTML: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());
    let visible = MENTION.replace_all(text, "@$1");
    let redacted = BARE.replace_all(&visible, "@member");
    let labels = LINK.replace_all(&redacted, "$1");
    let plain = HTML
        .replace_all(&labels, " ")
        .replace(['\x60', '*', '_', '~', '>', '#'], "");
    let compact = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() <= 160 {
        return compact;
    }
    let prefix: String = compact.chars().take(159).collect();
    format!("{}…", prefix.trim_end())
}
