import {
  AlignLeft,
  Archive,
  Check,
  CopyPlus,
  Ellipsis,
  ListTodo,
  X,
} from "lucide-react";
import { memo, useEffect, useRef, useState, type TouchEvent } from "react";

import { localTransport } from "@/utils/transport-readiness";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { BoardKey } from "@/components/board/BoardKey";
import { routes } from "@/routes";
import { EpicChip, type CardEpicChip } from "@/components/board/EpicChip";
import {
  CardAssignee,
  PersonalAssignment,
} from "@/components/board/CardAssignee";
import { CardContextMenu } from "@/components/board/CardContextMenu";
import { DueBadge } from "@/components/board/DueBadge";
import { LinkedCardsPopover } from "@/components/board/LinkedCardsPopover";
import { PriorityBadge } from "@/components/board/PriorityBadge";
import { DEFAULT_CARD_PRIORITY } from "@janosik/shared";
import { useOpenProfile } from "@/components/board/UserProfileDialog";
import { Checkbox } from "@/components/ui/checkbox";
import { HighlightedText } from "@/components/ui/highlight";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useAuth } from "@/auth/AuthContext";
import { cn } from "@/lib/utils";
import { cardChecklistProgress, cardHasDescription } from "@/store/read-model";
import { useI18n } from "@/i18n";
import { useBoardMember, useEntityAttribution } from "@/store/board-live";
import { checklistMatch, descriptionSnippet } from "@/utils/filter";
import {
  cardHref,
  cardPath,
  openCardInNewTab,
  shouldLeaveToBrowser,
} from "@/utils/card-nav";
import { userAvatarVar, userInitials, userLabel } from "@/utils/avatar";
import type { CardLinkFacts } from "@/utils/links";
import {
  LABEL_COLOR_CHIP,
  LABEL_COLOR_DOT,
  coverBackground,
  stripMentionMarkup,
  type Card,
  type Label,
} from "@janosik/shared";

interface CardItemProps {
  onTouchDragStart?: (event: TouchEvent<HTMLElement>) => void;
  epicChip?: CardEpicChip;
  card: Card;
  /**
   * The board id — the assignee badge (TASK-49) resolves the member's
   * avatar through the member directory. A primitive prop on purpose: the
   * memoized face must not subscribe to board state (TASK-21.4).
   */
  boardId?: string;
  /** Labels resolved from the board — the card can carry several. */
  labels: Label[];
  /** True while the card is being dragged (hides the source copy). */
  isDragging?: boolean;
  /**
   * Active search/filter query — title matches are highlighted in place;
   * when only the description matched, the description badge lights up
   * with a snippet tooltip.
   */
  highlight?: string;
  /** True when this card holds the j/k keyboard cursor (focus ring). */
  isCursor?: boolean;
  /**
   * Jira-style link facts (TASK-46): the full facts for the linked-cards
   * popover (degree for the badge number, blocked for the red marker, and
   * the rows themselves). Computed once per board change by the caller
   * (WeakMap-cached index) so this memoized component stays free of board
   * subscriptions; the popover itself subscribes only while open.
   */
  linkFacts?: CardLinkFacts;
  /**
   * Fired on click — opens the card detail dialog. The card id is passed
   * back so the parent can keep one stable handler for the whole column
   * instead of a fresh closure per card (TASK-21.4).
   */
  onClick?: (cardId: string) => void;
  /** Fired by the hover duplicate button — the dialog stays closed. */
  onDuplicate?: (cardId: string) => void;
  /** Fired by the hover archive button (TASK-18.1) — the dialog stays closed. */
  onArchive?: (cardId: string) => void;
  /** Blocks the hover duplicate (the card's column cannot take a copy). */
  duplicateDisabled?: boolean;
  /** Tooltip text shown while `duplicateDisabled`. */
  duplicateDisabledReason?: string;
  /**
   * Compact face (TASK-142): one line — title, label dots, blocked marker,
   * checklist progress, priority and the assignee. Hover quick actions and
   * the description/due/label chips move behind the click when the board is
   * being watched instead of edited. Also skips the per-card ResizeObserver
   * the truncated full-face title needs.
   */
  compact?: boolean;
  /**
   * VIEWER mode (TASK-35): the right-click context menu keeps only the
   * read-only actions (open, copy link, new tab).
   */
  readOnly?: boolean;
  /**
   * JC-025: the caller may assign cards (MEMBER/ADMIN on an editable
   * board). An unassigned tile then shows the empty assignee avatar that
   * opens the dialog's shared picker. VIEWERs/archived/public boards get
   * no interactive placeholder.
   */
  canAssign?: boolean;
  /** True while the card is part of a bulk selection. */
  selected?: boolean;
  /** Checkbox mode: a plain click toggles the selection. */
  selectionMode?: boolean;
  /** Toggles this card in the bulk selection (shift extends the range). */
  onToggleSelect?: (cardId: string, shiftKey?: boolean) => void;
  /**
   * TASK-200.9: the server filter matched this card's description. A
   * read-model summary has only `descriptionChars`, so only the server can
   * prove that a text hit is in the description rather than a checklist item
   * or a comment.
   */
  descriptionMatch?: boolean;
}

