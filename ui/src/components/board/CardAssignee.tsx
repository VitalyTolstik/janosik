import { CircleUserRound, Search, UserCheck, UserPlus } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useI18n } from "@/i18n";
import { useBoardActions } from "@/store/BoardContext";
import { useBoardMembersList } from "@/store/board-live";
import { splitHighlight } from "@/utils/filter";
import { userLabel } from "@/utils/avatar";
import type { BoardMemberDto } from "@janosik/shared";

/** Cap the visible roster (TASK-46's suggestion budget — scrollable after). */
const SUGGESTION_LIMIT = 8;

/**
 * Jira-style assignee row in the card dialog (TASK-49): a popover with a
 * live search over the board's accepted members (avatars included) and an
 * "Unassigned" escape hatch. Applying is immediate — like the label and
 * priority pickers; the server re-checks membership on apply. VIEWER mode
 * renders plain text instead of the popover.
 *
 * JC-025 reuses the same picker from an unassigned board tile through the
 * `avatar` variant: the trigger is an empty avatar button and the popover
 * content (search, roster, unassign) is exactly the dialog's picker.
 */
export function CardAssignee({
  boardId,
  cardId,
  assigneeId,
  readOnly = false,
  variant = "row",
}: {
  /** The board whose roster the search runs over. */
  boardId: string;
  cardId: string;
  /** Current assignee's user id; absent = unassigned. */
  assigneeId?: string;
  readOnly?: boolean;
  /**
   * `row` is the dialog's labelled assignee row; `avatar` is the compact
   * empty-avatar trigger used on an unassigned board card. The avatar
   * variant renders only the trigger and popover (no row label/readout).
   */
  variant?: "row" | "avatar";
}) {
  const { t } = useI18n();
  const { setCardAssign } = useBoardActions();
  const [open, setOpen] = useState(false);
  const members = useBoardMembersList(boardId);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // Every card can mount its own trigger; a shared list id would be duplicated
  // while one popover closes and another opens.
  const optionsId = useId();

  const current = members.find((member) => member.userId === assigneeId);

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pool = members.filter(
      (member) =>
        q === "" ||
        (member.displayName ?? "").toLowerCase().includes(q) ||
        member.email.toLowerCase().includes(q),
    );
    const rank = (member: BoardMemberDto): number => {
      const label = userLabel(member.displayName, member.email).toLowerCase();
      return label.startsWith(q) ? 0 : 1;
    };
    return [...pool]
      .sort(
        (a, b) =>
          rank(a) - rank(b) ||
          userLabel(a.displayName, a.email).localeCompare(
            userLabel(b.displayName, b.email),
          ),
      )
      .slice(0, SUGGESTION_LIMIT);
  }, [members, query]);

  // The combined option list: "Unassigned" pinned on top (Jira-style),
  // then the roster. The cursor indexes this list.
  const optionCount = suggestions.length + 1;
  const safeCursor = Math.min(cursor, optionCount - 1);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  const pick = (userId: string | null) => {
    setCardAssign(cardId, userId);
    setOpen(false);
    setQuery("");
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setCursor((prev) => (prev + delta + optionCount) % optionCount);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (safeCursor === 0) {
        pick(null);
      } else {
        pick(suggestions[safeCursor - 1]?.userId ?? null);
      }
    }
  };

  const label = current
    ? userLabel(current.displayName, current.email)
    : t("card.assignee.unassigned");

  const picker = (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQuery("");
      }}
    >
      {variant === "avatar" ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0">
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-testid="card-empty-assignee"
                  aria-label={t("card.assignee.none")}
                  // The tile opens its dialog on click and dnd-kit listens on
                  // the sortable wrapper: neither may win over the picker.
                  // MouseSensor activates on mousedown, TouchSensor on
                  // touchstart — stop both, plus pointerdown/click.
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseDown={(event) => event.stopPropagation()}
                  onTouchStart={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                  className="group/empty-assignee relative flex size-6 shrink-0 items-center justify-center rounded-full after:absolute after:-inset-2.5 after:content-[''] focus-visible:outline-none max-lg:size-11 max-lg:-my-2 max-lg:-translate-y-px max-lg:after:hidden"
                >
                  {/* The visible circle matches an assigned avatar even
                      when the button itself grows for touch. */}
                  <span
                    aria-hidden="true"
                    data-testid="card-empty-assignee-circle"
                    className="pointer-events-none grid size-6 shrink-0 place-items-center rounded-full border border-dashed border-border bg-card text-muted-foreground transition-colors group-hover/empty-assignee:border-primary/60 group-hover/empty-assignee:text-foreground group-focus-visible/empty-assignee:ring-2 group-focus-visible/empty-assignee:ring-ring group-focus-visible/empty-assignee:ring-offset-2 group-focus-visible/empty-assignee:ring-offset-card"
                  >
                    <CircleUserRound className="size-3.5" />
                  </span>
                </button>
              </PopoverTrigger>
            </span>
          </TooltipTrigger>
          <TooltipContent>{t("card.assignee.none")}</TooltipContent>
        </Tooltip>
      ) : (
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            data-testid="card-assignee-trigger"
            className="min-w-0 text-ui-label font-normal"
          >
            {current ? (
              <UserAvatar
                userId={current.userId}
                displayName={current.displayName}
                email={current.email}
                color={current.avatarColor}
                avatarPath={current.avatarPath}
                size="xs"
                className="shrink-0"
              />
            ) : (
              <CircleUserRound className="h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{label}</span>
          </Button>
        </PopoverTrigger>
      )}
      <PopoverContent
        align="end"
        className="w-72 p-0"
        // Portaled content still bubbles through the card's React tree; a
        // search keystroke or an option click must not open the card dialog
        // or become a drag start. Do NOT stop `pointerdown`: Radix's
        // dismissable layer has to see the end of the gesture, or the next
        // outside click is swallowed (same reason as ColumnAccentPicker).
        onMouseDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("card.assignee.searchPlaceholder")}
            role="combobox"
            aria-expanded
            aria-autocomplete="list"
            aria-controls={optionsId}
            data-testid="card-assignee-input"
            className="h-6 w-full bg-transparent text-ui-body outline-none placeholder:text-muted-foreground"
          />
        </div>
        <ul
          id={optionsId}
          role="listbox"
          className="max-h-64 overflow-y-auto p-1"
        >
          <li role="option" aria-selected={assigneeId === undefined}>
            <button
              type="button"
              data-testid="card-assignee-unassign"
              aria-selected={assigneeId === undefined}
              onMouseEnter={() => setCursor(0)}
              onClick={() => pick(null)}
              className={
                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-ui-body transition-colors " +
                (safeCursor === 0
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-accent/60")
              }
            >
              <CircleUserRound className="h-4 w-4 shrink-0" />
              {t("card.assignee.unassigned")}
            </button>
          </li>
          {suggestions.map((member, index) => {
            const optionIndex = index + 1;
            const active = optionIndex === safeCursor;
            const selected = member.userId === assigneeId;
            return (
              <li key={member.userId} role="option" aria-selected={selected}>
                <button
                  type="button"
                  data-testid={`card-assignee-option-${member.userId}`}
                  onMouseEnter={() => setCursor(optionIndex)}
                  onClick={() => pick(member.userId)}
                  className={
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-ui-body transition-colors " +
                    (active
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/60")
                  }
                >
                  <UserAvatar
                    userId={member.userId}
                    displayName={member.displayName}
                    email={member.email}
                    color={member.avatarColor}
                    avatarPath={member.avatarPath}
                    size="xs"
                    className="shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate text-left">
                    <HighlightedName
                      name={userLabel(member.displayName, member.email)}
                      query={query}
                    />
                    <span className="block truncate text-ui-label text-muted-foreground">
                      {member.email}
                    </span>
                  </span>
                  {selected ? (
                    <span
                      aria-hidden
                      className="text-ui-label font-semibold text-primary"
                    >
                      ✓
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
          {suggestions.length === 0 && query.trim() !== "" ? (
            <li
              className="px-2 py-3 text-center text-ui-body text-muted-foreground"
              data-testid="card-assignee-empty"
            >
              {t("card.assignee.empty")}
            </li>
          ) : null}
        </ul>
      </PopoverContent>
    </Popover>
  );

  if (variant === "avatar") return picker;

  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-ui-label font-medium text-muted-foreground">
        {t("card.assigneeLabel")}
      </span>
      {readOnly ? (
        <span
          className="flex items-center gap-1.5 text-ui-body text-foreground"
          data-testid="card-assignee-readout"
        >
          {current ? (
            <UserAvatar
              userId={current.userId}
              displayName={current.displayName}
              email={current.email}
              color={current.avatarColor}
              avatarPath={current.avatarPath}
              size="xs"
            />
          ) : (
            <CircleUserRound className="h-4 w-4 text-muted-foreground" />
          )}
          {label}
        </span>
      ) : (
        picker
      )}
    </div>
  );
}

function HighlightedName({ name, query }: { name: string; query: string }) {
  if (!query.trim()) return <span>{name}</span>;
  return (
    <span>
      {splitHighlight(name, query).map((segment, index) =>
        typeof segment === "string" ? (
          <span key={index}>{segment}</span>
        ) : (
          <mark key={index} className="rounded-sm bg-primary/20">
            {segment.text}
          </mark>
        ),
      )}
    </span>
  );
}

/** A personal assignment stays independent of the agent's temporary claim. */
export function PersonalAssignment({
  cardId,
  userId,
  assigned,
  readOnly,
  tile = false,
}: {
  cardId: string;
  userId?: string;
  assigned: boolean;
  readOnly?: boolean;
  tile?: boolean;
}) {
  const { t } = useI18n();
  const { setCardAssign } = useBoardActions();
  const action = t(assigned ? "desktop.unassign" : "desktop.take");
  const status = t(assigned ? "desktop.mine" : "card.assignee.unassigned");
  if (readOnly || !userId) {
    if (tile && !assigned) return null;
    return (
      <span className="text-ui-label text-muted-foreground">{status}</span>
    );
  }
  const assign = () => setCardAssign(cardId, assigned ? null : userId);
  if (!tile)
    return (
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-label font-medium text-muted-foreground">
          {t("bulk.assign")}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={assign}
          className="max-lg:h-11 no-hover:min-h-11"
        >
          {assigned ? <UserCheck aria-hidden /> : <UserPlus aria-hidden />}
          {action}
        </Button>
      </div>
    );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={action}
          data-testid="personal-assignment"
          className={
            "inline-flex h-6 shrink-0 items-center justify-center rounded-md text-ui-label font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring no-hover:min-h-11 no-hover:min-w-11 no-hover:-my-2 " +
            (assigned
              ? "bg-primary/10 px-1.5 text-(--tab-text) hover:bg-primary/20"
              : "w-6 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 no-hover:opacity-100 hover:bg-hover hover:text-foreground")
          }
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === " " || e.key === "Enter") e.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            assign();
          }}
        >
          {assigned ? status : <UserPlus className="size-4" aria-hidden />}
        </button>
      </TooltipTrigger>
      <TooltipContent>{action}</TooltipContent>
    </Tooltip>
  );
}
