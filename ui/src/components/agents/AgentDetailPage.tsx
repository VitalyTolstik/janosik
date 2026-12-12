import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
import { AgentFailureCodes } from "./AgentFailureCodes";
import { CardReference } from "@/components/board/CardReference";
import { cardPath } from "@/utils/card-nav";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ArrowLeft,
  Bot,
  ChevronRight,
  ExternalLink,
  History,
  KeyRound,
  Pause,
  Play,
  Square,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { api } from "@/api/client";
import { AgentAttribution } from "./AgentAttribution";
import { AgentConfirmDialog } from "./AgentConfirmDialog";
import { AgentLastSeen, AgentPauseBadge, AgentStaleBadge } from "./agents-ui";
import { SessionStatePill } from "./session-ui";
import {
  AgentActionDialog,
  type AgentSessionAction,
} from "./AgentActionDialog";
import {
  groupAgents,
  isLiveSession,
  lastSeenAt,
  shortId,
  type AgentGroup,
  type AgentSessionRow,
} from "./agent-model";
import {
  useAgentSessions,
  type AgentSessionsState,
} from "./use-agent-sessions";
import { useAgentRuns } from "./use-agent-runs";
import { EMPTY_RUN_FILTER, runTitle } from "./run-model";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { routes } from "@/routes";

/**
 * One agent (a personal API token) and every session it has on the caller's
 * boards (TASK-166.13). Pausing, resuming and ending are board-ADMIN actions;
 * a MEMBER/VIEWER sees the same evidence read-only, and an agent token cannot
 * drive the control plane at all.
 */