/**
 * True while the title is visually clipped by `line-clamp` (a line or a
 * line's tail is hidden). Mirrors Jira's behaviour: the native `title`
 * tooltip appears only when something is actually hidden — no tooltip
 * noise on short titles.
 */
function useClamped(
  element: "button" | "p" | null,
): [React.RefCallback<HTMLElement>, boolean] {
  const elRef = useRef<HTMLElement | null>(null);
  const [clamped, setClamped] = useState(false);
  useEffect(() => {
    if (!element) return;
    const el = elRef.current;
    if (!el) return;
    const check = () =>
      setClamped(
        el.scrollWidth > el.clientWidth + 1 ||
          el.scrollHeight > el.clientHeight + 1,
      );
    check();
    // Re-check when the card content reflows (fonts, resize).
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [element]);
  const ref: React.RefCallback<HTMLElement> = (node) => {
    elRef.current = node;
  };
  return [ref, clamped];
}

/** Card ids already shown in this tab (TASK-150, C20). */
const seenCardIds = new Set<string>();

/**
 * A single card inside a column.
 * Hover uses border/shadow changes (no transform) so it stays compatible
 * with the drag layer that @dnd-kit applies on top of it.
 *
 * The face is a fixed-size uniform grid tile (owner's call): every card
 * shares the same width and height regardless of content. Four rows —
 * the title spans two lines and keeps the due badge beside it, the label
 * chips own the third (or the due badge when there are no labels), and
 * the fourth packs the meta badges (description / linked cards /
 * checklists) against the priority and the assignee's avatar. Empty
 * slots keep their space so all cards line up.
 *
 * The description itself is not rendered on the front (Trello-style):
 * a compact badge only signals that the card has one — full text lives
 * in the card dialog.
 */
function CardItemView({
  card,
  onTouchDragStart,
  epicChip,
  boardId,
  labels,
  isDragging,
  highlight,
  isCursor,
  linkFacts,
  onClick,
  onDuplicate,
  onArchive,
  duplicateDisabled = false,
  duplicateDisabledReason,
  compact = false,
  readOnly = false,
  canAssign = false,
  selected = false,
  selectionMode = false,
  onToggleSelect,
  descriptionMatch,
}: CardItemProps) {
  // Viewers have no sortable keyboard target. Make the title their native
  // open action so link and profile buttons remain independent controls.
  const Title = readOnly && onClick ? "button" : "p";
  const titleProps = Title === "button" ? { type: "button" as const } : {};
  const [titleRef, titleClamped] = useClamped(compact ? null : Title);
  // Entry animation only for a card that appears in this tab now (created,
  // moved in, restored). A board load or switch re-mounts everything; running
  // the animation on all 2400 cards is pure render cost (TASK-150, C20).
  const [entering, setEntering] = useState(false);
  useEffect(() => {
    if (seenCardIds.has(card.id)) return;
    seenCardIds.add(card.id);
    setEntering(true);
  }, [card.id]);
  const { t } = useI18n();
  const { user } = useAuth();
  // Attribution (TASK-36): foreign-change highlight only — the "who
  // changed it" avatar footer was retired in TASK-49 (owner's call).
  const attribution = useEntityAttribution(card.id);
  const authorMember = useBoardMember(
    attribution?.boardId,
    attribution?.userId,
  );
  const foreignAuthor =
    attribution !== undefined && attribution.userId !== user?.id
      ? attribution
      : undefined;
  const foreignColor = foreignAuthor
    ? userAvatarVar(foreignAuthor.userId, authorMember?.avatarColor)
    : undefined;
  // Archive uses the board-archive two-step: first click arms the
  // confirmation (✓ / ✗), so a brushed click never archives silently.
  const [confirmArchive, setConfirmArchive] = useState(false);
  // TASK-200.9: summary cards carry counts instead of the description body
  // and checklist rows; detail-loaded cards use the real fields.
  const hasDescription = cardHasDescription(card);
  const { done, total } = cardChecklistProgress(card);

  // Where the highlight query matched: the title renders <mark>s inline;
  // a description-only match lights up the description badge instead
  // (the text itself is not on the front — Trello-style).
  const query = highlight?.trim().toLowerCase() ?? "";
  const titleMatched = query !== "" && card.title.toLowerCase().includes(query);
  const labelMatched =
    query !== "" &&
    card.labelIds.some((id) =>
      labels.some(
        (label) => label.id === id && label.name.toLowerCase().includes(query),
      ),
    );
  const checklistMatched = query !== "" && checklistMatch(card, query) !== null;
  // A summary card carries only `descriptionChars`, never the body, so the
  // face cannot prove a text match happened in the description. The board
  // filter asks the server for the match field (the query can hit a checklist
  // item or a comment instead); local mode and loaded detail keep the old
  // behaviour.
  const descriptionKnown =
    card.readModel === undefined || card.readModel.detailLoaded === true;
  const descriptionOnly =
    query !== "" &&
    !titleMatched &&
    !labelMatched &&
    !checklistMatched &&
    hasDescription &&
    (descriptionKnown || descriptionMatch === true);
  const snippet = descriptionOnly
    ? descriptionSnippet(stripMentionMarkup(card.description ?? ""), query)
    : null;
  const snippetText = snippet
    ?.map((segment) => (typeof segment === "string" ? segment : segment.text))
    .join("");

  // Due-date badge: overdue (red) / due within 24h (yellow) / later.
  const hasDueDate = typeof card.dueDate === "number";
  // The footer renders the priority at all times — "medium" included
  // (owner's call): the badge doubles as the row's anchor on every card.
  const priority = card.priority ?? DEFAULT_CARD_PRIORITY;
  // JC-025: an unassigned tile offers the empty avatar only when this caller
  // may assign (MEMBER/ADMIN) and the board is editable. The placeholder is
  // deliberately absent — not merely disabled — for VIEWERs, archived and
  // public boards.
  const canAssignHere = canAssign && !readOnly && boardId !== undefined;
  // The empty avatar's 44 px touch target reaches up from the footer into
  // the labels row. Reserve its lane there so no chip sits under the control.
  const showEmptyAssignee = canAssignHere && card.assigneeId === undefined;
  const personalAssignment = localTransport ? (
    <PersonalAssignment
      tile
      cardId={card.id}
      userId={user?.id}
      assigned={!!card.assigneeId}
      readOnly={!canAssignHere || selectionMode || isDragging}
    />
  ) : null;

  const showCardActions =
    !!onClick && !readOnly && !isDragging && !selectionMode;

  const linkBoard = !isDragging && !selectionMode ? boardId : undefined;
  const keys = (
    <>
      {card.issueKey || compact ? (
        <BoardKey
          kind="card"
          code={card.issueKey ?? ""}
          path={
            linkBoard && card.issueKey
              ? cardPath(linkBoard, card.id, card.issueKey)
              : undefined
          }
          className="min-w-0 text-ui-micro font-semibold tracking-wide text-muted-foreground @max-[16rem]/compact:max-w-[36%]"
        >
          <span className="truncate" title={card.issueKey}>
            {card.issueKey}
          </span>
        </BoardKey>
      ) : null}
      {epicChip ? (
        <BoardKey
          kind="epic"
          code={epicChip.code}
          className="shrink-0"
          path={
            linkBoard && card.epicId
              ? routes.epic(linkBoard, card.epicId, epicChip.issueNumber)
              : undefined
          }
        >
          <EpicChip {...epicChip} />
        </BoardKey>
      ) : null}
    </>
  );

  function cardFace(open: (anchor?: Element | null) => void) {
    return (
      <article
        onTouchStart={
          onTouchDragStart &&
          ((event) => {
            if (
              event.target instanceof Element &&
              event.target.closest(
                "button, a, input, [data-testid='card-select']",
              )
            )
              return;
            // Base UI stops touchstart at the trigger, so the sortable
            // listener has to run here.
            onTouchDragStart(event);
          })
        }
        onClick={
          onClick || onToggleSelect
            ? (event) => {
                // Checkbox mode turns the whole card into the selection
                // target; Shift extends the range instead of opening a new
                // tab, while Ctrl/Cmd keeps the browser's new-tab gesture.
                if (onToggleSelect && selectionMode) {
                  event.preventDefault();
                  onToggleSelect(card.id, event.shiftKey);
                  return;
                }
                if (!onClick) return;
                if (shouldLeaveToBrowser(event)) {
                  if (boardId) {
                    event.preventDefault();
                    openCardInNewTab(boardId, card.id);
                  }
                  return;
                }
                onClick(card.id);
              }
            : undefined
        }
        onAuxClick={
          onClick && boardId
            ? (event) => {
                // Wheel-click (middle button): the card face is an <article>,
                // so the browser has no href to act on — bridge to the deep
                // link ourselves.
                if (event.button !== 1) return;
                event.preventDefault();
                openCardInNewTab(boardId, card.id);
              }
            : undefined
        }
        // Restore focus after a click on the tile background without
        // adding a second Tab stop next to the viewer's title button.
        tabIndex={readOnly && onClick ? -1 : undefined}
        data-card-cursor={isCursor || undefined}
        data-card-selected={selected || undefined}
        data-card-href={boardId ? cardHref(boardId, card.id) : undefined}
        className={cn(
          "group relative cursor-pointer overflow-hidden rounded-lg border border-border/70 bg-card shadow-sm transition-[border-color,box-shadow] hover:border-primary/40 hover:shadow-md",
          compact
            ? "flex h-16 flex-col justify-center gap-0.5 px-3 py-1"
            : "flex h-[132px] flex-col gap-0.5 px-3 py-1.5",
          (selectionMode || selected) && "pl-9 max-lg:pl-12",
          selected &&
            "border-primary/70 bg-primary/5 ring-1 ring-inset ring-primary/40",
          compact && showCardActions && "no-hover:pr-12",
          entering && "animate-card-in",
          isDragging && "opacity-40",
          isCursor && "border-primary ring-2 ring-primary/60",
        )}
      >
        {onToggleSelect && (selectionMode || selected) ? (
          <span
            data-testid="card-select"
            className={cn(
              "absolute left-1 z-10 flex h-7 w-7 items-center justify-center max-lg:h-11 max-lg:w-11",
              compact ? "top-1/2 -translate-y-1/2" : "top-1.5",
            )}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              // Only the drag activator keys belong to the checkbox. Escape,
              // Ctrl/⌘+A and the j/k/x cursor must still reach the board.
              if (event.key === " " || event.key === "Enter") {
                event.stopPropagation();
              }
            }}
            onClick={(event) => {
              event.stopPropagation();
              onToggleSelect(card.id, event.shiftKey);
            }}
          >
            <Checkbox
              checked={selected}
              aria-label={
                selected
                  ? t("bulk.deselectCard", { title: card.title })
                  : t("bulk.selectCard", { title: card.title })
              }
              // The unchecked box needs to sit on the card; a selected one
              // must keep the checked `bg-primary` fill, otherwise the white
              // check disappears against the card background.
              className={cn("h-4 w-4", !selected && "bg-card")}
              onCheckedChange={() => undefined}
              onClick={(event) => {
                event.stopPropagation();
                onToggleSelect(card.id, event.shiftKey);
              }}
            />
          </span>
        ) : null}
        {compact ? (
          <>
            {/* Compact face (TASK-142): two rows, no hover chrome, no
                ResizeObserver. The key always keeps its own row above the
                title, exactly like the full face; everything else lives in
                the dialog, one click away. */}
            {card.cover ? (
              <div
                aria-hidden
                data-testid="card-cover"
                data-cover-type={card.cover.type}
                className="absolute inset-y-0 left-0 w-1"
                style={{ background: coverBackground(card.cover) }}
              />
            ) : null}
            <div className="@container/compact flex min-h-6 min-w-0 items-center gap-0.5">
              {keys}
              <div
                data-testid="card-compact-meta"
                className="@container/signals ml-auto flex min-w-0 flex-1 items-center justify-end gap-0.5"
              >
                {labels.length > 0 ? (
                  <span
                    data-testid="card-labels"
                    role="img"
                    aria-label={labels.map((label) => label.name).join(", ")}
                    className="flex h-2 min-w-0 flex-wrap justify-end gap-1 overflow-hidden"
                  >
                    {labels.slice(0, 3).map((label) => (
                      <span
                        key={label.id}
                        aria-hidden
                        title={label.name}
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          LABEL_COLOR_DOT[label.color],
                        )}
                      />
                    ))}
                  </span>
                ) : null}
                {linkFacts?.blocked ? (
                  <span
                    data-testid="card-blocked"
                    role="img"
                    aria-label={t("card.links.blockedBadge")}
                    title={t("card.links.blockedTooltip")}
                    className="h-2 w-2 shrink-0 rounded-full bg-danger"
                  />
                ) : null}
                {total > 0 ? (
                  <span
                    data-testid="card-checklist-badge"
                    title={t("checklist.badgeTooltip", { done, total })}
                    className={cn(
                      "shrink-0 text-ui-micro font-medium tabular-nums",
                      done === total
                        ? "text-(--chip-green)"
                        : "text-muted-foreground",
                    )}
                  >
                    {done}/{total}
                  </span>
                ) : null}
                <PriorityBadge priority={priority} className="shrink-0" />
                {localTransport ? (
                  personalAssignment
                ) : card.assigneeId ? (
                  <AssigneeBadge
                    assigneeId={card.assigneeId}
                    boardId={boardId}
                  />
                ) : showEmptyAssignee ? (
                  <span className="inline-flex shrink-0 max-lg:@max-[6.5rem]/signals:-ml-2 max-lg:@max-[5.75rem]/signals:hidden">
                    <CardAssignee
                      boardId={boardId}
                      cardId={card.id}
                      variant="avatar"
                    />
                  </span>
                ) : null}
                {/* Foreign-change dot only — the animated ring is full-face. */}
                {foreignAuthor ? (
                  <span
                    aria-hidden="true"
                    data-foreign={foreignAuthor.userId}
                    className="janosik-foreign-dot pointer-events-none h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: foreignColor }}
                  />
                ) : null}
              </div>
            </div>
            <Title
              {...titleProps}
              title={card.title}
              data-testid="card-title"
              className="w-full min-w-0 truncate text-left text-ui-body leading-5 text-foreground/90 [overflow-wrap:anywhere]"
            >
              <HighlightedText text={card.title} query={highlight ?? ""} />
            </Title>
          </>
        ) : (
          <>
            {/* Cover: a slim top strip — same height for colors and gradients
          (matches the label chip row scale). Absolutely positioned so the
          fixed-height tile never reflows: it just paints the padding band. */}
            {card.cover ? (
              <div
                aria-hidden
                data-testid="card-cover"
                data-cover-type={card.cover.type}
                className="absolute inset-x-0 top-0 h-1.5"
                style={{ background: coverBackground(card.cover) }}
              />
            ) : null}
            {/* The fixed key row also holds the quick actions, keeping the
                title, labels and due date clear on narrow cards. */}
            <div className="flex h-6 min-w-0 shrink-0 items-center gap-1">
              {keys}
              {!isDragging && (onArchive || onDuplicate) ? (
                <div
                  className={cn(
                    "ml-auto flex shrink-0 items-center gap-0.5",
                    // The card menu provides these actions on touch.
                    !confirmArchive &&
                      "no-hover:hidden opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100",
                  )}
                >
                  {onArchive ? (
                    confirmArchive ? (
                      <span
                        data-testid="card-archive-confirm"
                        className="flex h-6 items-center gap-0.5 rounded-md border border-border/60 bg-card/95 px-0.5 shadow-sm backdrop-blur-sm"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          aria-label={t("card.archiveConfirmYes")}
                          className="flex size-5 items-center justify-center rounded-md text-(--chip-red) hover:bg-danger/10"
                          onClick={(event) => {
                            event.stopPropagation();
                            setConfirmArchive(false);
                            onArchive(card.id);
                          }}
                        >
                          <Check className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={t("card.archiveConfirmCancel")}
                          className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-hover"
                          onClick={(event) => {
                            event.stopPropagation();
                            setConfirmArchive(false);
                          }}
                        >
                          <X className="size-3.5" />
                        </button>
                      </span>
                    ) : (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-label={t("card.archive")}
                            data-testid="card-archive"
                            className="flex size-6 items-center justify-center rounded-md border border-border/60 bg-card/90 text-muted-foreground shadow-sm backdrop-blur-sm hover:bg-warning/10 hover:text-(--chip-warning)"
                            onClick={(event) => {
                              event.stopPropagation();
                              setConfirmArchive(true);
                            }}
                          >
                            <Archive className="size-3.5" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>{t("card.archive")}</TooltipContent>
                      </Tooltip>
                    )
                  ) : null}
                  {onDuplicate && !confirmArchive ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        {/* The wrapper receives hover even when the button is disabled. */}
                        <span>
                          <button
                            type="button"
                            aria-label={t("card.duplicate")}
                            disabled={duplicateDisabled}
                            className="flex size-6 items-center justify-center rounded-md border border-border/60 bg-card/90 text-muted-foreground shadow-sm backdrop-blur-sm hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                            onClick={(event) => {
                              event.stopPropagation();
                              onDuplicate(card.id);
                            }}
                          >
                            <CopyPlus className="size-3.5" />
                          </button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        {duplicateDisabled
                          ? (duplicateDisabledReason ?? t("card.duplicate"))
                          : t("card.duplicate")}
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                </div>
              ) : null}
            </div>
            {/* First two lines: the title. A labelled card keeps the due badge
          beside it so the label chips get a full-width line of their own;
          unlabelled cards keep the original second due row. */}
            <div
              className={cn(
                "flex min-h-10 shrink-0 items-start gap-2",
                // The touch menu reaches into both the title and due badge row.
                showCardActions && "no-hover:pr-11",
              )}
            >
              {/* `overflow-wrap:anywhere` (not just break-words) so a pasted URL
            can't blow out the tile's intrinsic width. The full text stays in
            the accessibility tree and a native `title` tooltip surfaces it,
            only when truncated. */}
              <Title
                {...titleProps}
                ref={titleRef}
                title={titleClamped ? card.title : undefined}
                className={cn(
                  "line-clamp-2 break-words text-left text-ui-body leading-5 text-foreground/90 [overflow-wrap:anywhere]",
                  labels.length > 0 ? "min-w-0 flex-1" : "w-3/4 shrink-0",
                )}
                data-testid="card-title"
              >
                <HighlightedText text={card.title} query={highlight ?? ""} />
              </Title>
              {labels.length > 0 && hasDueDate ? (
                <DueBadge dueDate={card.dueDate as number} />
              ) : null}
            </div>
            {labels.length > 0 ? (
              <div
                data-testid="card-labels"
                aria-label={labels.map((label) => label.name).join(", ")}
                className={cn(
                  "flex h-[19px] shrink-0 flex-wrap content-start items-center gap-1 overflow-hidden",
                  showEmptyAssignee && "pr-12 lg:pr-9",
                  // Every label keeps its one visible row while the empty
                  // avatar lane is reserved: chips shrink/ellipsize instead
                  // of wrapping into the clipped second line.
                  showEmptyAssignee && "flex-nowrap",
                )}
              >
                {labels.map((label) => (
                  <span
                    key={label.id}
                    title={label.name}
                    className={cn(
                      "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full px-1.5 py-0.5 text-ui-micro font-semibold uppercase tracking-wide",
                      LABEL_COLOR_CHIP[label.color],
                    )}
                  >
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-current"
                      aria-hidden
                    />
                    <span className="min-w-0 truncate">{label.name}</span>
                  </span>
                ))}
              </div>
            ) : (
              /* Due row: only the date badge. */
              <div className="flex h-5 shrink-0 items-center overflow-hidden">
                {hasDueDate ? (
                  <DueBadge dueDate={card.dueDate as number} />
                ) : null}
              </div>
            )}
            {/* Last line: meta badges (description presence, linked cards,
          checklist progress) on the left, the priority beside the assignee's
          avatar on the right. No overflow clipping here — the 24px avatar
          was getting shaved by sub-pixel rounding; the card's own clip plus
          the padding absorb any stray pixel. */}
            <div className="mt-auto flex h-7 shrink-0 items-center justify-between gap-2">
              <div className="@container/meta flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden max-lg:gap-1">
                {hasDescription ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span
                        className={cn(
                          "inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 @max-[10rem]/meta:px-0.5 text-muted-foreground transition-colors group-hover:border-primary/40 group-hover:text-(--tab-text)",
                          descriptionOnly &&
                            "border-primary/40 bg-primary/10 text-(--tab-text)",
                        )}
                        data-testid="card-description-badge"
                        {...(descriptionOnly
                          ? { "data-highlight": "description" }
                          : {})}
                      >
                        <AlignLeft className="h-3.5 w-3.5" aria-hidden />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      {descriptionOnly && snippetText
                        ? snippetText
                        : t("card.hasDescription")}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
                {/* Linked-cards badges (TASK-46): both the red blocker icon
              and the link count open the linked-cards popover instead of
              bubbling into the card dialog. The blocker is icon-only on the
              card face so the meta row does not crowd the priority. */}
                {linkFacts ? (
                  <LinkedCardsPopover
                    boardId={boardId}
                    cardId={card.id}
                    facts={linkFacts}
                  />
                ) : null}
                {total > 0 ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span
                        className={cn(
                          "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 @max-[10rem]/meta:px-0.5 text-ui-micro font-medium tabular-nums transition-colors",
                          done === total
                            ? "border-success/40 bg-success/10 text-(--chip-green)"
                            : "border-border/60 bg-muted/50 text-muted-foreground group-hover:border-primary/40 group-hover:text-(--tab-text)",
                        )}
                        data-testid="card-checklist-badge"
                      >
                        <ListTodo
                          className="h-3.5 w-3.5 @max-[8rem]/meta:hidden"
                          aria-hidden
                        />
                        {done}/{total}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      {t("checklist.badgeTooltip", { done, total })}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <PriorityBadge priority={priority} />
                {localTransport ? (
                  personalAssignment
                ) : card.assigneeId ? (
                  <AssigneeBadge
                    assigneeId={card.assigneeId}
                    boardId={boardId}
                  />
                ) : showEmptyAssignee ? (
                  <CardAssignee
                    boardId={boardId}
                    cardId={card.id}
                    variant="avatar"
                  />
                ) : null}
              </div>
            </div>
            {/* Foreign-change highlight (TASK-36): a soft ring in the author's own
          color for two seconds, or — under reduced motion — a static dot
          badge instead of the animated ring. */}
            {foreignAuthor?.highlight ? (
              <span
                aria-hidden="true"
                data-foreign={foreignAuthor.userId}
                style={
                  {
                    "--janosik-foreign-color": foreignColor,
                  } as React.CSSProperties
                }
              >
                <span
                  className="janosik-foreign-ring pointer-events-none absolute inset-0 rounded-lg"
                  style={{
                    boxShadow: `inset 0 0 0 2px color-mix(in srgb, ${foreignColor} 65%, transparent)`,
                  }}
                />
                <span
                  className="janosik-foreign-dot pointer-events-none absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: foreignColor }}
                />
              </span>
            ) : null}
          </>
        )}
        {showCardActions ? (
          <button
            type="button"
            data-testid="board-card-actions"
            aria-label={t("card.actions")}
            aria-haspopup="menu"
            className={cn(
              "absolute right-1 top-1 flex size-11 items-center justify-center rounded-md bg-card text-muted-foreground shadow-sm hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring",
              "pointer-events-none opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100 no-hover:pointer-events-auto no-hover:opacity-100",
            )}
            onClick={(event) => {
              event.stopPropagation();
              open(event.currentTarget);
            }}
          >
            <Ellipsis className="size-4" aria-hidden />
          </button>
        ) : null}
      </article>
    );
  }

  return (
    <CardContextMenu
      cardId={card.id}
      isDragging={isDragging}
      touchDragEnabled={onTouchDragStart !== undefined}
      readOnly={readOnly}
      onOpen={onClick}
      onDuplicate={onDuplicate}
      onArchive={onArchive}
    >
      {({ open }) => cardFace(open)}
    </CardContextMenu>
  );
}

