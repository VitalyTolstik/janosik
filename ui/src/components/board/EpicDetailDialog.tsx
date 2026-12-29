import {
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  ChevronRight,
  Copy,
  Ellipsis,
  Layers,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  UserRound,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LIMITS,
  workflowDoneColumnIds,
  type Board,
  type BoardMemberDto,
  type Card,
  type Epic,
} from "@janosik/shared";

import { useToast } from "@/components/Toast";
import { copyText } from "@/utils/clipboard";
import { localTransport } from "@/utils/transport-readiness";
import { api, isApiEnabled } from "@/api/client";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  EpicForm,
  EpicSubtaskForm,
  type EpicFormValues,
} from "@/components/board/EpicForm";
import { CardReference } from "@/components/board/CardReference";
import { EpicLabelChips } from "@/components/board/EpicLabelChips";
import { BOARD_ADD_BUTTON } from "@/components/board/board-add-button-styles";
import { EPIC_THEME } from "@/components/board/epic-theme";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import {
  useWorkspaceScroll,
  type WorkspaceScrollPositions,
} from "@/components/workspace/use-workspace-scroll";
import { useCardLabels } from "@/hooks/use-card-labels";
import { formatDateOnly, useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { useBoardActions, type CardSubmission } from "@/store/BoardContext";
import { useBoardMember } from "@/store/board-live";
import { cardById } from "@/store/read-model";
import { cardHref, shouldLeaveToBrowser } from "@/utils/card-nav";
import { userLabel } from "@/utils/avatar";
import type { BacklogEpic } from "@/utils/backlog-rows";

// The card detail uses the same lazy MDX viewer; keep the editor out of the
// board's main chunk until an epic description is actually rendered.
const DescriptionEditor = lazy(() =>
  import("@/components/editor/DescriptionEditor").then((m) => ({
    default: m.DescriptionEditor,
  })),
);

export type EpicConfirmKind = "complete" | "delete";

/** A tile menu can ask an already-open detail panel to show its confirmation. */
export interface EpicDetailPrompt {
  epicId: string;
  kind: EpicConfirmKind;
  nonce: number;
}

/**
 * A child card is a routed screen, so the epic panel unmounts while the card
 * is open. Keep the reader's place per history entry so a second visit to
 * the same epic cannot overwrite the first visit's position.
 */
const EPIC_PANEL_STATE_LIMIT = 50;
const epicPanelExpanded = new Map<string, Record<string, boolean>>();
const epicPanelScroll: WorkspaceScrollPositions = new Map();

function rememberEpicPanelExpanded(
  key: string,
  expandedGroups: Record<string, boolean>,
) {
  epicPanelExpanded.set(key, expandedGroups);
  if (epicPanelExpanded.size > EPIC_PANEL_STATE_LIMIT) {
    const oldest = epicPanelExpanded.keys().next();
    if (!oldest.done) epicPanelExpanded.delete(oldest.value);
  }
}

interface EpicDetailDialogProps {
  board: Board;
  entry: BacklogEpic;
  members: BoardMemberDto[];
  open: boolean;
  readOnly: boolean;
  /** The shared right workspace panel (RP-07) instead of the centered modal. */
  surface?: "dialog" | "panel";
  /** Open straight into the edit form (the tile menu's "Edit epic"). */
  initialEditing?: boolean;
  initialSubtask?: { title: string; message: string };
  onDraftHandled?: () => void;
  /** Open straight into an inline complete/delete confirmation. */
  prompt?: EpicDetailPrompt | null;
  onPromptHandled?: () => void;
  onReturnFocus: () => void;
  onOpenChange: (open: boolean) => void;
  onCopyLink: (epicId: string) => Promise<boolean>;
  onCardOpen: (cardId: string) => void;
  historyKey: string;
  returnCardId?: string;
  onAddSubtask: (epicId: string, title: string) => CardSubmission | void;
  onRequestComplete: (epicId: string) => void;
  onRequestReopen: (epicId: string) => void;
  onRequestDelete: (epicId: string) => void;
  onSave: (epicId: string, values: EpicFormValues) => Promise<boolean>;
  /** Panel-only direct actions after the inline confirmation. */
  onConfirmComplete?: (epicId: string) => void;
  onConfirmDelete?: (epicId: string) => void;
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
  returnFocus,
}: {
  card: Card;
  board: Board;
  onOpen: (id: string) => void;
  returnFocus: boolean;
}) {
  const { t, lang } = useI18n();
  return (
    <li className="@container/epic-child">
      <a
        href={cardHref(board.id, card.id)}
        onClick={(event) => {
          if (shouldLeaveToBrowser(event)) return;
          event.preventDefault();
          onOpen(card.id);
        }}
        className="grid min-h-9 w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 rounded-md @min-[25rem]/epic-child:flex px-2 py-1.5 text-left text-ui-body hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
        data-testid="epic-detail-child"
        data-workspace-initial-focus={returnFocus ? "" : undefined}
      >
        <ArrowUpRight
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
        <CardReference issueKey={card.issueKey} title={card.title} />
        {card.dueDate !== undefined ? (
          <span className="col-start-2 shrink-0 whitespace-nowrap text-ui-micro text-muted-foreground">
            {t("epic.due", { date: formatDateOnly(card.dueDate, lang) })}
          </span>
        ) : null}
      </a>
    </li>
  );
}