export function AgentDetailPage({
  embedded = false,
  workspaceTokenId,
}: { embedded?: boolean; workspaceTokenId?: string } = {}) {
  const { tokenId: routeTokenId = "" } = useParams();
  const tokenId = workspaceTokenId ?? routeTokenId;
  const Surface = embedded ? "section" : "main";
  const { t } = useI18n();
  const state = useAgentSessions();
  useEffect(() => {
    const previous = document.title;
    document.title = `${t("agents.title")} — Janosik`;
    return () => {
      document.title = previous;
    };
  }, [t]);
  const rows = useMemo(
    () => state.rows.filter((row) => row.apiTokenId === tokenId),
    [state.rows, tokenId],
  );
  const group = useMemo(() => groupAgents(rows)[0], [rows]);
  const [pending, setPending] = useState<{
    action: AgentSessionAction;
    row: AgentSessionRow;
  } | null>(null);

  const canControl = (row: AgentSessionRow): boolean =>
    !state.isAgentToken &&
    !state.staleBoardIds.includes(row.boardId) &&
    row.boardRole === "ADMIN" &&
    isLiveSession(row);

  if (state.loading) {
    return (
      <Surface className="flex min-h-0 flex-1 flex-col px-4 pt-4 pb-4 sm:px-6">
        <SkeletonRegion
          label={t("agents.loading")}
          testId="agent-detail-loading"
          contentClassName="space-y-3"
        >
          <Skeleton variant="text" lines={2} />
          <Skeleton variant="card" height={140} />
          <Skeleton variant="card" height={180} />
        </SkeletonRegion>
      </Surface>
    );
  }

  if (state.error && group === undefined) {
    return (
      <Surface className="flex flex-1 items-center justify-center p-6">
        <div
          className="max-w-md rounded-xl border border-danger/40 bg-danger/10 p-4 text-center"
          data-testid="agent-detail-error"
          role="alert"
        >
          <p className="text-ui-body font-medium text-[color:var(--agent-tone-danger)]">
            {t("agents.error.title")}
          </p>
          <SupportCode requestId={state.requestId} />
          <AgentFailureCodes boards={state.boards} codes={state.failureCodes} />
          <Button
            variant="outline"
            size="sm"
            className="mt-3 max-md:min-h-11"
            onClick={() => state.reload()}
            data-testid="agent-detail-retry"
          >
            {t("agents.retry")}
          </Button>
        </div>
      </Surface>
    );
  }

  if (group === undefined) {
    return (
      <Surface className="flex flex-1 items-center justify-center p-6">
        <div
          className="flex max-w-md flex-col items-center gap-3 text-center"
          data-testid="agent-not-found"
        >
          <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
            <Bot className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <p className="text-ui-body font-semibold text-foreground">
              {t("agents.notFound.title")}
            </p>
            <p className="mt-1 text-ui-body leading-5 text-muted-foreground">
              {t("agents.notFound.body")}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            asChild
            className="max-md:min-h-11"
          >
            <Link to={routes.agents} data-testid="agent-back">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
              {t("agents.back")}
            </Link>
          </Button>
        </div>
      </Surface>
    );
  }

  if (embedded) {
    return (
      <EmbeddedAgentDetail group={group} state={state} tokenId={tokenId} />
    );
  }

  const live = group.rows.filter(isLiveSession);
  const boards = uniqueBoards(group.rows);
  const canControlAny = group.rows.some((row) => canControl(row));
  const readOnly = !canControlAny && live.length > 0;

  return (
    <Surface
      className="flex min-h-0 w-full flex-1 flex-col px-4 pt-4 pb-4 sm:px-6"
      data-testid="agent-detail-page"
    >
      {embedded ? null : (
        <div className="mb-3">
          <Button
            variant="ghost"
            size="sm"
            asChild
            className="-ml-2 max-md:min-h-11"
          >
            <Link to={routes.agents} data-testid="agent-back">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
              {t("agents.back")}
            </Link>
          </Button>
        </div>
      )}

      <header className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-[color:var(--agent-tone-primary)]">
            <Bot className="h-5 w-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <h1
              className="truncate text-ui-title font-semibold tracking-[-0.025em] text-foreground"
              data-testid="agent-detail-name"
            >
              {group.name}
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-ui-meta text-muted-foreground">
              <AgentAttribution apiTokenId={group.tokenId} compact />
              <span>
                {t("agents.owner")}:{" "}
                <span className="font-mono">
                  {shortId(group.rows[0]?.userId ?? "")}
                </span>
              </span>
              <span>
                {t("agents.boards")}: {boards.length}
              </span>
              <AgentLastSeen
                at={group.lastSeen}
                prefix={t("agents.lastSeen")}
              />
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {group.liveCount > 0 ? (
            <span className="rounded-md border border-success/30 bg-success/10 px-2 py-1 text-ui-micro font-medium text-[color:var(--agent-tone-success)]">
              {t("agents.liveCount", { count: group.liveCount })}
            </span>
          ) : null}
          {group.waitingCount > 0 ? (
            <span className="rounded-md border border-warning/30 bg-warning/10 px-2 py-1 text-ui-micro font-medium text-[color:var(--agent-tone-warning)]">
              {t("agents.waitingCount", { count: group.waitingCount })}
            </span>
          ) : null}
          {group.rows.some((row) => row.stale) ? <AgentStaleBadge /> : null}
        </div>
      </header>

      <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat
          label={t("agents.stats.sessions")}
          value={group.rows.length}
          testId="agent-detail-stat-sessions"
        />
        <Stat
          label={t("agents.stats.live")}
          value={live.length}
          testId="agent-detail-stat-live"
          tone="success"
        />
        <Stat
          label={t("agents.stats.boards")}
          value={boards.length}
          testId="agent-detail-stat-boards"
        />
        <Stat
          label={t("agents.stats.waiting")}
          value={group.waitingCount}
          testId="agent-detail-stat-waiting"
          tone="warning"
        />
      </div>

      {state.error ? (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-body text-[color:var(--agent-tone-warning)]"
        >
          <span>{t("agents.error.stale")}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={state.reload}
            className="max-md:min-h-11"
          >
            {t("agents.retry")}
          </Button>
        </div>
      ) : null}

      {state.isAgentToken ? (
        <p
          className="mb-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-body text-[color:var(--agent-tone-warning)]"
          data-testid="agent-token-notice"
        >
          {t("agents.agentOnly")}
        </p>
      ) : readOnly ? (
        <p
          className="mb-3 rounded-lg border border-border bg-card/60 px-3 py-2 text-ui-body text-muted-foreground"
          data-testid="agent-read-only-notice"
        >
          {t("agents.readOnly")}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <ul className="space-y-2" data-testid="agent-session-list">
          {group.rows
            .slice()
            .sort(
              (a, b) =>
                Number(isLiveSession(b)) - Number(isLiveSession(a)) ||
                lastSeenAt(b) - lastSeenAt(a),
            )
            .map((row) => (
              <SessionCard
                key={row.id}
                row={row}
                canControl={canControl(row)}
                onAction={(action) => setPending({ action, row })}
              />
            ))}
        </ul>
      </div>

      {pending !== null ? (
        <AgentActionDialog
          action={pending.action}
          row={pending.row}
          onClose={() => setPending(null)}
          onSaved={(session) => state.replaceSession(session)}
        />
      ) : null}
    </Surface>
  );
}

function SessionCard({
  row,
  canControl,
  onAction,
}: {
  row: AgentSessionRow;
  canControl: boolean;
  onAction: (action: AgentSessionAction) => void;
}) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const live = isLiveSession(row);
  const sessionPaused = row.pausedAt !== null;
  const showPause = canControl && !row.paused;
  const showResume = canControl && sessionPaused;
  const boardHref =
    row.currentCardId === null
      ? routes.board(row.boardId)
      : cardPath(row.boardId, row.currentCardId, row.cardIssueKey);
  const agentControlHref = routes.agentControl(row.boardId, "live");

  return (
    <li
      className="rounded-xl border border-border bg-card/75 p-3.5 sm:p-4"
      data-testid="agent-session"
      data-session-id={row.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={routes.board(row.boardId)}
              className="truncate text-ui-body font-semibold text-foreground hover:underline"
            >
              {row.boardTitle}
            </Link>
            <SessionStatePill session={row} />
            {row.stale && live && !row.paused ? <AgentStaleBadge /> : null}
            {row.paused &&
            row.pauseScope !== null &&
            row.pauseScope !== "session" ? (
              <AgentPauseBadge
                scope={row.pauseScope}
                title={row.pausedReason ?? undefined}
              />
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-ui-meta text-muted-foreground">
            {[row.name, row.clientName, row.model]
              .filter((value): value is string => Boolean(value))
              .join(" · ") || row.id}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canControl ? (
            <>
              {showPause ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onAction("pause")}
                  data-testid="agent-session-pause"
                  className="max-md:min-h-11"
                >
                  <Pause className="h-3.5 w-3.5" aria-hidden />
                  {t("agents.action.pause")}
                </Button>
              ) : null}
              {showResume ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onAction("resume")}
                  data-testid="agent-session-resume"
                  className="max-md:min-h-11"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden />
                  {t("agents.action.resume")}
                </Button>
              ) : null}
              {live ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-[color:var(--agent-tone-danger)] hover:text-[color:var(--agent-tone-danger)] max-md:min-h-11"
                  onClick={() => onAction("end")}
                  data-testid="agent-session-end"
                >
                  <Square className="h-3.5 w-3.5" aria-hidden />
                  {t("agents.action.end")}
                </Button>
              ) : null}
            </>
          ) : null}
          <Button variant="ghost" size="sm" asChild className="max-md:min-h-11">
            <Link
              to={agentControlHref}
              data-testid="agent-session-open-board"
              title={t("agents.openBoard")}
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              <span className="sr-only sm:not-sr-only">
                {t("agents.openBoard")}
              </span>
            </Link>
          </Button>
        </div>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-ui-label sm:grid-cols-4">
        <Field label={t("agents.heartbeat")}>
          <span className="flex flex-wrap items-center gap-1.5">
            <AgentLastSeen at={row.lastHeartbeatAt} />
            <span className="text-muted-foreground">
              ({formatDate(row.lastHeartbeatAt, lang, hour12)})
            </span>
          </span>
        </Field>
        <Field label={t("agents.started")}>
          {formatDate(row.startedAt, lang, hour12)}
        </Field>
        <Field label={t("agents.ended")}>
          {row.endedAt === null ? "—" : formatDate(row.endedAt, lang, hour12)}
        </Field>
        <Field label={t("agents.currentCard")}>
          {row.currentCardId === null ? (
            "—"
          ) : (
            <Link
              to={boardHref}
              className="block min-w-0 text-[color:var(--agent-tone-primary)] hover:underline"
              title={[row.cardIssueKey, row.cardTitle ?? row.currentCardId]
                .filter(Boolean)
                .join(" · ")}
            >
              <CardReference
                title={row.cardTitle ?? shortId(row.currentCardId)}
                issueKey={row.cardIssueKey}
              />
            </Link>
          )}
        </Field>
        <Field label={t("agents.currentRun")}>
          {row.currentRunId === null ? (
            "—"
          ) : (
            <span className="font-mono" title={row.currentRunId}>
              {shortId(row.currentRunId)}
            </span>
          )}
        </Field>
        <Field label={t("agents.session")}>
          <span className="font-mono" title={row.id}>
            {shortId(row.id)}
          </span>
        </Field>
        <Field label={t("agents.pauseReason")}>{row.pausedReason ?? "—"}</Field>
        <Field label={t("agents.endReason")}>{row.endReason ?? "—"}</Field>
      </dl>

      {row.summary ? (
        <p className="mt-3 rounded-lg border border-border/70 bg-background/40 px-2.5 py-2 text-ui-label leading-5 text-foreground/80">
          {row.summary}
        </p>
      ) : null}

      <div className="mt-2.5">
        <AgentAttribution
          apiTokenId={row.apiTokenId}
          agentSessionId={row.id}
          runId={row.currentRunId}
          agentName={row.tokenName}
        />
      </div>
    </li>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-ui-micro uppercase tracking-widest text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-0.5 min-w-0 truncate text-foreground/85">{children}</dd>
    </div>
  );
}

