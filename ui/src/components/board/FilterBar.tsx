import { useAuth } from "@/auth/AuthContext";
import { localTransport } from "@/utils/transport-readiness";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import {
  Ban,
  CalendarClock,
  CalendarDays,
  Check,
  ChevronDown,
  CircleUserRound,
  Link2,
  ListFilter,
  Search,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { EpicDot } from "@/components/board/EpicAssignmentParts";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar-lazy";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useI18n, type MessageKey } from "@/i18n";
import { useBoardMembersList } from "@/store/board-live";
import { cn } from "@/lib/utils";
import { useMediaQuery } from "@/hooks/use-media-query";
import {
  LABEL_COLOR_DOT,
  LIMITS,
  type Epic,
  type Label,
  type LabelColor,
} from "@janosik/shared";
import { LimitCounter } from "@/components/ui/limit-counter";
import { showRemaining } from "@/utils/limit-format";
import { PRIORITY_META, PRIORITY_ORDER } from "@/utils/priority";
import { userLabel } from "@/utils/avatar";
import { isBoardShortcutBlocked } from "@/utils/keyboard";
import { pad2 } from "@/utils/time";
import {
  activeFacetCount,
  hasEpicFacet,
  EMPTY_FILTER,
  isFilterActive,
  type CardFilter,
  type CreatedWindow,
  type DueFilter,
  type FilterChange,
  type LabelMatch,
} from "@/utils/filter";

const CREATED_LABEL_KEY: Record<CreatedWindow, MessageKey> = {
  any: "filter.anyTime",
  today: "filter.today",
  "7d": "filter.last7Days",
  "30d": "filter.last30Days",
};

const DUE_LABEL_KEY: Record<DueFilter, MessageKey> = {
  any: "filter.dueAny",
  overdue: "filter.dueOverdue",
  soon: "filter.dueSoon",
  none: "filter.dueNone",
};

const MATCH_LABEL_KEY: Record<LabelMatch, MessageKey> = {
  any: "filter.matchAny",
  all: "filter.matchAll",
};

// Inline YYYY-MM-DD <-> Date helpers — pulling in date-fns here would put
// it (and the whole daypicker chunk) on the critical path (TASK-19).
function parseIsoDate(on: string): Date {
  const [y, m, d] = on.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function formatIsoDate(day: Date): string {
  return `${day.getFullYear()}-${pad2(day.getMonth() + 1)}-${pad2(day.getDate())}`;
}

/** Locale-aware "15 June 2025" label for a stored YYYY-MM-DD day. */
function formatDay(on: string, lang: string): string {
  try {
    const [y, m, d] = on.split("-").map(Number);
    const day = new Date(y, m - 1, d);
    if (Number.isNaN(day.getTime())) return on;
    return day.toLocaleDateString(lang.startsWith("ru") ? "ru-RU" : "en-US", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  } catch {
    return on;
  }
}

interface FilterBarProps {
  filter: CardFilter;
  /** Board labels to offer in the label picker. */
  labels: Label[];
  epics?: readonly Epic[];
  /** The board id — the assignee facet enumerates the member roster (TASK-49). */
  boardId?: string;
  /**
   * Apply a filter change. The reducer form is resolved against the latest
   * filter in `BoardSection`, not the `filter` prop this render captured.
   */
  onChange: (change: FilterChange) => void;
  openFacetsRef?: Ref<() => void>;
  /**
   * Observed width of the toolbar row (JC-130 follow-up). The compact ladder
   * keys off the container, not the viewport: an open workspace panel narrows
   * the row without a viewport change. `undefined` falls back to viewport
   * media queries (tests, standalone use).
   */
  containerWidth?: number;
}

/** Section title inside the filters popover. */
function FilterSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="border-b border-border px-3 py-2 last:border-b-0">
      <div className="mb-1 text-ui-micro font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </div>
      {children}
    </div>
  );
}

interface OptionRowProps {
  selected: boolean;
  onSelect: () => void;
  children: React.ReactNode;
  /** Marks a row that only toggles a calendar, not a real filter value. */
  calendarToggleRef?: Ref<HTMLButtonElement>;
}

/**
 * Roving arrow navigation for a single-choice facet (TASK-152, C17): the
 * radiogroup is one tab stop and arrows move the checked option.
 */
function handleRadioGroupKeys(event: ReactKeyboardEvent<HTMLDivElement>): void {
  const keys = [
    "ArrowDown",
    "ArrowRight",
    "ArrowUp",
    "ArrowLeft",
    "Home",
    "End",
  ];
  if (!keys.includes(event.key)) return;
  const radios = [
    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[role="radio"]',
    ),
  ];
  if (radios.length === 0) return;
  const index = radios.indexOf(document.activeElement as HTMLButtonElement);
  const from = index === -1 ? 0 : index;
  const delta =
    event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
  const next =
    event.key === "Home"
      ? radios[0]
      : event.key === "End"
        ? radios[radios.length - 1]
        : radios[(from + delta + radios.length) % radios.length];
  if (!next) return;
  event.preventDefault();
  next.focus();
  // A calendar toggle is opened by click/Enter, not by merely arrowing over
  // it (TASK-156).
  if (next.dataset.calendarToggle === undefined) next.click();
}

