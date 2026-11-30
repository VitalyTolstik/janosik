import { Search } from "lucide-react";
import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { EpicDot } from "@/components/board/EpicAssignmentParts";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { useBoardMember } from "@/store/board-live";
import { userLabel } from "@/utils/avatar";
import type { BacklogEpic } from "@/utils/backlog-rows";

type EpicTab = "all" | "active" | "completed";

const TABS: EpicTab[] = ["all", "active", "completed"];

function EpicListRow({
  entry,
  boardId,
  onOpen,
}: {
  entry: BacklogEpic;
  boardId: string;
  onOpen: () => void;
}) {
  const { t, tp } = useI18n();
  const owner = useBoardMember(boardId, entry.epic.ownerId);
  const ownerName = owner
    ? userLabel(owner.displayName, owner.email)
    : t("epic.noOwner");
  return (
    <li>
      <button
        type="button"
        data-testid="epic-list-row"
        data-epic-id={entry.epic.id}
        onClick={onOpen}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <EpicDot />
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate text-ui-body font-medium",
              entry.epic.status === "completed" && "text-muted-foreground",
            )}
            title={entry.epic.title}
          >
            {entry.epic.title}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-ui-micro text-muted-foreground">
            <span className="tabular-nums">
              {entry.done}/{entry.total}
            </span>
            <span aria-hidden>·</span>
            <span className="truncate">
              {tp("epic.childCount", entry.total)}
            </span>
          </span>
        </span>
        <span className="flex min-w-0 max-w-24 shrink-0 items-center gap-1 text-ui-micro text-muted-foreground">
          {owner ? (
            <UserAvatar
              userId={owner.userId}
              displayName={owner.displayName}
              email={owner.email}
              color={owner.avatarColor}
              avatarPath={owner.avatarPath}
              className="size-4 shrink-0 text-[8px]"
            />
          ) : null}
          <span className="truncate" title={ownerName}>
            {ownerName}
          </span>
        </span>
        {entry.epic.status === "completed" && entry.done < entry.total ? (
          <span
            className="shrink-0 rounded-full bg-warning/15 px-1.5 text-ui-micro font-semibold tabular-nums text-(--chip-warning)"
            title={tp("epic.open", entry.total - entry.done)}
          >
            {tp("epic.open", entry.total - entry.done)}
          </span>
        ) : null}
      </button>
    </li>
  );
}

