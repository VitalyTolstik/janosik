import { useEffect, useState, type ReactNode } from "react";
import { Paperclip } from "lucide-react";

import type {
  AttachmentDto,
  Board,
  BoardMemberDto,
  Card,
  CommentDto,
  PublicBoardMemberDto,
} from "@janosik/shared";
import {
  LABEL_COLOR_CHIP,
  LIMITS,
  mentionHref,
  parseCommentMentions,
  stripMentionMarkup,
} from "@janosik/shared";
import { DueBadge } from "@/components/board/DueBadge";
import { PriorityBadge } from "@/components/board/PriorityBadge";
import { useOpenProfile } from "@/components/board/UserProfileDialog";
import {
  handleMentionLinkAuxClick,
  handleMentionLinkClick,
} from "@/utils/mentionLinks";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { userAvatarColor, userInitials, userLabel } from "@/utils/avatar";
import {
  PublicAttachmentsSkeleton,
  PublicCommentsSkeleton,
} from "@/share/PublicBoardSkeleton";
import {
  fetchPublicAttachments,
  fetchPublicComments,
  publicAttachmentUrl,
} from "@/share/share-api";

/**
 * Read-only card panel for the public share page (TASK-58). Deliberately a
 * small dedicated component rather than the app's `CardDialog`: the latter is
 * wired to the authenticated card REST client (comments/attachments), while
 * a public viewer must read them through the `/share/:token` endpoints (or
 * not at all, per the share's flags).
 */
export function PublicCardDialog({
  token,
  board,
  members,
  cardId,
  includeComments,
  includeAttachments,
  onClose,
}: {
  token: string;
  board: Board;
  members: BoardMemberDto[];
  cardId: string;
  includeComments: boolean;
  includeAttachments: boolean;
  onClose: () => void;
}) {
  const card = board.cards[cardId];

  if (card === undefined) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="min-w-0 max-w-full pr-8 text-ui-title wrap-anywhere">
            {card.title}
          </DialogTitle>
        </DialogHeader>

        <CardBody
          token={token}
          board={board}
          card={card}
          members={members}
          includeComments={includeComments}
          includeAttachments={includeAttachments}
        />
      </DialogContent>
    </Dialog>
  );
}