/**
 * Epic detail groups subtasks by their real board columns. The description is
 * fetched lazily through `GET /boards/:id/epics/:epicId` when the summary
 * did not carry it (server mode); local boards already have it.
 *
 * The same content backs the legacy dialog and the RP-07 workspace panel.
 */
export function EpicDetailDialog({
  board,
  entry,
  members,
  open,
  readOnly,
  surface = "dialog",
  initialEditing = false,
  initialSubtask,
  onDraftHandled,
  prompt = null,
  onPromptHandled,
  onReturnFocus,
  onOpenChange,
  onCopyLink,
  onCardOpen,
  historyKey: panelStateKey,
  returnCardId,
  onAddSubtask,
  onRequestComplete,
  onRequestReopen,
  onRequestDelete,
  onSave,
  onConfirmComplete,
  onConfirmDelete,
}: EpicDetailDialogProps) {
  const { t, tp, lang } = useI18n();
  const inPanel = surface === "panel";
  const { epic, code, done, total } = entry;
  const openCount = Math.max(0, total - done);
  const owner = useBoardMember(board.id, epic.ownerId);
  const { hydrateEpic } = useBoardActions();
  const bodyId = useId();
  const confirmTitleId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const workspace = useOptionalWorkspacePanel();
  useWorkspaceScroll(
    scrollRef,
    panelStateKey,
    epicPanelScroll,
    undefined,
    workspace?.outlet,
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLButtonElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const confirmFocusPending = useRef(false);
  const openingCard = useRef(false);
  const handledPrompt = useRef<number | null>(null);
  const toast = useToast();
  const [copyResult, setCopyResult] = useState<string>();
  const [editing, setEditing] = useState(initialEditing);
  const [adding, setAdding] = useState(!!initialSubtask);
  useEffect(() => {
    if (initialSubtask) onDraftHandled?.();
  }, [initialSubtask, onDraftHandled]);
  const [confirm, setConfirm] = useState<EpicConfirmKind | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
    () => (inPanel ? { ...(epicPanelExpanded.get(panelStateKey) ?? {}) } : {}),
  );
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [remote, setRemote] = useState<{
    epicId: string;
    text?: string;
    status: "loading" | "ready" | "error";
  }>({ epicId: epic.id, status: "loading" });

  useEffect(() => {
    if (!inPanel) return;
    rememberEpicPanelExpanded(panelStateKey, expandedGroups);
  }, [expandedGroups, inPanel, panelStateKey]);

  useEffect(() => {
    if (epic.description !== undefined || !open || !isApiEnabled()) return;
    let alive = true;
    api.getBoardEpicDetail(board.id, epic.id).then(
      (detail) => {
        if (!alive) return;
        // Keep the full body in the board store: a later UPDATE_EPIC's
        // inverse needs the previous description, and the summary omits it.
        hydrateEpic(board.id, detail.epic);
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
  }, [board.id, epic.id, epic.description, hydrateEpic, open, reload]);

  useEffect(() => {
    if (
      prompt === null ||
      prompt.epicId !== epic.id ||
      handledPrompt.current === prompt.nonce
    )
      return;
    handledPrompt.current = prompt.nonce;
    setEditing(false);
    setConfirm(prompt.kind);
    onPromptHandled?.();
  }, [epic.id, onPromptHandled, prompt]);

  useEffect(() => {
    if (confirm === null) return;
    const frame = window.requestAnimationFrame(() =>
      confirmCancelRef.current?.focus({ preventScroll: true }),
    );
    return () => window.cancelAnimationFrame(frame);
  }, [confirm]);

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

  const groups = entry.columns;
  const backlogId = board.columns[0]?.id;
  const doneColumns = useMemo(
    () => new Set(workflowDoneColumnIds(board)),
    [board],
  );
  const defaultGroupId =
    groups.find(({ id }) => id !== backlogId && !doneColumns.has(id))?.id ??
    groups[0]?.id;
  const resolveLabels = useCardLabels(board.labels);
  const labels = resolveLabels(entry.labelIds);
  const addDisabled =
    backlogId === undefined ||
    (board.columns[0]?.cardIds.length ?? 0) >= LIMITS.cardsPerColumn;

  const openChildCard = (cardId: string) => {
    openingCard.current = true;
    const scroll = scrollRef.current;
    if (scroll) {
      epicPanelScroll.get(panelStateKey)?.set("self", {
        left: scroll.scrollLeft,
        top: scroll.scrollTop,
      });
    }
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

  const restoreActionsFocus = () => {
    window.requestAnimationFrame(() =>
      actionsRef.current?.focus({ preventScroll: true }),
    );
  };

  const requestConfirm = (kind: EpicConfirmKind) => {
    if (!inPanel) {
      if (kind === "delete") onRequestDelete(epic.id);
      else onRequestComplete(epic.id);
      return;
    }
    confirmFocusPending.current = true;
    setConfirm(kind);
  };

  const resolveConfirm = () => {
    if (confirm === null) return;
    const kind = confirm;
    setConfirm(null);
    if (kind === "delete") {
      if (onConfirmDelete) onConfirmDelete(epic.id);
      else onRequestDelete(epic.id);
    } else if (onConfirmComplete) {
      onConfirmComplete(epic.id);
    } else {
      onRequestComplete(epic.id);
    }
    restoreActionsFocus();
  };

  const openEdit = () => {
    setEditing(true);
  };

  const handleCopyLink = () => {
    void onCopyLink(epic.id).then((ok) =>
      setCopyResult(t(ok ? "epic.linkCopied" : "epic.linkCopyError")),
    );
  };
  const handleCopyKey = async () => {
    const ok = await copyText(code);
    const message = t(ok ? "desktop.keyCopied" : "desktop.keyCopyError");
    setCopyResult(message);
    if (ok) toast.success(message);
    else toast.error(message);
  };

  const actionsMenu =
    readOnly || editing ? null : (
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={actionsRef}
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              "max-[1025px]:size-11",
              inPanel && "mt-[3px] self-start",
              !inPanel &&
                "absolute top-3 right-12 max-sm:top-[max(1.75rem,env(safe-area-inset-top))]",
            )}
            aria-label={t("epic.actions")}
            data-testid="epic-detail-actions"
          >
            <Ellipsis aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="min-w-40"
          onCloseAutoFocus={(event) => {
            if (!inPanel || !confirmFocusPending.current) return;
            // The menu's focus restore otherwise lands on the trigger after
            // the inline confirmation already took focus.
            event.preventDefault();
            confirmFocusPending.current = false;
            confirmCancelRef.current?.focus({ preventScroll: true });
          }}
        >
          <DropdownMenuItem onSelect={handleCopyLink}>
            <Copy className="text-muted-foreground" aria-hidden />
            {t(localTransport ? "desktop.copyInternalLink" : "epic.copyLink")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={descriptionLoading || descriptionError}
            onSelect={openEdit}
            data-testid="epic-edit"
          >
            <Pencil className="text-muted-foreground" aria-hidden />
            {t("epic.editAction")}
          </DropdownMenuItem>
          {epic.status === "active" ? (
            <DropdownMenuItem
              onSelect={() => requestConfirm("complete")}
              data-testid="epic-complete"
            >
              <CheckCircle2 className="text-muted-foreground" aria-hidden />
              {t("epic.completeAction")}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              onSelect={() => onRequestReopen(epic.id)}
              data-testid="epic-reopen"
            >
              <RotateCcw className="text-muted-foreground" aria-hidden />
              {t("epic.reopen")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => requestConfirm("delete")}
            data-testid="epic-delete"
          >
            <Trash2 aria-hidden />
            {t("epic.deleteAction")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );

  const copyLink = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t(localTransport ? "desktop.copyKey" : "epic.copyLink")}
          onClick={localTransport ? handleCopyKey : handleCopyLink}
          className="size-7 shrink-0 text-muted-foreground no-hover:-my-2 no-hover:size-11"
        >
          <Copy aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">
        {t(localTransport ? "desktop.copyKey" : "epic.copyLink")}
      </TooltipContent>
    </Tooltip>
  );
  const status = (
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
  );
  const copyStatus = (
    <span role="status" className="sr-only">
      {copyResult}
    </span>
  );

  const metadata = (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-ui-label text-muted-foreground">
      {!localTransport && (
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
          ) : (
            <UserRound className="size-3.5" aria-hidden />
          )}
          {ownerName ?? t("epic.noOwner")}
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        <CalendarDays className="size-3.5" aria-hidden />
        {formatDates(epic, lang, t)}
      </span>
    </div>
  );

  const progress = (
    <>
      <div className="mt-4 flex flex-wrap justify-between gap-x-2 text-ui-label">
        <span className="text-muted-foreground">{t("epic.progressLabel")}</span>
        <span className="font-medium tabular-nums">
          {t("epic.progress", { done, total })}
        </span>
      </div>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-border"
        role="progressbar"
        aria-label={t("epic.progressLabel")}
        aria-valuenow={done}
        aria-valuemax={Math.max(1, total)}
        aria-valuetext={t("epic.progress", { done, total })}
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
      </div>
    </>
  );

  const completedWarning =
    epic.status === "completed" && openCount > 0 ? (
      <p
        role="status"
        data-testid="epic-completed-open"
        className="mb-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-ui-label text-(--chip-warning)"
      >
        {tp("epic.completedWithOpen", openCount)}
      </p>
    ) : null;

  const confirmation =
    confirm === null ? null : (
      <section
        aria-labelledby={confirmTitleId}
        data-testid="epic-confirm"
        className={cn(
          "rounded-lg border p-3",
          confirm === "delete"
            ? "border-danger/40 bg-danger/5"
            : "border-warning/40 bg-warning/10",
        )}
      >
        <h3
          id={confirmTitleId}
          className={cn(
            "text-ui-body font-semibold",
            confirm === "delete" && "text-(--chip-red)",
          )}
        >
          {confirm === "delete"
            ? t("epic.deleteTitle", { title: epic.title })
            : t("epic.completeTitle", { title: epic.title })}
        </h3>
        <p className="mt-1 text-ui-label text-muted-foreground">
          {confirm === "delete"
            ? `${tp("epic.deleteBody", total)}${
                total > done ? ` ${tp("epic.deleteOpen", total - done)}` : ""
              }`
            : openCount > 0
              ? tp("epic.completeOpen", openCount, {
                  open: openCount,
                  total,
                })
              : t("epic.completeAll")}
        </p>
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button
            ref={confirmCancelRef}
            type="button"
            variant="outline"
            className="max-lg:h-11"
            onClick={() => {
              setConfirm(null);
              restoreActionsFocus();
            }}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant={confirm === "delete" ? "destructive" : "default"}
            className="max-lg:h-11"
            data-testid="epic-confirm-action"
            onClick={resolveConfirm}
          >
            {confirm === "delete"
              ? t("epic.deleteConfirm")
              : t("epic.completeConfirm")}
          </Button>
        </div>
      </section>
    );

  const editor = editing ? (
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
    <div className="min-w-0 space-y-5">
      {description || descriptionLoading || descriptionError ? (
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
            <Suspense
              fallback={
                <div className="space-y-1.5">
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
              }
            >
              <DescriptionEditor
                // MDXEditor treats `markdown` as an initial value; remount
                // when the body changes (own edit undone, remote edit) so the
                // read-only view never shows stale markdown.
                key={`${epic.id}:${description}`}
                readOnly
                value={description}
                contentClassName="janosik-md-flush"
              />
            </Suspense>
          ) : null}
        </section>
      ) : null}
      <section aria-labelledby={bodyId + "-subtasks"}>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 id={bodyId + "-subtasks"} className="text-ui-title font-semibold">
            {t("epic.subtasksHeading")}
          </h3>
          {!readOnly ? (
            <button
              type="button"
              disabled={addDisabled}
              onClick={() => setAdding(true)}
              className={cn(
                BOARD_ADD_BUTTON,
                "bg-(--epic-surface) text-(--epic-ink) hover:bg-(--epic-track)",
              )}
              data-testid="epic-add-subtask"
            >
              <Plus aria-hidden />
              {t("epic.addSubtask")}
            </button>
          ) : null}
        </div>
        {adding && !readOnly ? (
          <div className="mb-3">
            <EpicSubtaskForm
              initial={initialSubtask}
              title={t("epic.newSubtask", { title: epic.title })}
              onSubmit={(value) => {
                if (backlogId === undefined || addDisabled) return;
                setExpandedGroups((current) => ({
                  ...current,
                  [backlogId]: true,
                }));
                return onAddSubtask(epic.id, value);
              }}
              onCancel={() => setAdding(false)}
            />
          </div>
        ) : null}
        {groups.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-ui-label text-muted-foreground">
            {t("epic.noCards")}
          </p>
        ) : (
          <div>
            {groups.map(({ id, title, cardIds }, index) => {
              const expanded = expandedGroups[id] ?? id === defaultGroupId;
              const listId = bodyId + "-column-" + index;
              return (
                <div
                  key={id}
                  className="border-t border-border"
                  data-testid="epic-column-group"
                >
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={listId}
                    onClick={() =>
                      setExpandedGroups((current) => ({
                        ...current,
                        [id]: !expanded,
                      }))
                    }
                    className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-ui-body font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
                  >
                    <ChevronRight
                      aria-hidden
                      className={cn(
                        "size-4 shrink-0 text-muted-foreground",
                        expanded && "rotate-90",
                      )}
                    />
                    <span className="min-w-0 break-words">{title}</span>
                    <span className="shrink-0 text-ui-meta text-muted-foreground tabular-nums">
                      {cardIds.length}
                    </span>
                  </button>
                  <ul id={listId} hidden={!expanded} className="pb-1 pl-3">
                    {expanded &&
                      cardIds.map((cardId) => {
                        const card = cardById(board.cards, cardId);
                        return card ? (
                          <ChildRow
                            key={cardId}
                            card={card}
                            board={board}
                            onOpen={openChildCard}
                            returnFocus={cardId === returnCardId}
                          />
                        ) : null;
                      })}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );

  const labelsSection =
    labels.length > 0 ? (
      <section aria-labelledby={`${bodyId}-labels`} className="mt-5">
        <h3
          id={`${bodyId}-labels`}
          className="mb-1 text-ui-label font-semibold text-muted-foreground"
        >
          {t("epic.labels")}
        </h3>
        <EpicLabelChips labels={labels} />
      </section>
    ) : null;

  const content = (
    <>
      {completedWarning}
      {confirmation ?? editor}
      {confirmation === null ? labelsSection : null}
    </>
  );

  const backFromLayer =
    confirm !== null
      ? () => {
          setConfirm(null);
          restoreActionsFocus();
        }
      : editing
        ? () => setEditing(false)
        : adding
          ? () => setAdding(false)
          : undefined;

  if (inPanel) {
    return (
      <WorkspacePanel
        id="epics"
        title={code}
        titleAction={copyLink}
        subtitle={board.title}
        icon={Layers}
        role="dialog"
        ariaLabel={epic.title}
        testId="epic-detail-panel"
        closeLabel={t("common.close")}
        actions={actionsMenu}
        viewKey={epic.id}
        onScrollRef={scrollRef}
        // History restores an explicit offset. Late epic hydration can remove
        // rows above the focused child and would otherwise re-anchor it.
        scrollClassName="[overflow-anchor:none]"
        onBack={backFromLayer}
        onEscape={() => {
          if (confirm !== null) {
            setConfirm(null);
            restoreActionsFocus();
            return true;
          }
          if (editing) {
            setEditing(false);
            return true;
          }
          if (adding) {
            setAdding(false);
            return true;
          }
          return false;
        }}
      >
        <div className="min-w-0" style={EPIC_THEME}>
          <h3 className="mb-2 text-ui-title font-semibold wrap-anywhere">
            {epic.title}
          </h3>
          <div className="flex min-h-7 items-center">{status}</div>
          {copyStatus}
          {metadata}
          {progress}
          <div className="mt-4 min-w-0">{content}</div>
        </div>
      </WorkspacePanel>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        style={EPIC_THEME}
        data-testid="epic-detail-dialog"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!openingCard.current) onReturnFocus();
        }}
        className="max-h-[calc(100dvh-2rem)] gap-0 overflow-hidden p-0 sm:max-w-3xl max-sm:h-dvh max-sm:w-full max-[620px]:max-h-dvh"
        closeClassName="max-sm:top-[max(1.5rem,env(safe-area-inset-top))]"
      >
        <header className="relative shrink-0 border-b border-border px-6 pt-[max(1.25rem,env(safe-area-inset-top))] pb-4 max-sm:pt-[max(2.25rem,env(safe-area-inset-top))]">
          <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-2 pr-20">
            <div className="inline-flex items-center gap-1">
              <span className="text-ui-title font-bold tracking-[-0.02em]">
                {code}
              </span>
              {copyLink}
            </div>
            {status}
            {copyStatus}
          </div>
          {actionsMenu}
          <DialogTitle className="mt-1.5 break-words text-ui-title leading-tight">
            {epic.title}
          </DialogTitle>
          <DialogDescription asChild>{metadata}</DialogDescription>
          {progress}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4">
          {content}
        </div>
      </DialogContent>
    </Dialog>
  );
}
