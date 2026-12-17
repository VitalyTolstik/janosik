import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ArchiveRestore,
  FileText,
  Loader2,
  MessageSquare,
  RotateCcw,
  Rows3,
  StickyNote,
} from "lucide-react";
import {
  LIMITS,
  type DeletedBoardItemDto,
  type DeletedBoardItemsDto,
  type DeletedItemType,
} from "@janosik/shared";
import { ApiError, api } from "@/api/client";
import { useQuotaFeedback } from "@/components/ui/use-quota-feedback";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate, useHour12, useI18n, type MessageKey } from "@/i18n";

const TYPE_ORDER: DeletedItemType[] = [
  "cards",
  "columns",
  "comments",
  "attachments",
];

const TYPE_ICON = {
  cards: StickyNote,
  columns: Rows3,
  comments: MessageSquare,
  attachments: FileText,
} satisfies Record<DeletedItemType, typeof StickyNote>;

interface RecentlyDeletedDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  boardId?: string;
  /** Data & backups trigger, so closing returns focus there. */
  returnFocusRef?: RefObject<HTMLElement>;
}

/**
 * TASK-177.7 — "Recently deleted" (G-15).
 *
 * The board's soft-deleted cards, columns, comments and files, newest first.
 * Restoring is available to board ADMIN/MEMBER while the operator retention
 * window is open; the server re-checks that window under the board lock, so a
 * stale dialog cannot resurrect a purged row. True purge remains the
 * maintenance sweep's job and is not exposed here.
 */
