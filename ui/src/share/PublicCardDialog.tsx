import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureDiagnostics } from "@/utils/failure-diagnostics";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import { lazy, Suspense, useEffect, useId, useMemo, useState } from "react";
import { KanbanSquare, Paperclip } from "lucide-react";

import type {
  AttachmentDto,
  Board,
  BoardMemberDto,
  Card,
  CommentDto,
  PublicBoardMemberDto,
} from "@janosik/shared";
import { LABEL_COLOR_CHIP, commentPlainExcerpt } from "@janosik/shared";
import { DueBadge } from "@/components/board/DueBadge";
import { PriorityBadge } from "@/components/board/PriorityBadge";
import { ChunkBoundary } from "@/components/ChunkBoundary";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { emojify } from "@/utils/emoji";
import { userAvatarColor, userInitials, userLabel } from "@/utils/avatar";
import {
  PublicAttachmentsSkeleton,
  PublicCommentsSkeleton,
} from "@/share/PublicBoardSkeleton";
import {
  preparePublicCommentMarkdown,
  preparePublicMarkdown,
} from "@/share/public-markdown";
import {
  fetchPublicAttachments,
  fetchPublicComments,
  publicAttachmentUrl,
} from "@/share/share-api";

// The share route is anonymous and separate from the board shell; keep the
// MDX engine out of its main chunk until a card is actually opened.
const DescriptionEditor = lazy(() =>
  import("@/components/editor/DescriptionEditor").then((module) => ({
    default: module.DescriptionEditor,
  })),
);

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
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const card = board.cards[cardId];
  const workspace = useOptionalWorkspacePanel();

  if (card === undefined) return null;

  const body = (
    <CardBody
      token={token}
      board={board}
      card={card}
      members={members}
      includeComments={includeComments}
      includeAttachments={includeAttachments}
    />
  );
  if (!workspace) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose?.();
        }}
      >
        <DialogContent
          className="max-h-[85vh] max-w-2xl overflow-y-auto"
          aria-describedby={undefined}
        >
          <DialogTitle className="min-w-0 max-w-full pr-8 text-ui-title wrap-anywhere">
            {card.title}
          </DialogTitle>
          {body}
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <WorkspacePanel
      id="public-card"
      title={card.issueKey ?? t("card.detailsTitle")}
      subtitle={board.title}
      icon={KanbanSquare}
      role="dialog"
      ariaLabel={card.title}
      testId="public-card-workspace-panel"
      viewKey={card.id}
    >
      <h3 className="mb-4 text-ui-title font-semibold wrap-anywhere">
        {card.title}
      </h3>
      {body}
    </WorkspacePanel>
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
  const memberIds = useMemo(
    () => new Set(members.map((member) => member.userId)),
    [members],
  );
  const descriptionMarkdown = useMemo(
    () =>
      card.description === undefined
        ? ""
        : preparePublicMarkdown(card.description, {
            token,
            includeAttachments,
            memberIds,
          }),
    [card.description, token, includeAttachments, memberIds],
  );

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
          <div className="min-w-0 wrap-anywhere">
            <p className="text-muted-foreground">{t("card.assigneeLabel")}</p>
            {assignee.displayName?.trim() ? (
              <p>{assignee.displayName}</p>
            ) : null}
          </div>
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

      {descriptionMarkdown.trim() !== "" ? (
        <PublicMarkdown
          markdown={descriptionMarkdown}
          ariaLabel={t("card.descriptionLabel")}
          testId="public-description"
        />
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
          includeAttachments={includeAttachments}
        />
      ) : null}
    </div>
  );
}

/**
 * The read-only markdown surface of the public card. The body arrives already
 * prepared for this contour (public attachment URLs, member-only mentions);
 * the editor is the same viewer the signed-in board uses, with
 * `attachmentHandling="none"` so an anonymous visitor never touches the
 * session attachment client.
 *
 * The fallback reuses `commentPlainExcerpt` — the same plain-text renderer
 * the notification and mail surfaces use: mentions collapse to `@Name`,
 * links/images to their visible labels, markup disappears. It keeps the card
 * readable while the MDX chunk streams in, and the shared `ChunkBoundary`
 * keeps it on screen if the chunk cannot load at all (JC-128 review: a
 * failed import must not crash the anonymous route).
 */