/** Radio-style row (single-choice facets: due status, creation window). */
function OptionRow({
  selected,
  onSelect,
  children,
  calendarToggleRef,
}: OptionRowProps) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      // Roving tabindex (TASK-156): one Tab stop per radiogroup.
      tabIndex={selected ? 0 : -1}
      ref={calendarToggleRef}
      data-calendar-toggle={calendarToggleRef ? "" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-ui-body transition-colors hover:bg-hover",
        selected ? "font-medium text-foreground" : "text-foreground/90",
      )}
    >
      <span className="flex items-center gap-2">{children}</span>
      {selected && <Check className="h-3.5 w-3.5 text-primary" />}
    </button>
  );
}

interface CheckRowProps {
  className?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  children: React.ReactNode;
}

/** Checkbox-style row (label facets: pick any combination). */
function CheckRow({
  className,
  checked,
  onCheckedChange,
  children,
}: CheckRowProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-ui-body text-foreground transition-colors hover:bg-hover",
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-2">{children}</span>
      <span
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
          checked
            ? "border-primary bg-primary text-primary-foreground"
            : "border-border bg-transparent",
        )}
      >
        {checked && <Check className="h-3 w-3" />}
      </span>
    </button>
  );
}

/**
 * Board filter toolbar (Trello/Linear-style): free-text search by card name
 * stays inline; the faceted filters (labels, due date, creation date) live
 * behind a single "Filters" popover button, with a badge showing how many
 * facets are active.
 *
 * - `/` focuses the search input (outside of text fields). Ctrl/Cmd+K is
 *   owned solely by the global search palette (GlobalSearch).
 * - Esc in the search clears the query, a second Esc blurs.
 * - While a filter is active, drag & drop is disabled (see DndBoard) — a
 *   hint explains why.
 */