function Stat({
  label,
  value,
  testId,
  tone = "default",
}: {
  label: string;
  value: number;
  testId: string;
  tone?: "default" | "success" | "warning";
}) {
  return (
    <div className="rounded-lg border border-border bg-card/70 px-3 py-2">
      <div
        data-testid={testId}
        className={
          tone === "success"
            ? "text-ui-title font-semibold tabular-nums text-[color:var(--agent-tone-success)]"
            : tone === "warning"
              ? "text-ui-title font-semibold tabular-nums text-[color:var(--agent-tone-warning)]"
              : "text-ui-title font-semibold tabular-nums text-foreground"
        }
      >
        {value}
      </div>
      <div className="text-ui-micro uppercase tracking-widest text-muted-foreground">
        {label}
      </div>
    </div>
  );
}

/**
 * RP-06: inside the shared right panel the token detail is a compact agent
 * card, not the full-page 14-session report. It keeps the token identity, the
 * boards it touched, its latest runs and the owner-only pause action, while
 * the session list stays in the global Sessions tab.
 */
function EmbeddedAgentDetail({
  group,
  state,
  tokenId,
}: {
  group: AgentGroup;
  state: AgentSessionsState;
  tokenId: string;
}) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const boards = uniqueBoards(group.rows);
  const runs = useAgentRuns(state.boards, {
    enabled: !state.isAgentToken,
    boardsLoading: state.loading,
    filter: { ...EMPTY_RUN_FILTER, token: tokenId },
  });
  const ownToken = state.tokens.find((token) => token.id === tokenId);
  const own =
    ownToken !== undefined || group.rows.some((row) => row.isOwnToken);
  const paused = ownToken?.paused === true;
  const stopAllOnly =
    ownToken !== undefined &&
    ownToken.stopAllPausedAt !== null &&
    ownToken.individualPausedAt === null;
  const [confirm, setConfirm] = useState<"pause" | "resume" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionRequestId, setActionRequestId] = useState<string>();

  const boardTitle = (boardId: string) =>
    state.boards.find((board) => board.id === boardId)?.title ?? boardId;
  const status = paused
    ? t("agents.status.paused")
    : group.liveCount > 0
      ? t("agents.status.active")
      : t("agents.status.idle");

  const applyTokenAction = async () => {
    if (confirm === null || !ownToken) return;
    setBusy(true);
    setError(null);
    setActionRequestId(undefined);
    try {
      if (confirm === "pause") await api.pauseToken(tokenId);
      else await api.resumeToken(tokenId);
      state.reload();
      setConfirm(null);
    } catch (error) {
      setError(t("agents.error.title"));
      setActionRequestId(failureRequestId(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="flex min-h-0 w-full flex-1 flex-col px-3.5 pt-3 pb-3 font-agent-surface"
      data-testid="agent-detail-page"
    >
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {state.error ? (
          <div
            role="alert"
            data-testid="agent-detail-partial-error"
            className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-ui-body text-[color:var(--agent-tone-warning)]"
          >
            <span className="min-w-0 flex-1">{t("agents.error.stale")}</span>
            <SupportCode requestId={state.requestId} />
            <AgentFailureCodes
              boards={state.boards}
              codes={state.failureCodes}
            />
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={state.reload}
            >
              {t("agents.retry")}
            </Button>
          </div>
        ) : null}

        <section
          className="rounded-xl border border-border bg-card/75 p-3.5"
          data-testid="agent-detail-info"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h1
                className="truncate text-ui-title font-semibold tracking-[-0.02em] text-foreground"
                data-testid="agent-detail-name"
              >
                {group.name}
              </h1>
              <p className="mt-0.5 truncate font-mono text-ui-meta text-muted-foreground">
                {tokenId}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "rounded-md border px-2 py-0.5 text-ui-micro font-semibold",
                  paused
                    ? "border-warning/35 bg-warning/10 text-[color:var(--agent-tone-warning)]"
                    : "border-success/35 bg-success/10 text-[color:var(--agent-tone-success)]",
                )}
                data-testid="agent-detail-status"
              >
                {status}
              </span>
              {group.rows.some((row) => row.stale) ? <AgentStaleBadge /> : null}
            </div>
          </div>

          <h2 className="mt-3 text-ui-micro font-[650] uppercase tracking-[0.06em] text-muted-foreground">
            {t("agents.agentDetail.info")}
          </h2>
          <dl className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Field label={t("agents.agentDetail.key")}>
              <span className="font-medium text-foreground">{group.name}</span>
            </Field>
            <Field label={t("agents.agentDetail.board")}>
              {boards.length === 1 ? (
                <Link
                  to={routes.agentControl(boards[0], "live")}
                  className="text-[color:var(--agent-tone-primary)] hover:underline"
                >
                  {boardTitle(boards[0])}
                </Link>
              ) : (
                <span>
                  {t("agents.agentDetail.boards", { count: boards.length })}
                </span>
              )}
            </Field>
            <Field label={t("agents.agentDetail.lastActivity")}>
              <AgentLastSeen at={group.lastSeen} />
            </Field>
          </dl>

          {boards.length > 1 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {boards.map((boardId) => (
                <Link
                  key={boardId}
                  to={routes.agentControl(boardId, "live")}
                  className="inline-flex min-h-8 max-w-full items-center rounded-[4px] border border-border bg-surface px-2 text-ui-meta text-muted-foreground hover:text-foreground"
                  title={boardTitle(boardId)}
                >
                  <span className="truncate">{boardTitle(boardId)}</span>
                </Link>
              ))}
            </div>
          ) : null}

          <Link
            to={`${routes.agents}?${new URLSearchParams({
              section: "sessions",
              agent: tokenId,
            }).toString()}`}
            data-testid="agent-detail-sessions-link"
            className="mt-2.5 inline-flex min-h-9 items-center gap-1 text-ui-label font-semibold text-[color:var(--agent-tone-primary)] hover:underline"
          >
            {t("agents.stats.sessions")}: {group.rows.length}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </section>

        <section className="mt-3" data-testid="agent-detail-runs">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h2 className="text-ui-label font-[650] text-foreground">
              {t("agents.agentDetail.recentRuns")}
            </h2>
            <Link
              to={`${routes.agents}?${new URLSearchParams({
                section: "runs",
                agent: tokenId,
              }).toString()}`}
              className="inline-flex min-h-9 items-center text-ui-meta font-semibold text-muted-foreground hover:text-foreground"
            >
              {t("agents.shell.viewAll")}
            </Link>
          </div>
          {runs.error ? (
            <div
              role="alert"
              data-testid="agent-detail-runs-error"
              className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-ui-body text-[color:var(--agent-tone-warning)]"
            >
              <span className="min-w-0 flex-1">{t("agents.error.stale")}</span>
              <AgentFailureCodes
                boards={state.boards}
                codes={runs.failureCodes}
              />
              <Button
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                onClick={runs.reload}
              >
                {t("agents.retry")}
              </Button>
            </div>
          ) : null}
          {runs.loading ? (
            <p className="rounded-lg border border-border bg-card/50 px-3 py-3 text-ui-body text-muted-foreground">
              {t("agents.loading")}
            </p>
          ) : runs.rows.length === 0 && !runs.error ? (
            <p
              className="rounded-lg border border-dashed border-border px-3 py-3 text-ui-body text-muted-foreground"
              data-testid="agent-detail-runs-empty"
            >
              {t("agents.agentDetail.noRuns")}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {runs.rows.slice(0, 3).map((run) => (
                <li key={run.id}>
                  <Link
                    to={`${routes.agents}?${new URLSearchParams({
                      section: "runs",
                      board: run.boardId,
                      run: run.id,
                    }).toString()}`}
                    data-testid={`agent-detail-run-${run.id}`}
                    className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-card/70 px-2.5 py-2 hover:border-primary/40 hover:bg-hover/40"
                  >
                    <span
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-border bg-surface text-muted-foreground"
                      aria-hidden
                    >
                      <History className="h-3.5 w-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <b className="block truncate text-ui-label font-[650] text-foreground">
                        {runTitle(run, t, group.name)}
                      </b>
                      <span className="mt-0.5 block truncate text-ui-meta text-muted-foreground">
                        {boardTitle(run.boardId)} ·{" "}
                        {formatDate(run.createdAt, lang, hour12)}
                      </span>
                    </span>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mt-3" data-testid="agent-session-list">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h2 className="text-ui-label font-[650] text-foreground">
              {t("agents.stats.sessions")} · {group.rows.length}
            </h2>
            <Link
              to={`${routes.agents}?${new URLSearchParams({
                section: "sessions",
                agent: tokenId,
              }).toString()}`}
              className="inline-flex min-h-9 items-center text-ui-meta font-semibold text-muted-foreground hover:text-foreground"
            >
              {t("agents.shell.viewAll")}
            </Link>
          </div>
          <ul className="space-y-1.5">
            {group.rows
              .slice()
              .sort(
                (a, b) =>
                  Number(isLiveSession(b)) - Number(isLiveSession(a)) ||
                  lastSeenAt(b) - lastSeenAt(a),
              )
              .slice(0, 5)
              .map((row) => (
                <li key={row.id}>
                  <Link
                    to={`${routes.agents}?${new URLSearchParams({
                      section: "sessions",
                      board: row.boardId,
                      session: row.id,
                    }).toString()}`}
                    data-testid={`agent-detail-session-${row.id}`}
                    className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-card/60 px-2.5 py-2 hover:border-primary/40 hover:bg-hover/40"
                  >
                    <span className="min-w-0 flex-1">
                      <b className="block truncate text-ui-label font-[650] text-foreground">
                        {row.name ?? shortId(row.id)}
                      </b>
                      <span className="mt-0.5 block truncate text-ui-meta text-muted-foreground">
                        {row.boardTitle}
                        {row.clientName === null ? "" : ` · ${row.clientName}`}
                      </span>
                    </span>
                    <SessionStatePill session={row} />
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  </Link>
                </li>
              ))}
          </ul>
        </section>
      </div>

      <div className="sticky bottom-0 -mx-3.5 mt-3 shrink-0 border-t border-border bg-surface/95 px-3.5 pt-2.5 pb-[max(10px,env(safe-area-inset-bottom))]">
        {state.isAgentToken ? (
          <p className="m-0 flex items-start gap-1.5 text-ui-label leading-[1.45] text-muted-foreground">
            <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            {t("agents.agentOnly")}
          </p>
        ) : own && ownToken && stopAllOnly ? (
          <p
            className="m-0 text-ui-label leading-[1.45] text-muted-foreground"
            data-testid="agent-detail-stop-all"
          >
            {t("agents.agentDetail.stopAllPaused")}
          </p>
        ) : own && ownToken ? (
          <div className="flex items-center justify-between gap-2">
            <p className="m-0 min-w-0 text-ui-meta leading-[1.35] text-muted-foreground">
              {paused
                ? t("agents.agentDetail.resumeBody")
                : t("agents.agentDetail.pauseBody")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="agent-detail-pause"
              className="shrink-0 max-md:min-h-11"
              onClick={() => setConfirm(paused ? "resume" : "pause")}
            >
              {paused ? (
                <Play className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <Pause className="h-3.5 w-3.5" aria-hidden />
              )}
              {paused
                ? t("agents.agentDetail.resume")
                : t("agents.agentDetail.pause")}
            </Button>
          </div>
        ) : (
          <p
            className="m-0 text-ui-label leading-[1.45] text-muted-foreground"
            data-testid="agent-detail-readonly"
          >
            {t("agents.agentDetail.ownerOnly")}
          </p>
        )}
      </div>

      <AgentConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirm(null);
        }}
        icon={confirm === "resume" ? Play : Pause}
        tone="primary"
        title={
          confirm === "resume"
            ? t("agents.agentDetail.resumeTitle")
            : t("agents.agentDetail.pauseTitle")
        }
        description={
          confirm === "resume"
            ? t("agents.agentDetail.resumeBody")
            : t("agents.agentDetail.pauseBody")
        }
        confirmLabel={
          confirm === "resume"
            ? t("agents.agentDetail.resume")
            : t("agents.agentDetail.pause")
        }
        onConfirm={() => void applyTokenAction()}
        busy={busy}
        error={error}
        requestId={actionRequestId}
        testId="agent-detail-pause-dialog"
        confirmTestId="agent-detail-pause-confirm"
        cancelTestId="agent-detail-pause-cancel"
      />
    </section>
  );
}

function uniqueBoards(rows: AgentSessionRow[]): string[] {
  return [...new Set(rows.map((row) => row.boardId))];
}