/**
 * Memoized: a column re-renders on every board change (a keystroke in
 * another card, a drag, a filter), and without this every card in view
 * would re-render with it. The props are stable by construction — `card`
 * comes straight from the store, `labels` from `useCardLabels`, and the
 * handlers take the card id so they can be hoisted (TASK-21.4).
 */
export const CardItem = memo(CardItemView);

/**
 * The assignee's avatar in the card face's footer row (TASK-49, reworked
 * to a fixed-size tile). Resolves display data from the member directory.
 * TASK-180.2 L35: a removed/expired assignee is "Unassigned" in the card
 * dialog, so the face must not keep showing an initials avatar for an id the
 * roster no longer contains. The id survives in the aggregate; the badge
 * simply renders nothing until a current member owns it.
 */
function AssigneeBadge({
  assigneeId,
  boardId,
}: {
  assigneeId: string;
  boardId?: string;
}) {
  const { t } = useI18n();
  const openProfile = useOpenProfile();
  const member = useBoardMember(boardId, assigneeId);
  if (member === undefined) return null;
  const name = userLabel(member.displayName, member.email);
  const initials = userInitials(member.displayName, member.email);
  const assignedLabel = t("card.assignee.assignedTo", { name });

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="card-assignee"
          aria-label={`${assignedLabel} ${initials}`}
          onClick={(event) => {
            // Don't let the click open the card dialog.
            event.stopPropagation();
            openProfile(assigneeId);
          }}
          className="relative shrink-0 rounded-full transition-transform after:absolute after:-inset-2.5 after:content-[''] hover:scale-110"
        >
          {/* The initials are decorative; the button name is "Assigned to…". */}
          <span aria-hidden="true" className="inline-flex">
            <UserAvatar
              userId={member?.userId ?? assigneeId}
              displayName={member?.displayName ?? null}
              email={member?.email ?? ""}
              color={member?.avatarColor}
              avatarPath={member?.avatarPath}
              size="sm"
            />
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{assignedLabel}</TooltipContent>
    </Tooltip>
  );
}
