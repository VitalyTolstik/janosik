import {
  workflowDoneColumnIds,
  type AgentSessionDto,
  type ApprovalRequestDto,
  type Board,
  type BoardAgentPolicyStateDto,
  type RevertPreviewDto,
  type RunSummaryDto,
} from "@janosik/shared";
import { ClipboardCheck, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { DialogFooter } from "@/components/ui/dialog";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useI18n } from "@/i18n";
import { useBoardLive } from "@/store/board-live";
import {
  AgentActionDialog,
  type AgentSessionAction,
} from "@/components/agents/AgentActionDialog";
import {
  ApprovalRiskBadge,
  ApprovalStatusBadge,
} from "@/components/approvals/approval-ui";
import { RunKindChip, RunStatusBadge } from "@/components/agents/run-ui";
import { SessionStatusPill } from "@/components/agents/session-ui";
import { needsNudge } from "@/components/agents/agent-model";
import { StatusBadge } from "@/components/agents/status-badge";

type Activity = {
  approvals: ApprovalRequestDto[];
  sessions: AgentSessionDto[];
  runs: RunSummaryDto[];
  policy: BoardAgentPolicyStateDto;
};
type Review =
  | { type: "approval"; value: ApprovalRequestDto }
  | { type: "run"; value: RevertPreviewDto; commandId: string };
type RequestScope = "policy" | "inspect" | "review";
type RequestError = "failed" | "approvalConflict";

function isApprovalConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === "approval_conflict";
}

