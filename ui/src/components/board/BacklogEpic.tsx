import { useDroppable } from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
  ArrowUpRight,
  ChevronDown,
  CircleCheck,
  Ellipsis,
  Link2,
  Pencil,
  Plus,
  RotateCcw,
  SquarePen,
  Trash2,
} from "lucide-react";
import {
  memo,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { Card, Epic, Label } from "@janosik/shared";

import { CardReference } from "@/components/board/CardReference";
import { CardComposer } from "@/components/board/CardComposer";
import { EpicLabelChips } from "@/components/board/EpicLabelChips";
import { BOARD_ADD_BUTTON } from "@/components/board/board-add-button-styles";
import {
  MENU_ITEM_DESTRUCTIVE_COLOR,
  MENU_ITEM_ICON_COLOR,
  MENU_ITEM_LAYOUT,
} from "@/components/ui/menu-item-styles";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  epicChildrenId,
  OTHER_CARDS_DROP_ID,
  type BacklogEpic,
} from "@/utils/backlog-rows";
import { cardHref, shouldLeaveToBrowser } from "@/utils/card-nav";
import type {
  EpicSurfaceAction,
  EpicSurfaceHandler,
} from "@/utils/epic-actions";

const TOUCH_TARGET =
  "min-h-11 min-w-11 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const PAGE_SIZE = 12;

interface EpicCardsProps {
  boardId?: string;
  entry: BacklogEpic;
  getCard: (id: string) => Card | undefined;
  onCardClick?: (id: string) => void;
  onEpicAction?: EpicSurfaceHandler;
}

type EpicMenuPosition = "trigger" | { x: number; y: number } | null;

const EPIC_MENU_ITEM = cn(
  MENU_ITEM_LAYOUT,
  "w-full text-left hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground pointer-coarse:min-h-11",
);
const EPIC_MENU_ACTION = cn(EPIC_MENU_ITEM, MENU_ITEM_ICON_COLOR);
const EPIC_MENU_SEPARATOR = "-mx-1 my-1 border-0 border-t border-border";