function CardBody({
  token,
  board,
  card,
  members,
  includeComments,
  includeAttachments,
}: {
  token: string;
  board: Board;
  card: Card;
  members: BoardMemberDto[];
  includeComments: boolean;
  includeAttachments: boolean;
}) {
  const { t } = useI18n();
  const labels = (card.labelIds ?? [])
    .map((id) => board.labels.find((label) => label.id === id))
    .filter((label): label is NonNullable<typeof label> => label !== undefined);
  const assignee = members.find((member) => member.userId === card.assigneeId);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {card.priority !== undefined ? (
          <PriorityBadge priority={card.priority} showLabel />
        ) : null}
        {card.dueDate !== undefined ? (
          <DueBadge dueDate={card.dueDate} />
        ) : null}
      </div>

      {assignee !== undefined ? (
        <div className="flex items-center gap-2 text-ui-body">
          <PublicAvatar member={assignee} />
          <span className="text-muted-foreground">
            {t("card.assigneeLabel")}
          </span>
        </div>
      ) : null}

      {labels.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {labels.map((label) => (
            <span
              key={label.id}
              className={`rounded px-2 py-0.5 text-ui-micro font-medium ${LABEL_COLOR_CHIP[label.color]}`}
            >
              {label.name}
            </span>
          ))}
        </div>
      ) : null}

      {card.description !== undefined && card.description.trim() !== "" ? (
        <PublicDescription text={card.description} members={members} />
      ) : null}

      {(card.checklists ?? []).map((checklist) => {
        const items = checklist.items ?? [];
        const done = items.filter((item) => item.done).length;
        return (
          <div key={checklist.id} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-ui-body font-medium">
              <span className="min-w-0 wrap-anywhere">{checklist.title}</span>
              <span className="shrink-0 text-ui-meta text-muted-foreground">
                {done}/{items.length}
              </span>
            </div>
            <ul className="space-y-1">
              {items.map((item) => (
                <li
                  key={item.id}
                  className={`flex items-center gap-2 text-ui-body ${
                    item.done ? "text-muted-foreground line-through" : ""
                  }`}
                >
                  <span
                    className="h-3.5 w-3.5 shrink-0 rounded-sm border"
                    aria-hidden
                  />
                  <span className="min-w-0 wrap-anywhere">{item.text}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}

      {includeAttachments ? (
        <PublicAttachments token={token} cardId={card.id} />
      ) : null}

      {includeComments ? (
        <PublicComments
          key={card.id}
          token={token}
          cardId={card.id}
          members={members}
        />
      ) : null}
    </div>
  );
}

/**
 * Public description preview. Mentions are the only markdown construct the
 * read-only share turns into a link: a known board member's token becomes an
 * `@Name` anchor that opens the same read-only profile as the board, while an
 * unknown id stays visible text. Every other line keeps the plain-text,
 * whitespace-preserving rendering of a share.
 */
function PublicDescription({
  text,
  members,
}: {
  text: string;
  members: BoardMemberDto[];
}) {
  const openProfile = useOpenProfile();
  const memberIds = new Set(members.map((member) => member.userId));
  const nodes: ReactNode[] = [];
  const pushText = (value: string) => {
    if (value !== "") nodes.push(stripMentionMarkup(value));
  };
  let cursor = 0;
  for (const token of parseCommentMentions(text)) {
    if (token.index > cursor) pushText(text.slice(cursor, token.index));
    if (memberIds.has(token.userId)) {
      nodes.push(
        <a
          key={`${token.index}:${token.userId}`}
          href={mentionHref(token.userId)}
          className="text-(--tab-text) underline underline-offset-2"
        >
          @{token.label}
        </a>,
      );
    } else {
      nodes.push(`@${token.label}`);
    }
    cursor = token.index + token.length;
  }
  if (cursor < text.length) pushText(text.slice(cursor));
  return (
    <div
      onClickCapture={(event) => handleMentionLinkClick(event, openProfile)}
      onAuxClickCapture={handleMentionLinkAuxClick}
    >
      <p
        className="min-w-0 max-w-full whitespace-pre-wrap text-ui-body wrap-anywhere"
        data-testid="public-description"
      >
        {nodes}
      </p>
    </div>
  );
}

function PublicAvatar({
  member,
}: {
  member: PublicBoardMemberDto | BoardMemberDto;
}) {
  const displayName = member.displayName;
  const color = member.avatarColor;
  const id = "id" in member ? member.id : member.userId;
  const initials = userInitials(displayName, "");
  return (
    <span
      data-testid="public-avatar"
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ui-micro font-semibold text-[var(--avatar-ink)] ${userAvatarColor(
        id,
        color,
      )}`}
      aria-hidden
    >
      {initials}
    </span>
  );
}

function PublicAttachments({
  token,
  cardId,
}: {
  token: string;
  cardId: string;
}) {
  const { t } = useI18n();
  const [items, setItems] = useState<AttachmentDto[] | null>(null);
  useEffect(() => {
    let active = true;
    fetchPublicAttachments(token, cardId)
      .then((list) => active && setItems(list))
      .catch(() => active && setItems([]));
    return () => {
      active = false;
    };
  }, [token, cardId]);

  if (items === null) return <PublicAttachmentsSkeleton />;
  if (items.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-ui-body font-medium">{t("card.attachments.title")}</p>
      <ul className="space-y-1">
        {items.map((item) => (
          <li key={item.id}>
            <a
              href={publicAttachmentUrl(token, item.id)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-ui-body text-primary hover:underline"
            >
              <Paperclip className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 wrap-anywhere">{item.fileName}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PublicComments({
  token,
  cardId,
  members,
}: {
  token: string;
  cardId: string;
  members: BoardMemberDto[];
}) {
  const { t } = useI18n();
  const [items, setItems] = useState<CommentDto[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [initialError, setInitialError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let active = true;
    fetchPublicComments(token, cardId, undefined, 50)
      .then((page) => {
        if (!active) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch(() => {
        if (!active) return;
        setItems([]);
        setNextCursor(null);
        setInitialError(true);
      });
    return () => {
      active = false;
    };
  }, [token, cardId, reloadKey]);

  const retryInitial = () => {
    setInitialError(false);
    setItems(null);
    setReloadKey((value) => value + 1);
  };

  const loadOlder = async () => {
    if (nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const page = await fetchPublicComments(token, cardId, nextCursor, 50);
      setItems((current) =>
        current === null ? current : [...current, ...page.items],
      );
      setNextCursor(page.nextCursor);
    } catch {
      setLoadError(true);
    } finally {
      setLoadingMore(false);
    }
  };

  if (items === null) return <PublicCommentsSkeleton />;
  if (items.length === 0 && initialError) {
    return (
      <div className="space-y-2">
        <p className="text-ui-body font-medium">{t("activity.comments")}</p>
        <p role="alert" className="text-ui-label text-destructive">
          {t("share.public.commentsInitialError")}
        </p>
        <button
          type="button"
          data-testid="public-comments-retry"
          onClick={retryInitial}
          className="inline-flex min-h-11 items-center text-ui-body font-medium text-primary hover:underline"
        >
          {t("share.public.retry")}
        </button>
      </div>
    );
  }
  if (items.length === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-ui-body font-medium">{t("activity.comments")}</p>
        <span
          className="text-ui-meta text-muted-foreground"
          data-testid="public-comments-count"
        >
          {t("share.public.commentsShown", { count: items.length })}
        </span>
      </div>
      <ul className="space-y-2" data-testid="public-comments">
        {items.map((comment) => {
          const author = members.find(
            (member) => member.userId === comment.authorId,
          );
          return (
            <li key={comment.id} className="flex gap-2">
              {author !== undefined ? <PublicAvatar member={author} /> : null}
              <div className="min-w-0 flex-1">
                <p className="text-ui-label text-muted-foreground">
                  {author !== undefined
                    ? userLabel(author.displayName, "")
                    : (comment.authorName ?? t("share.public.anonymous"))}
                </p>
                <p className="whitespace-pre-wrap break-words text-ui-body">
                  {stripMentionMarkup(comment.text).slice(0, LIMITS.comment)}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
      {nextCursor !== null || loadError ? (
        <div className="space-y-1">
          {loadError ? (
            <p role="alert" className="text-ui-label text-destructive">
              {t("share.public.commentsLoadError")}
            </p>
          ) : null}
          <button
            type="button"
            data-testid="public-comments-more"
            disabled={loadingMore}
            onClick={() => void loadOlder()}
            className="inline-flex min-h-11 items-center text-ui-body font-medium text-primary hover:underline disabled:opacity-60"
          >
            {loadingMore
              ? t("share.public.commentsLoading")
              : t("share.public.commentsLoadMore")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