function EpicListPanel({
  entries,
  boardId,
  readOnly,
  onOpenEpic,
  onCreate,
}: {
  entries: ReadonlyMap<string, BacklogEpic>;
  boardId: string;
  readOnly: boolean;
  onOpenEpic: (id: string) => void;
  onCreate: () => void;
}) {
  const { t } = useI18n();
  const searchId = useId();
  const [tab, setTab] = useState<EpicTab>("all");
  const [query, setQuery] = useState("");
  const all = useMemo(() => [...entries.values()], [entries]);
  const needle = query.trim().toLocaleLowerCase();
  const rows = all.filter(
    (entry) =>
      (tab === "all" || entry.epic.status === tab) &&
      (needle === "" || entry.epic.title.toLocaleLowerCase().includes(needle)),
  );
  const empty =
    needle !== ""
      ? t("epic.noMatches")
      : tab === "active"
        ? t("epic.noActive")
        : tab === "completed"
          ? t("epic.noCompleted")
          : t("epic.noEpics");

  const moveTab = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = TABS.indexOf(tab);
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = TABS[(index + delta + TABS.length) % TABS.length];
    setTab(next);
    const list = event.currentTarget.parentElement;
    list
      ?.querySelector<HTMLButtonElement>(`[data-epic-tab="${next}"]`)
      ?.focus();
  };

  return (
    <div className="flex min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border px-3 pb-2 pt-3">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <label htmlFor={searchId} className="sr-only">
              {t("epic.search")}
            </label>
            <Input
              id={searchId}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("epic.search")}
              className="h-8 pl-8 text-ui-label max-lg:h-11"
              data-testid="epic-list-search"
            />
          </div>
        </div>
        <div
          role="tablist"
          aria-label={t("epic.listTitle")}
          className="flex gap-1"
        >
          {TABS.map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              data-epic-tab={value}
              data-testid={`epic-tab-${value}`}
              tabIndex={tab === value ? 0 : -1}
              onClick={() => setTab(value)}
              onKeyDown={moveTab}
              className={cn(
                "min-h-8 flex-1 rounded-md px-2 text-ui-label font-medium max-lg:min-h-11",
                tab === value
                  ? "bg-hover text-foreground"
                  : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            >
              {t(
                value === "all"
                  ? "epic.tabAll"
                  : value === "active"
                    ? "epic.tabActive"
                    : "epic.tabCompleted",
              )}
            </button>
          ))}
        </div>
      </div>
      <div
        role="tabpanel"
        aria-label={t("epic.listTitle")}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
      >
        {rows.length === 0 ? (
          <p className="px-3 py-6 text-center text-ui-label text-muted-foreground">
            {empty}
          </p>
        ) : (
          <ul className="space-y-0.5">
            {rows.map((entry) => (
              <EpicListRow
                key={entry.epic.id}
                entry={entry}
                boardId={boardId}
                onOpen={() => onOpenEpic(entry.epic.id)}
              />
            ))}
          </ul>
        )}
      </div>
      {readOnly ? null : (
        <div className="shrink-0 border-t border-border p-1">
          <Button
            type="button"
            variant="ghost"
            className="w-full justify-start max-lg:h-11"
            onClick={onCreate}
            data-testid="epic-list-new"
          >
            {t("epic.newAction")}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * The Backlog `Epics N` chip (E4). Desktop opens a compact popover; at 390
 * the same panel becomes a full-width bottom sheet with a dialog focus trap.
 * Rows close the surface and open the epic detail; `+ New epic` opens the
 * create dialog.
 */
export function EpicListPopover({
  entries,
  boardId,
  count,
  readOnly,
  title,
  onOpenEpic,
  onCreate,
}: {
  entries: ReadonlyMap<string, BacklogEpic>;
  boardId: string;
  count: number;
  readOnly: boolean;
  title?: string;
  onOpenEpic: (id: string, focus: HTMLElement | null) => void;
  onCreate: (focus: HTMLElement | null) => void;
}) {
  const { t, tp } = useI18n();
  const mobile = useMediaQuery("(max-width: 639px)");
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      data-testid="epic-list-trigger"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`${tp("epic.codeCount", count)} — ${t("epic.listFor", {
        count,
      })}`}
      title={title ?? tp("epic.codeCount", count)}
      className="group inline-flex max-w-24 shrink-0 cursor-pointer items-center justify-center text-ui-micro font-bold text-(--epic-ink) focus-visible:outline-none max-lg:min-h-11 max-lg:min-w-11"
    >
      {/* The 44px touch target stays on the button; the visible pill must not
          stretch with it, or its rounded border becomes an oval on tablets. */}
      <span
        data-testid="epic-list-pill"
        className="inline-flex h-5 max-w-full items-center justify-center truncate rounded-full border border-(--epic-border) bg-(--epic-surface) px-1.5 group-focus-visible:ring-2 group-focus-visible:ring-ring"
      >
        {tp("epic.codeCount", count)}
      </span>
    </button>
  );

  const close = () => setOpen(false);
  const panel = (
    <EpicListPanel
      entries={entries}
      boardId={boardId}
      readOnly={readOnly}
      onOpenEpic={(id) => {
        close();
        onOpenEpic(id, triggerRef.current);
      }}
      onCreate={() => {
        close();
        onCreate(triggerRef.current);
      }}
    />
  );

  if (mobile) {
    return (
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 top-auto m-0 flex max-h-[85vh] w-full max-w-none flex-col gap-0 rounded-t-xl border-t p-0 pb-[env(safe-area-inset-bottom)]"
        >
          <DialogTitle className="shrink-0 px-4 pb-1 pt-3 pr-14 text-ui-title">
            {t("epic.listTitle")}
          </DialogTitle>
          {panel}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        aria-label={t("epic.listTitle")}
        className="max-h-[85vh] w-full overflow-hidden p-0 sm:w-[22rem] max-lg:max-w-[calc(100vw-1rem)]"
      >
        {panel}
      </PopoverContent>
    </Popover>
  );
}