export function AgentActivity({
  boardId,
  board,
  initialApproval = null,
}: {
  boardId: string;
  board: Pick<Board, "columns" | "workflow"> | undefined;
  initialApproval?: string | null;
}) {
  const { t, lang } = useI18n();
  const { agentControl, activity } = useBoardLive();
  const [revision, refresh] = useState(0);
  const [view, setView] = useState<Activity>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [errors, setErrors] = useState<
    Partial<Record<RequestScope, RequestError>>
  >({});
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [sessionAction, setSessionAction] = useState<{
    row: AgentSessionDto;
    type: AgentSessionAction;
  }>();
  const pending = useRef(false);
  const reviewOpener = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!initialApproval || !/^[A-Za-z0-9_-]{1,128}$/u.test(initialApproval))
      return;
    let current = true;
    void api.getApproval(boardId, initialApproval).then(
      (value) => {
        if (current) setReview({ type: "approval", value });
      },
      () => {
        if (current)
          setErrors((previous) => ({ ...previous, inspect: "failed" }));
      },
    );
    return () => {
      current = false;
    };
  }, [boardId, initialApproval]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const queueRefresh = () => {
      if (timer !== undefined || document.hidden) return;
      timer = setTimeout(() => {
        timer = undefined;
        refresh((value) => value + 1);
      }, 100);
    };
    const close = [
      agentControl.subscribeAgent(queueRefresh),
      agentControl.subscribeApproval(queueRefresh),
      agentControl.subscribeRun(queueRefresh),
      activity.onRecovery(queueRefresh),
    ];
    document.addEventListener("visibilitychange", queueRefresh);
    return () => {
      document.removeEventListener("visibilitychange", queueRefresh);
      clearTimeout(timer);
      for (const unsubscribe of close) unsubscribe();
    };
  }, [agentControl, activity]);

  useEffect(() => {
    let current = true;
    if (document.hidden) return;
    void Promise.all([
      api.listApprovals(boardId, { limit: 50 }),
      api.listAgentSessions(boardId),
      api.listRuns(boardId, { limit: 25 }),
      api.getBoardAgentPolicy(boardId),
    ]).then(
      ([approvals, sessions, runs, policy]) => {
        if (!current) return;
        setView({ approvals, sessions, runs, policy });
        setLoadFailed(false);
      },
      () => {
        if (current) setLoadFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [boardId, revision]);

  function setRequestError(scope: RequestScope, error?: RequestError) {
    setErrors((previous) => ({ ...previous, [scope]: error }));
  }

  function closeReview() {
    setReview(null);
    setRequestError("review");
  }

  async function act(scope: RequestScope, task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await task();
      setRequestError(scope);
    } catch (error) {
      setRequestError(
        scope,
        isApprovalConflict(error) ? "approvalConflict" : "failed",
      );
    } finally {
      pending.current = false;
      setBusy(false);
      refresh((value) => value + 1);
    }
  }

  async function decide(
    value: ApprovalRequestDto,
    decision: "approve" | "reject",
  ) {
    try {
      await api.decideApproval(boardId, value.id, {
        decision,
        planHash: value.planHash,
      });
      closeReview();
    } catch (error) {
      if (isApprovalConflict(error)) {
        // The list refresh cannot replace the detail of the plan under review.
        setRequestError("review", "approvalConflict");
        const latest = await api
          .getApproval(boardId, value.id)
          .catch(() => undefined);
        if (latest) setReview({ type: "approval", value: latest });
      }
      throw error;
    }
  }

  const columns = board?.columns ?? [];
  const doneIds = board ? workflowDoneColumnIds(board) : [];
  const doneTitles = columns
    .filter(({ id }) => doneIds.includes(id))
    .map(({ title }) => (lang === "ru" ? `«${title}»` : title));
  const ruleLabel = doneTitles.length
    ? t("desktop.agentWork.requireDoneNamed", {
        columns: new Intl.ListFormat(lang, { type: "disjunction" }).format(
          doneTitles,
        ),
      })
    : t("desktop.agentWork.requireDone");

  const plan = review?.type === "approval" ? review.value.plan : undefined;
  const commands = plan?.boardId === boardId ? (plan.commands ?? []) : [];
  const destinationIds = new Set(
    commands.flatMap(({ action }) =>
      action.type === "MOVE_CARD" && typeof action.toColumnId === "string"
        ? [action.toColumnId]
        : [],
    ),
  );
  const destinations = columns.filter(({ id }) => destinationIds.has(id));

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" aria-busy={busy}>
      <div className="space-y-4 p-4">
        <header className="flex flex-wrap items-center justify-end gap-3">
          {view && (
            <label className="flex min-w-0 flex-[1_1_15rem] cursor-pointer items-center gap-3 text-ui-body">
              <Switch
                aria-label={ruleLabel}
                disabled={busy}
                checked={view.policy.effective.requireApprovalFor.includes(
                  "move_to_done",
                )}
                onCheckedChange={(next) => {
                  void act("policy", async () => {
                    const requested =
                      view.policy.effective.requireApprovalFor.filter(
                        (key) => key !== "move_to_done",
                      );
                    const policy = await api.updateBoardAgentPolicy(boardId, {
                      version: view.policy.version,
                      policy: {
                        ...view.policy.effective,
                        requireApprovalFor: next
                          ? [...requested, "move_to_done"]
                          : requested,
                      },
                    });
                    setView((prev) => (prev ? { ...prev, policy } : prev));
                  });
                }}
              />
              <span className="min-w-0 wrap-anywhere">{ruleLabel}</span>
            </label>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => refresh((value) => value + 1)}
          >
            {t("desktop.agentWork.refresh")}
          </Button>
        </header>
        {loadFailed && (
          <RequestProblem>{t("desktop.agentWork.error")}</RequestProblem>
        )}
        {errors.policy && (
          <RequestProblem>{t("desktop.agentWork.policyError")}</RequestProblem>
        )}
        {errors.inspect && (
          <RequestProblem>{t("desktop.agentWork.inspectError")}</RequestProblem>
        )}
        {!view && !loadFailed && <p role="status">{t("common.loading")}</p>}
        {view && (
          <>
            <Section
              title={t("desktop.agentWork.approvals")}
              empty={view.approvals.length === 0}
              label={t("desktop.agentWork.empty")}
            >
              {view.approvals.map((row) => (
                <li
                  key={row.id}
                  className="flex flex-wrap items-center gap-2 py-2.5"
                >
                  <div className="min-w-0 flex-[1_1_7rem] wrap-anywhere text-sm">
                    {row.cardIssueKey ?? row.actionType}
                  </div>
                  <ApprovalRiskBadge risk={row.risk} />
                  <ApprovalStatusBadge status={row.status} />
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={(event) => {
                      reviewOpener.current = event.currentTarget;
                      void act("inspect", async () =>
                        setReview({
                          type: "approval",
                          value: await api.getApproval(boardId, row.id),
                        }),
                      );
                    }}
                  >
                    {t("desktop.agentWork.inspect")}
                  </Button>
                </li>
              ))}
            </Section>
            <Section
              title={t("desktop.agentWork.sessions")}
              empty={view.sessions.length === 0}
              label={t("desktop.agentWork.empty")}
            >
              {view.sessions.map((row) => (
                <li
                  key={row.id}
                  className="flex flex-wrap items-center gap-2 py-2.5"
                >
                  <div className="min-w-0 flex-[1_1_7rem] truncate text-sm">
                    {row.name ?? row.clientName ?? row.id}
                  </div>
                  {row.endedAt === null && needsNudge(row) ? (
                    <StatusBadge
                      status="stale"
                      tone="warn"
                      label={t("agents.status.stale")}
                    />
                  ) : (
                    <SessionStatusPill status={row.status} />
                  )}
                  {row.endedAt === null && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          setSessionAction({
                            row,
                            type: row.pausedAt === null ? "pause" : "resume",
                          })
                        }
                      >
                        {t(
                          row.pausedAt === null
                            ? "agents.action.confirmPause"
                            : "agents.action.confirmResume",
                        )}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setSessionAction({ row, type: "end" })}
                      >
                        {t("agents.action.confirmEnd")}
                      </Button>
                    </>
                  )}
                </li>
              ))}
            </Section>
            <Section
              title={t("desktop.agentWork.runs")}
              empty={view.runs.length === 0}
              label={t("desktop.agentWork.empty")}
            >
              {view.runs.map((row) => (
                <li
                  key={row.id}
                  className="flex flex-wrap items-center gap-2 py-2.5"
                >
                  <span className="min-w-0 flex-[1_1_7rem] text-sm">
                    {new Date(row.createdAt).toLocaleString()}
                  </span>
                  <RunKindChip kind={row.kind} />
                  <RunStatusBadge status={row.status} />
                  {row.status === "applied" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={(event) => {
                        reviewOpener.current = event.currentTarget;
                        void act("inspect", async () => {
                          const value = await api.previewRunRevert(
                            boardId,
                            row.id,
                          );
                          setReview({
                            type: "run",
                            value,
                            commandId: crypto.randomUUID(),
                          });
                        });
                      }}
                    >
                      {t("desktop.agentWork.previewRevert")}
                    </Button>
                  )}
                </li>
              ))}
            </Section>
          </>
        )}
      </div>
      {sessionAction && (
        <AgentActionDialog
          inWorkspace
          action={sessionAction.type}
          row={{ ...sessionAction.row, boardTitle: "", tokenName: null }}
          onClose={() => setSessionAction(undefined)}
          onSaved={() => refresh((value) => value + 1)}
        />
      )}
      {review && (
        <WorkspaceDialog
          open
          nested
          containFocus
          returnFocusRef={reviewOpener}
          testId="desktop-agent-review"
          contentClassName="min-w-0 space-y-4"
          onBeforeLeave={busy ? ({ cancel }) => cancel() : undefined}
          onOpenChange={(open) => {
            if (!open && !pending.current) closeReview();
          }}
          icon={review.type === "approval" ? ClipboardCheck : Undo2}
          title={t(
            review.type === "approval"
              ? "desktop.agentWork.inspect"
              : "desktop.agentWork.previewRevert",
          )}
          description={t(
            review.type === "approval"
              ? "desktop.agentWork.exactPlan"
              : "desktop.agentWork.revertDetails",
          )}
        >
          {review.type === "approval" && (
            <ApprovalStatusBadge status={review.value.status} />
          )}
          {errors.review && (
            <RequestProblem>
              {t(
                errors.review === "approvalConflict"
                  ? "desktop.agentWork.approvalConflict"
                  : "desktop.agentWork.error",
              )}
            </RequestProblem>
          )}
          {destinations.length > 0 && (
            <ul className="space-y-1 text-sm">
              {destinations.map(({ id, title }) => (
                <li className="wrap-anywhere" key={id}>
                  {t("agents.approvals.moveDestination", { column: title })}
                </li>
              ))}
            </ul>
          )}
          <pre
            className="max-h-[48vh] overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs"
            tabIndex={0}
          >
            {JSON.stringify(
              review.type === "approval"
                ? review.value.plan
                : review.value.canRevert
                  ? review.value.diff
                  : review.value.conflicts,
              null,
              2,
            )}
          </pre>
          <DialogFooter className="sticky bottom-0 flex-wrap border-t bg-surface py-3">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={closeReview}
            >
              {t("common.close")}
            </Button>
            {review.type === "approval" &&
              review.value.status === "pending" &&
              review.value.plan && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void act("review", () => decide(review.value, "reject"))
                    }
                  >
                    {t("desktop.agentWork.reject")}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void act("review", () => decide(review.value, "approve"))
                    }
                  >
                    {t("desktop.agentWork.approve")}
                  </Button>
                </>
              )}
            {review.type === "run" && review.value.canRevert && (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void act("review", async () => {
                    await api.revertRun(boardId, review.value.run.id, {
                      commandId: review.commandId,
                    });
                    closeReview();
                  })
                }
              >
                {t("desktop.agentWork.revert")}
              </Button>
            )}
          </DialogFooter>
        </WorkspaceDialog>
      )}
    </div>
  );
}

function RequestProblem({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-surface p-3 text-sm text-foreground"
    >
      {children}
    </p>
  );
}

function Section({
  title,
  empty,
  label,
  children,
}: {
  title: string;
  empty: boolean;
  label: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-lg border p-4">
      <h2 className="mb-1.5 font-semibold">{title}</h2>
      {empty ? (
        <p className="text-sm text-muted-foreground">{label}</p>
      ) : (
        <ul className="divide-y">{children}</ul>
      )}
    </section>
  );
}
