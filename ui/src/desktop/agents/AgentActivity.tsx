import type {
  AgentSessionDto,
  ApprovalRequestDto,
  BoardAgentPolicyStateDto,
  RevertPreviewDto,
  RunSummaryDto,
} from "@janosik/shared";
import { ClipboardCheck, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "@/api/client";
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

type Activity = {
  approvals: ApprovalRequestDto[];
  sessions: AgentSessionDto[];
  runs: RunSummaryDto[];
  policy: BoardAgentPolicyStateDto;
};
type Review =
  | { type: "approval"; value: ApprovalRequestDto }
  | { type: "run"; value: RevertPreviewDto; commandId: string };

export function AgentActivity({
  boardId,
  initialApproval = null,
}: {
  boardId: string;
  initialApproval?: string | null;
}) {
  const { t } = useI18n();
  const { agentControl, activity } = useBoardLive();
  const [revision, refresh] = useState(0);
  const [view, setView] = useState<Activity>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [sessionAction, setSessionAction] = useState<{
    row: AgentSessionDto;
    type: AgentSessionAction;
  }>();
  const pending = useRef(false);

  useEffect(() => {
    if (!initialApproval || !/^[A-Za-z0-9_-]{1,128}$/u.test(initialApproval))
      return;
    let current = true;
    void api.getApproval(boardId, initialApproval).then(
      (value) => {
        if (current) setReview({ type: "approval", value });
      },
      () => {
        if (current) setFailed(true);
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
        setFailed(false);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [boardId, revision]);

  async function act(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await task();
    } catch {
      setFailed(true);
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
    await api.decideApproval(boardId, value.id, {
      decision,
      planHash: value.planHash,
    });
    setReview(null);
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" aria-busy={busy}>
      <div className="space-y-4 p-4">
        <header className="flex flex-wrap items-center justify-end gap-3">
          {view && (
            <label className="flex min-w-0 flex-[1_1_15rem] cursor-pointer items-center gap-3 text-ui-body">
              <Switch
                aria-label={t("desktop.agentWork.requireDone")}
                disabled={busy}
                checked={view.policy.effective.requireApprovalFor.includes(
                  "move_to_done",
                )}
                onCheckedChange={(next) => {
                  void act(async () => {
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
              {t("desktop.agentWork.requireDone")}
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
        {failed && (
          <p role="alert" className="text-sm text-destructive">
            {t("desktop.agentWork.error")}
          </p>
        )}
        {!view && !failed && <p role="status">{t("common.loading")}</p>}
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
                    onClick={() =>
                      void act(async () =>
                        setReview({
                          type: "approval",
                          value: await api.getApproval(boardId, row.id),
                        }),
                      )
                    }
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
                  <SessionStatusPill status={row.status} />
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
                      onClick={() =>
                        void act(async () => {
                          const value = await api.previewRunRevert(
                            boardId,
                            row.id,
                          );
                          setReview({
                            type: "run",
                            value,
                            commandId: crypto.randomUUID(),
                          });
                        })
                      }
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
          testId="desktop-agent-review"
          contentClassName="min-w-0 space-y-4"
          onBeforeLeave={busy ? ({ cancel }) => cancel() : undefined}
          onOpenChange={(open) => {
            if (!open && !pending.current) setReview(null);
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
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {t("desktop.agentWork.error")}
            </p>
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
              onClick={() => setReview(null)}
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
                      void act(() => decide(review.value, "reject"))
                    }
                  >
                    {t("desktop.agentWork.reject")}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void act(() => decide(review.value, "approve"))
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
                  void act(async () => {
                    await api.revertRun(boardId, review.value.run.id, {
                      commandId: review.commandId,
                    });
                    setReview(null);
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
