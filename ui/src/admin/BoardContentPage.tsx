import { failureRequestId } from "@/utils/failure-diagnostics";
import { useCallback, useEffect, useState } from "react";
import {
  Link,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  Archive,
  ArrowLeft,
  Check,
  Columns3,
  MoveRight,
  Pencil,
  Plus,
  RotateCw,
  Trash2,
  X,
} from "lucide-react";
import type { BoardAggregate } from "@janosik/shared";
import { LIMITS } from "@janosik/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import { cn } from "@/lib/utils";
import { createId } from "@/utils/id";
import { pollWhileFocused } from "@/lib/visible-poll";
import { routes } from "@/routes";
import { adminApi } from "./admin-client";
import {
  currentAdminPath,
  readReturnTo,
  withReturnTo,
} from "./admin-navigation";
import { useAdminT } from "./admin-i18n";
import {
  ConfirmDialog,
  ErrorState,
  Field,
  IdChip,
  OwnerAttributionNotice,
  PageHeader,
  Panel,
} from "./ui";
import { BoardEditorSkeleton } from "./skeletons";

/**
 * Board content editor (TASK-43) — create and tidy columns/cards without
 * leaving the panel.
 *
 * Every mutation is a real `BoardAction` shipped through
 * `POST /admin/boards/:id/commands` **on behalf of the board owner**, so the
 * command log, versions and the board UI all stay consistent (§7.4.1). The
 * server re-validates each action with the shared strict validator; a
 * refusal (WIP limit, limits) surfaces as a toast.
 */

function uuid(): string {
  return createId();
}

