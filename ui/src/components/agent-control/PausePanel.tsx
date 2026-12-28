import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Bot,
  Loader2,
  Pause,
  Play,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Square,
} from "lucide-react";
import type { AgentSessionDto, UserTokenDto } from "@janosik/shared";

import { api, ApiError, isApiEnabled } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/Toast";
import { formatDate, useI18n } from "@/i18n";
import { QuotaRefusalMessage } from "@/extensions/QuotaRefusalMessage";
import { useQuotaMessage } from "@/extensions/use-quota-message";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { useBoardLive } from "@/store/board-live";
import { useBoardActions, useBoardState } from "@/store/BoardContext";
import { AgentPauseBadge } from "@/components/agents/agents-ui";
import { AgentControlError } from "./AgentControlError";
import { AgentConfirmDialog } from "@/components/agents/AgentConfirmDialog";
import {
  AgentActionDialog,
  type AgentActionTarget,
  type AgentSessionAction,
} from "@/components/agents/AgentActionDialog";
import {
  HeartbeatText,
  SessionStatePill,
  TokenSettingsLink,
} from "@/components/agents/session-ui";
import {
  compactAge,
  isTerminalStatus,
  runNumber,
  shortId,
  shortTokenId,
} from "@/components/agents/agent-model";

/**
 * Board Live (TASK-166.14 / TASK-179.4).
 *
 * Board pause stops every PAT on the board; session pause stops writes
 * attributed to one `X-Agent-Session`. In-flight transactions finish, queued
 * writes after the pause are rejected. Reads and
 * heartbeats stay available, and pause does not release claims. Ending a
 * session is final and releases the cards it holds. Token-level pause,
 * stop-all and revoke are the token owner's controls in Account → API keys,
 * never board-admin actions, so this panel only links there.
 */

const SCOPE_KEYS: Record<
  NonNullable<AgentSessionDto["pauseScope"]>,
  MessageKey
> = {
  board: "agentControl.pause.scope.board",
  token: "agentControl.pause.scope.token",
  session: "agentControl.pause.scope.session",
};

function sessionError(error: unknown, t: ReturnType<typeof useI18n>["t"]) {
  if (error instanceof ApiError && error.offline) {
    return t("agentControl.error.offline");
  }
  if (error instanceof ApiError && error.status === 403) {
    return t("agentControl.error.forbidden");
  }
  return t("agentControl.error.generic");
}

function SessionSkeleton({ label }: { label: string }) {
  return (
    <SkeletonRegion label={label} testId="agent-session-skeleton">
      <div className="space-y-2" aria-hidden="true">
        {Array.from({ length: 2 }, (_, index) => (
          <div key={index} className="space-y-1.5 rounded-lg border p-3">
            <Skeleton width={150} height={12} />
            <Skeleton width={220} height={10} />
          </div>
        ))}
      </div>
    </SkeletonRegion>
  );
}

