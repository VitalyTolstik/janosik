import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  Check,
  ChevronDown,
  Copy,
  Link2,
  Pencil,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";

import type {
  BoardShareDto,
  BoardShareMode,
  CreateShareRequest,
  UpdateShareRequest,
} from "@janosik/shared";
import { SHARE_LIMITS, SHARE_TTL_HOURS } from "@janosik/shared";
import { api, ApiError, isApiEnabled } from "@/api/client";
import { appShareUrl } from "@/utils/app-path";
import { useToast } from "@/components/Toast";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { LazyAnimatedIcon } from "@/components/ui/lazy-animated-icon";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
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
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { usePublicSharesEnabled } from "@/hooks/use-public-shares-enabled";
import { useBoard } from "@/store/BoardContext";

/**
 * «Поделиться» dialog (TASK-58, §7.9.4): a board ADMIN mints public
 * read-only links — a frozen snapshot or a live view — with a TTL and the
 * comment/attachment flags, copies the link (or an `<iframe>` embed snippet),
 * refreshes a snapshot and revokes any link. The panel is mounted only while
 * open, so every open refetches the list (no imperative reset).
 */
/**
 * H1: the People menu composes this dialog as one of its rows, so the shell
 * can render without its own trigger and receive focus back afterwards.
 */
export function ShareDialog({
  open: openProp,
  onOpenChange,
  showTrigger = true,
  returnFocusRef,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  showTrigger?: boolean;
  returnFocusRef?: RefObject<HTMLElement>;
} = {}) {
  const { t } = useI18n();
  const { board, roleOf } = useBoard();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;
  const publicSharesEnabled = usePublicSharesEnabled();

  if (
    !isApiEnabled() ||
    !board ||
    roleOf(board.id) !== "ADMIN" ||
    publicSharesEnabled !== true
  )
    return null;

  return (
    <>
      {showTrigger ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("share.button")}
              data-testid="share-trigger"
              onClick={() => setOpen(true)}
            >
              <LazyAnimatedIcon name="external-link" size={18} aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("share.button")}</TooltipContent>
        </Tooltip>
      ) : null}
      <WorkspaceDialog
        open={open}
        onOpenChange={setOpen}
        returnFocusRef={returnFocusRef}
        title={t("share.title")}
        description={t("share.description")}
        icon={Link2}
        testId="share-workspace-panel"
        className="h-[min(800px,calc(100dvh-2rem))] max-w-lg overflow-hidden"
        contentClassName="flex h-full min-h-0 flex-col gap-3 px-4 py-3"
        fill
      >
        <SharePanel key={board.id} boardId={board.id} />
      </WorkspaceDialog>
    </>
  );
}

function shareLink(token: string): string {
  return appShareUrl(routesShare(token));
}

function routesShare(token: string): string {
  return `/s/${token}`;
}

/** Enough of a token to tell two same-named links apart in a confirm title. */
function shortShareToken(token: string): string {
  return token.length > 8 ? `${token.slice(0, 8)}…` : token;
}

type EmbedTheme = "system" | "light" | "dark";

/** Edit-mode TTL sentinel: omit `expiresAt` from PATCH and keep the deadline. */
const KEEP_EXPIRY = -1;

function buildEmbed(token: string, theme: EmbedTheme): string {
  return `<iframe src="${appShareUrl(`/s/${token}?embed=1&theme=${theme}`)}" width="100%" height="600" style="border:0" loading="lazy" title="Janosik board"></iframe>`;
}

