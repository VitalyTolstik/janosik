import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Ban,
  CirclePause,
  CirclePlay,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { type ScopePreset, type UserTokenDto } from "@janosik/shared";

import { api, ApiError } from "@/api/client";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/Toast";
import { QuotaRefusalMessage } from "@/extensions/QuotaRefusalMessage";
import { useQuotaMessage } from "@/extensions/use-quota-message";
import { formatDateOnly, useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { TokenReveal } from "./TokenReveal";

type Replacement =
  | { stage: "confirm" | "pending"; id: string; refusal?: string }
  | { stage: "reveal"; token: string };

/** TASK-166 preset labels; the preset never raises the board role. */
const SCOPE_PRESET_LABELS: Record<ScopePreset, MessageKey> = {
  observer: "account.tokens.presetObserver",
  worker: "account.tokens.presetWorker",
  reviewer: "account.tokens.presetReviewer",
  admin: "account.tokens.presetAdmin",
};

/**
 * Personal API tokens (TASK-36.1). A token is a real credential: `jnk_…`
 * authenticates the REST API exactly like a session, so the section follows
 * the security-by-design rules — the plaintext is shown once and never
 * listed, only a sha256 lives in the database, and revocation is immediate.
 *
 * RP-08: create and edit are nested views of the account panel (`onOpenCreate`
 * / `onOpenEdit` navigate there); the section itself keeps the list and the
 * replace/revoke/delete/pause confirmations.
 */
export function ApiTokensSection({
  onOpenCreate,
  onOpenEdit,
  returnFocusTokenId,
  onReturnFocus,
}: {
  onOpenCreate: () => void;
  onOpenEdit: (tokenId: string) => void;
  returnFocusTokenId?: string | null;
  onReturnFocus?: () => void;
}) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const quotaMessage = useQuotaMessage();
  const [tokens, setTokens] = useState<UserTokenDto[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const latestLoad = useRef(0);
  const [revokeTarget, setRevokeTarget] = useState<UserTokenDto | null>(null);
  // JC-088: a revoked key's record can be removed once it is inert.
  const [deleteTarget, setDeleteTarget] = useState<UserTokenDto | null>(null);
  // TASK-166.3 pause controls: one token or the account-wide "stop all".
  const [pauseTarget, setPauseTarget] = useState<UserTokenDto | null>(null);
  const [stopAllOpen, setStopAllOpen] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [replacement, setReplacement] = useState<Replacement | null>(null);
  const [resumeRefusal, setResumeRefusal] = useState<string | null>(null);
  const replaceOpener = useRef<HTMLButtonElement | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const pauseKeyId = useRef<string | null>(null);
  const groupPauseButton = useRef<HTMLButtonElement>(null);
  // JC-088 focus handling: the Delete opener disappears with the row, so the
  // section heading (or the restored opener on cancel) receives focus instead.
  const tokensHeadingRef = useRef<HTMLHeadingElement>(null);
  const deleteConfirmedRef = useRef(false);
  const deleteTargetIdRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    // A slow refresh after pause/resume may still describe a key we just replaced.
    const request = ++latestLoad.current;
    try {
      const current = await api.listTokens();
      if (request !== latestLoad.current) return;
      setTokens(current);
      setLoadError(false);
    } catch {
      if (request === latestLoad.current) setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useLayoutEffect(() => {
    const opener = replaceOpener.current;
    if (replacement !== null || !opener) return;
    // On success the revoked row no longer offers Replace.
    (opener.isConnected ? opener : tokensHeadingRef.current)?.focus();
    replaceOpener.current = null;
  }, [replacement]);

  const findTokenRow = useCallback(
    (tokenId: string | null) =>
      Array.from(
        sectionRef.current?.querySelectorAll<HTMLElement>("[data-token-id]") ??
          [],
      ).find((element) => element.dataset.tokenId === tokenId),
    [],
  );
  const focusPauseKey = () => {
    const row = findTokenRow(pauseKeyId.current);
    const button = row?.querySelector<HTMLButtonElement>(
      '[data-testid="token-pause"]:enabled, [data-testid="token-resume"]:enabled',
    );
    (button ?? tokensHeadingRef.current)?.focus({ preventScroll: true });
    pauseKeyId.current = null;
  };
  useLayoutEffect(() => {
    if (!returnFocusTokenId || (tokens === null && !loadError)) return;
    const button = findTokenRow(
      returnFocusTokenId,
    )?.querySelector<HTMLButtonElement>('[data-testid="token-edit"]');
    (button ?? tokensHeadingRef.current)?.focus({ preventScroll: true });
    onReturnFocus?.();
  }, [findTokenRow, loadError, onReturnFocus, returnFocusTokenId, tokens]);

  const replace = async () => {
    if (replacement?.stage !== "confirm") return;
    setReplacement({ stage: "pending", id: replacement.id });
    try {
      const created = await api.replaceToken(replacement.id);
      setReplacement({ stage: "reveal", token: created.token });
    } catch (error) {
      const refusal = quotaMessage(error);
      if (refusal) {
        setReplacement({ stage: "confirm", id: replacement.id, refusal });
        return;
      }
      setReplacement(null);
      if (error instanceof ApiError && error.status === 429) {
        toast.error(t("account.tokens.replaceRateLimited"));
        return;
      }
      toast.error(
        error instanceof ApiError && error.code === "token_inactive"
          ? t("account.tokens.replaceInactive")
          : t("account.tokens.replaceError"),
      );
    }
    // A lost reply can follow a commit. Hide old actions until a fresh GET succeeds.
    setTokens(null);
    setLoadError(false);
    void load();
  };

  const revoke = async () => {
    if (revokeTarget === null) return;
    try {
      await api.revokeToken(revokeTarget.id);
      toast.success(t("account.tokens.revokedToast"));
      void load();
    } catch {
      toast.error(t("account.tokens.revokeError"));
    }
  };

  /**
   * Remove a revoked key from the list (JC-088). The row disappears
   * optimistically, then the server list reconciles. A failure restores the
   * captured row locally even when the follow-up list request also fails, so
   * the UI never hides a row after an unconfirmed delete. History and the
   * `token.deleted` security-audit row stay readable server-side.
   */
  const deleteRevokedToken = async (token: UserTokenDto) => {
    setTokens((current) =>
      current === null
        ? current
        : current.filter((entry) => entry.id !== token.id),
    );
    try {
      await api.deleteTokenRecord(token.id);
      toast.success(t("account.tokens.deletedToast"));
      await load();
    } catch {
      setTokens((current) => {
        if (current === null || current.some((entry) => entry.id === token.id))
          return current;
        return [...current, token].sort(
          (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
        );
      });
      toast.error(t("account.tokens.deleteError"));
      await load();
    }
  };

  const pauseToken = async (token: UserTokenDto, reason: string) => {
    setAgentBusy(true);
    try {
      await api.pauseToken(token.id, reason === "" ? undefined : reason);
      toast.success(t("account.tokens.pausedToast"));
      await load();
      setPauseTarget(null);
    } catch {
      toast.error(t("account.tokens.pauseError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const resumeToken = async (token: UserTokenDto) => {
    setAgentBusy(true);
    setResumeRefusal(null);
    try {
      await api.resumeToken(token.id);
      toast.success(t("account.tokens.resumedToast"));
      void load();
    } catch (error) {
      const refusal = quotaMessage(error);
      if (refusal) setResumeRefusal(refusal);
      else toast.error(t("account.tokens.resumeError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const pauseAll = async (reason: string) => {
    setAgentBusy(true);
    try {
      const result = await api.pauseAllTokens(
        reason === "" ? undefined : reason,
      );
      toast.success(
        t("account.tokens.stopAllDone", { count: result.affected }),
      );
      await load();
      setStopAllOpen(false);
    } catch {
      toast.error(t("account.tokens.stopAllError"));
    } finally {
      setAgentBusy(false);
    }
  };

  const resumeAll = async () => {
    setAgentBusy(true);
    setResumeRefusal(null);
    try {
      await api.resumeAllTokens();
      toast.success(t("account.tokens.stopAllResumedToast"));
      void load();
    } catch (error) {
      const refusal = quotaMessage(error);
      if (refusal) setResumeRefusal(refusal);
      else toast.error(t("account.tokens.stopAllResumeError"));
    } finally {
      setAgentBusy(false);
    }
  };

  if (replacement?.stage === "reveal") {
    return (
      <TokenReveal
        replaced
        token={replacement.token}
        onDone={() => setReplacement(null)}
      />
    );
  }

  const busy = agentBusy || replacement !== null;
  const stopAllSource =
    tokens?.find(
      (token) => token.revokedAt === null && token.stopAllPausedAt !== null,
    ) ?? null;
  const hasLiveTokens =
    tokens?.some((token) => token.revokedAt === null) ?? false;

  return (
    <section
      className="space-y-5"
      data-testid="account-tokens"
      ref={sectionRef}
      aria-busy={tokens === null && !loadError}
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem] space-y-1">
          <h3
            ref={tokensHeadingRef}
            tabIndex={-1}
            data-testid="account-tokens-heading"
            className="flex items-center gap-2 text-ui-heading font-semibold focus:outline-none"
          >
            <KeyRound className="h-4 w-4 text-primary" aria-hidden />
            {t("account.tokens.title")}
          </h3>
          <p className="text-ui-body text-muted-foreground">
            {t("account.tokens.description")}
          </p>
        </div>
        <Button
          size="sm"
          data-testid="token-create"
          disabled={replacement !== null || tokens === null}
          className="bg-action-primary hover:bg-[#1d4ed8] max-lg:min-h-11"
          onClick={onOpenCreate}
        >
          <Plus className="h-4 w-4" aria-hidden />
          {t("account.tokens.create")}
        </Button>
      </header>

      {loadError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-ui-label text-danger">
            {t("account.tokens.loadError")}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-lg:min-h-11"
            onClick={() => {
              tokensHeadingRef.current?.focus();
              setLoadError(false);
              void load();
            }}
          >
            {t("sync.retry")}
          </Button>
        </div>
      ) : null}

      {tokens !== null && hasLiveTokens ? (
        <div
          data-testid="token-stop-all-panel"
          data-paused={stopAllSource !== null ? "true" : "false"}
          className={cn(
            "flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3",
            stopAllSource !== null
              ? "border-warning/40 bg-warning/10"
              : "bg-muted/20",
          )}
        >
          <div className="min-w-0 space-y-0.5">
            <p className="flex items-center gap-1.5 text-ui-body font-medium">
              <CirclePause
                className={cn(
                  "h-4 w-4",
                  stopAllSource !== null
                    ? "text-warning"
                    : "text-muted-foreground",
                )}
                aria-hidden
              />
              {stopAllSource !== null
                ? t("account.tokens.stopAllActive")
                : t("account.tokens.stopAllTitle")}
            </p>
            <p className="text-ui-meta text-muted-foreground">
              {stopAllSource !== null
                ? stopAllSource.stopAllPausedAt !== null
                  ? t("account.tokens.stopAllSince", {
                      date: formatDateOnly(stopAllSource.stopAllPausedAt, lang),
                    })
                  : t("account.tokens.stopAllActive")
                : t("account.tokens.stopAllHint")}
            </p>
          </div>
          {stopAllSource !== null ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="token-stop-all-resume"
              ref={groupPauseButton}
              disabled={busy}
              onClick={() => void resumeAll()}
            >
              <CirclePlay className="h-4 w-4" aria-hidden />
              {t("account.tokens.stopAllResume")}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="token-stop-all"
              ref={groupPauseButton}
              disabled={busy}
              onClick={() => setStopAllOpen(true)}
            >
              <CirclePause className="h-4 w-4" aria-hidden />
              {t("account.tokens.stopAll")}
            </Button>
          )}
        </div>
      ) : null}

      {tokens === null && !loadError ? (
        <SkeletonRegion
          label={t("account.tokens.loading")}
          testId="account-tokens-skeleton"
        >
          <div className="space-y-2" aria-hidden="true">
            {Array.from({ length: 3 }, (_, index) => (
              <div
                key={index}
                className="flex h-16 items-center gap-3 rounded-lg border px-3"
              >
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton width={160} height={14} />
                  <Skeleton width={100} height={10} />
                </div>
                <Skeleton width={56} height={20} className="rounded" />
              </div>
            ))}
          </div>
        </SkeletonRegion>
      ) : null}

      {tokens !== null && tokens.length === 0 && !loadError ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-8 text-center">
          <KeyRound className="h-6 w-6 text-muted-foreground/60" aria-hidden />
          <p className="text-ui-body text-muted-foreground">
            {t("account.tokens.empty")}
          </p>
        </div>
      ) : null}

      {resumeRefusal && <QuotaRefusalMessage message={resumeRefusal} />}
      {tokens !== null && tokens.length > 0 ? (
        <ul className="divide-y rounded-lg border" data-testid="token-list">
          {tokens.map((token) => (
            <TokenRow
              key={token.id}
              token={token}
              lang={lang}
              busy={busy}
              onReplace={(opener) => {
                replaceOpener.current = opener;
                setReplacement({ stage: "confirm", id: token.id });
              }}
              replacement={
                replacement?.id === token.id ? (
                  <ReplacePrompt
                    name={token.name}
                    pending={replacement.stage === "pending"}
                    refusal={replacement.refusal}
                    onConfirm={() => void replace()}
                    onCancel={() => setReplacement(null)}
                  />
                ) : null
              }
              onPause={() => {
                pauseKeyId.current = token.id;
                setPauseTarget(token);
              }}
              onResume={() => void resumeToken(token)}
              onRevoke={() => setRevokeTarget(token)}
              onDelete={() => {
                deleteTargetIdRef.current = token.id;
                deleteConfirmedRef.current = false;
                setDeleteTarget(token);
              }}
              onEdit={() => onOpenEdit(token.id)}
            />
          ))}
        </ul>
      ) : null}

      <ConfirmDialog
        open={revokeTarget !== null}
        title={t("account.tokens.revokeConfirmTitle")}
        description={t("account.tokens.revokeConfirmDescription", {
          name: revokeTarget?.name ?? "",
        })}
        confirmLabel={t("account.tokens.revoke")}
        destructive
        onConfirm={() => void revoke()}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={t("account.tokens.deleteConfirmTitle")}
        description={t("account.tokens.deleteConfirmDescription", {
          name: deleteTarget?.name ?? "",
        })}
        confirmLabel={t("account.tokens.delete")}
        destructive
        onConfirm={() => {
          if (deleteTarget === null) return;
          deleteConfirmedRef.current = true;
          deleteTargetIdRef.current = deleteTarget.id;
          void deleteRevokedToken(deleteTarget);
        }}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onClosed={() => {
          if (deleteConfirmedRef.current) {
            tokensHeadingRef.current?.focus();
          } else {
            const id = deleteTargetIdRef.current;
            const row = [
              ...document.querySelectorAll<HTMLElement>("[data-token-id]"),
            ].find((element) => element.dataset.tokenId === id);
            row
              ?.querySelector<HTMLButtonElement>('[data-testid="token-delete"]')
              ?.focus();
          }
          deleteConfirmedRef.current = false;
        }}
      />

      <Dialog
        open={pauseTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPauseTarget(null);
        }}
      >
        <DialogContent
          className="sm:max-w-md"
          data-testid="token-pause-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusPauseKey();
          }}
        >
          {pauseTarget !== null ? (
            <PauseReasonDialogBody
              title={t("account.tokens.pauseTitle", {
                name: pauseTarget.name,
              })}
              description={t("account.tokens.pauseDescription")}
              confirmLabel={t("account.tokens.pause")}
              busy={agentBusy}
              testIdPrefix="token-pause"
              onConfirm={(reason) => void pauseToken(pauseTarget, reason)}
              onCancel={() => setPauseTarget(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={stopAllOpen}
        onOpenChange={(open) => {
          if (!open) setStopAllOpen(false);
        }}
      >
        <DialogContent
          className="sm:max-w-md"
          data-testid="stop-all-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (groupPauseButton.current ?? tokensHeadingRef.current)?.focus({
              preventScroll: true,
            });
          }}
        >
          <PauseReasonDialogBody
            title={t("account.tokens.stopAllConfirmTitle")}
            description={t("account.tokens.stopAllConfirmDescription")}
            confirmLabel={t("account.tokens.stopAll")}
            busy={agentBusy}
            testIdPrefix="stop-all"
            onConfirm={(reason) => void pauseAll(reason)}
            onCancel={() => setStopAllOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </section>
  );
}

function TokenRow({
  token,
  lang,
  busy,
  onReplace,
  replacement,
  onPause,
  onResume,
  onRevoke,
  onDelete,
  onEdit,
}: {
  token: UserTokenDto;
  lang: Parameters<typeof formatDateOnly>[1];
  busy: boolean;
  onReplace: (opener: HTMLButtonElement) => void;
  replacement: ReactNode;
  onPause: () => void;
  onResume: () => void;
  onRevoke: () => void;
  onDelete: () => void;
  onEdit: () => void;
}) {
  const { t } = useI18n();
  const expired =
    token.expiresAt !== null &&
    token.expiresAt <= Date.now() &&
    !token.revokedAt;
  const paused = token.paused && token.revokedAt === null && !expired;
  const individual = token.individualPausedAt !== null;
  const stoppedByAll =
    !individual && token.stopAllPausedAt !== null && token.revokedAt === null;
  const status: { label: string; className: string } =
    token.revokedAt !== null
      ? {
          label: t("account.tokens.revoked"),
          className: "text-muted-foreground",
        }
      : expired
        ? {
            label: t("account.tokens.expired"),
            className: "text-warning",
          }
        : paused
          ? {
              label: t("account.tokens.paused"),
              className: "text-warning",
            }
          : {
              label: t("account.tokens.active"),
              className: "text-success",
            };

  return (
    <li
      data-testid="token-row"
      data-token-id={token.id}
      data-paused={paused ? "true" : "false"}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3"
    >
      <p className="flex basis-full items-baseline gap-3 text-ui-body font-medium">
        <span className="min-w-0 flex-1 wrap-anywhere">{token.name}</span>
        <span className="flex max-w-1/2 shrink-0 flex-col items-end gap-1 text-right">
          <span
            className={cn(
              "text-ui-micro font-medium uppercase tracking-wide",
              status.className,
            )}
          >
            {status.label}
          </span>
          {paused ? (
            <span
              data-testid="token-paused-badge"
              className="rounded-full border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-ui-micro font-medium text-warning"
            >
              {stoppedByAll
                ? t("account.tokens.pausedByStopAll")
                : t("account.tokens.pausedBadge")}
            </span>
          ) : null}
        </span>
      </p>
      <div className="min-w-0 flex-[1_1_14rem] space-y-1">
        <p className="text-ui-meta text-muted-foreground">
          {t("account.tokens.meta", {
            created: formatDateOnly(token.createdAt, lang),
            used:
              token.lastUsedAt === null
                ? t("account.tokens.neverUsed")
                : formatDateOnly(token.lastUsedAt, lang),
          })}
        </p>
        <p className="text-ui-meta text-muted-foreground">
          {token.expiresAt === null
            ? t("account.tokens.noExpiry")
            : t("account.tokens.expiresOn", {
                date: formatDateOnly(token.expiresAt, lang),
              })}
        </p>
        {paused ? (
          <p
            className="wrap-anywhere text-ui-meta text-warning"
            data-testid="token-paused-hint"
          >
            {token.individualPausedAt !== null
              ? t("account.tokens.pausedIndividualHint", {
                  date: formatDateOnly(token.individualPausedAt, lang),
                })
              : t("account.tokens.pausedStopAllHint")}
            {token.individualPausedReason
              ? ` — ${token.individualPausedReason}`
              : ""}
          </p>
        ) : null}
        <p
          className="flex flex-wrap gap-1.5 text-ui-meta text-muted-foreground"
          data-testid="token-scope"
        >
          <span
            className="rounded bg-muted px-1.5"
            data-testid="token-effective-scope"
          >
            {t("account.tokens.effectiveScope", {
              scope: t(SCOPE_PRESET_LABELS[token.effectiveTokenScope]),
            })}
          </span>
          <span className="rounded bg-muted px-1.5">
            {token.boardId
              ? t("account.tokens.scopeBoard")
              : t("account.tokens.scopeAllBoards")}
          </span>
          {token.readOnly ? (
            <span className="rounded bg-muted px-1.5">
              {t("account.tokens.scopeReadOnly")}
            </span>
          ) : null}
          {token.trustedCi ? (
            <span className="rounded bg-muted px-1.5">
              {t("account.tokens.trustedCiBadge")}
            </span>
          ) : null}
          {token.rateLimitPerMinute !== null ? (
            <span className="rounded bg-muted px-1.5">
              {t("account.tokens.scopeRate", {
                rate: token.rateLimitPerMinute,
              })}
            </span>
          ) : null}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-0.5">
        {token.revokedAt === null ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="token-edit"
              aria-label={`${t("account.tokens.edit")}: ${token.name}`}
              disabled={busy}
              onClick={onEdit}
              className="max-lg:min-h-11 max-lg:min-w-11"
            >
              <Pencil className="h-4 w-4" aria-hidden />
              <span className="sr-only lg:hidden">
                {t("account.tokens.edit")}
              </span>
            </Button>
            {!expired ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="token-replace"
                aria-label={`${t("account.tokens.replace")}: ${token.name}`}
                title={t("account.tokens.replace")}
                aria-expanded={Boolean(replacement)}
                disabled={busy}
                onClick={(event) => onReplace(event.currentTarget)}
                className="max-lg:min-h-11 max-lg:min-w-11"
              >
                <RefreshCw className="h-4 w-4" aria-hidden />
                <span className="sr-only lg:hidden">
                  {t("account.tokens.replace")}
                </span>
              </Button>
            ) : null}
            {individual ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="token-resume"
                aria-label={`${t("account.tokens.resume")}: ${token.name}`}
                disabled={busy}
                onClick={onResume}
                className="max-lg:min-h-11 max-lg:min-w-11"
              >
                <CirclePlay className="h-4 w-4" aria-hidden />
                <span className="sr-only lg:hidden">
                  {t("account.tokens.resume")}
                </span>
              </Button>
            ) : stoppedByAll ? null : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="token-pause"
                aria-label={`${t("account.tokens.pause")}: ${token.name}`}
                disabled={busy}
                onClick={onPause}
                className="max-lg:min-h-11 max-lg:min-w-11"
              >
                <CirclePause className="h-4 w-4" aria-hidden />
                <span className="sr-only lg:hidden">
                  {t("account.tokens.pause")}
                </span>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="token-revoke"
              disabled={busy}
              aria-label={`${t("account.tokens.revoke")}: ${token.name}`}
              className="text-danger hover:bg-danger/10 hover:text-(--chip-red) max-lg:min-h-11 max-lg:min-w-11"
              onClick={onRevoke}
            >
              <Ban className="h-4 w-4" aria-hidden />
              <span className="sr-only lg:hidden">
                {t("account.tokens.revoke")}
              </span>
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="token-delete"
            disabled={busy}
            aria-label={`${t("account.tokens.delete")}: ${token.name}`}
            className="text-danger hover:bg-danger/10 hover:text-(--chip-red) max-lg:min-h-11 max-lg:min-w-11"
            onClick={onDelete}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
            <span className="sr-only lg:hidden">
              {t("account.tokens.delete")}
            </span>
          </Button>
        )}
      </div>
      {replacement}
    </li>
  );
}

function ReplacePrompt({
  name,
  pending,
  refusal,
  onConfirm,
  onCancel,
}: {
  name: string;
  pending: boolean;
  refusal: string | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const title = useId();
  const description = useId();
  const prompt = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pending) prompt.current?.focus();
  }, [pending]);

  return (
    <div
      role="group"
      ref={prompt}
      tabIndex={-1}
      aria-labelledby={title}
      aria-describedby={description}
      aria-busy={pending}
      className="min-w-0 basis-full space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!pending) onCancel();
      }}
    >
      <p id={title} className="wrap-anywhere text-ui-body font-medium">
        {t("account.tokens.replaceTitle", { name })}
      </p>
      <p id={description} className="text-ui-meta text-muted-foreground">
        {t("account.tokens.replaceDescription")}
      </p>
      {refusal && <QuotaRefusalMessage message={refusal} />}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-lg:min-h-11"
          autoFocus
          disabled={pending}
          onClick={onCancel}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          className="max-lg:min-h-11"
          data-testid="token-replace-confirm"
          disabled={pending}
          onClick={onConfirm}
        >
          {pending
            ? t("account.tokens.replacing")
            : t("account.tokens.replace")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Shared pause dialog body: a reason field plus the in-flight explanation.
 * Mounted only while its dialog is open, so closing unmounts the draft.
 */
function PauseReasonDialogBody({
  title,
  description,
  confirmLabel,
  busy,
  testIdPrefix,
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  testIdPrefix: string;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <CirclePause className="h-4 w-4 text-warning" aria-hidden />
          {title}
        </DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <label
          htmlFor={`${testIdPrefix}-reason`}
          className="text-ui-label font-medium text-muted-foreground"
        >
          {t("account.tokens.pauseReasonLabel")}
        </label>
        <Textarea
          id={`${testIdPrefix}-reason`}
          data-testid={`${testIdPrefix}-reason`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={2}
          maxLength={500}
          placeholder={t("account.tokens.pauseReasonPlaceholder")}
          autoFocus
        />
      </div>
      <p className="rounded-md border bg-muted/30 p-2 text-ui-meta text-muted-foreground">
        {t("account.tokens.pauseSemantics")}
      </p>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          data-testid={`${testIdPrefix}-confirm`}
          disabled={busy}
          onClick={() => onConfirm(reason.trim())}
        >
          {confirmLabel}
        </Button>
      </DialogFooter>
    </div>
  );
}
