import { useEffect, useMemo, useRef, useState } from "react";
import { GitBranch, KeyRound, Shield } from "lucide-react";
import {
  cardIssueKeyExample,
  type BoardSummary,
  type BoardWorkflow,
} from "@janosik/shared";

import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { WorkflowSettings } from "@/components/board/workflow/WorkflowSettings";
import {
  BoardSettingsShell,
  type BoardSettingsRailItem,
  type BoardSettingsSectionId,
} from "@/components/board/settings/BoardSettingsShell";
import { restoreBoardSettingsFocus } from "@/components/board/settings/focus";
import { AgentsAutomationSettings } from "@/components/board/settings/AgentsAutomationSettings";
import { usePendingApprovals } from "@/components/agents/use-pending-approvals";
import { useToast } from "@/components/Toast";
import { useI18n } from "@/i18n";
import {
  useBoardAccess,
  useBoardActions,
  useBoardState,
} from "@/store/BoardContext";

interface BoardSettingsDialogProps {
  open: boolean;
  routed?: boolean;
  onOpenChange: (open: boolean) => void;
  initialSection?: BoardSettingsSectionId;
  section?: BoardSettingsSectionId;
  onSectionChange?: (section: BoardSettingsSectionId) => void;
  /** Opens the board Agent Control on Live, keeping the board deep link. */
  onOpenLiveControls?: () => void;
}

/**
 * «Настройки доски» (board ADMIN only). The shell owns the dialog frame and
 * the top-level `Workflow | Agents & automation` rail; this component owns the
 * combined dirty state and the workflow save transport. Both sections stay
 * mounted after their first visit, so switching the rail never drops a draft.
 */