function SharePanel({ boardId }: { boardId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const [shares, setShares] = useState<BoardShareDto[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<BoardShareDto | null>(null);
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [snapshotUnavailable, setSnapshotUnavailable] = useState(false);
  const [mode, setMode] = useState<BoardShareMode>("live");
  const [now, setNow] = useState(() => Date.now());
  const editButtons = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const registerEditButton = useCallback(
    (shareId: string, node: HTMLButtonElement | null) => {
      if (node) editButtons.current.set(shareId, node);
      else editButtons.current.delete(shareId);
    },
    [],
  );

  /** Return focus after the edit form unmounts, not while it still owns it. */
  const focusEditButton = useCallback((shareId: string) => {
    window.setTimeout(() => editButtons.current.get(shareId)?.focus(), 0);
  }, []);

  const load = useCallback(async () => {
    try {
      setShares(await api.listShares(boardId));
    } catch {
      toast.error(t("share.loadError"));
      setShares([]);
    }
  }, [boardId, toast, t]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the list lands after the await, not synchronously
    void load();
  }, [load]);

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
      <ShareForm
        key={editing?.id ?? "create"}
        busy={editing ? updating : creating}
        shares={shares}
        now={now}
        mode={mode}
        snapshotUnavailable={snapshotUnavailable}
        editing={editing}
        error={editing ? updateError : null}
        onModeChange={setMode}
        onCancel={() => {
          const shareId = editing?.id;
          setEditing(null);
          setUpdateError(null);
          if (shareId) focusEditButton(shareId);
        }}
        onCreate={async (request) => {
          setCreating(true);
          try {
            const created = await api.createShare(boardId, request);
            // A refused clipboard is not a created-and-copied success: the
            // user would walk away without the link. Keep the row (it is in
            // the list) and say exactly what failed.
            if (await copy(shareLink(created.token))) {
              toast.success(t("share.created"));
            } else {
              toast.error(t("share.copyError"));
            }
            await load();
          } catch (error) {
            if (
              error instanceof ApiError &&
              error.code === "free_snapshot_disabled"
            ) {
              setSnapshotUnavailable(true);
              return;
            }
            toast.error(
              error instanceof ApiError && error.status === 409
                ? t("share.limitReached")
                : error instanceof ApiError && error.offline
                  ? t("share.offline")
                  : t("share.actionError"),
            );
            if (error instanceof ApiError && error.status === 409) await load();
          } finally {
            setCreating(false);
          }
        }}
        onUpdate={async (request) => {
          if (!editing) return;
          const shareId = editing.id;
          setUpdating(true);
          setUpdateError(null);
          try {
            await api.updateShare(boardId, shareId, request);
            toast.success(t("share.editSaved"));
            setEditing(null);
            await load();
            focusEditButton(shareId);
          } catch (error) {
            // The form stays open with the user's values, so the error is
            // shown inline as well as in the toast (TASK-177.1).
            if (
              error instanceof ApiError &&
              error.code === "free_snapshot_disabled"
            ) {
              setSnapshotUnavailable(true);
              return;
            }
            const message =
              error instanceof ApiError && error.status === 409
                ? t("share.limitReached")
                : error instanceof ApiError && error.offline
                  ? t("share.offline")
                  : t("share.editError");
            setUpdateError(message);
            toast.error(message);
          } finally {
            setUpdating(false);
          }
        }}
      />

      <div className="space-y-2" aria-busy={shares === null}>
        <p className="text-ui-micro font-medium uppercase text-muted-foreground">
          {t("share.active")}
        </p>
        {shares === null ? (
          <SkeletonRegion
            label={t("share.loading")}
            testId="share-list-skeleton"
            delayMs={150}
          >
            <ShareListSkeleton />
          </SkeletonRegion>
        ) : !shares.some((share) => share.mode === mode) ? (
          <p className="text-ui-body text-muted-foreground">
            {t("share.empty")}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="share-list">
            {shares
              .filter((share) => share.mode === mode)
              .map((share) => (
                <ShareRow
                  key={share.id}
                  share={share}
                  boardId={boardId}
                  now={now}
                  snapshotUnavailable={snapshotUnavailable}
                  onSnapshotRefusal={() => setSnapshotUnavailable(true)}
                  onChanged={load}
                  registerEditButton={registerEditButton}
                  onEdit={(target) => {
                    setUpdateError(null);
                    setEditing(target);
                    setMode(target.mode);
                  }}
                />
              ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Two active-link rows, 76 px each — the real `ShareRow` rhythm. */
function ShareListSkeleton() {
  return (
    <div className="space-y-2" aria-hidden="true">
      {[0, 1].map((index) => (
        <div key={index} className="h-[76px] space-y-2 rounded-md border p-2">
          <div className="flex items-center gap-2">
            <Skeleton width={48} height={16} className="rounded" />
            <Skeleton width={120} height={12} />
            <div className="ml-auto flex items-center gap-1">
              <Skeleton width={24} height={24} className="rounded-md" />
              <Skeleton width={24} height={24} className="rounded-md" />
            </div>
          </div>
          <Skeleton width={180} height={10} />
          <Skeleton width={140} height={10} />
        </div>
      ))}
    </div>
  );
}

function ShareRow({
  share,
  boardId,
  onChanged,
  onEdit,
  registerEditButton,
  now,
  snapshotUnavailable,
  onSnapshotRefusal,
}: {
  share: BoardShareDto;
  boardId: string;
  onChanged: () => Promise<void>;
  onEdit: (share: BoardShareDto) => void;
  registerEditButton: (shareId: string, node: HTMLButtonElement | null) => void;
  now: number;
  snapshotUnavailable: boolean;
  onSnapshotRefusal: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const revoked = share.revokedAt !== null;
  const expired = share.expiresAt !== null && share.expiresAt <= now;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const shareLabel = share.title?.trim()
    ? `${share.title} (${shortShareToken(share.token)})`
    : `/s/${share.token}`;

  const revoke = async () => {
    try {
      await api.revokeShare(boardId, share.id);
      toast.success(t("share.revokeDone"));
      await onChanged();
    } catch {
      toast.error(t("share.actionError"));
    }
  };

  return (
    <li
      className="space-y-2 rounded-md border p-2 text-ui-body"
      data-testid="share-row"
    >
      <div className="flex items-center gap-2">
        <span className="rounded bg-muted px-1.5 py-0.5 text-ui-meta font-medium">
          {share.mode === "live"
            ? t("share.mode.live")
            : t("share.mode.snapshot")}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-ui-meta text-muted-foreground">
          /s/{share.token}
        </span>
        {revoked || expired ? (
          <span className="text-ui-label text-(--agent-tone-danger)">
            {revoked ? t("share.revoked") : t("share.expired")}
          </span>
        ) : null}
        {revoked &&
          (confirmDelete ? (
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-success hover:text-success"
                aria-label={t("share.deleteConfirm")}
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await api.deleteRevokedShare(boardId, share.id);
                    await onChanged();
                  } catch {
                    toast.error(t("share.actionError"));
                    setDeleting(false);
                  }
                }}
              >
                <Check className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground"
                aria-label={t("share.deleteCancel")}
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-muted-foreground hover:text-destructive"
              aria-label={t("share.delete")}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          ))}
      </div>
      {share.title && (
        <p className="truncate font-medium" title={share.title}>
          {share.title}
        </p>
      )}
      <p className="text-ui-label text-muted-foreground">
        {share.expiresAt === null
          ? t("share.expiresNever")
          : t("share.expiresAt", {
              date: new Date(share.expiresAt).toLocaleString(),
            })}
      </p>

      <div className="flex flex-wrap items-center gap-1">
        {!revoked ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-ui-label"
            ref={(node) => registerEditButton(share.id, node)}
            aria-label={t("share.editAria", {
              label: share.title
                ? `${share.title} (${share.token})`
                : share.token,
            })}
            onClick={() => onEdit(share)}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden />
            {t("share.edit")}
          </Button>
        ) : null}
        {!revoked && !expired ? (
          <>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-ui-label"
              onClick={async () => {
                if (await copy(shareLink(share.token))) {
                  toast.success(t("share.copied"));
                } else {
                  toast.error(t("share.copyError"));
                }
              }}
            >
              <Copy className="h-3.5 w-3.5" aria-hidden />
              {t("share.copy")}
            </Button>
            <EmbedPicker token={share.token} />
            {share.mode === "snapshot" && !snapshotUnavailable ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-ui-label"
                onClick={async () => {
                  try {
                    await api.refreshShare(boardId, share.id);
                    toast.success(t("share.refreshed"));
                    await onChanged();
                  } catch (error) {
                    if (
                      error instanceof ApiError &&
                      error.code === "free_snapshot_disabled"
                    ) {
                      onSnapshotRefusal();
                      return;
                    }
                    toast.error(t("share.actionError"));
                  }
                }}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                {t("share.refresh")}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-ui-label text-(--agent-tone-danger)"
              onClick={() => setConfirmRevoke(true)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              {t("share.revoke")}
            </Button>
          </>
        ) : null}
      </div>

      <p className="text-ui-label text-muted-foreground">
        {t("share.meta", {
          views: share.views,
          flags: [
            (share.effectiveIncludeComments ?? share.includeComments)
              ? t("share.visible.comments")
              : null,
            (share.effectiveIncludeAttachments ?? share.includeAttachments)
              ? t("share.visible.attachments")
              : null,
          ]
            .filter(Boolean)
            .join(" · "),
        })}
      </p>
      {((share.includeComments && share.effectiveIncludeComments === false) ||
        (share.includeAttachments &&
          share.effectiveIncludeAttachments === false)) && (
        <p className="text-ui-label text-muted-foreground">
          {t("share.refreshRequired")}
        </p>
      )}

      <ConfirmDialog
        presentation="inline"
        open={confirmRevoke}
        onOpenChange={setConfirmRevoke}
        title={t("share.revokeConfirmTitle", { label: shareLabel })}
        description={t("share.revokeConfirmDescription", {
          mode: t(`share.mode.${share.mode}`),
        })}
        confirmLabel={t("share.revoke")}
        destructive
        onConfirm={() => void revoke()}
      />
    </li>
  );
}

function EmbedPicker({ token }: { token: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const [theme, setTheme] = useState<EmbedTheme>("system");
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-ui-label"
        >
          <Link2 className="h-3.5 w-3.5" aria-hidden />
          {t("share.embed")}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 space-y-3 p-3">
        <div className="space-y-1">
          <p className="text-ui-body font-medium">
            {t("share.embedTheme.title")}
          </p>
          <p className="text-ui-label text-muted-foreground">
            {t("share.embedTheme.hint")}
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label={t("share.embedTheme.title")}
          className="space-y-1"
        >
          {(["system", "light", "dark"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={theme === option}
              onClick={() => setTheme(option)}
              className={cn(
                "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-ui-body hover:bg-hover",
                theme === option && "bg-muted font-medium",
              )}
            >
              {t(`share.embedTheme.${option}`)}
              {theme === option && (
                <Check className="h-4 w-4 text-primary" aria-hidden />
              )}
            </button>
          ))}
        </div>
        <Button
          size="sm"
          className="w-full gap-2"
          onClick={async () => {
            if (await copy(buildEmbed(token, theme))) {
              toast.success(t("share.embedTheme.copied"));
              setOpen(false);
            } else {
              toast.error(t("share.embedTheme.copyError"));
            }
          }}
        >
          <Copy className="h-3.5 w-3.5" aria-hidden />
          {t("share.embedTheme.copy")}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Link-lifetime picker: an outline trigger opening a popover of radio rows
 * with the project's check-mark idiom (BoardMembersDialog's RolePicker) —
 * a native `<select>` renders as a black browser control in the dark theme
 * and cannot be styled to match the dialog.
 *
 * In edit mode `allowKeep` adds a "keep current expiry" row so changing a
 * title or a flag never silently re-bases the deadline (TASK-177.1).
 */
function TtlPicker({
  value,
  onChange,
  allowKeep = false,
}: {
  value: number;
  onChange: (value: number) => void;
  allowKeep?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const label = (hours: number) =>
    hours === KEEP_EXPIRY
      ? t("share.ttl.keep")
      : hours === 0
        ? t("share.ttl.never")
        : t("share.ttl.hours", { count: hours });
  const options = allowKeep
    ? [KEEP_EXPIRY, 0, ...SHARE_TTL_HOURS]
    : [0, ...SHARE_TTL_HOURS];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          aria-label={`${t("share.ttl.label")} ${label(value)}`}
          data-testid="share-ttl"
          className="h-8 min-w-[5.5rem] justify-between gap-1.5 px-2 font-normal max-lg:min-h-11"
        >
          {label(value)}
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-40 p-1">
        <div role="radiogroup" aria-label={t("share.ttl.label")}>
          {options.map((hours) => (
            <button
              key={hours}
              type="button"
              role="radio"
              aria-checked={hours === value}
              data-testid="share-ttl-option"
              onClick={() => {
                setOpen(false);
                onChange(hours);
              }}
              className={cn(
                "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-ui-body transition-colors hover:bg-hover",
                hours === value
                  ? "font-medium text-foreground"
                  : "text-foreground/90",
              )}
            >
              {label(hours)}
              {hours === value && (
                <Check className="h-3.5 w-3.5 text-primary" />
              )}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Create and edit share form (TASK-58, TASK-177.1). Edit mode locks the
 * mode/token (they live in the URL and on the public page), seeds the form
 * from the row and PATCHes only the mutable fields. A privacy change on a
 * live link goes through a confirmation before the request.
 */
function ShareForm({
  busy,
  shares,
  now,
  mode,
  snapshotUnavailable,
  editing,
  error,
  onModeChange,
  onCancel,
  onCreate,
  onUpdate,
}: {
  busy: boolean;
  shares: BoardShareDto[] | null;
  now: number;
  mode: BoardShareMode;
  snapshotUnavailable: boolean;
  editing: BoardShareDto | null;
  error: string | null;
  onModeChange: (mode: BoardShareMode) => void;
  onCancel: () => void;
  onCreate: (request: CreateShareRequest) => Promise<void>;
  onUpdate: (request: UpdateShareRequest) => Promise<void>;
}) {
  const { t } = useI18n();
  const titleInput = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(editing?.title ?? "");
  const [includeComments, setIncludeComments] = useState<boolean>(
    editing
      ? editing.includeComments
      : mode === "snapshot"
        ? SHARE_LIMITS.defaultIncludeCommentsSnapshot
        : SHARE_LIMITS.defaultIncludeCommentsLive,
  );
  const [includeAttachments, setIncludeAttachments] = useState(
    editing ? editing.includeAttachments : false,
  );
  const [ttlHours, setTtlHours] = useState<number>(
    editing
      ? editing.expiresAt === null
        ? 0
        : KEEP_EXPIRY
      : SHARE_TTL_HOURS[1],
  );
  const [ttlTouched, setTtlTouched] = useState(false);
  const [pendingUpdate, setPendingUpdate] = useState<UpdateShareRequest | null>(
    null,
  );
  const confirming = pendingUpdate !== null;
  const snapshotBlocked =
    !editing && mode === "snapshot" && snapshotUnavailable;

  useEffect(() => {
    if (editing) titleInput.current?.focus();
  }, [editing]);

  const active = (shares ?? []).filter(
    (share) =>
      !share.revokedAt && (share.expiresAt === null || share.expiresAt > now),
  );
  const count = active.filter((share) => share.mode === mode).length;
  const limit = SHARE_LIMITS.activePerBoard[mode];
  const similar = editing
    ? undefined
    : active.find(
        (share) =>
          share.mode === mode &&
          (share.title ?? "") === title.trim() &&
          share.includeComments === includeComments &&
          share.includeAttachments === includeAttachments &&
          (ttlHours === 0
            ? share.expiresAt === null
            : share.expiresAt !== null &&
              Math.abs(
                share.expiresAt - share.createdAt - ttlHours * 3_600_000,
              ) < 60_000),
      );

  const submit = () => {
    if (busy || confirming || snapshotBlocked) return;
    if (editing) {
      const request: UpdateShareRequest = {
        title: title.trim() === "" ? null : title.trim(),
        includeComments,
        includeAttachments,
      };
      if (ttlTouched && ttlHours !== KEEP_EXPIRY) {
        request.expiresAt = expiryFromTtl(ttlHours);
      }
      const flagsChanged =
        includeComments !== editing.includeComments ||
        includeAttachments !== editing.includeAttachments;
      const liveLink = editing.mode === "live" && editing.revokedAt === null;
      // A public live link exposes the board immediately; a snapshot keeps
      // its frozen content until the owner refreshes it (TASK-177.1).
      if (liveLink && flagsChanged) {
        setPendingUpdate(request);
        return;
      }
      void onUpdate(request);
      return;
    }
    void onCreate({
      mode,
      ...(title.trim() !== "" ? { title: title.trim() } : {}),
      includeComments,
      includeAttachments,
      expiresAt: expiryFromTtl(ttlHours),
    });
  };

  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-3">
      {editing ? (
        <>
          <div className="space-y-1">
            <p className="text-ui-body font-medium">{t("share.editTitle")}</p>
            <p className="text-ui-label text-muted-foreground">
              {t("share.editImmutable")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-muted px-1.5 py-0.5 text-ui-meta font-medium">
              {t(`share.mode.${editing.mode}`)}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-ui-meta text-muted-foreground">
              /s/{editing.token}
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="flex gap-2">
            {(["live", "snapshot"] as const).map((option) => (
              <Button
                key={option}
                type="button"
                variant={mode === option ? "default" : "outline"}
                size="sm"
                className={cn(
                  "flex-1 max-lg:min-h-11",
                  mode === option && "bg-action-primary hover:bg-[#1d4ed8]",
                )}
                data-testid={`share-mode-${option}`}
                aria-pressed={mode === option}
                onClick={() => {
                  if (option === mode) return;
                  setIncludeComments(
                    option === "live"
                      ? SHARE_LIMITS.defaultIncludeCommentsLive
                      : SHARE_LIMITS.defaultIncludeCommentsSnapshot,
                  );
                  onModeChange(option);
                }}
              >
                {t(`share.mode.${option}`)}
              </Button>
            ))}
          </div>
          <p className="text-ui-label text-muted-foreground">
            {mode === "live"
              ? t("share.mode.liveHint")
              : t("share.mode.snapshotHint")}
          </p>
          <p className="text-ui-label text-muted-foreground">
            {t("share.count", { count, limit })}
          </p>
        </>
      )}

      <fieldset disabled={confirming} className="min-w-0 space-y-3">
        <Input
          ref={titleInput}
          value={title}
          maxLength={SHARE_LIMITS.titleMax}
          aria-label={t("share.titlePlaceholder")}
          placeholder={t("share.titlePlaceholder")}
          onChange={(event) => setTitle(event.target.value)}
        />

        <div className="flex flex-wrap items-center gap-4 text-ui-body">
          <label className="flex items-center gap-2 max-lg:min-h-11">
            <Checkbox
              checked={includeComments}
              onCheckedChange={setIncludeComments}
              aria-label={t("share.flag.comments")}
            />
            {t("share.flag.comments")}
          </label>
          <label className="flex items-center gap-2 max-lg:min-h-11">
            <Checkbox
              checked={includeAttachments}
              onCheckedChange={setIncludeAttachments}
              aria-label={t("share.flag.attachments")}
            />
            {t("share.flag.attachments")}
          </label>
        </div>

        <div className="flex items-center justify-between gap-2 text-ui-body">
          <span className="text-muted-foreground">{t("share.ttl.label")}</span>
          <TtlPicker
            value={ttlHours}
            allowKeep={editing !== null && editing.expiresAt !== null}
            onChange={(hours) => {
              setTtlHours(hours);
              setTtlTouched(true);
            }}
          />
        </div>
      </fieldset>

      {similar && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-2 text-ui-label text-(--chip-warning)">
          {t(mode === "snapshot" ? "share.similarSnapshot" : "share.similar")}
        </p>
      )}
      {!editing && count >= limit && (
        <p className="text-ui-label text-destructive">
          {t("share.limitReached")}
        </p>
      )}
      {editing && error ? (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-ui-label text-destructive"
        >
          {error}
        </p>
      ) : null}
      {snapshotUnavailable ? (
        <p role="alert" className="text-ui-label text-destructive">
          {snapshotBlocked
            ? t("share.snapshotUnavailable")
            : t("share.snapshotRefreshUnavailable")}
        </p>
      ) : null}

      <div className="flex gap-2">
        {editing ? (
          <Button
            type="button"
            variant="outline"
            className="flex-1"
            disabled={busy || confirming}
            onClick={onCancel}
          >
            {t("common.cancel")}
          </Button>
        ) : null}
        {!snapshotBlocked && (
          <Button
            type="button"
            className={cn(
              "bg-action-primary hover:bg-[#1d4ed8] aria-disabled:opacity-50 max-lg:min-h-11",
              editing ? "flex-1 gap-1.5" : "w-full gap-1.5",
            )}
            disabled={busy || shares === null || (!editing && count >= limit)}
            aria-disabled={confirming || undefined}
            data-testid={editing ? "share-save" : "share-create"}
            onClick={submit}
          >
            <Check className="h-4 w-4" aria-hidden />
            {editing
              ? t("share.editSave")
              : similar
                ? t("share.createAnother")
                : t("share.create")}
          </Button>
        )}
      </div>

      <ConfirmDialog
        presentation="inline"
        open={confirming}
        onOpenChange={(open) => {
          if (!open) setPendingUpdate(null);
        }}
        title={t("share.editPrivacyTitle")}
        description={t("share.editPrivacyDescription")}
        confirmLabel={t("share.editPrivacyConfirm")}
        onConfirm={() => {
          if (pendingUpdate) void onUpdate(pendingUpdate);
        }}
      />
    </div>
  );
}

function expiryFromTtl(hours: number): string | null {
  return hours === 0
    ? null
    : new Date(Date.now() + hours * 3_600_000).toISOString();
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
