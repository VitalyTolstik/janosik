import { CheckCircle2, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import type { RefObject } from "react";
import {
  LABEL_COLOR_CHIP,
  LIMITS,
  type Board,
  type BoardMemberDto,
  type Card,
  type Epic,
} from "@janosik/shared";

import { api, isApiEnabled } from "@/api/client";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  EpicForm,
  EpicSubtaskForm,
  type EpicFormValues,
} from "@/components/board/EpicForm";
import { EPIC_THEME } from "@/components/board/epic-theme";
import { formatDateOnly, useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { useBoardMember } from "@/store/board-live";
import { cardById } from "@/store/read-model";
import { userLabel } from "@/utils/avatar";
import type { BacklogEpic } from "@/utils/backlog-rows";

interface EpicDetailDialogProps {
  board: Board;
  entry: BacklogEpic;
  members: BoardMemberDto[];
  open: boolean;
  readOnly: boolean;
  /** Open straight into the edit form (the tile menu's "Edit epic"). */
  initialEditing?: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  /** Called when the original trigger no longer exists (tile moved/deleted). */
  onReturnFocus?: () => void;
  onOpenChange: (open: boolean) => void;
  onCardOpen: (cardId: string) => void;
  onAddSubtask: (epicId: string, title: string) => void;
  onRequestComplete: (epicId: string) => void;
  onRequestReopen: (epicId: string) => void;
  onRequestDelete: (epicId: string) => void;
  onSave: (epicId: string, values: EpicFormValues) => Promise<boolean>;
}

function formatDates(
  epic: Epic,
  lang: string,
  t: (key: MessageKey, vars?: Record<string, string | number>) => string,
) {
  const start =
    epic.startDate === undefined
      ? undefined
      : formatDateOnly(epic.startDate, lang);
  const due =
    epic.dueDate === undefined ? undefined : formatDateOnly(epic.dueDate, lang);
  if (start && due) return `${start} → ${due}`;
  if (start) return t("epic.startsOn", { date: start });
  if (due) return t("epic.due", { date: due });
  return t("epic.noDates");
}

function ChildRow({
  card,
  board,
  onOpen,
}: {
  card: Card;
  board: Board;
  onOpen: (id: string) => void;
}) {
  const { t, lang } = useI18n();
  const labels = card.labelIds
    .map((id) => board.labels.find((label) => label.id === id))
    .filter((label): label is Board["labels"][number] => label !== undefined);
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(card.id)}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="epic-detail-child"
      >
        <span className="min-w-0 flex-1 truncate text-ui-body">
          {card.title}
        </span>
        {labels.slice(0, 2).map((label) => (
          <span
            key={label.id}
            className={cn(
              "shrink-0 rounded px-1 text-ui-micro font-medium",
              LABEL_COLOR_CHIP[label.color],
            )}
          >
            {label.name}
          </span>
        ))}
        {card.dueDate !== undefined ? (
          <span className="shrink-0 text-ui-micro text-muted-foreground">
            {t("epic.due", { date: formatDateOnly(card.dueDate, lang) })}
          </span>
        ) : null}
      </button>
    </li>
  );
}

/**
 * Epic detail (E4): a modal, not a page. Header summary, description and
 * children grouped by their real column on the left, metadata on the right,
 * actions in a footer that stays put on the 390 sheet. The description is
 * fetched lazily through `GET /boards/:id/epics/:epicId` when the summary
 * did not carry it (server mode); local boards already have it.
 */