function EpicCardLinks({
  boardId,
  entry,
  getCard,
  onCardClick,
  onEpicAction,
  readOnly = false,
  menu,
}: EpicCardsProps & {
  readOnly?: boolean;
  menu: {
    position: EpicMenuPosition;
    onOpenChange: (open: boolean) => void;
  };
}) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const { position } = menu;
  const pointerAnchor = useMemo(
    () =>
      position && position !== "trigger"
        ? {
            current: {
              getBoundingClientRect: () => new DOMRect(position.x, position.y),
            },
          }
        : null,
    [position],
  );
  const label = t("epic.cardsIn", { title: entry.epic.title });
  const run = (action: EpicSurfaceAction) => {
    menu.onOpenChange(false);
    onEpicAction?.(action, entry.epic.id, trigger.current);
  };
  const active = entry.epic.status === "active";
  return (
    <Popover open={menu.position !== null} onOpenChange={menu.onOpenChange}>
      {pointerAnchor ? <PopoverAnchor virtualRef={pointerAnchor} /> : null}
      <PopoverTrigger asChild>
        <button
          ref={trigger}
          type="button"
          aria-label={t("epic.menu", { title: entry.epic.title })}
          data-testid="epic-tile-menu"
          className={cn(
            TOUCH_TARGET,
            "absolute right-0 grid place-items-center text-muted-foreground hover:text-foreground",
            active ? "top-0" : "top-1/2 -translate-y-1/2",
          )}
        >
          <Ellipsis size={16} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        align={pointerAnchor ? "start" : "end"}
        className="max-h-[min(20rem,var(--radix-popover-content-available-height))] w-48 overflow-auto p-1"
      >
        <button
          type="button"
          className={EPIC_MENU_ACTION}
          data-testid="epic-menu-open"
          onClick={() => run("open")}
        >
          <SquarePen aria-hidden />
          {t("epic.openDetail")}
        </button>
        <button
          type="button"
          className={EPIC_MENU_ACTION}
          onClick={() => run("copy-link")}
        >
          <Link2 aria-hidden />
          {t("epic.copyLink")}
        </button>
        {entry.epic.issueNumber !== undefined && (
          <button
            type="button"
            className={EPIC_MENU_ACTION}
            onClick={() => run("copy-key")}
          >
            <Link2 aria-hidden />
            {t("epic.copyKey")}
          </button>
        )}
        <button
          type="button"
          className={EPIC_MENU_ACTION}
          onClick={() => run("copy-named-link")}
        >
          <Link2 aria-hidden />
          {t("epic.copyNamedLink")}
        </button>
        {readOnly ? null : (
          <>
            <hr className={EPIC_MENU_SEPARATOR} />
            <button
              type="button"
              className={EPIC_MENU_ACTION}
              data-testid="epic-menu-edit"
              onClick={() => run("edit")}
            >
              <Pencil aria-hidden />
              {t("epic.editAction")}
            </button>
            <button
              type="button"
              className={EPIC_MENU_ACTION}
              data-testid={active ? "epic-menu-complete" : "epic-menu-reopen"}
              onClick={() => run(active ? "complete" : "reopen")}
            >
              {active ? <CircleCheck aria-hidden /> : <RotateCcw aria-hidden />}
              {t(active ? "epic.completeAction" : "epic.reopen")}
            </button>
            <button
              type="button"
              className={cn(
                EPIC_MENU_ITEM,
                MENU_ITEM_DESTRUCTIVE_COLOR,
                "hover:bg-danger/10 hover:text-(--chip-red) focus-visible:bg-danger/10 focus-visible:text-(--chip-red)",
              )}
              data-testid="epic-menu-delete"
              onClick={() => run("delete")}
            >
              <Trash2 aria-hidden />
              {t("epic.deleteAction")}
            </button>
          </>
        )}
        <hr className={EPIC_MENU_SEPARATOR} />
        <EpicCardList
          boardId={boardId}
          label={label}
          entry={entry}
          getCard={getCard}
          onCardClick={(id) => {
            menu.onOpenChange(false);
            onCardClick?.(id);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function EpicCardList({
  boardId,
  entry,
  getCard,
  onCardClick,
  label,
}: EpicCardsProps & { label: string }) {
  const { t } = useI18n();
  const [page, setPage] = useState(0);
  const lastPage = Math.max(
    0,
    Math.ceil(entry.childIds.length / PAGE_SIZE) - 1,
  );
  const current = Math.min(page, lastPage);
  return (
    <>
      <p
        className="truncate px-2 py-1.5 text-ui-label font-medium text-muted-foreground"
        title={label}
      >
        {label}
      </p>
      {entry.childIds.length === 0 ? (
        <p className="px-2 py-1 text-ui-label text-muted-foreground">
          {t("epic.noCards")}
        </p>
      ) : (
        <ul>
          {entry.childIds
            .slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)
            .map((id) => {
              const card = getCard(id);
              if (!card) return null;
              const reference = (
                <>
                  <ArrowUpRight aria-hidden />
                  <CardReference issueKey={card.issueKey} title={card.title} />
                </>
              );
              return (
                <li key={id}>
                  {boardId ? (
                    <a
                      href={cardHref(boardId, id)}
                      className={EPIC_MENU_ACTION}
                      onClick={(event) => {
                        if (shouldLeaveToBrowser(event) || !onCardClick) return;
                        event.preventDefault();
                        onCardClick(id);
                      }}
                    >
                      {reference}
                    </a>
                  ) : (
                    <button
                      type="button"
                      className={EPIC_MENU_ACTION}
                      onClick={() => onCardClick?.(id)}
                    >
                      {reference}
                    </button>
                  )}
                </li>
              );
            })}
        </ul>
      )}
      {lastPage > 0 ? (
        <div className="flex items-center justify-between border-t text-ui-label">
          <button
            type="button"
            disabled={current === 0}
            className={cn(
              TOUCH_TARGET,
              "px-2 hover:bg-hover disabled:opacity-50",
            )}
            onClick={() => setPage(current - 1)}
          >
            {t("epic.previous")}
          </button>
          <span>
            {current + 1}/{lastPage + 1}
          </span>
          <button
            type="button"
            disabled={current === lastPage}
            className={cn(
              TOUCH_TARGET,
              "px-2 hover:bg-hover disabled:opacity-50",
            )}
            onClick={() => setPage(current + 1)}
          >
            {t("epic.next")}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function BacklogEpicGroup({
  entry,
  cardIds,
  disabled,
  scrollViewport,
  children,
}: {
  entry: BacklogEpic;
  cardIds: string[];
  disabled: boolean;
  scrollViewport: RefObject<HTMLDivElement>;
  children: (isOver: boolean) => ReactNode;
}) {
  const { setNodeRef, isOver, active, over } = useDroppable({
    id: entry.dropId,
    data: { type: "epic", scrollViewport },
    disabled,
  });
  const overChild = typeof over?.id === "string" && cardIds.includes(over.id);
  const activeChild =
    typeof active?.id === "string" && cardIds.includes(active.id);
  return (
    <SortableContext items={cardIds} strategy={verticalListSortingStrategy}>
      <li ref={setNodeRef}>
        {children(isOver || (overChild && !activeChild))}
      </li>
    </SortableContext>
  );
}

export const BacklogEpicTile = memo(function BacklogEpicTile({
  boardId,
  entry,
  getCard,
  onCardClick,
  onEpicAction,
  readOnly,
  labels,
  compact,
  expanded,
  toggle,
  filterExpanded,
  isOver = false,
}: EpicCardsProps & {
  readOnly: boolean;
  labels: Label[];
  compact: boolean;
  expanded: boolean;
  toggle: (id: string) => void;
  filterExpanded: boolean;
  isOver?: boolean;
}) {
  const { t, tp } = useI18n();
  const progressId = useId();
  const [menuPosition, setMenuPosition] = useState<EpicMenuPosition>(null);
  const { epic, code, done, total } = entry;
  const completed = epic.status === "completed";
  const openCount = Math.max(0, total - done);
  const titleButton = (
    <button
      type="button"
      title={epic.title}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault();
          onEpicAction?.("open-new-tab", epic.id, null);
          return;
        }
        onEpicAction?.("open", epic.id, event.currentTarget);
      }}
      className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm text-left text-ui-body font-semibold leading-tight hover:underline focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span
        className={cn(
          "min-w-0",
          compact || completed ? "truncate" : "line-clamp-2 break-words",
        )}
      >
        {epic.title}
      </span>
      {!completed && (
        <ArrowUpRight
          aria-hidden
          className="size-3 shrink-0 text-muted-foreground"
        />
      )}
    </button>
  );
  return (
    <div
      data-testid="backlog-epic"
      data-epic-expanded={expanded}
      data-epic-id={epic.id}
      data-epic-over={isOver || undefined}
      data-epic-completed={completed || undefined}
      onAuxClick={(event) => {
        if (
          event.button !== 1 ||
          !onEpicAction ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        event.preventDefault();
        onEpicAction("open-new-tab", epic.id, null);
      }}
      onClick={(event) => {
        const { target } = event;
        if (
          !completed &&
          !filterExpanded &&
          target instanceof Element &&
          event.currentTarget.contains(target) &&
          !target.closest("button")
        ) {
          toggle(epic.id);
        }
      }}
      onContextMenu={(event) => {
        // Portaled menu events also bubble through the React tree.
        if (
          event.defaultPrevented ||
          !event.currentTarget.contains(event.target as Node)
        ) {
          return;
        }
        event.preventDefault();
        setMenuPosition(
          event.button === 2
            ? { x: event.clientX, y: event.clientY }
            : "trigger",
        );
      }}
      className={cn(
        "relative flex h-full min-w-0 flex-col justify-center gap-1 rounded-lg border px-2.5 py-1.5",
        completed
          ? "border-border"
          : "border-(--epic-border) bg-(--epic-surface)",
        !completed && !filterExpanded && "cursor-pointer",
      )}
      style={{
        backgroundColor: completed
          ? "color-mix(in oklab, var(--muted) 45%, transparent)"
          : undefined,
        borderBottomStyle: expanded ? "dashed" : undefined,
        borderBottomLeftRadius: expanded ? 0 : undefined,
        borderBottomRightRadius: expanded ? 0 : undefined,
        boxShadow: isOver ? "inset 0 0 0 2px var(--epic-accent)" : undefined,
      }}
    >
      {completed ? (
        <div className="flex min-w-0 items-center gap-1.5 pr-9">
          <CircleCheck
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <span className="shrink-0 text-ui-meta text-muted-foreground">
            {code}
          </span>
          {titleButton}
          {openCount > 0 ? (
            <span className="shrink-0 text-ui-meta text-(--chip-warning)">
              {tp("epic.open", openCount)}
            </span>
          ) : null}
        </div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-1.5 pr-9">
            <button
              type="button"
              aria-label={
                t(expanded ? "epic.collapse" : "epic.expand") + " " + epic.title
              }
              aria-expanded={expanded}
              aria-disabled={filterExpanded || undefined}
              aria-controls={epicChildrenId(epic.id)}
              aria-describedby={progressId}
              onClick={filterExpanded ? undefined : () => toggle(epic.id)}
              className="grid size-6 shrink-0 place-items-center rounded-md text-(--epic-ink) hover:bg-(--epic-track) focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ChevronDown
                aria-hidden
                size={14}
                className={expanded ? "rotate-180" : undefined}
              />
            </button>
            <span className="shrink-0 text-ui-meta text-muted-foreground">
              {code}
            </span>
            {compact ? (
              titleButton
            ) : (
              <span className="rounded bg-(--epic-track) px-1.5 text-ui-micro font-semibold text-(--epic-ink)">
                {t("epic.statusActive")}
              </span>
            )}
          </div>
          {!compact && (
            <div className="flex min-h-0 flex-1 items-center pr-9">
              {titleButton}
            </div>
          )}
          <div className="flex min-w-0 items-center gap-2">
            <span
              id={progressId}
              className="shrink-0 text-ui-meta text-muted-foreground tabular-nums"
            >
              {t("epic.progress", { done, total })}
            </span>
            <span
              className="h-1 min-w-3 flex-1 overflow-hidden rounded-full bg-(--epic-track)"
              aria-hidden
            >
              <span
                className="block h-full rounded-full bg-(--epic-accent)"
                style={{
                  width: String(total === 0 ? 0 : (done / total) * 100) + "%",
                }}
              />
            </span>
            {compact && <EpicLabelChips labels={labels} limit={1} />}
          </div>
          {!compact && <EpicLabelChips labels={labels} limit={2} />}
        </>
      )}
      <EpicCardLinks
        boardId={boardId}
        entry={entry}
        getCard={getCard}
        onCardClick={onCardClick}
        onEpicAction={onEpicAction}
        readOnly={readOnly}
        menu={{
          position: menuPosition,
          onOpenChange: (open) => setMenuPosition(open ? "trigger" : null),
        }}
      />
    </div>
  );
});

export function BacklogOtherCards({
  count,
  disabled,
}: {
  count: number;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const { setNodeRef, isOver } = useDroppable({
    id: OTHER_CARDS_DROP_ID,
    disabled,
    data: { type: "other-cards" },
  });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex h-full items-center gap-2 rounded-md px-1 text-ui-label font-semibold text-muted-foreground",
        isOver && "bg-hover ring-1 ring-primary",
      )}
      data-testid="backlog-other"
    >
      <span>{t("epic.other", { count })}</span>
      <span className="h-px flex-1 bg-border" aria-hidden />
    </div>
  );
}

export function BacklogEpicFooter({
  entry,
  onEpicAction,
  last,
  columnId,
}: Pick<EpicCardsProps, "entry" | "onEpicAction"> & {
  last: boolean;
  columnId: string;
}) {
  const { t } = useI18n();
  const elsewhere = entry.columns
    .filter(({ id }) => id !== columnId)
    .map(({ title, cardIds }) =>
      t("epic.columnCount", { column: title, count: cardIds.length }),
    )
    .join(" · ");
  return (
    <div
      className={cn(
        "flex h-full items-center gap-1 border-x border-(--epic-border) bg-(--epic-surface) px-2",
        last && "rounded-b-lg border-b",
      )}
    >
      {elsewhere ? (
        <button
          type="button"
          title={elsewhere}
          aria-label={
            t("epic.showAllFor", { title: entry.epic.title }) +
            " · " +
            elsewhere
          }
          className="flex min-w-0 items-center gap-1 rounded-sm text-left text-ui-meta text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={(event) =>
            onEpicAction?.("open", entry.epic.id, event.currentTarget)
          }
        >
          <span className="truncate">{elsewhere}</span>
          <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

export function BacklogCardComposer({
  labels,
  onSubmit,
  epic,
  columnId,
  disabled,
  disabledReason,
  onOpenChange,
}: {
  labels: Label[];
  onSubmit: (title: string, labels?: string[]) => void;
  epic?: Epic;
  columnId?: string;
  disabled: boolean;
  disabledReason?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  const label = t(epic ? "epic.addSubtask" : "composer.add");
  const shortLabel = epic ? label : t("composer.addShort");
  const title = epic ? t("epic.newSubtask", { title: epic.title }) : label;
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={epic ? label : t("composer.addLabel")}
          title={disabled ? disabledReason : undefined}
          data-composer-trigger={columnId}
          className={cn(
            BOARD_ADD_BUTTON,
            "w-full",
            epic
              ? "border-dashed border-(--epic-border) text-(--epic-ink) hover:bg-(--epic-track)"
              : "text-muted-foreground hover:bg-hover hover:text-foreground",
          )}
        >
          <Plus aria-hidden />
          <span aria-hidden={epic ? undefined : true}>{shortLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label={title} className="p-2">
        <CardComposer
          labels={labels}
          defaultComposing
          inputLabel={title}
          onSubmit={onSubmit}
          onClose={() => changeOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