export function BoardContentPage() {
  const t = useAdminT();
  const toast = useToast();
  const { boardId = "" } = useParams();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const returnTo = currentAdminPath(location);
  const backTo = readReturnTo(searchParams) ?? routes.adminBoardDetail(boardId);

  const [board, setBoard] = useState<BoardAggregate | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [loadRequestId, setLoadRequestId] = useState<string>();
  const [selectedColumnId, setSelectedColumnId] = useState<string | null>(null);
  const [newColumn, setNewColumn] = useState("");
  const [newCard, setNewCard] = useState("");
  const [renaming, setRenaming] = useState<{
    id: string;
    value: string;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [movingCard, setMovingCard] = useState<{
    id: string;
    title: string;
    fromColumnId: string;
    targetColumnId: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setState("loading");
    void adminApi
      .getBoardContent(boardId)
      .then((next) => {
        setBoard(next);
        setState("ready");
        setSelectedColumnId(
          (current) => current ?? next.columns[0]?.id ?? null,
        );
      })
      .catch((error: unknown) => {
        setLoadRequestId(failureRequestId(error));
        setState("error");
      });
  }, [boardId, setSelectedColumnId]);

  useEffect(() => {
    load();
  }, [load]);

  // Live view (TASK-57): while this page is visible and focused, re-fetch the
  // aggregate every 2s so a running demo is watched in place — the manual
  // refresh stays for a one-off peek.
  useEffect(() => {
    const tick = () => {
      adminApi
        .getBoardContent(boardId)
        .then(setBoard)
        .catch(() => {
          /* a transient error keeps the last aggregate on screen */
        });
    };
    return pollWhileFocused(tick, 2000);
  }, [boardId]);

  const send = useCallback(
    async (action: Record<string, unknown>, successMessage: string) => {
      setBusy(true);
      try {
        await adminApi.sendBoardCommand(boardId, {
          // Every content edit is retry-safe on its own id (TASK-176.8).
          commandId: uuid(),
          // `at` is the command clock the reducer stamps into the board;
          // the strict validator requires it on every board-scoped action.
          action: { ...action, at: Date.now() } as never,
        });
        toast.success(successMessage);
        const next = await adminApi.getBoardContent(boardId);
        setBoard(next);
        // First content ever created: focus the new column so the card
        // composer is reachable without an extra click.
        setSelectedColumnId(
          (current) => current ?? next.columns[0]?.id ?? null,
        );
        return true;
      } catch (error) {
        if (error instanceof ApiError && error.code === "move_stale") {
          toast.error(t("admin.boardContent.move.stale"));
          setMovingCard(null);
          load();
          return false;
        }
        if (
          error instanceof ApiError &&
          error.status === 404 &&
          (error.body as { field?: unknown } | null)?.field ===
            "action.toColumnId"
        ) {
          toast.error(t("admin.boardContent.move.targetGone"));
          setMovingCard(null);
          load();
          return false;
        }
        toast.error(
          error instanceof ApiError
            ? error.messageText
            : t("admin.common.error"),
        );
        return false;
      } finally {
        setBusy(false);
      }
    },
    [boardId, load, t, toast, setMovingCard, setSelectedColumnId],
  );

  if (state === "loading") return <BoardEditorSkeleton />;
  if (state === "error" || board === null)
    return <ErrorState requestId={loadRequestId} onRetry={load} />;

  const selected = board.columns.find(
    (column) => column.id === selectedColumnId,
  );
  const cards = selected
    ? selected.cardIds
        .map((cardId) => board.cards[cardId])
        .filter((card) => card !== undefined)
    : [];
  const movingFromColumn =
    movingCard === null
      ? undefined
      : board.columns.find((column) => column.id === movingCard.fromColumnId);
  const moveTargets =
    movingCard === null
      ? []
      : board.columns.filter((column) => column.id !== movingCard.fromColumnId);

  const addColumn = () => {
    const title = newColumn.trim();
    if (title === "") return;
    setNewColumn("");
    void send(
      { type: "ADD_COLUMN", newColumnId: uuid(), title },
      t("admin.boardContent.toast.columnAdded"),
    );
  };

  const addCard = () => {
    if (!selected) return;
    const title = newCard.trim();
    if (title === "") return;
    setNewCard("");
    void send(
      { type: "ADD_CARD", newCardId: uuid(), columnId: selected.id, title },
      t("admin.boardContent.toast.cardAdded"),
    );
  };

  const commitRename = (kind: "column" | "card") => {
    if (renaming === null) return;
    const title = renaming.value.trim();
    setRenaming(null);
    if (title === "") return;
    void send(
      kind === "column"
        ? { type: "RENAME_COLUMN", columnId: renaming.id, title }
        : { type: "UPDATE_CARD", cardId: renaming.id, title },
      t("admin.boardContent.toast.saved"),
    );
  };

  const openMove = (card: { id: string; title: string }) => {
    if (selected === undefined) return;
    const target = board.columns.find((column) => column.id !== selected.id);
    if (target === undefined) return;
    setMovingCard({
      id: card.id,
      title: card.title,
      fromColumnId: selected.id,
      targetColumnId: target.id,
    });
  };

  const staleMove = () => {
    toast.error(t("admin.boardContent.move.stale"));
    setMovingCard(null);
    load();
  };

  const submitMove = async (event: React.FormEvent) => {
    event.preventDefault();
    if (movingCard === null) return;
    const from = board.columns.find(
      (column) => column.id === movingCard.fromColumnId,
    );
    const target = board.columns.find(
      (column) => column.id === movingCard.targetColumnId,
    );
    if (from === undefined || target === undefined) {
      staleMove();
      return;
    }
    const fromIndex = from.cardIds.indexOf(movingCard.id);
    if (fromIndex < 0) {
      staleMove();
      return;
    }
    const moved = await send(
      {
        type: "MOVE_CARD",
        cardId: movingCard.id,
        fromColumnId: from.id,
        fromIndex,
        toColumnId: target.id,
        toIndex: target.cardIds.length,
      },
      t("admin.boardContent.toast.cardMoved"),
    );
    if (moved) setMovingCard(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex items-center gap-2">
        <Link
          to={backTo}
          className="inline-flex items-center gap-1.5 text-ui-label text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
          {t("admin.boardContent.back")}
        </Link>
      </div>

      <PageHeader
        title={board.title}
        subtitle={t("admin.boardContent.title")}
        actions={
          <div className="flex items-center gap-2">
            <IdChip id={board.id} />
            <Button size="sm" variant="outline" onClick={load} disabled={busy}>
              <RotateCw className="h-3.5 w-3.5" aria-hidden />
              {t("admin.common.refresh")}
            </Button>
          </div>
        }
      />

      <div className="grid gap-3 lg:grid-cols-[18rem_1fr]">
        <Panel className="flex flex-col">
          <div className="flex items-center gap-2 border-b border-border px-3 py-2">
            <Columns3
              className="h-3.5 w-3.5 text-(--agent-tone-primary)"
              aria-hidden
            />
            <h2 className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
              {t("admin.boardContent.columns")}
            </h2>
          </div>
          <ul className="flex-1 divide-y divide-border/60">
            {board.columns.map((column) => (
              <li key={column.id}>
                <div
                  className={cn(
                    "group flex items-center justify-between gap-2 px-3 py-2 transition-colors",
                    column.id === selectedColumnId
                      ? "bg-primary/10"
                      : "hover:bg-hover/50",
                  )}
                >
                  {renaming?.id === column.id ? (
                    <span className="flex flex-1 items-center gap-1">
                      <input
                        autoFocus
                        value={renaming.value}
                        maxLength={LIMITS.columnTitle}
                        data-testid={`admin-column-rename-input-${column.id}`}
                        onChange={(event) =>
                          setRenaming({
                            id: column.id,
                            value: event.target.value,
                          })
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") commitRename("column");
                          if (event.key === "Escape") setRenaming(null);
                        }}
                        className="h-7 w-full rounded border border-input bg-background/70 px-2 text-ui-label outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                      <button
                        type="button"
                        aria-label={t("admin.common.save")}
                        onClick={() => commitRename("column")}
                        className="text-(--agent-tone-success)"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={t("admin.common.cancel")}
                        onClick={() => setRenaming(null)}
                        className="text-muted-foreground"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid={`admin-column-${column.id}`}
                      onClick={() => setSelectedColumnId(column.id)}
                      className="flex-1 truncate text-left text-ui-label font-medium text-foreground"
                    >
                      {column.title}
                      <span className="ml-2 text-ui-meta font-normal text-muted-foreground">
                        {column.cardIds.length}
                      </span>
                    </button>
                  )}
                  {renaming?.id !== column.id ? (
                    <span className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100">
                      <button
                        type="button"
                        aria-label={t("admin.boardContent.rename")}
                        data-testid={`admin-column-rename-${column.id}`}
                        onClick={() =>
                          setRenaming({ id: column.id, value: column.title })
                        }
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={t("admin.boardContent.delete")}
                        data-testid={`admin-column-delete-${column.id}`}
                        onClick={() =>
                          setPendingDelete({
                            id: column.id,
                            title: column.title,
                          })
                        }
                        className="text-muted-foreground hover:text-(--agent-tone-danger)"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    </span>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-1.5 border-t border-border p-2">
            <input
              value={newColumn}
              maxLength={LIMITS.columnTitle}
              onChange={(event) => setNewColumn(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") addColumn();
              }}
              placeholder={t("admin.boardContent.columnPlaceholder")}
              data-testid="admin-new-column"
              className="h-8 w-full rounded-lg border border-input bg-background/70 px-2.5 text-ui-label outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button
              size="icon"
              variant="outline"
              aria-label={t("admin.boardContent.addColumn")}
              data-testid="admin-add-column"
              onClick={addColumn}
              disabled={busy}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
        </Panel>

        <Panel className="flex flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <h2 className="text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground">
              {t("admin.boardContent.cards")}
              {selected ? ` · ${selected.title}` : ""}
            </h2>
            {selected ? <IdChip id={selected.id} /> : null}
          </div>

          {selected === undefined ? (
            <p className="px-3 py-10 text-center text-ui-label text-muted-foreground">
              {t("admin.boardContent.empty")}
            </p>
          ) : (
            <>
              <ul className="flex-1 divide-y divide-border/60">
                {cards.length === 0 ? (
                  <li className="px-3 py-8 text-center text-ui-label text-muted-foreground">
                    {t("admin.boardContent.noCards")}
                  </li>
                ) : null}
                {cards.map((card) => (
                  <li
                    key={card.id}
                    className="group flex items-center justify-between gap-2 px-3 py-2 transition-colors hover:bg-hover/50"
                  >
                    {renaming?.id === card.id ? (
                      <span className="flex flex-1 items-center gap-1">
                        <input
                          autoFocus
                          value={renaming.value}
                          maxLength={LIMITS.cardTitle}
                          data-testid={`admin-card-rename-input-${card.id}`}
                          onChange={(event) =>
                            setRenaming({
                              id: card.id,
                              value: event.target.value,
                            })
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter") commitRename("card");
                            if (event.key === "Escape") setRenaming(null);
                          }}
                          className="h-7 w-full rounded border border-input bg-background/70 px-2 text-ui-label outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <button
                          type="button"
                          aria-label={t("admin.common.save")}
                          onClick={() => commitRename("card")}
                          className="text-(--agent-tone-success)"
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden />
                        </button>
                        <button
                          type="button"
                          aria-label={t("admin.common.cancel")}
                          onClick={() => setRenaming(null)}
                          className="text-muted-foreground"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </span>
                    ) : (
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <Link
                          to={withReturnTo(`/admin/cards/${card.id}`, returnTo)}
                          data-testid={`admin-card-open-${card.id}`}
                          className="truncate text-ui-label text-foreground underline-offset-2 hover:underline"
                          title={card.title}
                        >
                          {card.title}
                        </Link>
                        <IdChip id={card.id} className="shrink-0" />
                      </span>
                    )}
                    <span className="flex items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100">
                      <button
                        type="button"
                        aria-label={t("admin.boardContent.rename")}
                        data-testid={`admin-card-rename-${card.id}`}
                        onClick={() =>
                          setRenaming({ id: card.id, value: card.title })
                        }
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={t("admin.boardContent.move")}
                        data-testid={`admin-card-move-${card.id}`}
                        disabled={
                          board.columns.length < 2 ||
                          card.archivedAt !== undefined
                        }
                        onClick={() => openMove(card)}
                        className="rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <MoveRight className="h-3.5 w-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={t("admin.boardContent.archive")}
                        data-testid={`admin-card-archive-${card.id}`}
                        onClick={() =>
                          void send(
                            { type: "ARCHIVE_CARD", cardId: card.id },
                            t("admin.boardContent.toast.cardArchived"),
                          )
                        }
                        className="text-muted-foreground hover:text-(--agent-tone-danger)"
                      >
                        <Archive className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-1.5 border-t border-border p-2">
                <input
                  value={newCard}
                  maxLength={LIMITS.cardTitle}
                  onChange={(event) => setNewCard(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") addCard();
                  }}
                  placeholder={t("admin.boardContent.cardPlaceholder")}
                  data-testid="admin-new-card"
                  className="h-8 w-full rounded-lg border border-input bg-background/70 px-2.5 text-ui-label outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <Button
                  size="icon"
                  variant="outline"
                  aria-label={t("admin.boardContent.addCard")}
                  data-testid="admin-add-card"
                  onClick={addCard}
                  disabled={busy}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden />
                </Button>
              </div>
            </>
          )}
        </Panel>
      </div>

      <Dialog
        open={movingCard !== null}
        onOpenChange={(next) => {
          if (!next) setMovingCard(null);
        }}
      >
        <DialogContent
          className="max-w-sm"
          data-testid="admin-move-card-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("admin.boardContent.move.title")}</DialogTitle>
            {movingCard !== null ? (
              <DialogDescription className="text-ui-label">
                {t("admin.boardContent.move.body", {
                  title: movingCard.title,
                })}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <form noValidate onSubmit={submitMove} className="space-y-3">
            <OwnerAttributionNotice testId="admin-move-card-owner-notice" />
            <Field
              htmlFor="admin-move-card-current"
              label={t("admin.boardContent.move.currentColumn")}
            >
              <Input
                id="admin-move-card-current"
                data-testid="admin-move-card-current"
                value={movingFromColumn?.title ?? ""}
                disabled
              />
            </Field>
            <Field
              htmlFor="admin-move-card-target"
              label={t("admin.boardContent.move.targetColumn")}
            >
              <SelectField
                id="admin-move-card-target"
                testId="admin-move-card-target"
                value={movingCard?.targetColumnId ?? ""}
                options={moveTargets.map((column) => ({
                  value: column.id,
                  label: column.title,
                }))}
                onChange={(value) =>
                  setMovingCard((current) =>
                    current === null
                      ? current
                      : { ...current, targetColumnId: value },
                  )
                }
              />
            </Field>
            <DialogFooter className="gap-2">
              <Button
                size="sm"
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setMovingCard(null)}
              >
                {t("admin.common.cancel")}
              </Button>
              <Button
                size="sm"
                type="submit"
                data-testid="admin-move-card-submit"
                disabled={
                  busy ||
                  movingCard === null ||
                  movingCard.targetColumnId === movingCard.fromColumnId
                }
              >
                {t("admin.boardContent.move.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("admin.boardContent.confirmDelete.title", {
          title: pendingDelete?.title ?? "",
        })}
        body={t("admin.boardContent.confirmDelete.body")}
        confirmLabel={t("admin.boardContent.delete")}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          const columnId = pendingDelete?.id;
          setPendingDelete(null);
          if (columnId) {
            setSelectedColumnId(null);
            void send(
              { type: "DELETE_COLUMN", columnId },
              t("admin.boardContent.toast.columnDeleted"),
            );
          }
        }}
      />
    </div>
  );
}