function LiveSessionRow({
  session,
  admin,
  now,
  cardTitles,
  onAction,
  narrow = false,
}: {
  session: AgentSessionDto;
  admin: boolean;
  now: number;
  cardTitles: Map<string, string>;
  onAction: (action: AgentSessionAction, session: AgentSessionDto) => void;
  narrow?: boolean;
}) {
  const { t, lang } = useI18n();
  const terminal = isTerminalStatus(session.status);
  const sessionPaused = session.pauseScope === "session";
  const pausedByOtherScope =
    session.paused && session.pauseScope !== null && !sessionPaused;

  return (
    <div
      data-testid={`agent-session-row-${session.id}`}
      data-session-row={session.id}
      tabIndex={-1}
      data-status={session.status}
      data-paused={session.paused ? "true" : "false"}
      data-narrow={narrow ? "true" : "false"}
      className={cn(
        "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-border-soft py-2 last:border-b-0",
        !narrow &&
          "min-[761px]:grid-cols-[minmax(0,1.5fr)_minmax(0,1.25fr)_auto] min-[761px]:gap-2",
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <b className="max-w-full truncate text-ui-label font-[650] leading-[1.35]">
            {session.name ?? t("agentControl.sessions.unnamed")}
          </b>
          <SessionStatePill session={session} />
          {session.stale && !session.paused ? (
            <span
              data-testid="agent-session-no-heartbeat"
              className="inline-flex items-center rounded-[4px] border border-warning/34 bg-warning/6 px-1 py-px text-ui-micro font-[650] text-[color:var(--agent-tone-warning)]"
            >
              {t("agentControl.live.noHeartbeatChip")}
            </span>
          ) : null}
          {/* A session-level pause is already the one visible status pill; a
              second "Session pause" chip would repeat it. Board/token pauses
              stay separate because they do not rewrite the lifecycle. */}
          {session.paused && session.pauseScope !== null && !sessionPaused ? (
            <span data-testid="agent-session-paused">
              <AgentPauseBadge
                scope={session.pauseScope}
                title={session.pausedReason ?? undefined}
              />
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-ui-meta text-muted-foreground">
          <HeartbeatText session={session} now={now} />
          <span aria-hidden>·</span>
          <span className="truncate">
            {[session.clientName, session.model]
              .filter((value): value is string => Boolean(value))
              .join(" · ") || shortTokenId(session.apiTokenId)}
          </span>
          <span aria-hidden>·</span>
          <span>
            {t("agents.startedAgo", {
              age: compactAge(Math.max(0, now - session.startedAt), lang),
            })}
          </span>
        </div>
        {pausedByOtherScope ? (
          <p className="mt-0.5 text-ui-meta text-muted-foreground">
            {t("agentControl.live.pausedByScope", {
              scope: t(SCOPE_KEYS[session.pauseScope ?? "board"]),
            })}
          </p>
        ) : null}
      </div>

      <div
        className={cn(
          "min-w-0",
          narrow
            ? "col-start-1 row-start-2"
            : "max-[760px]:col-start-1 max-[760px]:row-start-2",
        )}
      >
        <b className="block truncate text-ui-label font-[550] leading-[1.35]">
          {session.currentCardId === null
            ? t("agentControl.live.noCurrentCard")
            : (cardTitles.get(session.currentCardId) ??
              shortId(session.currentCardId))}
        </b>
        <span className="mt-px block truncate text-ui-meta text-muted-foreground">
          {session.currentRunId === null
            ? t("agentControl.live.noCurrentRun")
            : t("agents.runHash", { id: runNumber(session.currentRunId) })}
        </span>
      </div>

      <div
        className={cn(
          "flex flex-wrap items-center justify-end gap-1",
          narrow
            ? "col-start-2 row-span-2 row-start-1 w-[112px] content-center"
            : "max-[760px]:col-start-2 max-[760px]:row-span-2 max-[760px]:row-start-1 max-[760px]:w-[112px] max-[760px]:content-center",
        )}
      >
        {admin && !terminal ? (
          <>
            {sessionPaused ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="agent-session-resume"
                onClick={() => onAction("resume", session)}
                className="h-11 min-h-11 gap-[6px] rounded-[6px] px-[10px] text-ui-meta font-[650] min-[761px]:px-[7px] min-[761px]:text-ui-meta min-[1280px]:h-[26px] min-[1280px]:min-h-[26px] min-[761px]:bg-[color-mix(in_oklab,var(--surface)_65%,transparent)] [&_svg]:!h-[13px] [&_svg]:!w-[13px]"
              >
                <Play className="h-[13px] w-[13px]" aria-hidden />
                {t("agentControl.pause.resume")}
              </Button>
            ) : session.paused ? null : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="agent-session-pause"
                onClick={() => onAction("pause", session)}
                className="h-11 min-h-11 gap-[6px] rounded-[6px] px-[10px] text-ui-meta font-[650] min-[761px]:px-[7px] min-[761px]:text-ui-meta min-[1280px]:h-[26px] min-[1280px]:min-h-[26px] min-[761px]:bg-[color-mix(in_oklab,var(--surface)_65%,transparent)] [&_svg]:!h-[13px] [&_svg]:!w-[13px]"
              >
                <Pause className="h-[13px] w-[13px]" aria-hidden />
                {t("agentControl.pause.pause")}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="agent-session-end"
              aria-label={t("agentControl.live.endSession")}
              title={t("agentControl.live.endSessionHint")}
              onClick={() => onAction("end", session)}
              className="h-11 w-11 min-h-11 rounded-[5px] px-0 text-ui-label font-normal leading-none text-muted-foreground hover:bg-hover hover:text-foreground min-[1280px]:h-6 min-[1280px]:w-6 min-[1280px]:min-h-6 [&_svg]:!h-3.5 [&_svg]:!w-3.5"
            >
              <Square className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function BoardPauseInline({
  kind,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  kind: "pause" | "resume";
  busy: boolean;
  error: string | null;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const pause = kind === "pause";
  const Icon = pause ? Pause : Play;
  return (
    <div
      className="ac-panel-confirm"
      role="group"
      aria-label={t(
        pause
          ? "agentControl.pause.boardPauseTitle"
          : "agentControl.pause.boardResumeTitle",
      )}
      data-testid={pause ? "board-pause-dialog" : "board-resume-dialog"}
      data-inline="true"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            "grid h-7 w-7 shrink-0 place-items-center rounded-[7px] border",
            pause
              ? "border-danger/40 text-[color:var(--danger)]"
              : "border-primary/35 text-[color:var(--primary)]",
          )}
          aria-hidden
        >
          <Icon className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <b className="block text-ui-label font-[650] leading-[1.35]">
            {t(
              pause
                ? "agentControl.pause.boardPauseTitle"
                : "agentControl.pause.boardResumeTitle",
            )}
          </b>
          <p className="mt-0.5 text-ui-meta leading-[1.5] text-muted-foreground">
            {t(
              pause
                ? "agentControl.pause.boardPauseBody"
                : "agentControl.pause.boardResumeBody",
            )}
          </p>
        </div>
      </div>
      <div className="mt-2 text-ui-label leading-[1.55]">
        <label
          htmlFor={pause ? "board-pause-reason" : "board-resume-reason"}
          className="block text-ui-label leading-[15.5px] font-semibold text-muted-foreground"
        >
          {t("agentControl.pause.reasonLabel")}
        </label>
        <Textarea
          id={pause ? "board-pause-reason" : "board-resume-reason"}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={2}
          maxLength={500}
          placeholder={t(
            pause
              ? "agentControl.pause.boardReasonPlaceholder"
              : "agentControl.pause.boardResumeReasonPlaceholder",
          )}
          data-testid={pause ? "board-pause-reason" : "board-resume-reason"}
          className="mt-1 min-h-[62px] resize-y rounded-[6px] border-border bg-background px-2 py-2 text-ui-body leading-[1.55] !inline-block focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-primary/15"
          autoFocus
        />
      </div>
      {error !== null ? (
        <p
          role="alert"
          data-testid="board-pause-error"
          className="mt-1.5 text-ui-meta text-[color:var(--danger)]"
        >
          {error}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="board-pause-cancel"
          disabled={busy}
          onClick={onClose}
          className="min-h-9 max-[760px]:min-h-11"
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={pause ? "destructive" : "default"}
          data-testid={pause ? "board-pause-confirm" : "board-resume-confirm"}
          disabled={busy}
          onClick={() => onConfirm(reason.trim())}
          className="min-h-9 min-w-[122px] max-[760px]:min-h-11"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : null}
          {t(
            pause
              ? "agentControl.pause.pauseAgents"
              : "agentControl.pause.resumeAgents",
          )}
        </Button>
      </div>
    </div>
  );
}

function BoardPauseDialog({
  kind,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  kind: "pause" | "resume";
  busy: boolean;
  error: string | null;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const pause = kind === "pause";
  return (
    <AgentConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      icon={pause ? Pause : Play}
      tone={pause ? "danger" : "primary"}
      title={t(
        pause
          ? "agentControl.pause.boardPauseTitle"
          : "agentControl.pause.boardResumeTitle",
      )}
      description={t(
        pause
          ? "agentControl.pause.boardPauseBody"
          : "agentControl.pause.boardResumeBody",
      )}
      confirmLabel={t(
        pause
          ? "agentControl.pause.pauseAgents"
          : "agentControl.pause.resumeAgents",
      )}
      onConfirm={() => onConfirm(reason.trim())}
      busy={busy}
      error={error}
      errorTestId="board-pause-error"
      testId={pause ? "board-pause-dialog" : "board-resume-dialog"}
      confirmTestId={pause ? "board-pause-confirm" : "board-resume-confirm"}
      cancelTestId="board-pause-cancel"
      confirmClassName="min-w-[122px]"
    >
      <div className="mt-[10px] mb-[2px] text-ui-label leading-[1.55]">
        <label
          htmlFor={pause ? "board-pause-reason" : "board-resume-reason"}
          className="block text-ui-label leading-[15.5px] font-semibold text-muted-foreground"
        >
          {t("agentControl.pause.reasonLabel")}
        </label>
        <Textarea
          id={pause ? "board-pause-reason" : "board-resume-reason"}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={2}
          maxLength={500}
          placeholder={t(
            pause
              ? "agentControl.pause.boardReasonPlaceholder"
              : "agentControl.pause.boardResumeReasonPlaceholder",
          )}
          data-testid={pause ? "board-pause-reason" : "board-resume-reason"}
          className="mt-[3px] min-h-[70px] resize-y rounded-[6px] border-border bg-background px-2 py-2 text-ui-body leading-[1.55] !inline-block focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-primary/15"
          autoFocus
        />
      </div>
    </AgentConfirmDialog>
  );
}

function AgentActionInline({
  action,
  row,
  onClose,
  onSaved,
}: {
  action: AgentSessionAction;
  row: AgentActionTarget;
  onClose: () => void;
  onSaved: (session: AgentSessionDto) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const quotaMessage = useQuotaMessage();
  const title =
    action === "pause"
      ? t("agents.action.pauseTitle")
      : action === "resume"
        ? t("agents.action.resumeTitle")
        : t("agents.action.endTitle");
  const body =
    action === "pause"
      ? t("agents.action.pauseBody")
      : action === "resume"
        ? t("agents.action.resumeBody")
        : t("agents.action.endBody");
  const confirmLabel =
    action === "pause"
      ? t("agents.action.confirmPause")
      : action === "resume"
        ? t("agents.action.confirmResume")
        : t("agents.action.confirmEnd");
  const Icon = action === "pause" ? Pause : action === "resume" ? Play : Square;
  const agentLabel = row.agentLabel ?? row.tokenName ?? row.name ?? row.id;
  const reasonPlaceholder =
    action === "resume"
      ? t("agents.action.resumeReasonPlaceholder")
      : t("agents.action.reasonPlaceholder");

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated =
        action === "pause"
          ? await api.pauseAgentSession(
              row.boardId,
              row.id,
              reason.trim() || undefined,
            )
          : action === "resume"
            ? await api.resumeAgentSession(
                row.boardId,
                row.id,
                reason.trim() || undefined,
              )
            : await api.endAgentSession(row.boardId, row.id, {
                status: "completed",
              });
      onSaved(updated);
      toast.success(
        t(
          action === "pause"
            ? "agents.toast.paused"
            : action === "resume"
              ? "agents.toast.resumed"
              : "agents.toast.ended",
        ),
      );
      onClose();
    } catch (submitError) {
      const refusal =
        quotaMessage(submitError) ??
        (submitError instanceof ApiError &&
        submitError.code === "agent_session_expired"
          ? t("agents.toast.expiredSession")
          : undefined);
      if (refusal) {
        setError(refusal);
        return;
      }
      const message =
        submitError instanceof ApiError
          ? submitError.status === 403
            ? t("agents.toast.forbidden")
            : submitError.status === 409
              ? t("agents.toast.closed")
              : submitError.status === 0
                ? t("agents.toast.offline")
                : t("agents.toast.failed")
          : t("agents.toast.failed");
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="ac-panel-confirm"
      role="group"
      aria-label={title}
      data-testid="agent-action-inline"
      data-action={action}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            "grid h-7 w-7 shrink-0 place-items-center rounded-[7px] border",
            action === "end"
              ? "border-danger/40 text-[color:var(--danger)]"
              : "border-border text-muted-foreground",
          )}
          aria-hidden
        >
          <Icon className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <b className="block text-ui-label font-[650] leading-[1.35]">
            {title}
          </b>
          <p className="mt-0.5 text-ui-meta leading-[1.5] text-muted-foreground">
            {body}
          </p>
        </div>
      </div>
      {action === "end" ? (
        <p
          data-testid="agent-action-target"
          className="mt-2 rounded-r-[5px] border-l-2 border-warning bg-[color-mix(in_oklab,var(--warning)_6%,transparent)] px-2 py-1.5 text-ui-meta leading-[1.5] text-foreground"
        >
          {agentLabel}
          {row.name !== null && row.name !== agentLabel ? ` · ${row.name}` : ""}
          {row.cardTitle != null && row.cardTitle !== ""
            ? ` · ${row.cardTitle}`
            : ""}
        </p>
      ) : (
        <div className="mt-2 text-ui-label leading-[1.55]">
          <label
            htmlFor="agent-action-reason"
            className="block text-ui-label leading-[15.5px] font-semibold text-muted-foreground"
          >
            {t("agents.action.reason")}
          </label>
          <Textarea
            id="agent-action-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            rows={2}
            maxLength={500}
            placeholder={reasonPlaceholder}
            data-testid="agent-action-reason"
            className="mt-1 min-h-[62px] resize-y rounded-[6px] border-border bg-background px-2 py-2 text-ui-body leading-[1.55] !inline-block focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-primary/15"
            autoFocus
          />
        </div>
      )}
      {error !== null ? (
        <div className="mt-1.5">
          <QuotaRefusalMessage message={error} />
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="agent-action-cancel"
          disabled={busy}
          onClick={onClose}
          className="min-h-9 max-[760px]:min-h-11"
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={action === "end" ? "destructive" : "default"}
          data-testid="agent-action-confirm"
          disabled={busy}
          onClick={() => void submit()}
          className="min-h-9 max-[760px]:min-h-11"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : null}
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

function LiveStatusCard({
  paused,
  pausedAt,
  pauseReason,
  admin,
  onPause,
  onResume,
  onManageTokens,
  narrow = false,
}: {
  paused: boolean;
  pausedAt: number | null;
  pauseReason: string | null;
  admin: boolean;
  onPause: () => void;
  onResume: () => void;
  onManageTokens: () => void;
  narrow?: boolean;
}) {
  const { t, lang } = useI18n();
  return (
    <section
      className={cn("live-status-card", paused && "is-paused")}
      data-testid="live-status-card"
      data-paused={paused ? "true" : "false"}
    >
      <span className="live-icon">
        {paused ? (
          <Pause className="icon" aria-hidden="true" />
        ) : (
          <Activity className="icon" aria-hidden="true" />
        )}
      </span>
      <div className="live-status-main">
        <b>
          {paused
            ? t("agentControl.live.boardPausedTitle")
            : t("agentControl.live.boardAllowedTitle")}
        </b>
        <p>
          {paused
            ? t("agentControl.live.boardPausedBody", {
                when:
                  pausedAt === null
                    ? t("agentControl.live.pausedNow")
                    : t("agentControl.live.pausedWhen", {
                        date: formatDate(pausedAt, lang),
                      }),
                reason: pauseReason === null ? "" : ` · ${pauseReason}`,
              })
            : t("agentControl.live.boardAllowedBody")}
        </p>
      </div>
      <div className="live-status-actions">
        {admin ? (
          paused ? (
            <button
              type="button"
              className="btn btn-outline btn-sm"
              data-testid="live-status-resume"
              onClick={onResume}
            >
              <span
                data-testid={narrow ? "board-resume" : undefined}
                className="inline-flex items-center gap-[6px]"
              >
                <Play className="icon" aria-hidden="true" />
                {t("agentControl.pause.resumeAgents")}
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-danger-outline btn-sm"
              data-testid="live-status-pause"
              onClick={onPause}
            >
              <span
                data-testid={narrow ? "board-pause" : undefined}
                className="inline-flex items-center gap-[6px]"
              >
                <Pause className="icon" aria-hidden="true" />
                {t("agentControl.pause.pauseAgents")}
              </span>
            </button>
          )
        ) : (
          <span className="chip">{t("agentControl.live.readOnly")}</span>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          data-testid="agent-live-manage-tokens"
          onClick={onManageTokens}
        >
          <KeyRound className="icon" aria-hidden="true" />
          {t("agents.shell.manageTokens")}
          <ArrowUpRight className="icon" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

export function PausePanel({
  role,
  onChanged,
  onClose,
  narrow = false,
}: {
  role: "ADMIN" | "MEMBER" | "VIEWER" | undefined;
  onChanged?: () => void;
  onClose?: () => void;
  /** RP-05: stack the Live row for the shared right panel. */
  narrow?: boolean;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const quotaMessage = useQuotaMessage();
  const { board } = useBoardState();
  const { refreshBoards } = useBoardActions();
  const live = useBoardLive();
  const [sessions, setSessions] = useState<AgentSessionDto[] | null>(null);
  const [sessionsError, setSessionsError] = useState(false);
  const [tokens, setTokens] = useState<UserTokenDto[]>([]);
  const [tokenRevision, setTokenRevision] = useState(0);
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [boardDialog, setBoardDialog] = useState<"pause" | "resume" | null>(
    null,
  );
  const [boardBusy, setBoardBusy] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [action, setAction] = useState<{
    action: AgentSessionAction;
    session: AgentSessionDto;
  } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sessionActionSaved = useRef(false);
  const actionTrigger = useRef<HTMLElement | null>(null);
  const boardTrigger = useRef<HTMLElement | null>(null);
  const openBoardDialog = (kind: "pause" | "resume") => {
    boardTrigger.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setBoardError(null);
    setBoardDialog(kind);
  };
  const closeBoardDialog = () => {
    if (boardBusy) return;
    setBoardDialog(null);
    setBoardError(null);
    const target = boardTrigger.current;
    boardTrigger.current = null;
    if (target !== null && target.isConnected) {
      window.requestAnimationFrame(() => target.focus());
    }
  };
  const closeAction = () => {
    setAction(null);
    const target = actionTrigger.current;
    actionTrigger.current = null;
    if (!sessionActionSaved.current && target !== null && target.isConnected) {
      window.requestAnimationFrame(() => target.focus());
    }
  };
  const admin = role === "ADMIN";
  const boardId = board?.id;
  const boardTitle = board?.title ?? boardId ?? "";
  const cardTitles = useMemo(
    () =>
      new Map(
        Object.values(board?.cards ?? {}).map((card) => [card.id, card.title]),
      ),
    [board?.cards],
  );

  // Live board pause revisions (SSE) and the session-list refresh signal.
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = live.agentControl.subscribeAgent((event) => {
      if (event.op === "started") setTokenRevision((value) => value + 1);
      timer ??= window.setTimeout(() => {
        timer = undefined;
        setRevision((value) => value + 1);
      }, 150);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [live]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  // A heartbeat is a liveness refresh, not a lifecycle transition. SSE is
  // throttled server-side, so a visible panel also re-reads the rows while it
  // is open; token pause/resume can originate from Account in another tab.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setRevision((value) => value + 1);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const livePause = live.agentControl.getBoardPause(boardId);
  // Subscribe so SSE pause/resume frames repaint the board card without
  // polling; the event itself also bumps `revision` for the session list.
  const [, setLiveTick] = useState(0);
  useEffect(
    () => live.agentControl.subscribe(() => setLiveTick((v) => v + 1)),
    [live],
  );

  const paused =
    livePause?.paused ??
    (board?.agentsPausedAt !== undefined && board.agentsPausedAt !== null);
  const pausedAt =
    livePause?.paused === false
      ? null
      : (livePause?.at ?? board?.agentsPausedAt ?? null);
  const pauseReason =
    livePause?.paused === false
      ? null
      : (livePause?.reason ?? board?.agentsPauseReason ?? null);

  useEffect(() => {
    if (boardId === undefined || !isApiEnabled()) return;
    let alive = true;
    void api.listTokens().then(
      (rows) => {
        if (alive) setTokens(rows);
      },
      () => {
        if (alive) setTokens([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [boardId, tokenRevision]);

  const loadSessions = useCallback(() => {
    if (boardId === undefined || !isApiEnabled()) return;
    setSessionsError(false);
    void api
      .listAgentSessions(boardId, true)
      .then(setSessions)
      .catch(() => {
        setSessionsError(true);
        // Keep the unknown state distinct from a successful empty answer so
        // the toolbar cannot fabricate "0 sessions" after a failed fetch.
        setSessions(null);
      });
  }, [boardId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the first rows land in the async fetch, not synchronously
    loadSessions();
  }, [loadSessions, revision]);

  const refreshAll = () => {
    loadSessions();
    void refreshBoards();
    onChanged?.();
  };

  const focusBoardAction = (action: "pause" | "resume") => {
    boardTrigger.current = null;
    window.requestAnimationFrame(() => {
      const button = panelRef.current?.querySelector<HTMLButtonElement>(
        `button[data-testid="live-status-${action}"], button[data-testid="board-${action}"]`,
      );
      (button ?? headingRef.current)?.focus({ preventScroll: true });
    });
  };

  const confirmBoardPause = async (reason: string) => {
    if (boardId === undefined || boardBusy) return;
    setBoardBusy(true);
    setBoardError(null);
    try {
      const state = await api.pauseBoardAgents(
        boardId,
        reason === "" ? undefined : reason,
      );
      live.agentControl.setBoardPause(boardId, {
        paused: state.paused,
        at: state.pausedAt,
        reason: state.reason,
      });
      toast.success(t("agentControl.pause.boardPausedToast"));
      setBoardDialog(null);
      focusBoardAction("resume");
      refreshAll();
    } catch (error) {
      setBoardError(sessionError(error, t));
      toast.error(sessionError(error, t));
    } finally {
      setBoardBusy(false);
    }
  };

  const confirmBoardResume = async (reason: string) => {
    if (boardId === undefined || boardBusy) return;
    setBoardBusy(true);
    setBoardError(null);
    try {
      const state = await api.resumeBoardAgents(
        boardId,
        reason === "" ? undefined : reason,
      );
      live.agentControl.setBoardPause(boardId, {
        paused: state.paused,
        at: state.pausedAt,
        reason: state.reason,
      });
      toast.success(t("agentControl.pause.boardResumedToast"));
      setBoardDialog(null);
      focusBoardAction("pause");
      refreshAll();
    } catch (error) {
      const refusal = quotaMessage(error);
      const message = refusal ?? sessionError(error, t);
      setBoardError(message);
      if (!refusal) toast.error(message);
    } finally {
      setBoardBusy(false);
    }
  };

  const ownTokenIds = useMemo(
    () => new Set(tokens.map((token) => token.id)),
    [tokens],
  );
  const tokenNames = useMemo(() => {
    const names = new Map(tokens.map((token) => [token.id, token.name]));
    for (const session of sessions ?? []) {
      if (names.has(session.apiTokenId) || session.tokenName == null) continue;
      names.set(session.apiTokenId, session.tokenName);
    }
    return names;
  }, [sessions, tokens]);

  const groups = useMemo(() => {
    const map = new Map<
      string,
      { tokenId: string; name: string; rows: AgentSessionDto[] }
    >();
    for (const session of sessions ?? []) {
      const existing = map.get(session.apiTokenId);
      if (existing !== undefined) {
        existing.rows.push(session);
        continue;
      }
      map.set(session.apiTokenId, {
        tokenId: session.apiTokenId,
        name:
          tokenNames.get(session.apiTokenId) ??
          session.clientName ??
          session.name ??
          `Token ${shortTokenId(session.apiTokenId)}`,
        rows: [session],
      });
    }
    return [...map.values()].sort((a, b) => {
      const ownA = ownTokenIds.has(a.tokenId) ? 0 : 1;
      const ownB = ownTokenIds.has(b.tokenId) ? 0 : 1;
      return ownA - ownB || a.name.localeCompare(b.name);
    });
  }, [ownTokenIds, sessions, tokenNames]);

  const staleCount = (sessions ?? []).filter(
    (session) => session.stale && !session.paused,
  ).length;
  const actionTarget: AgentActionTarget | null =
    action === null
      ? null
      : {
          id: action.session.id,
          boardId: action.session.boardId,
          apiTokenId: action.session.apiTokenId,
          name: action.session.name,
          boardTitle,
          tokenName: tokenNames.get(action.session.apiTokenId) ?? null,
          agentLabel:
            tokenNames.get(action.session.apiTokenId) ??
            action.session.clientName ??
            action.session.name ??
            null,
          cardTitle:
            action.session.currentCardId === null
              ? null
              : (cardTitles.get(action.session.currentCardId) ?? null),
        };

  const openTokens = () =>
    window.dispatchEvent(new Event("janosik:open-api-keys"));
  // The status card owns the board Pause/Resume action whenever it renders;
  // the footer keeps the same action for the empty and load-error states.
  const liveStatusVisible =
    sessions !== null && !sessionsError && sessions.length > 0;

  const onSaved = (updated: AgentSessionDto) => {
    sessionActionSaved.current = true;
    const terminal = isTerminalStatus(updated.status);
    const rows = Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>("[data-session-row]") ??
        [],
    );
    const index = rows.findIndex(
      (row) => row.dataset.sessionRow === updated.id,
    );
    const neighbor =
      index < 0 ? undefined : (rows[index + 1] ?? rows[index - 1]);
    window.requestAnimationFrame(() => {
      const row = rows[index];
      const next = terminal
        ? neighbor
        : row?.querySelector<HTMLElement>(
            updated.pauseScope === "session"
              ? '[data-testid="agent-session-resume"]'
              : '[data-testid="agent-session-pause"]',
          );
      const fallback = terminal
        ? panelRef.current?.querySelector<HTMLElement>(
            '[data-testid="agent-live-empty"] h3',
          )
        : row;
      (next?.isConnected ? next : (fallback ?? headingRef.current))?.focus({
        preventScroll: true,
      });
    });
    setSessions((current) => {
      if (current === null) return current;
      if (isTerminalStatus(updated.status)) {
        return current.filter((row) => row.id !== updated.id);
      }
      return current.map((row) => (row.id === updated.id ? updated : row));
    });
    onChanged?.();
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      ref={panelRef}
      data-testid="agent-live-panel"
    >
      <div className="ac-toolbar">
        <h3 ref={headingRef} tabIndex={-1}>
          {t("agentControl.shell.live")}
        </h3>
        <span className="meta">
          {sessions === null
            ? sessionsError
              ? "—"
              : null
            : sessions.length > 0
              ? t("agentControl.live.summary", {
                  count: sessions.length,
                  tokens: t("agentControl.live.tokenCount", {
                    count: groups.length,
                  }),
                  stale: staleCount,
                })
              : t("agentControl.live.summaryZero")}
        </span>
        {sessions !== null && sessions.length > 0 ? (
          <button
            type="button"
            data-testid="agent-live-refresh"
            aria-label={t("agentControl.live.refresh")}
            onClick={() => setRevision((value) => value + 1)}
            className="icon-btn-sm"
            style={{ marginLeft: "auto" }}
          >
            <RefreshCw className="icon" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {narrow && boardDialog !== null ? (
        <BoardPauseInline
          kind={boardDialog}
          busy={boardBusy}
          error={boardError}
          onConfirm={(reason) => {
            if (boardDialog === "pause") void confirmBoardPause(reason);
            else void confirmBoardResume(reason);
          }}
          onClose={closeBoardDialog}
        />
      ) : null}

      {narrow && action !== null && actionTarget !== null ? (
        <AgentActionInline
          action={action.action}
          row={actionTarget}
          onClose={closeAction}
          onSaved={onSaved}
        />
      ) : null}

      <div className="ac-panel-scroll">
        {sessions === null && !sessionsError ? (
          <SessionSkeleton label={t("agentControl.sessions.loading")} />
        ) : null}
        {sessionsError ? (
          <AgentControlError
            title={t("agentControl.sessions.loadError")}
            body={t("agentControl.sessions.loadErrorBody")}
            onRetry={() => setRevision((value) => value + 1)}
            testId="agent-live-error-card"
            retryTestId="agent-live-retry"
          />
        ) : null}

        {sessions !== null && !sessionsError && sessions.length === 0 ? (
          <div className="empty-state" data-testid="agent-live-empty">
            <span className="empty-icon">
              <Activity className="icon" aria-hidden="true" />
            </span>
            <h3 tabIndex={-1}>{t("agentControl.live.emptyTitle")}</h3>
            <p>{t("agentControl.live.emptyBody")}</p>
            {paused ? (
              <p
                className="mt-1 flex items-center gap-1.5 rounded-[5px] border border-warning/40 bg-warning/[0.07] px-2 py-1 text-ui-meta leading-[1.4] text-foreground"
                data-testid="agent-live-empty-paused"
              >
                <Pause className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>
                  {t("agentControl.live.boardPausedTitle")}
                  {pauseReason === null ? "" : ` · ${pauseReason}`}
                </span>
              </p>
            ) : null}
          </div>
        ) : null}

        {liveStatusVisible ? (
          <>
            <LiveStatusCard
              paused={paused}
              pausedAt={pausedAt}
              pauseReason={pauseReason}
              admin={admin}
              onPause={() => openBoardDialog("pause")}
              onResume={() => openBoardDialog("resume")}
              onManageTokens={openTokens}
              narrow={narrow}
            />

            {groups.map((group) => (
              <section key={group.tokenId} className="mt-2.5">
                <div className="flex flex-wrap items-center gap-1.5 border-b border-border-soft py-1.5">
                  <span className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[5px] border border-border bg-surface text-muted-foreground">
                    <Bot className="h-3 w-3" aria-hidden />
                  </span>
                  <b className="min-w-0 truncate text-ui-label font-[650]">
                    {group.name}
                  </b>
                  <span className="max-w-full truncate rounded-[3px] border border-border bg-background px-1 py-px font-mono text-ui-micro text-muted-foreground">
                    {shortTokenId(group.tokenId)}
                  </span>
                  <span className="text-ui-meta text-muted-foreground">
                    {t("agentControl.live.groupLive", {
                      count: group.rows.filter(
                        (row) =>
                          (row.status === "active" ||
                            row.status === "waiting_approval") &&
                          !row.paused &&
                          !row.stale,
                      ).length,
                    })}
                    {group.rows.some((row) => row.paused)
                      ? ` · ${t("agentControl.live.groupPaused", {
                          count: group.rows.filter((row) => row.paused).length,
                        })}`
                      : ""}
                  </span>
                  <span className="ml-auto">
                    <TokenSettingsLink
                      isOwn={ownTokenIds.has(group.tokenId)}
                      tokenName={group.name}
                      onOpen={openTokens}
                      testId={`agent-live-token-settings-${group.tokenId}`}
                    />
                  </span>
                </div>
                {group.rows.map((session) => (
                  <LiveSessionRow
                    key={session.id}
                    session={session}
                    admin={admin}
                    now={now}
                    cardTitles={cardTitles}
                    narrow={narrow}
                    onAction={(nextAction, row) => {
                      sessionActionSaved.current = false;
                      actionTrigger.current =
                        document.activeElement instanceof HTMLElement
                          ? document.activeElement
                          : null;
                      setAction({ action: nextAction, session: row });
                    }}
                  />
                ))}
              </section>
            ))}

            {!admin ? (
              <div className="mt-2 flex items-start gap-1.5 rounded-md border border-dashed border-border px-2.5 py-2 text-ui-label text-muted-foreground">
                <ShieldCheck className="mt-px h-3 w-3 shrink-0" aria-hidden />
                {t("agentControl.live.readOnlyNote")}
              </div>
            ) : null}

            {narrow ? null : (
              <p
                data-testid="pause-semantics"
                className="mt-[9px] mb-0 text-ui-label leading-[1.5] text-muted-foreground"
              >
                {t("agentControl.live.claims")}
              </p>
            )}
          </>
        ) : null}
      </div>

      <footer
        className="ac-foot ac-foot-static"
        data-testid="board-pause-status"
        data-paused={paused ? "true" : "false"}
        data-live-status={liveStatusVisible ? "true" : "false"}
        data-admin={admin ? "true" : "false"}
      >
        {narrow ? null : (
          <span className="ac-foot-note" data-testid="pause-footer-note">
            <ShieldCheck className="icon" aria-hidden="true" />
            {t(
              admin
                ? "agentControl.live.pauseFooter"
                : "agentControl.live.memberFooter",
            )}
            {sessions !== null &&
            sessions.length === 0 &&
            paused &&
            pauseReason !== null
              ? ` · ${pauseReason}`
              : ""}
          </span>
        )}
        <div className="ac-foot-actions">
          {admin && !liveStatusVisible ? (
            paused ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="board-resume"
                onClick={() => openBoardDialog("resume")}
              >
                <Play className="icon" aria-hidden="true" />
                {t("agentControl.pause.resumeAgents")}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-outline btn-sm"
                data-testid="board-pause"
                onClick={() => openBoardDialog("pause")}
              >
                <Pause className="icon" aria-hidden="true" />
                {t("agentControl.pause.pauseAgents")}
              </button>
            )
          ) : onClose !== undefined ? (
            <button
              type="button"
              className="btn btn-outline btn-sm"
              data-testid="agent-live-close"
              onClick={onClose}
            >
              {t("common.close")}
            </button>
          ) : null}
        </div>
      </footer>

      {!narrow && boardDialog !== null ? (
        <BoardPauseDialog
          kind={boardDialog}
          busy={boardBusy}
          error={boardError}
          onConfirm={(reason) => {
            if (boardDialog === "pause") void confirmBoardPause(reason);
            else void confirmBoardResume(reason);
          }}
          onClose={closeBoardDialog}
        />
      ) : null}

      {!narrow && action !== null && actionTarget !== null ? (
        <AgentActionDialog
          action={action.action}
          row={actionTarget}
          onClose={closeAction}
          onSaved={onSaved}
        />
      ) : null}
    </div>
  );
}