export function EpicDetailDialog({
  board,
  entry,
  members,
  open,
  readOnly,
  initialEditing = false,
  returnFocus,
  onReturnFocus,
  onOpenChange,
  onCardOpen,
  onAddSubtask,
  onRequestComplete,
  onRequestReopen,
  onRequestDelete,
  onSave,
}: EpicDetailDialogProps) {
  const { t, tp, lang } = useI18n();
  const { epic, code, done, total } = entry;
  const openCount = Math.max(0, total - done);
  const owner = useBoardMember(board.id, epic.ownerId);
  const bodyId = useId();
  const [editing, setEditing] = useState(initialEditing);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [remote, setRemote] = useState<{
    epicId: string;
    text?: string;
    status: "loading" | "ready" | "error";
  }>({ epicId: epic.id, status: "loading" });

  useEffect(() => {
    if (epic.description !== undefined || !open || !isApiEnabled()) return;
    let alive = true;
    api.getBoardEpicDetail(board.id, epic.id).then(
      (detail) => {
        if (!alive) return;
        setRemote({
          epicId: epic.id,
          text: detail.epic.description,
          status: "ready",
        });
      },
      () => {
        if (alive) setRemote({ epicId: epic.id, status: "error" });
      },
    );
    return () => {
      alive = false;
    };
  }, [board.id, epic.id, epic.description, open, reload]);

  const loaded = remote.epicId === epic.id ? remote : undefined;
  const description =
    epic.description ?? (loaded?.status === "ready" ? loaded.text : undefined);
  const descriptionLoading =
    epic.description === undefined &&
    isApiEnabled() &&
    (loaded === undefined || loaded.status === "loading");
  const descriptionError =
    epic.description === undefined && loaded?.status === "error";
  const activeOwner = members.some((member) => member.userId === epic.ownerId)
    ? owner
    : undefined;
  const ownerName = activeOwner
    ? userLabel(activeOwner.displayName, activeOwner.email)
    : undefined;

  const groups = useMemo(
    () =>
      board.columns
        .map((column) => ({
          column,
          ids: entry.childIds.filter((id) => column.cardIds.includes(id)),
        }))
        .filter(({ ids }) => ids.length > 0),
    [board.columns, entry.childIds],
  );

  const labelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of entry.childIds) {
      const card = cardById(board.cards, id);
      for (const labelId of card?.labelIds ?? []) ids.add(labelId);
    }
    return [...ids];
  }, [board.cards, entry.childIds]);
  const labels = labelIds
    .map((id) => board.labels.find((label) => label.id === id))
    .filter((label): label is Board["labels"][number] => label !== undefined);
  const elsewhere = groups.filter(
    ({ column }) => column.id !== board.columns[0]?.id,
  );
  const addDisabled =
    (board.columns[0]?.cardIds.length ?? 0) >= LIMITS.cardsPerColumn;

  const closeAndOpenCard = (cardId: string) => {
    onOpenChange(false);
    onCardOpen(cardId);
  };

  const save = async (values: EpicFormValues) => {
    setSaving(true);
    try {
      if (await onSave(epic.id, values)) setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        style={EPIC_THEME}
        data-testid="epic-detail-dialog"
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          const target = returnFocus?.current;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          } else if (onReturnFocus !== undefined) {
            event.preventDefault();
            onReturnFocus();
          }
        }}
        className="max-h-[calc(100dvh-2rem)] gap-0 overflow-hidden p-0 sm:max-w-3xl max-sm:h-dvh max-sm:w-full max-[620px]:max-h-dvh"
      >
        <header
          className="shrink-0 border-b border-border px-6 pb-4 pr-14"
          style={{ paddingTop: "max(1.25rem, env(safe-area-inset-top))" }}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              className="rounded-full border px-1.5 text-ui-micro font-bold text-(--epic-ink)"
              style={{
                borderColor: "var(--epic-border)",
                backgroundColor: "var(--epic-track)",
              }}
            >
              {t("epic.badge")}
            </span>
            <span className="text-ui-meta text-muted-foreground">{code}</span>
            <span
              className={cn(
                "rounded-full border px-1.5 text-ui-micro font-semibold",
                epic.status === "completed"
                  ? "border-border bg-muted text-muted-foreground"
                  : "border-(--epic-border) bg-(--epic-surface) text-(--epic-ink)",
              )}
            >
              {t(
                epic.status === "completed"
                  ? "epic.statusCompleted"
                  : "epic.statusActive",
              )}
            </span>
          </div>
          <DialogTitle className="mt-1.5 break-words text-ui-title leading-tight">
            {epic.title}
          </DialogTitle>
          <DialogDescription className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-label text-muted-foreground">
            {ownerName ? (
              <span className="inline-flex items-center gap-1.5">
                {activeOwner ? (
                  <UserAvatar
                    userId={activeOwner.userId}
                    displayName={activeOwner.displayName}
                    email={activeOwner.email}
                    color={activeOwner.avatarColor}
                    avatarPath={activeOwner.avatarPath}
                    className="size-4 text-[8px]"
                  />
                ) : null}
                {ownerName}
              </span>
            ) : (
              <span>{t("epic.noOwner")}</span>
            )}
            <span>{formatDates(epic, lang, t)}</span>
            <span className="font-semibold tabular-nums text-foreground">
              {done}/{total}
              {total > 0 ? <> · {tp("epic.open", openCount)}</> : null}
            </span>
          </DialogDescription>
          <span
            className="mt-2 block h-1 overflow-hidden rounded-full"
            style={{ backgroundColor: "var(--epic-track)" }}
            aria-hidden
          >
            <span
              className="block h-full rounded-full"
              style={{
                backgroundColor:
                  epic.status === "completed"
                    ? "var(--muted-foreground)"
                    : "var(--epic-accent)",
                width: `${total === 0 ? 0 : (done / total) * 100}%`,
              }}
            />
          </span>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4">
          {epic.status === "completed" && openCount > 0 ? (
            <p
              role="status"
              data-testid="epic-completed-open"
              className="mb-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-ui-label text-(--chip-warning)"
            >
              {tp("epic.completedWithOpen", openCount)}
            </p>
          ) : null}

          {editing ? (
            descriptionLoading ? (
              <div role="status" className="space-y-2">
                <span className="sr-only">{t("common.loading")}</span>
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            ) : descriptionError ? (
              // Never initialise the edit form from a failed lazy read: an
              // empty description would silently overwrite the stored body.
              <div className="flex flex-col items-start gap-2">
                <p className="text-ui-body text-muted-foreground">
                  {t("epic.descriptionUnavailable")}{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-foreground"
                    onClick={() => {
                      setRemote({ epicId: epic.id, status: "loading" });
                      setReload((value) => value + 1);
                    }}
                  >
                    {t("board.retryRead")}
                  </button>
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="max-lg:h-11"
                  onClick={() => setEditing(false)}
                >
                  {t("common.cancel")}
                </Button>
              </div>
            ) : (
              <EpicForm
                epic={{
                  ...epic,
                  ...(description !== undefined ? { description } : {}),
                }}
                members={members}
                submitLabel={t("epic.saveChanges")}
                busy={saving}
                onSubmit={save}
                onCancel={() => setEditing(false)}
              />
            )
          ) : (
            <div className="grid min-w-0 gap-6 md:grid-cols-[minmax(0,1fr)_320px]">
              <div className="min-w-0 space-y-5">
                <section aria-labelledby={`${bodyId}-description`}>
                  <h3
                    id={`${bodyId}-description`}
                    className="mb-1 text-ui-label font-semibold text-muted-foreground"
                  >
                    {t("epic.description")}
                  </h3>
                  {descriptionLoading ? (
                    <div role="status" className="space-y-1.5">
                      <span className="sr-only">{t("common.loading")}</span>
                      <Skeleton className="h-3 w-full" />
                      <Skeleton className="h-3 w-4/5" />
                    </div>
                  ) : descriptionError ? (
                    <p className="text-ui-body text-muted-foreground">
                      {t("epic.descriptionUnavailable")}{" "}
                      <button
                        type="button"
                        className="underline underline-offset-2 hover:text-foreground"
                        onClick={() => {
                          setRemote({ epicId: epic.id, status: "loading" });
                          setReload((value) => value + 1);
                        }}
                      >
                        {t("board.retryRead")}
                      </button>
                    </p>
                  ) : description ? (
                    <p className="whitespace-pre-wrap break-words text-ui-body text-foreground">
                      {description}
                    </p>
                  ) : (
                    <p className="text-ui-body text-muted-foreground">
                      {t("epic.noDescription")}
                    </p>
                  )}
                </section>

                <section aria-labelledby={`${bodyId}-subtasks`}>
                  <h3
                    id={`${bodyId}-subtasks`}
                    className="mb-1 flex items-center gap-2 text-ui-label font-semibold text-muted-foreground"
                  >
                    {t("epic.subtasksHeading")}
                    <span className="font-normal tabular-nums">
                      {tp("epic.childCount", total)}
                    </span>
                  </h3>
                  {groups.length === 0 ? (
                    <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-ui-label text-muted-foreground">
                      {t("epic.noCards")}
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {groups.map(({ column, ids }) => (
                        <div key={column.id} data-testid="epic-column-group">
                          <p className="mb-0.5 flex items-center gap-1.5 text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
                            <span>{column.title}</span>
                            <span className="tabular-nums">{ids.length}</span>
                          </p>
                          <ul className="space-y-0.5">
                            {ids.map((id) => {
                              const card = cardById(board.cards, id);
                              return card ? (
                                <ChildRow
                                  key={id}
                                  card={card}
                                  board={board}
                                  onOpen={closeAndOpenCard}
                                />
                              ) : (
                                <li key={id}>
                                  <button
                                    type="button"
                                    data-testid="epic-detail-child-loading"
                                    onClick={() => closeAndOpenCard(id)}
                                    className="flex min-h-11 w-full items-center rounded-md px-2 text-left text-ui-label text-muted-foreground hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  >
                                    {t("common.loading")}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      ))}
                    </div>
                  )}
                  {adding && !readOnly ? (
                    <div className="mt-3">
                      <EpicSubtaskForm
                        title={t("epic.newSubtask", { title: epic.title })}
                        onSubmit={(value) => onAddSubtask(epic.id, value)}
                        onCancel={() => setAdding(false)}
                      />
                    </div>
                  ) : null}
                </section>
              </div>

              <aside className="min-w-0 space-y-4 border-t border-border pt-4 text-ui-label md:border-l md:border-t-0 md:pl-4">
                <div>
                  <p className="mb-0.5 font-semibold text-muted-foreground">
                    {t("epic.owner")}
                  </p>
                  <p className="flex items-center gap-1.5">
                    {activeOwner ? (
                      <UserAvatar
                        userId={activeOwner.userId}
                        displayName={activeOwner.displayName}
                        email={activeOwner.email}
                        color={activeOwner.avatarColor}
                        avatarPath={activeOwner.avatarPath}
                        className="size-4 text-[8px]"
                      />
                    ) : null}
                    <span className="min-w-0 break-words">
                      {ownerName ?? t("epic.noOwner")}
                    </span>
                  </p>
                </div>
                <div>
                  <p className="mb-0.5 font-semibold text-muted-foreground">
                    {t("epic.dates")}
                  </p>
                  <p>{formatDates(epic, lang, t)}</p>
                </div>
                <div>
                  <p className="mb-1 font-semibold text-muted-foreground">
                    {t("epic.labels")}
                  </p>
                  {labels.length > 0 ? (
                    <p className="flex flex-wrap gap-1">
                      {labels.map((label) => (
                        <span
                          key={label.id}
                          className={cn(
                            "rounded px-1 text-ui-micro font-medium",
                            LABEL_COLOR_CHIP[label.color],
                          )}
                        >
                          {label.name}
                        </span>
                      ))}
                    </p>
                  ) : (
                    <p className="text-muted-foreground">
                      {t("epic.noLabels")}
                    </p>
                  )}
                </div>
                {total === 0 ? null : (
                  <div data-testid="epic-also-in">
                    <p className="mb-0.5 font-semibold text-muted-foreground">
                      {t("epic.alsoIn")}
                    </p>
                    {elsewhere.length > 0 ? (
                      <ul className="space-y-0.5">
                        {elsewhere.map(({ column, ids }) => (
                          <li key={column.id} className="flex gap-1.5">
                            <span className="min-w-0 truncate">
                              {column.title}
                            </span>
                            <span className="tabular-nums text-muted-foreground">
                              {ids.length}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-muted-foreground">
                        {t("epic.allInBacklog")}
                      </p>
                    )}
                  </div>
                )}
              </aside>
            </div>
          )}
        </div>

        {readOnly || editing ? null : (
          <footer
            className="flex shrink-0 flex-wrap items-center gap-1 border-t border-border bg-popover px-4 pt-2"
            style={{
              paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))",
            }}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-lg:h-11"
              onClick={() => {
                setAdding(true);
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLElement>(
                      '[data-testid="epic-subtask-input"]',
                    )
                    ?.focus(),
                );
              }}
              disabled={addDisabled}
              data-testid="epic-add-subtask"
            >
              <Plus aria-hidden />
              {t("epic.addSubtask")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-lg:h-11"
              onClick={() => setEditing(true)}
              disabled={descriptionLoading || descriptionError}
              data-testid="epic-edit"
            >
              <Pencil aria-hidden />
              {t("epic.editAction")}
            </Button>
            <span className="flex-1" />
            {epic.status === "active" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-lg:h-11"
                onClick={() => onRequestComplete(epic.id)}
                data-testid="epic-complete"
              >
                <CheckCircle2 aria-hidden />
                {t("epic.completeAction")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-lg:h-11"
                onClick={() => onRequestReopen(epic.id)}
                data-testid="epic-reopen"
              >
                <RotateCcw aria-hidden />
                {t("epic.reopen")}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-(--chip-red) hover:bg-danger/10 hover:text-(--chip-red) max-lg:h-11"
              onClick={() => onRequestDelete(epic.id)}
              data-testid="epic-delete"
            >
              <Trash2 aria-hidden />
              {t("epic.deleteAction")}
            </Button>
          </footer>
        )}
      </DialogContent>
    </Dialog>
  );
}