function PublicMarkdown({
  markdown,
  ariaLabel,
  testId,
  className,
}: {
  markdown: string;
  ariaLabel: string;
  testId: string;
  className?: string;
}) {
  // No truncation: the fallback renders the whole body.
  const fallback = useMemo(
    () => commentPlainExcerpt(markdown, Number.MAX_SAFE_INTEGER),
    [markdown],
  );
  const fallbackNode = (
    <p className="whitespace-pre-wrap break-words text-ui-body">{fallback}</p>
  );
  return (
    <div
      data-testid={testId}
      className={cn("min-w-0 max-w-full wrap-anywhere", className)}
    >
      <ChunkBoundary fallback={fallbackNode}>
        <Suspense fallback={fallbackNode}>
          <DescriptionEditor
            // MDXEditor reads its markdown once per mount; a live board update
            // must remount the viewer instead of showing the stale body.
            key={markdown}
            readOnly
            value={markdown}
            attachmentHandling="none"
            contentClassName="janosik-md-flush"
            ariaLabel={ariaLabel}
          />
        </Suspense>
      </ChunkBoundary>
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
  const [error, setError] = useState<{ requestId?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    fetchPublicAttachments(token, cardId)
      .then((list) => active && setItems(list))
      .catch((cause: unknown) => {
        if (active) setError(failureDiagnostics(cause));
      });
    return () => {
      active = false;
    };
  }, [token, cardId, retry]);

  if (error)
    return (
      <div className="space-y-2">
        <p role="alert" className="text-ui-label text-destructive">
          {t("share.public.attachmentsLoadError")}
        </p>
        <SupportCode requestId={error.requestId} />
        <button
          type="button"
          className="inline-flex min-h-11 items-center text-ui-body font-medium text-primary hover:underline"
          onClick={() => {
            setError(undefined);
            setRetry((value) => value + 1);
          }}
        >
          {t("share.public.retry")}
        </button>
      </div>
    );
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

function PublicCommentBody({
  text,
  ariaLabel,
  token,
  includeAttachments,
  memberIds,
}: {
  text: string;
  ariaLabel: string;
  token: string;
  includeAttachments: boolean;
  memberIds: ReadonlySet<string>;
}) {
  const markdown = useMemo(
    () =>
      preparePublicCommentMarkdown(text, {
        token,
        includeAttachments,
        memberIds,
      }),
    [text, token, includeAttachments, memberIds],
  );
  if (markdown.trim() === "") return null;

  // A single paragraph of ordinary prose needs no Lexical instance. Keep
  // anything with Markdown syntax (including line breaks) in the rich viewer.
  const plain = emojify(markdown);
  if (
    !/[\\`*_~[\]<>&|\n\r\t]/.test(plain) &&
    !/^ {0,3}(?:[#>-]|\+ |\d+[.)] |::)/.test(plain) &&
    !plain.startsWith("    ")
  ) {
    return (
      <p
        data-testid="public-comment-text"
        className="mb-[0.45rem] wrap-anywhere text-ui-body leading-[1.55]"
      >
        {plain}
      </p>
    );
  }
  return (
    <PublicMarkdown
      markdown={markdown}
      ariaLabel={ariaLabel}
      testId="public-comment-text"
    />
  );
}

function PublicComments({
  token,
  cardId,
  members,
  includeAttachments,
}: {
  token: string;
  cardId: string;
  members: BoardMemberDto[];
  includeAttachments: boolean;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const [items, setItems] = useState<CommentDto[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<{ requestId?: string }>();
  const [initialError, setInitialError] = useState<{ requestId?: string }>();
  const [reloadKey, setReloadKey] = useState(0);
  const memberIds = useMemo(
    () => new Set(members.map((member) => member.userId)),
    [members],
  );
  useEffect(() => {
    let active = true;
    fetchPublicComments(token, cardId, undefined, 50)
      .then((page) => {
        if (!active) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setItems([]);
        setNextCursor(null);
        setInitialError(failureDiagnostics(cause));
      });
    return () => {
      active = false;
    };
  }, [token, cardId, reloadKey]);

  const retryInitial = () => {
    setInitialError(undefined);
    setItems(null);
    setReloadKey((value) => value + 1);
  };

  const loadOlder = async () => {
    if (nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    setLoadError(undefined);
    try {
      const page = await fetchPublicComments(token, cardId, nextCursor, 50);
      setItems((current) =>
        current === null ? current : [...current, ...page.items],
      );
      setNextCursor(page.nextCursor);
    } catch (cause) {
      setLoadError(failureDiagnostics(cause));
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
        <SupportCode requestId={initialError.requestId} />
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
    <section className="space-y-2" aria-labelledby={headingId}>
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className="text-ui-body font-medium">
          {t("activity.comments")}
        </h3>
        <span
          className="text-ui-meta text-muted-foreground"
          data-testid="public-comments-count"
        >
          {t("share.public.commentsShown", { count: items.length })}
        </span>
      </div>
      <ul className="space-y-2" data-testid="public-comments">
        {items.map((comment, index) => {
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
                <PublicCommentBody
                  text={comment.text}
                  ariaLabel={t("share.public.commentBody", {
                    index: index + 1,
                  })}
                  token={token}
                  includeAttachments={includeAttachments}
                  memberIds={memberIds}
                />
              </div>
            </li>
          );
        })}
      </ul>
      {nextCursor !== null || loadError ? (
        <div className="space-y-1">
          {loadError ? (
            <>
              <p role="alert" className="text-ui-label text-destructive">
                {t("share.public.commentsLoadError")}
              </p>
              <SupportCode requestId={loadError.requestId} />
            </>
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
    </section>
  );
}