export function RecentlyDeletedDialog({
  open,
  onOpenChange,
  boardId,
  returnFocusRef,
}: RecentlyDeletedDialogProps) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const { t } = useI18n();
  const workspace = useOptionalWorkspacePanel();
  if (workspace) {
    return (
      <WorkspaceDialog
        open={open}
        onOpenChange={onOpenChange}
        returnFocusRef={returnFocusRef}
        title={t("deleted.title")}
        icon={ArchiveRestore}
        testId="deleted-workspace-panel"
      >
        {boardId !== undefined ? (
          <RecentlyDeletedContent
            key={boardId}
            boardId={boardId}
            titleRef={titleRef}
            embedded
          />
        ) : null}
      </WorkspaceDialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-1.5rem)] flex-col sm:max-w-2xl"
        // Focus the title ourselves so an immediate Escape reaches the
        // dialog, and return focus to the Data menu trigger on close (the
        // Radix menu item that opened us has unmounted by then).
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef?.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        {boardId === undefined ? null : (
          <RecentlyDeletedContent boardId={boardId} titleRef={titleRef} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function RecentlyDeletedContent({
  boardId,
  titleRef,
  embedded = false,
}: {
  boardId: string;
  titleRef: RefObject<HTMLHeadingElement>;
  embedded?: boolean;
}) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const toast = useToast();
  const aliveRef = useRef(true);
  const listRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  // "first"/"title" or a `type:id` key to focus once the refetched list has
  // rendered. Restore and retry are async, so focus is applied after data.
  const pendingFocusRef = useRef<string | null>(null);
  const [data, setData] = useState<DeletedBoardItemsDto | null>(null);
  const [error, setError] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const feedback = useQuotaFeedback();
  const [refusedKey, setRefusedKey] = useState<string>();

  const load = useCallback(async () => {
    try {
      const next = await api.listDeleted(boardId);
      if (!aliveRef.current) return;
      setData(next);
      setError(false);
    } catch {
      if (aliveRef.current) setError(true);
    }
  }, [boardId]);

  const retry = () => {
    setError(false);
    pendingFocusRef.current = "first";
    void load();
  };

  useEffect(() => {
    aliveRef.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the page lands after the await, not synchronously
    void load();
    return () => {
      aliveRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    // TASK-177.7: data can commit while the restore request's `finally` has
    // not cleared `busyKey` yet. Every restore button is disabled until then,
    // so focusing here would silently no-op and drop the pending target.
    // Wait for both the fresh page and an enabled row before applying focus.
    if (data === null || busyKey !== null) return;
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    const root = listRef.current;
    let target: HTMLButtonElement | null = null;
    if (root !== null && pending !== "title") {
      const buttons = Array.from(
        root.querySelectorAll<HTMLButtonElement>(
          '[data-testid="deleted-restore"]',
        ),
      );
      target =
        pending === "first"
          ? (buttons[0] ?? null)
          : (buttons.find((button) => button.dataset.deletedKey === pending) ??
            null);
    }
    (target ?? titleRef.current)?.focus();
  }, [data, busyKey, titleRef]);

  useEffect(() => {
    if (error) retryRef.current?.focus();
  }, [error]);

  const restore = async (item: DeletedBoardItemDto) => {
    const key = `${item.type}:${item.id}`;
    const all = TYPE_ORDER.flatMap((type) =>
      (data?.items ?? []).filter((row) => row.type === type),
    );
    const index = all.findIndex(
      (row) => row.type === item.type && row.id === item.id,
    );
    const next = all[index + 1] ?? all[index - 1];
    const nextFocus = next === undefined ? "title" : `${next.type}:${next.id}`;
    setBusyKey(key);
    feedback.clear();
    setRefusedKey(undefined);
    try {
      await api.restoreDeleted(boardId, item.type, item.id);
      if (!aliveRef.current) return;
      toast.success(t("deleted.restored"));
      // Refetch, so a restored comment/file can surface newly eligible rows
      // instead of only removing the restored one locally.
      pendingFocusRef.current = nextFocus;
      await load();
    } catch (cause) {
      if (!aliveRef.current) return;
      if (feedback.report(cause)) {
        setRefusedKey(key);
        pendingFocusRef.current = key;
        return;
      }
      if (
        cause instanceof ApiError &&
        (cause.status === 410 || cause.status === 404)
      ) {
        const message = t(
          cause.status === 410 ? "deleted.expired" : "deleted.stale",
        );
        toast.error(message);
        pendingFocusRef.current = nextFocus;
        await load();
      } else if (cause instanceof ApiError && cause.code === "column_deleted") {
        toast.error(t("deleted.restoreColumnFirst"));
      } else if (
        cause instanceof ApiError &&
        cause.code === "attachment_limit"
      ) {
        toast.error(
          t("deleted.attachmentLimit", { limit: LIMITS.attachmentsPerCard }),
        );
      } else {
        toast.error(t("deleted.restoreError"));
      }
    } finally {
      if (aliveRef.current) setBusyKey(null);
    }
  };

  const sections = TYPE_ORDER.map((type) => ({
    type,
    items: (data?.items ?? []).filter((item) => item.type === type),
  })).filter((section) => section.items.length > 0);

  const Title = embedded ? "h3" : DialogTitle;
  const Description = embedded ? "p" : DialogDescription;
  return (
    <>
      <DialogHeader>
        <Title
          ref={titleRef}
          tabIndex={-1}
          className={embedded ? "sr-only" : "focus:outline-none"}
        >
          {t("deleted.title")}
        </Title>
        <Description className="text-ui-body text-muted-foreground">
          {error
            ? t("deleted.unavailable")
            : data === null
              ? t("deleted.loading")
              : t("deleted.description", { days: data.retentionDays })}
        </Description>
      </DialogHeader>

      <span role="status" aria-live="polite" className="sr-only">
        {busyKey === null ? "" : t("deleted.restoring")}
      </span>

      <div
        ref={listRef}
        className={
          embedded ? "mt-3" : "-mx-6 min-h-0 flex-1 overflow-y-auto px-6"
        }
        data-testid="deleted-list"
        aria-busy={data === null || busyKey !== null}
      >
        {error ? (
          <div className="flex flex-col items-center gap-3 py-10 text-center">
            <p className="text-ui-body text-muted-foreground">
              {t("deleted.loadError")}
            </p>
            <Button
              ref={retryRef}
              variant="outline"
              className="max-lg:h-11"
              onClick={retry}
            >
              <RotateCcw className="h-4 w-4" />
              {t("deleted.retry")}
            </Button>
          </div>
        ) : data === null ? (
          <div className="space-y-3 py-2" aria-busy="true">
            {[0, 1, 2].map((row) => (
              <div
                key={row}
                className="flex items-center gap-3 rounded-lg border border-border/60 p-3"
              >
                <Skeleton width={32} height={32} />
                <div className="flex-1 space-y-2">
                  <Skeleton width="45%" height={12} />
                  <Skeleton width="30%" height={10} />
                </div>
              </div>
            ))}
          </div>
        ) : sections.length === 0 ? (
          <p className="flex h-full items-center justify-center py-10 text-center text-ui-body text-muted-foreground">
            {t("deleted.empty")}
          </p>
        ) : (
          <>
            {sections.map(({ type, items }) => {
              const Icon = TYPE_ICON[type];
              return (
                <section key={type} className="pb-2">
                  <h3 className="sticky top-0 z-10 flex items-center gap-1.5 bg-background/95 px-1 py-2 text-ui-micro font-semibold uppercase tracking-wide text-muted-foreground backdrop-blur">
                    <Icon className="h-3.5 w-3.5" aria-hidden />
                    {t(`deleted.type.${type}`)}
                    <span className="tabular-nums">· {items.length}</span>
                  </h3>
                  <ul className="divide-y divide-border/60">
                    {items.map((item) => {
                      const key = `${item.type}:${item.id}`;
                      const meta = rowMeta(item, t, lang, hour12);
                      return (
                        <li
                          key={key}
                          data-testid="deleted-row"
                          className="flex items-center gap-3 px-1.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <p
                              className="truncate text-ui-body text-foreground/90"
                              title={item.title}
                            >
                              {item.title || t("deleted.untitled")}
                            </p>
                            <p className="mt-0.5 truncate text-ui-meta text-muted-foreground">
                              {meta}
                            </p>
                            {refusedKey === key ? feedback.alert : null}
                          </div>
                          <Button
                            variant="outline"
                            size="sm"
                            className="max-lg:h-11 shrink-0"
                            data-testid="deleted-restore"
                            data-deleted-key={key}
                            aria-describedby={
                              refusedKey === key
                                ? feedback.describedBy
                                : undefined
                            }
                            aria-label={t("deleted.restoreItem", {
                              title: item.title || t("deleted.untitled"),
                            })}
                            aria-busy={busyKey === key}
                            disabled={busyKey !== null}
                            onClick={() => void restore(item)}
                          >
                            {busyKey === key ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <ArchiveRestore className="h-3.5 w-3.5" />
                            )}
                            {t("deleted.restore")}
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
            {data.truncated ? (
              <p className="px-1 py-2 text-ui-label text-muted-foreground">
                {t("deleted.truncated", { limit: data.limit })}
              </p>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}

function rowMeta(
  item: DeletedBoardItemDto,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  lang: string,
  hour12: boolean,
): string {
  const parts = [
    item.columnTitle !== undefined
      ? t("deleted.inColumn", { title: item.columnTitle })
      : item.cardTitle !== undefined
        ? t("deleted.inCard", { title: item.cardTitle })
        : null,
    item.authorName ? t("deleted.byAuthor", { name: item.authorName }) : null,
    item.sizeBytes !== undefined ? formatSize(item.sizeBytes, t) : null,
    t("deleted.deletedAt", { date: formatDate(item.deletedAt, lang, hour12) }),
  ].filter((part): part is string => part !== null);
  return parts.join(" · ");
}

function formatSize(
  bytes: number,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  if (bytes >= 1024 * 1024) {
    return t("deleted.sizeMb", {
      value: (bytes / (1024 * 1024)).toFixed(1),
    });
  }
  return t("deleted.sizeKb", {
    value: Math.max(1, Math.round(bytes / 1024)),
  });
}