export function FilterBar({
  filter,
  labels,
  epics,
  boardId,
  onChange,
  openFacetsRef,
  containerWidth,
}: FilterBarProps) {
  const { t, lang } = useI18n();
  const workspace = useOptionalWorkspacePanel();
  const inputRef = useRef<HTMLInputElement>(null);
  const facetsTriggerRef = useRef<HTMLButtonElement>(null);
  const [epicQuery, setEpicQuery] = useState("");
  const [facetsOpen, setFacetsOpen] = useState(false);
  useImperativeHandle(openFacetsRef, () => () => setFacetsOpen(true), []);
  const [dayCalendarOpen, setDayCalendarOpen] = useState(false);
  const dayToggleRef = useRef<HTMLButtonElement>(null);
  function closeDayCalendar() {
    // Removing the focused day would send the next Escape to the board.
    dayToggleRef.current?.focus();
    setDayCalendarOpen(false);
  }
  const { user } = useAuth();
  const members = useBoardMembersList(boardId);
  const dotClass = (color: LabelColor) => LABEL_COLOR_DOT[color];

  // Below 640 the search collapses to an icon; below 1024 the facets
  // label and chevron hide. The
  // thresholds follow the toolbar row's own width when observed — a workspace
  // panel narrows the row without changing the viewport (JC-130 follow-up).
  const compactSearchViewport = useMediaQuery("(max-width: 639px)");
  const iconFacetsViewport = useMediaQuery("(max-width: 1023px)");
  const compactSearch =
    containerWidth !== undefined ? containerWidth < 640 : compactSearchViewport;
  const iconFacets =
    containerWidth !== undefined ? containerWidth < 1024 : iconFacetsViewport;
  const [searchOpen, setSearchOpen] = useState(false);

  // Derived state, no effect: leaving the compact mode forgets an expanded
  // field, so widening the viewport and narrowing it back does not re-open
  // the search unexpectedly (and the X never flips meaning mid-flight).
  const [wasCompact, setWasCompact] = useState(compactSearch);
  if (wasCompact !== compactSearch) {
    setWasCompact(compactSearch);
    if (!compactSearch) setSearchOpen(false);
  }

  // After X/Esc fold the expanded field back, move focus to the expand
  // button — unmounting the focused input would drop it onto <body>.
  const expandRef = useRef<HTMLButtonElement>(null);
  const wasSearchOpen = useRef(false);
  useEffect(() => {
    if (compactSearch && !searchOpen && wasSearchOpen.current) {
      expandRef.current?.focus();
    }
    wasSearchOpen.current = searchOpen;
  }, [compactSearch, searchOpen]);

  // Reset lives in FilterExtras; when it clears the exact-date facet, close
  // the inline calendar instead of leaving it open over a cleared date.
  const [wasCreatedOn, setWasCreatedOn] = useState(filter.createdOn);
  if (wasCreatedOn !== filter.createdOn) {
    setWasCreatedOn(filter.createdOn);
    if (filter.createdOn === null) setDayCalendarOpen(false);
  }

  const facetCount = activeFacetCount(filter);
  const query = filter.query;
  const composingQuery = useRef(false);
  const [queryInput, setQueryInput] = useState({
    value: query,
    urlValue: query,
    pending: [] as string[],
  });
  if (queryInput.urlValue !== query) {
    const acknowledged = queryInput.pending.lastIndexOf(query);
    setQueryInput({
      value: acknowledged < 0 ? query : queryInput.value,
      urlValue: query,
      pending:
        acknowledged < 0 ? [] : queryInput.pending.slice(acknowledged + 1),
    });
  }
  const queryDraft = queryInput.value;
  const updateQuery = useCallback(
    (value: string) => {
      // Keep the text field under urgent React state. URL navigations can
      // complete later, after the next key or composition update has arrived.
      const committed = value.trim() === "" ? "" : value;
      const publish =
        !composingQuery.current &&
        committed !== (queryInput.pending.at(-1) ?? query);
      setQueryInput((input) => ({
        ...input,
        value,
        pending: publish ? [...input.pending, committed] : input.pending,
      }));
      if (publish) onChange((current) => ({ ...current, query: committed }));
    },
    [onChange, query, queryInput.pending],
  );
  const selectableEpics = (epics ?? []).filter(
    (epic) => epic.status === "active",
  );
  const epicMatches = selectableEpics.filter(({ title }) =>
    title.toLowerCase().includes(epicQuery.trim().toLowerCase()),
  );
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || composingQuery.current) return;
      // `/` is a character shortcut: RU, QWERTZ and AZERTY layouts put `.`,
      // `-` or `:` on the physical Slash key, and those keys must stay inert.
      // Letter shortcuts keep their physical-code fallback (see M38).
      const slash = e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey;

      if (slash && !isBoardShortcutBlocked(e.target)) {
        e.preventDefault();
        if (compactSearch && !searchOpen) setSearchOpen(true);
        else inputRef.current?.focus();
        return;
      }
      if (e.key === "Escape" && document.activeElement === inputRef.current) {
        e.preventDefault();
        if (compactSearch && searchOpen) {
          // Expanded mobile search: Esc folds it back and keeps the query —
          // the icon dot and the chip row still show a filter is running.
          setSearchOpen(false);
        } else if (queryDraft === "") {
          inputRef.current?.blur();
        } else {
          updateQuery("");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [updateQuery, queryDraft, compactSearch, searchOpen]);

  // Expanding the compact search focuses the field in the same row.
  useEffect(() => {
    if (compactSearch && searchOpen) inputRef.current?.focus();
  }, [compactSearch, searchOpen]);

  const toggleLabel = (labelId: string, checked: boolean) => {
    onChange((current) => {
      const next = new Set(current.labelIds);
      if (checked) {
        next.add(labelId);
      } else {
        next.delete(labelId);
      }
      return { ...current, labelIds: [...next] };
    });
  };

  const facetsTrigger = (
    <Button
      variant={facetCount > 0 ? "secondary" : "outline"}
      size="sm"
      data-testid="filter-facets-trigger"
      ref={facetsTriggerRef}
      data-workspace-keep-open=""
      onClick={workspace ? () => setFacetsOpen((open) => !open) : undefined}
      // 390px touch target: shadcn `sm` is 32px; touch screens get the
      // 44px minimum while desktop keeps the compact toolbar. Below lg
      // the label and chevron hide and the badge sits as an overlay
      // (JC-130 one-row toolbar).
      // Switch the foreground and background together when a facet is toggled.
      className={cn(
        "relative max-lg:h-11 text-ui-body transition-none",
        iconFacets && "w-11 shrink-0 px-0 lg:w-8",
      )}
      aria-label={
        facetCount > 0
          ? `${t("filter.filtersAria")} ${facetCount}`
          : t("filter.filtersAria")
      }
    >
      <ListFilter className="h-3.5 w-3.5" />
      {iconFacets ? (
        <>
          <span className="sr-only">
            {t("filter.filters")}
            {facetCount > 0 ? ` ${facetCount}` : ""}
          </span>
          {facetCount > 0 && (
            <span
              data-testid="filter-facet-count"
              className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-secondary-foreground px-1 text-ui-micro font-semibold text-secondary"
            >
              {facetCount}
            </span>
          )}
        </>
      ) : (
        <>
          {t("filter.filters")}{" "}
          {facetCount > 0 && (
            <span
              data-testid="filter-facet-count"
              className="flex h-5 min-w-5 items-center justify-center rounded-full bg-secondary-foreground px-1 text-ui-micro font-semibold text-secondary"
            >
              {facetCount}
            </span>
          )}
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5",
              facetCount > 0
                ? "text-secondary-foreground"
                : "text-muted-foreground",
            )}
          />
        </>
      )}
    </Button>
  );
  const facets = (
    <>
      <div
        role="radiogroup"
        aria-label={t("filter.dueAria")}
        onKeyDown={handleRadioGroupKeys}
      >
        <FilterSection title={t("filter.due")}>
          {(["any", "overdue", "soon", "none"] as const).map((value) => (
            <OptionRow
              key={value}
              selected={filter.due === value}
              onSelect={() =>
                onChange((current) => ({ ...current, due: value }))
              }
            >
              <CalendarClock className="h-3.5 w-3.5 text-muted-foreground" />
              {t(DUE_LABEL_KEY[value])}
            </OptionRow>
          ))}
        </FilterSection>
      </div>
      <FilterSection title={t("filter.labels")}>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-ui-label text-muted-foreground">
            {t("filter.match")}
          </span>
          <div
            role="radiogroup"
            aria-label={t("filter.matchAria")}
            onKeyDown={handleRadioGroupKeys}
            className="flex rounded-md border border-border p-0.5"
          >
            {(["any", "all"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={filter.labelMatch === mode}
                tabIndex={filter.labelMatch === mode ? 0 : -1}
                onClick={() =>
                  onChange((current) => ({
                    ...current,
                    labelMatch: mode,
                  }))
                }
                className={cn(
                  "rounded px-2 py-0.5 text-ui-label transition-colors",
                  filter.labelMatch === mode
                    ? "bg-primary/15 font-medium text-(--tab-text)"
                    : "text-muted-foreground hover:bg-hover",
                )}
              >
                {t(MATCH_LABEL_KEY[mode])}
              </button>
            ))}
          </div>
        </div>
        <div>
          {labels.map((label) => (
            <CheckRow
              key={label.id}
              checked={filter.labelIds.includes(label.id)}
              onCheckedChange={(checked) => toggleLabel(label.id, checked)}
            >
              <span
                className={cn(
                  "inline-block h-2.5 w-2.5 rounded-full",
                  dotClass(label.color),
                )}
              />
              {label.name}
            </CheckRow>
          ))}
          <CheckRow
            checked={filter.noLabel}
            onCheckedChange={(checked) =>
              onChange((current) => ({ ...current, noLabel: checked }))
            }
          >
            <span className="inline-block h-2.5 w-2.5 rounded-full border border-dashed border-border bg-transparent" />
            {t("filter.noLabel")}
          </CheckRow>
        </div>
      </FilterSection>
      <FilterSection title={t("filter.priority")}>
        {PRIORITY_ORDER.map((value) => {
          const meta = PRIORITY_META[value];
          const Icon = meta.icon;
          return (
            <CheckRow
              key={value}
              checked={filter.priorities.includes(value)}
              onCheckedChange={(checked) => {
                onChange((current) => {
                  const next = new Set(current.priorities);
                  if (checked) {
                    next.add(value);
                  } else {
                    next.delete(value);
                  }
                  return { ...current, priorities: [...next] };
                });
              }}
            >
              <Icon
                className={`h-3.5 w-3.5 shrink-0 ${meta.iconClass}`}
                aria-hidden
              />
              {t(`priority.${value}`)}
            </CheckRow>
          );
        })}
      </FilterSection>
      <FilterSection title={t("filter.assignee")}>
        {localTransport
          ? user && (
              <CheckRow
                checked={filter.assignees.includes(user.id)}
                onCheckedChange={(checked) =>
                  onChange((current) => ({
                    ...current,
                    assignees: checked ? [user.id] : [],
                  }))
                }
              >
                {t("desktop.myCards")}
              </CheckRow>
            )
          : members.map((member) => (
              <CheckRow
                key={member.userId}
                checked={filter.assignees.includes(member.userId)}
                onCheckedChange={(checked) => {
                  onChange((current) => {
                    const next = new Set(current.assignees);
                    if (checked) {
                      next.add(member.userId);
                    } else {
                      next.delete(member.userId);
                    }
                    return { ...current, assignees: [...next] };
                  });
                }}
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
                {userLabel(member.displayName, member.email)}
              </CheckRow>
            ))}
        <CheckRow
          checked={filter.unassigned}
          onCheckedChange={(checked) =>
            onChange((current) => ({ ...current, unassigned: checked }))
          }
        >
          {!localTransport && (
            <CircleUserRound
              className="h-4 w-4 shrink-0 text-muted-foreground"
              aria-hidden
            />
          )}
          {t("filter.assignee.unassigned")}
        </CheckRow>
      </FilterSection>
      <FilterSection title={t("epic.field")}>
        <div data-testid="filter-epic">
          {selectableEpics.length > 0 ? (
            <>
              <Input
                aria-label={t("epic.search")}
                placeholder={t("epic.search")}
                value={epicQuery}
                onChange={(event) => setEpicQuery(event.target.value)}
                className="mb-1 max-lg:h-11"
              />
              <div className="max-h-44 overflow-y-auto">
                {epicMatches.map((epic) => (
                  <CheckRow
                    className="max-lg:min-h-11"
                    key={epic.id}
                    checked={filter.epicIds.includes(epic.id)}
                    onCheckedChange={(checked) =>
                      onChange((current) => ({
                        ...current,
                        hasEpic: false,
                        epicIds: checked
                          ? [...new Set([...current.epicIds, epic.id])]
                          : current.epicIds.filter((id) => id !== epic.id),
                      }))
                    }
                  >
                    <EpicDot />
                    <span className="min-w-0 truncate" title={epic.title}>
                      {epic.title}
                    </span>
                  </CheckRow>
                ))}
                {epicMatches.length === 0 ? (
                  <p className="px-2 py-1 text-ui-meta text-muted-foreground">
                    {t("epic.noMatches")}
                  </p>
                ) : null}
              </div>
            </>
          ) : null}
          <CheckRow
            className="max-lg:min-h-11"
            checked={filter.hasEpic}
            onCheckedChange={(checked) =>
              onChange((current) => ({
                ...current,
                epicIds: [],
                hasEpic: checked,
                noEpic: checked ? false : current.noEpic,
              }))
            }
          >
            {t("epic.only")}
          </CheckRow>
          <CheckRow
            className="max-lg:min-h-11"
            checked={filter.noEpic}
            onCheckedChange={(checked) =>
              onChange((current) => ({
                ...current,
                noEpic: checked,
                hasEpic: checked ? false : current.hasEpic,
              }))
            }
          >
            {t("epic.none")}
          </CheckRow>
        </div>
      </FilterSection>
      <FilterSection title={t("filter.links")}>
        <CheckRow
          checked={filter.blocked}
          onCheckedChange={(checked) =>
            onChange((current) => ({ ...current, blocked: checked }))
          }
        >
          <Ban className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />
          {t("filter.blocked")}
        </CheckRow>
        <CheckRow
          checked={filter.hasLinks}
          onCheckedChange={(checked) =>
            onChange((current) => ({ ...current, hasLinks: checked }))
          }
        >
          <Link2
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          {t("filter.hasLinks")}
        </CheckRow>
      </FilterSection>
      <FilterSection title={t("filter.created")}>
        <div
          role="radiogroup"
          aria-label={t("filter.createdAria")}
          onKeyDown={handleRadioGroupKeys}
        >
          {(["any", "today", "7d", "30d"] as const).map((value) => (
            <OptionRow
              key={value}
              selected={filter.createdOn === null && filter.created === value}
              onSelect={() =>
                onChange((current) => ({
                  ...current,
                  created: value,
                  // An exact day and a relative window are mutually exclusive.
                  createdOn: null,
                }))
              }
            >
              <CalendarDays className="h-3.5 w-3.5 text-muted-foreground" />
              {t(CREATED_LABEL_KEY[value])}
            </OptionRow>
          ))}
          <OptionRow
            selected={filter.createdOn !== null}
            onSelect={() => setDayCalendarOpen((open) => !open)}
            calendarToggleRef={dayToggleRef}
          >
            <CalendarDays className="h-3.5 w-3.5 text-muted-foreground" />
            {filter.createdOn
              ? formatDay(filter.createdOn, lang)
              : t("filter.onDate")}
          </OptionRow>
        </div>
        {dayCalendarOpen && (
          <div className="mt-2 border-t border-border pt-2">
            <Calendar
              aria-label={t("filter.dateTitle")}
              mode="single"
              selected={
                filter.createdOn ? parseIsoDate(filter.createdOn) : undefined
              }
              onSelect={(day) => {
                onChange((current) => ({
                  ...current,
                  // Picking a day retires the relative window for good:
                  // leaving it dormant made it resurrect when the day
                  // chip was removed.
                  created: "any",
                  createdOn: day ? formatIsoDate(day) : null,
                }));
                closeDayCalendar();
              }}
              autoFocus
            />
          </div>
        )}
      </FilterSection>
    </>
  );

  return (
    <div data-testid="filter-bar" className="contents">
      {/* Keep the search slot in the layout while its field is open. */}
      {compactSearch ? (
        <button
          ref={expandRef}
          type="button"
          data-testid="filter-search-expand"
          aria-label={
            query !== ""
              ? t("filter.searchExpandActiveAria")
              : t("filter.searchExpandAria")
          }
          title={
            query !== ""
              ? t("filter.searchExpandActiveAria")
              : t("filter.searchExpandAria")
          }
          onClick={() => setSearchOpen(true)}
          className={cn(
            "relative flex size-11 shrink-0 items-center justify-center rounded-lg border border-input bg-transparent text-muted-foreground transition-colors hover:bg-hover hover:text-foreground lg:size-8",
            searchOpen && "invisible",
          )}
        >
          <Search className="h-4 w-4" aria-hidden />
          {query !== "" && (
            <span
              aria-hidden
              data-testid="filter-search-active-dot"
              className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-primary"
            />
          )}
        </button>
      ) : null}
      {!compactSearch || searchOpen ? (
        <div
          className={cn(
            "relative min-w-0 flex-1 @min-[640px]:min-w-[140px] @min-[1024px]:min-w-[180px]",
            compactSearch &&
              "absolute inset-y-0 left-0 right-0 z-20 rounded-lg bg-card shadow-sm",
          )}
        >
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={inputRef}
            name="filter-search"
            data-testid="filter-search-input"
            value={queryDraft}
            maxLength={LIMITS.query}
            aria-describedby={
              showRemaining(queryDraft.length, LIMITS.query)
                ? "filter-query-limit"
                : undefined
            }
            onChange={(e) => updateQuery(e.currentTarget.value)}
            onCompositionStart={() => {
              composingQuery.current = true;
            }}
            onCompositionEnd={(e) => {
              composingQuery.current = false;
              updateQuery(e.currentTarget.value);
            }}
            placeholder={t("filter.searchPlaceholder")}
            aria-label={t("filter.searchAria")}
            className="rounded-lg pl-9 pr-8 lg:h-8"
          />
          <LimitCounter
            id="filter-query-limit"
            length={queryDraft.length}
            limit={LIMITS.query}
            position="below"
            className="left-7"
            testId="filter-query-limit"
          />
          {(queryDraft !== "" || (compactSearch && searchOpen)) && (
            <button
              type="button"
              aria-label={
                compactSearch
                  ? t("filter.searchCollapseAria")
                  : t("filter.reset")
              }
              onClick={() => {
                if (compactSearch) {
                  // Fold the field back; the query stays applied.
                  setSearchOpen(false);
                  return;
                }
                updateQuery("");
              }}
              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ) : null}

      {/* Faceted filters (labels, due date, creation date) */}
      {workspace ? (
        <>
          {facetsTrigger}
          <WorkspaceDialog
            open={facetsOpen}
            returnFocusRef={facetsTriggerRef}
            onOpenChange={(open) => {
              setFacetsOpen(open);
              if (!open) {
                setEpicQuery("");
                setDayCalendarOpen(false);
              }
            }}
            title={t("filter.filters")}
            icon={ListFilter}
            testId="filters-popover"
            onEscape={() => {
              if (!dayCalendarOpen) return false;
              closeDayCalendar();
              return true;
            }}
          >
            {facets}
          </WorkspaceDialog>
        </>
      ) : (
        <Popover
          open={facetsOpen}
          onOpenChange={(open) => {
            setFacetsOpen(open);
            if (!open) setEpicQuery("");
          }}
        >
          <PopoverTrigger asChild>{facetsTrigger}</PopoverTrigger>
          <PopoverContent
            align="end"
            collisionPadding={8}
            data-testid="filters-popover"
            aria-label={t("filter.filtersAria")}
            // On short viewports the whole panel (labels + the date calendar)
            // must stay reachable: cap it to the space Radix measured around
            // the trigger and scroll the single surface instead of clipping.
            className="max-h-[var(--radix-popover-content-available-height)] w-72 overflow-y-auto overscroll-contain p-0"
          >
            {facets}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

/**
 * The filter result chrome: match count + reset, the removable facet chips
 * and the drag-disabled hint. It renders as a sibling block below the toolbar
 * row (JC-130), not as a toolbar flex item, so `board-toolbar` itself can
 * stay a single `flex-nowrap` line at every width.
 */
interface FilterExtrasProps {
  filter: CardFilter;
  /** Board labels to name the label chips. */
  labels: Label[];
  /** The board id — assignee chips name members from the roster. */
  boardId?: string;
  /** Total number of matching cards across all columns (for the count). */
  matchCount: number;
  matchPending?: boolean;
  onChange: (change: FilterChange) => void;
}

export function FilterExtras({
  filter,
  labels,
  boardId,
  matchCount,
  matchPending = false,
  onChange,
}: FilterExtrasProps) {
  const { t, tp, lang } = useI18n();
  const { user } = useAuth();
  const members = useBoardMembersList(boardId);
  if (!isFilterActive(filter)) return null;

  const selectedLabels = filter.labelIds
    .map((id) => labels.find((label) => label.id === id))
    .filter((label): label is Label => label !== undefined);
  const selectedAssignees = filter.assignees.map((userId) => ({
    userId,
    member: members.find((member) => member.userId === userId),
  }));
  const dotClass = (color: LabelColor) => LABEL_COLOR_DOT[color];
  const clearEpicFacet = () =>
    onChange((current) => ({
      ...current,
      epicIds: [],
      hasEpic: false,
      noEpic: false,
    }));
  const removeLabel = (labelId: string) =>
    onChange((current) => {
      const next = new Set(current.labelIds);
      next.delete(labelId);
      return { ...current, labelIds: [...next] };
    });

  return (
    <div data-testid="filter-extras" className="mb-3 flex flex-col gap-2">
      {/* Result count + reset. Right-aligned on every width; the saved views
          trigger keeps 44 px + the toolbar gap beside it on the row above. */}
      <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:ml-auto sm:w-auto">
        <span
          data-testid="filter-match-count"
          className="max-w-full whitespace-nowrap text-ui-meta text-muted-foreground"
        >
          {matchPending
            ? t("filter.searchingServer")
            : tp("filter.found", matchCount)}
        </span>
        <Button
          variant="ghost"
          size="sm"
          data-testid="filter-reset"
          onClick={() => onChange(EMPTY_FILTER)}
        >
          <X className="h-3.5 w-3.5" />
          {t("filter.reset")}
        </Button>
      </div>

      {/* Selected facets as removable chips. Every active facet is visible
          here — due, labels, creation date, priority, assignee and links —
          so the user can see and remove what is narrowing the board without
          reopening the popover (collaboration.md: "Active filters appear as
          removable chips"). The relative window (`today`/`7d`/`30d`) gets
          its own chip — it is as much of a live filter as the exact day. */}
      {(selectedLabels.length > 0 ||
        filter.noLabel ||
        filter.created !== "any" ||
        filter.createdOn ||
        filter.due !== "any" ||
        filter.priorities.length > 0 ||
        hasEpicFacet(filter) ||
        filter.assignees.length > 0 ||
        filter.unassigned ||
        filter.blocked ||
        filter.hasLinks) && (
        <div className="flex w-full flex-wrap items-center gap-1.5">
          {filter.due !== "any" && (
            <span
              data-testid="filter-chip"
              data-facet="due"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              <CalendarClock className="h-3 w-3 text-muted-foreground" />
              {t(DUE_LABEL_KEY[filter.due])}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, due: "any" }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {selectedLabels.map((label) => (
            <span
              key={label.id}
              data-testid="filter-chip"
              data-facet="label"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              <span
                className={cn("h-2 w-2 rounded-full", dotClass(label.color))}
              />
              {label.name}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() => removeLabel(label.id)}
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {filter.noLabel && (
            <span
              data-testid="filter-chip"
              data-facet="no-label"
              className="flex items-center gap-1.5 rounded-full border border-dashed border-border py-1 pl-2 pr-1 text-ui-label text-muted-foreground"
            >
              {t("filter.noLabel")}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, noLabel: false }))
                }
                className="rounded-full p-0.5 transition-colors hover:bg-hover hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {filter.created !== "any" && filter.createdOn === null && (
            // An exact day overrides the window — only one chip at a time.
            <span
              data-testid="filter-chip"
              data-facet="created"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              <CalendarDays className="h-3 w-3 text-muted-foreground" />
              {t(CREATED_LABEL_KEY[filter.created])}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, created: "any" }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {filter.createdOn && (
            <span
              data-testid="filter-chip"
              data-facet="created-on"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              <CalendarDays className="h-3 w-3 text-muted-foreground" />
              {formatDay(filter.createdOn, lang)}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, createdOn: null }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {filter.priorities.map((priority) => {
            const meta = PRIORITY_META[priority];
            const Icon = meta.icon;
            return (
              <span
                key={priority}
                data-testid="filter-chip"
                data-facet="priority"
                className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
              >
                <Icon
                  className={`h-3 w-3 shrink-0 ${meta.iconClass}`}
                  aria-hidden
                />
                {t(`priority.${priority}`)}
                <button
                  type="button"
                  aria-label={t("label.pickerRemove")}
                  onClick={() =>
                    onChange((current) => ({
                      ...current,
                      priorities: current.priorities.filter(
                        (value) => value !== priority,
                      ),
                    }))
                  }
                  className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            );
          })}
          {hasEpicFacet(filter) ? (
            <button
              type="button"
              data-facet="epic"
              className="inline-flex min-h-7 items-center gap-1 rounded-full border border-border bg-card px-2 text-ui-meta hover:bg-hover max-lg:min-h-11"
              aria-label={t("epic.reset")}
              onClick={clearEpicFacet}
            >
              <EpicDot />
              {t("epic.field")}
              <X className="size-3" aria-hidden />
            </button>
          ) : null}
          {selectedAssignees.map(({ userId, member }) => (
            <span
              key={userId}
              data-testid="filter-chip"
              data-facet="assignee"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              {localTransport ? null : member ? (
                <UserAvatar
                  userId={member.userId}
                  displayName={member.displayName}
                  email={member.email}
                  color={member.avatarColor}
                  avatarPath={member.avatarPath}
                  size="xs"
                  className="shrink-0"
                />
              ) : (
                <CircleUserRound
                  className="h-3 w-3 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              )}
              {localTransport && userId === user?.id
                ? t("desktop.myCards")
                : member
                  ? userLabel(member.displayName, member.email)
                  : t("filter.assignee.unknown")}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({
                    ...current,
                    assignees: current.assignees.filter(
                      (value) => value !== userId,
                    ),
                  }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {filter.unassigned && (
            <span
              data-testid="filter-chip"
              data-facet="unassigned"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              {!localTransport && (
                <CircleUserRound
                  className="h-3 w-3 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              )}
              {t("filter.assignee.unassigned")}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, unassigned: false }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {filter.blocked && (
            <span
              data-testid="filter-chip"
              data-facet="blocked"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              <Ban className="h-3 w-3 shrink-0 text-danger" aria-hidden />
              {t("filter.blocked")}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, blocked: false }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {filter.hasLinks && (
            <span
              data-testid="filter-chip"
              data-facet="links"
              className="flex items-center gap-1.5 rounded-full bg-hover py-1 pl-2 pr-1 text-ui-label text-foreground"
            >
              <Link2
                className="h-3 w-3 shrink-0 text-muted-foreground"
                aria-hidden
              />
              {t("filter.hasLinks")}
              <button
                type="button"
                aria-label={t("label.pickerRemove")}
                onClick={() =>
                  onChange((current) => ({ ...current, hasLinks: false }))
                }
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-border hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>
      )}

      {/* Drag & drop hint */}
      <div className="flex w-full items-center gap-1.5 text-ui-meta text-muted-foreground">
        {t("filter.dragDisabled")}
      </div>
    </div>
  );
}