export function BoardSettingsDialog({
  open,
  routed,
  onOpenChange,
  initialSection = "workflow",
  section: routedSection,
  onSectionChange,
  onOpenLiveControls,
}: BoardSettingsDialogProps) {
  const { t } = useI18n();
  const toast = useToast();
  const { board } = useBoardState();
  const { setBoardWorkflow } = useBoardActions();
  const { role } = useBoardAccess();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const leaveApproved = useRef(false);
  const [saving, setSaving] = useState(false);
  const [workflowDirty, setWorkflowDirty] = useState(false);
  const [policyDirty, setPolicyDirty] = useState(false);
  const [policyNeverSaved, setPolicyNeverSaved] = useState(false);
  const [liveConfirmOpen, setLiveConfirmOpen] = useState(false);
  const [localSection, setLocalSection] =
    useState<BoardSettingsSectionId>(initialSection);
  const section = routedSection ?? localSection;
  const [policyMounted, setPolicyMounted] = useState(section === "agents");
  if (section === "agents" && !policyMounted) setPolicyMounted(true);
  const dirty = workflowDirty || policyDirty;
  const boardId = board?.id;
  const boardTitle = board?.title;
  const boardCardCount = board ? Object.keys(board.cards).length : 0;
  const boardColumnCount = board?.columns.length ?? 0;
  const adminBoard = useMemo<BoardSummary[]>(() => {
    if (boardId === undefined || boardTitle === undefined || role !== "ADMIN") {
      return [];
    }
    return [
      {
        id: boardId,
        title: boardTitle,
        role,
        counters: { cards: boardCardCount, columns: boardColumnCount },
      },
    ];
  }, [boardId, boardTitle, boardCardCount, boardColumnCount, role]);
  const pending = usePendingApprovals({
    boards: adminBoard,
    enabled: adminBoard.length > 0,
  });
  const pendingCount = board ? (pending.counts[board.id] ?? null) : null;
  if (!board) return null;

  const sections: BoardSettingsRailItem[] = [
    {
      id: "workflow",
      label: t("board.settings.shell.workflow"),
      icon: GitBranch,
    },
    {
      id: "keys",
      label: t("board.settings.keys.title"),
      icon: KeyRound,
    },
    {
      id: "agents",
      label: t("board.settings.shell.agents"),
      icon: Shield,
      badge:
        role === "ADMIN" &&
        !pending.error &&
        pendingCount !== null &&
        pendingCount > 0
          ? pendingCount > 99
            ? "99+"
            : String(pendingCount)
          : undefined,
    },
  ];

  const save = async (
    workflow: BoardWorkflow | undefined,
  ): Promise<boolean> => {
    setSaving(true);
    try {
      const outcome = await setBoardWorkflow(workflow, board.id);
      // The server refused: the command layer already rolled the optimistic
      // change back and showed the reason. Keep the dialog and its draft open
      // so the admin can fix the config instead of losing it. A transport
      // rejection means the same: no success until the server acknowledged.
      if (outcome === false) return false;
      toast.success(t("workflow.savedToast"));
      // A save can outlive its dialog (board switch, discard, reopen). Only
      // the live instance may close and return focus; the unmounted closure
      // would otherwise steal focus from the newly opened B dialog.
      if (!policyDirty && mountedRef.current) {
        // A successful save bypasses the discard guard: there is nothing left
        // to lose in this section. The policy draft still guards the close.
        leaveApproved.current = true;
        onOpenChange(false);
        if (!routed) restoreBoardSettingsFocus();
      }
      return true;
    } catch {
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Policy edits keep their own wording; workflow-only edits keep the workflow
  // confirmation that the existing tests and e2e flows assert.
  const discardTitle = policyDirty
    ? t("board.settings.shell.discardTitle")
    : t("workflow.discardTitle");
  const discardDescription = policyDirty
    ? t("board.settings.shell.discardDescription")
    : t("workflow.discardDescription");

  const openLiveControls = () => {
    if (onOpenLiveControls === undefined) return;
    if (dirty) {
      setLiveConfirmOpen(true);
      return;
    }
    if (!routed) onOpenChange(false);
    onOpenLiveControls();
  };

  const confirmOpenLiveControls = () => {
    setLiveConfirmOpen(false);
    leaveApproved.current = true;
    if (!routed) onOpenChange(false);
    onOpenLiveControls?.();
  };

  return (
    <>
      <BoardSettingsShell
        open={open}
        routed={routed}
        canLeave={() => !dirty || leaveApproved.current}
        confirmation={
          routed ? (
            <ConfirmDialog
              presentation="inline"
              open={liveConfirmOpen}
              onOpenChange={setLiveConfirmOpen}
              title={discardTitle}
              description={discardDescription}
              confirmLabel={t("workflow.discard")}
              destructive
              onConfirm={confirmOpenLiveControls}
            />
          ) : null
        }
        onOpenChange={onOpenChange}
        title={board.title}
        subtitle={t("board.settings.shell.subtitle")}
        sections={sections}
        section={section}
        onSectionChange={onSectionChange ?? setLocalSection}
        dirty={dirty}
        saving={saving}
        savedLabel={
          section === "agents" && policyNeverSaved
            ? t("board.settings.agents.defaultsStatus")
            : undefined
        }
        discardTitle={discardTitle}
        discardDescription={discardDescription}
        discardConfirmLabel={t("workflow.discard")}
      >
        <div
          id="board-settings-panel-workflow"
          role="tabpanel"
          aria-labelledby="board-settings-tab-workflow"
          hidden={section !== "workflow"}
          className="h-full min-h-0"
        >
          <div className="flex h-full min-h-0 flex-col">
            <WorkflowSettings
              columns={board.columns}
              cards={board.cards}
              workflow={board.workflow}
              workflowInvalid={board.workflowInvalid}
              canEdit={role === "ADMIN"}
              role={role}
              saving={saving}
              shellDirty={dirty}
              shellSaving={saving}
              onSave={save}
              onDirtyChange={setWorkflowDirty}
              testIdPrefix="workflow"
              variant="dialog"
              insideSettingsShell
            />
          </div>
        </div>
        <div
          id="board-settings-panel-keys"
          role="tabpanel"
          aria-labelledby="board-settings-tab-keys"
          hidden={section !== "keys"}
          className="h-full min-h-0 overflow-y-auto"
        >
          <section
            data-testid="board-settings-keys-panel"
            className={
              routed ? "space-y-4 p-4" : "mx-auto max-w-2xl space-y-4 p-1"
            }
          >
            <div>
              <h3 className="text-ui-title font-semibold">
                {t("board.settings.keys.heading")}
              </h3>
              <p className="mt-1 text-ui-body text-muted-foreground">
                {t("board.settings.keys.description")}
              </p>
            </div>
            <dl className="grid gap-3 rounded-lg border border-border/70 bg-card/60 p-4 sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-ui-micro uppercase tracking-wide text-muted-foreground">
                  {t("board.settings.keys.prefix")}
                </dt>
                <dd
                  data-testid="board-key-prefix"
                  className="mt-1 font-mono text-ui-title font-semibold"
                >
                  {board.cardKeyPrefix ?? "—"}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-ui-micro uppercase tracking-wide text-muted-foreground">
                  {t("board.settings.keys.example")}
                </dt>
                <dd
                  data-testid="board-key-example"
                  className="mt-1 font-mono text-ui-title font-semibold"
                >
                  {cardIssueKeyExample(board.cardKeyPrefix)}
                </dd>
              </div>
            </dl>
            <p className="text-ui-label text-muted-foreground">
              {t("board.settings.keys.stable")}
            </p>
          </section>
        </div>
        <div
          id="board-settings-panel-agents"
          role="tabpanel"
          aria-labelledby="board-settings-tab-agents"
          hidden={section !== "agents"}
          className="h-full min-h-0"
        >
          {policyMounted ? (
            <AgentsAutomationSettings
              role={role}
              onDirtyChange={setPolicyDirty}
              onNeverSavedChange={setPolicyNeverSaved}
              onOpenLiveControls={openLiveControls}
            />
          ) : null}
        </div>
      </BoardSettingsShell>
      {routed ? null : (
        <ConfirmDialog
          open={liveConfirmOpen}
          onOpenChange={setLiveConfirmOpen}
          title={discardTitle}
          description={discardDescription}
          confirmLabel={t("workflow.discard")}
          destructive
          onConfirm={confirmOpenLiveControls}
        />
      )}
    </>
  );
}
