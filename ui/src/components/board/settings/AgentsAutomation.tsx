import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Info,
  Lock,
  RefreshCw,
  RotateCcw,
  Terminal,
} from "lucide-react";
import type { BoardAgentPolicyAction, BoardRole } from "@janosik/shared";

import { isApiEnabled } from "@/api/client";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useToast } from "@/components/Toast";
import { formatRelative, useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { useBoardLive } from "@/store/board-live";
import { useBoardState } from "@/store/BoardContext";
import { PolicyResetDialog } from "./PolicyResetDialog";
import {
  DESTRUCTIVE_POLICY_ACTIONS,
  EDITABLE_POLICY_ACTIONS,
  POLICY_LIMITS,
  POLICY_TRIGGER_ORDER,
  isDefaultPolicy,
  isDestructivePolicyAction,
  policyOfDraft,
  type PolicyField,
  type PolicyFieldValue,
} from "./policy-model";
import { usePolicyDraft, type PolicySaveError } from "./usePolicyDraft";

type Translate = ReturnType<typeof useI18n>["t"];

const ACTION_KEYS: Record<BoardAgentPolicyAction, MessageKey> = {
  move_to_done: "agentControl.policy.action.moveToDone",
  delete_card: "agentControl.policy.action.deleteCard",
  delete_column: "agentControl.policy.action.deleteColumn",
  delete_label: "agentControl.policy.action.deleteLabel",
  delete_checklist: "agentControl.policy.action.deleteChecklist",
  delete_checklist_item: "agentControl.policy.action.deleteChecklistItem",
  archive_column_cards: "agentControl.policy.action.archiveColumnCards",
  delete_board: "agentControl.policy.action.deleteBoard",
  "member.invite": "agentControl.policy.action.memberInvite",
  "member.update": "agentControl.policy.action.memberUpdate",
  "member.remove": "agentControl.policy.action.memberRemove",
  "share.create": "agentControl.policy.action.shareCreate",
  "share.update": "agentControl.policy.action.shareUpdate",
  "share.revoke": "agentControl.policy.action.shareRevoke",
  "share.delete": "agentControl.policy.action.shareDelete",
  "attachment.delete": "agentControl.policy.action.attachmentDelete",
  "workflow.update": "agentControl.policy.action.workflowUpdate",
};

const FIELD_KEYS: Record<PolicyField, MessageKey> = {
  destructive: "agentControl.policy.destructiveTitle",
  requireApprovalFor: "agentControl.policy.approvalListTitle",
  maxCommandsPerRun: "board.settings.agents.commandsPerRun",
  maxCardsPerRun: "board.settings.agents.cardsPerRun",
  approvalTtlMinutes: "board.settings.agents.approvalTtl",
};

function errorText(error: PolicySaveError | null, t: Translate): string | null {
  if (error === null) return null;
  switch (error.kind) {
    case "offline":
      return t("agentControl.error.offline");
    case "forbidden":
      return t("agentControl.error.forbidden");
    case "pat":
      return t("agentControl.policy.sessionOnly");
    default:
      return t("agentControl.error.generic");
  }
}

function conflictValue(
  field: PolicyField,
  value: PolicyFieldValue,
  other: PolicyFieldValue,
  t: Translate,
): string {
  switch (field) {
    case "destructive":
      return value === "approval"
        ? t("agentControl.policy.destructiveApproval")
        : t("agentControl.policy.destructiveDeny");
    case "requireApprovalFor": {
      const actions = Array.isArray(value) ? value : [];
      const otherActions = Array.isArray(other) ? other : [];
      const otherSet = new Set(otherActions);
      const difference = actions.filter((action) => !otherSet.has(action));
      const visible = difference.length > 0 ? difference : actions;
      return visible.length === 0
        ? t("board.settings.agents.conflictNoTriggers")
        : visible.map((action) => t(ACTION_KEYS[action])).join(", ");
    }
    default:
      return String(value);
  }
}

function PolicyNumberField({
  id,
  label,
  value,
  onChange,
  min,
  max,
  suffix,
  invalid,
  error,
  testId,
  disabled = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  min: number;
  max: number;
  suffix: string;
  invalid: boolean;
  error: string;
  testId: string;
  disabled?: boolean;
}) {
  const errorId = `${id}-error`;
  const step = (delta: number) => {
    const current = value.trim() === "" ? min : Number(value);
    const next = Math.min(max, Math.max(min, current + delta));
    onChange(String(next));
  };
  return (
    <div className="grid min-w-0 row-span-3 grid-rows-subgrid gap-0">
      <label
        htmlFor={id}
        className="mb-[3px] block self-end text-ui-label font-semibold leading-[1.45] text-muted-foreground"
      >
        {label}
      </label>
      <div
        className={cn(
          "flex h-[30px] items-center overflow-hidden rounded-[5px] border bg-[color-mix(in_oklab,var(--background)_32%,transparent)] focus-within:border-primary focus-within:ring-[3px] focus-within:ring-primary/15 max-md:h-11",
          invalid ? "border-danger" : "border-border",
        )}
      >
        <input
          id={id}
          data-testid={testId}
          type="text"
          inputMode="numeric"
          value={value}
          disabled={disabled}
          aria-label={label}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(event) => onChange(event.target.value.replace(/\D/g, ""))}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp") {
              event.preventDefault();
              step(1);
            }
            if (event.key === "ArrowDown") {
              event.preventDefault();
              step(-1);
            }
          }}
          className="min-w-0 flex-1 border-0 bg-transparent px-1.5 text-ui-body leading-[1.45] tabular-nums text-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11"
        />
        <span className="whitespace-nowrap pr-1.5 text-ui-meta leading-[1.45] text-muted-foreground">
          {suffix}
        </span>
      </div>
      {invalid ? (
        <span
          id={errorId}
          className="mt-1 block text-ui-label leading-[1.4] text-[color:var(--agent-tone-danger)]"
        >
          {error}
        </span>
      ) : null}
    </div>
  );
}

/**
 * TASK-179.7 — Board Settings → Agents & automation.
 *
 * The full policy editor: destructive gate, approval triggers, run limits,
 * TTL and the fixed approver role. Dirty state is reported to the Board
 * Settings shell; the field-level CAS merge lives in `usePolicyDraft`.
 */
export function AgentsAutomation({
  role,
  onDirtyChange,
  onNeverSavedChange,
  onOpenLiveControls,
}: {
  role: BoardRole | undefined;
  onDirtyChange?: (dirty: boolean) => void;
  onNeverSavedChange?: (neverSaved: boolean) => void;
  onOpenLiveControls?: () => void;
}) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const { board } = useBoardState();
  const live = useBoardLive();
  const boardId = board?.id;
  const policy = usePolicyDraft({
    boardId,
    enabled: role === "ADMIN",
    onDirtyChange,
  });
  const [showKeys, setShowKeys] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const resetConfirmed = useRef(false);
  const resetButton = useRef<HTMLButtonElement>(null);
  const limitsHeading = useRef<HTMLHeadingElement>(null);
  const lastField = useRef<HTMLElement | null>(null);
  const destructiveSectionRef = useRef<HTMLElement | null>(null);
  const destructiveInputRef = useRef<HTMLInputElement | null>(null);

  const focusDestructiveMode = () => {
    destructiveSectionRef.current?.scrollIntoView?.({
      block: "nearest",
      behavior: "smooth",
    });
    destructiveInputRef.current?.focus({ preventScroll: true });
  };

  const livePause = useSyncExternalStore(live.agentControl.subscribe, () =>
    live.agentControl.getBoardPause(boardId),
  );
  const paused =
    livePause?.paused ??
    (policy.state?.paused === true ||
      (board?.agentsPausedAt !== undefined && board.agentsPausedAt !== null));
  const pauseReason =
    livePause?.paused === false
      ? null
      : (livePause?.reason ??
        policy.state?.pauseReason ??
        board?.agentsPauseReason ??
        null);
  // The shell prints the same idle status for both sections. A never-saved
  // policy is not a save; let it show "Safe defaults" instead of the shell's
  // default "All changes saved".
  const neverSaved =
    policy.state?.policy === null && (policy.state?.version ?? 0) <= 1;
  useEffect(() => {
    onNeverSavedChange?.(neverSaved);
  }, [neverSaved, onNeverSavedChange]);

  if (!isApiEnabled()) {
    return (
      <p className="p-4 text-ui-body text-muted-foreground">
        {t("agentControl.policy.offline")}
      </p>
    );
  }

  if (role !== "ADMIN") {
    return (
      <p
        className="p-4 text-ui-body text-muted-foreground"
        data-testid="agent-policy-read-only"
      >
        {t("agentControl.policy.adminOnly")}
      </p>
    );
  }

  if (policy.status === "loading") {
    return (
      <SkeletonRegion
        label={t("agentControl.policy.loading")}
        testId="agent-policy-skeleton"
      >
        <div className="space-y-2 p-4" aria-hidden="true">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={index} className="rounded-lg border p-3">
              <Skeleton width={180} height={12} />
              <Skeleton width={260} height={10} className="mt-2" />
            </div>
          ))}
        </div>
      </SkeletonRegion>
    );
  }

  if (policy.status === "error" || policy.draft === null) {
    return (
      <div className="space-y-2 p-4" data-testid="agent-policy-load-error">
        <p className="text-ui-body text-[color:var(--agent-tone-danger)]">
          {t("agentControl.policy.loadError")}
        </p>
        <button
          type="button"
          onClick={policy.load}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-ui-label font-medium hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          {t("agentControl.retry")}
        </button>
      </div>
    );
  }

  const draft = policy.draft;
  const state = policy.state;
  const validation = policy.validation;
  const commandsInvalid =
    validation !== null && validation.maxCommandsPerRun === null;
  const cardsInvalid =
    validation !== null && validation.maxCardsPerRun === null;
  const ttlInvalid =
    validation !== null && validation.approvalTtlMinutes === null;
  const activeTriggerCount = EDITABLE_POLICY_ACTIONS.filter((action) =>
    draft.requireApprovalFor.includes(action),
  ).length;
  const destructiveModeLabel =
    draft.destructive === "approval"
      ? t("agentControl.policy.destructiveApproval")
      : t("agentControl.policy.destructiveDeny");
  const conflict =
    policy.conflicts.length > 0 || policy.error?.kind === "conflict";
  const conflictVersion = policy.error?.version ?? policy.version ?? 0;
  const inlineError =
    policy.error !== null && policy.error.kind !== "conflict"
      ? errorText(policy.error, t)
      : null;
  const lastSavedAt = state?.lastSavedAt ?? null;
  const lastSavedBy = state?.lastSavedBy ?? null;
  // Activity rows are retention-swept, so a missing row is only proof of a
  // never-saved board when the authoritative policy is still the untouched
  // default. A stored policy or a bumped version gets a neutral fallback
  // instead of a false "safe defaults apply".
  const footerStatus = policy.saving
    ? t("board.settings.agents.saving")
    : conflict
      ? t("board.settings.agents.conflictShort")
      : policy.error !== null
        ? t("agentControl.error.generic")
        : policy.dirty
          ? t("board.settings.agents.unsaved")
          : neverSaved
            ? t("board.settings.agents.defaultsStatus")
            : t("board.settings.agents.saved");
  const footerTone = policy.saving
    ? "bg-primary"
    : policy.error !== null || conflict
      ? conflict
        ? "bg-warning"
        : "bg-danger"
      : policy.dirty
        ? "bg-warning"
        : "bg-success";
  const secondaryStatus = conflict
    ? t("board.settings.agents.serverAtVersion", { version: conflictVersion })
    : lastSavedAt !== null
      ? t("board.settings.agents.lastSavedBy", {
          name: lastSavedBy ?? t("board.settings.agents.unknownAdmin"),
          time: formatRelative(lastSavedAt, lang),
        })
      : neverSaved
        ? t("board.settings.agents.neverSaved")
        : t("board.settings.agents.saveDetailsUnavailable");
  const draftPolicy = policyOfDraft(draft);
  const draftIsDefaults = draftPolicy !== null && isDefaultPolicy(draftPolicy);
  const resetDisabled = policy.saving || draftIsDefaults;

  const save = async () => {
    const outcome = await policy.save();
    if (outcome === "saved") {
      toast.success(t("agentControl.policy.savedToast"));
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body)
          limitsHeading.current?.focus({ preventScroll: true });
      });
    }
  };

  const requestReset = () => {
    if (resetDisabled) return;
    resetConfirmed.current = false;
    setResetOpen(true);
  };

  const confirmReset = () => {
    resetConfirmed.current = true;
    setResetOpen(false);
    policy.resetDraft();
    toast.success(t("agentControl.policy.resetDraftToast"));
  };

  return (
    <div
      className="@container/policy flex h-full min-h-0 flex-col"
      data-testid="agent-policy-panel"
      onFocusCapture={(event) => {
        if (
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLSelectElement ||
          event.target instanceof HTMLTextAreaElement
        ) {
          lastField.current = event.target;
        }
      }}
    >
      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-[18px] pb-5 pt-4 max-md:px-2.5 max-md:pb-4 max-md:pt-[11px]"
        data-testid="agents-automation-scroll"
      >
        <div className="mb-3 flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-[1_1_19rem]">
            <h2 className="m-0 font-agent-display text-ui-title font-bold leading-[1.25] tracking-[-0.025em]">
              {t("board.settings.agents.title")}
            </h2>
            <p className="mt-[3px] max-w-[66ch] text-ui-body leading-[1.5] text-muted-foreground">
              {t("board.settings.agents.description")}
            </p>
          </div>
          <button
            type="button"
            onClick={requestReset}
            disabled={resetDisabled}
            data-testid="agent-policy-reset"
            ref={resetButton}
            title={
              draftIsDefaults
                ? t("board.settings.agents.resetDisabledHint")
                : t("board.settings.agents.resetHint")
            }
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[6px] border border-transparent px-[9px] text-ui-label font-[650] leading-tight text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none max-md:h-11 max-md:px-3"
          >
            <RotateCcw className="h-[13px] w-[13px]" aria-hidden />
            {t("board.settings.agents.reset")}
          </button>
        </div>

        <div className="mb-2.5 flex items-start gap-2 rounded-[7px] border border-[color-mix(in_oklab,var(--primary)_30%,var(--border))] bg-primary/[0.06] px-2.5 py-2 text-ui-body leading-[1.45]">
          <Info
            className="mt-px h-3.5 w-3.5 shrink-0 text-primary"
            aria-hidden
          />
          <span className="min-w-0">
            <strong className="font-[650] text-foreground">
              {t("board.settings.agents.scopeTitle", {
                board: board?.title ?? "",
              })}
            </strong>{" "}
            {t("board.settings.agents.scopeBody")}
          </span>
        </div>

        <div
          className={cn(
            "mb-3 flex flex-wrap items-center gap-2 rounded-[7px] border px-[9px] py-[7px] text-ui-label leading-[1.45] text-muted-foreground max-md:px-2 max-md:py-1.5",
            paused
              ? "border-warning/40 bg-warning/10"
              : "border-border bg-[color-mix(in_oklab,var(--surface)_52%,var(--background))]",
          )}
          data-testid="agent-policy-pause"
          data-paused={paused ? "true" : "false"}
        >
          <span
            aria-hidden
            className={cn(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              paused
                ? "bg-warning shadow-[0_0_0_2.5px_color-mix(in_oklab,var(--warning)_14%,transparent)]"
                : "bg-success shadow-[0_0_0_2.5px_color-mix(in_oklab,var(--success)_14%,transparent)]",
            )}
          />
          <b className="font-semibold text-foreground">
            {paused
              ? t("board.settings.agents.paused")
              : t("board.settings.agents.running")}
          </b>
          <span className="min-w-0 truncate">
            {paused
              ? (pauseReason ?? t("board.settings.agents.pausedBody"))
              : t("board.settings.agents.pauseOff")}
          </span>
          <span className="ml-auto flex flex-wrap items-center gap-2 max-md:ml-0">
            {onOpenLiveControls ? (
              <button
                type="button"
                onClick={onOpenLiveControls}
                data-testid="agent-policy-open-live"
                className="inline-flex max-xl:min-h-11 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-ui-label font-semibold leading-[1.45] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t("board.settings.agents.openLive")}
                <ArrowUpRight className="h-[11px] w-[11px]" aria-hidden />
              </button>
            ) : null}
            <span className="flex flex-wrap items-center gap-1 whitespace-nowrap">
              <span data-testid="agent-policy-version">
                {t("agentControl.policy.version", {
                  version: policy.version ?? 0,
                })}
              </span>
              <span aria-hidden>·</span>
              <span>{t("board.settings.agents.adminsOnly")}</span>
            </span>
          </span>
        </div>

        {conflict ? (
          <div
            role="alert"
            data-testid="agents-automation-cas-banner"
            className="mb-3 flex flex-wrap items-start gap-2 rounded-[7px] border border-warning/40 bg-warning/[0.07] px-2.5 py-2 text-ui-body leading-[1.45]"
          >
            <AlertTriangle
              className="mt-px h-3.5 w-3.5 shrink-0 text-[color:var(--agent-tone-warning)]"
              aria-hidden
            />
            <div className="min-w-0 flex-1">
              <b className="mb-0.5 block text-ui-label font-semibold text-foreground">
                {t("board.settings.agents.conflictTitle")}
              </b>
              <span>
                {t("board.settings.agents.conflictBody", {
                  version: conflictVersion,
                })}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void policy.reload()}
              disabled={policy.saving}
              data-testid="agents-automation-reload"
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-popover px-2 text-ui-label font-medium text-foreground hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-md:h-11"
            >
              <RefreshCw className="h-3 w-3" aria-hidden />
              {t("board.settings.agents.reload")}
            </button>
          </div>
        ) : null}

        {policy.conflicts.length > 0 ? (
          <div
            className="mb-3 space-y-2"
            data-testid="agents-automation-conflicts"
          >
            <p className="text-ui-body text-(--chip-warning)">
              {t("board.settings.agents.conflictUnresolved")}
            </p>
            {policy.conflicts.map((entry) => (
              <div
                key={entry.field}
                data-testid={`agents-automation-conflict-${entry.field}`}
                className="rounded-[7px] border border-warning/40 bg-warning/[0.05] p-2.5"
              >
                <p className="text-ui-label font-semibold">
                  {t(FIELD_KEYS[entry.field])}
                </p>
                <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => policy.resolveConflict(entry.field, "mine")}
                    data-testid={`agents-automation-conflict-${entry.field}-mine`}
                    className="min-w-0 rounded-md border border-border bg-popover px-2 py-1.5 text-left text-ui-label hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                  >
                    <span className="block text-ui-micro font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                      {t("board.settings.agents.conflictMine")}
                    </span>
                    <span className="mt-0.5 block break-words">
                      {conflictValue(entry.field, entry.local, entry.server, t)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      policy.resolveConflict(entry.field, "server")
                    }
                    data-testid={`agents-automation-conflict-${entry.field}-server`}
                    className="min-w-0 rounded-md border border-border bg-popover px-2 py-1.5 text-left text-ui-label hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                  >
                    <span className="block text-ui-micro font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                      {t("board.settings.agents.conflictServer")}
                    </span>
                    <span className="mt-0.5 block break-words">
                      {conflictValue(entry.field, entry.server, entry.local, t)}
                    </span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {inlineError !== null ? (
          <div
            role="alert"
            data-testid="agent-policy-error"
            className="mb-3 rounded-md border border-danger/40 bg-danger/10 p-2 text-ui-body text-[color:var(--agent-tone-danger)]"
          >
            <p>{inlineError}</p>
          </div>
        ) : null}

        <div className="mb-3.5 grid grid-cols-1 gap-3.5 @min-[54rem]/policy:grid-cols-[1fr_1.1fr]">
          <section
            ref={destructiveSectionRef}
            className="min-w-0 border-t border-border pt-2.5 first:border-t-0 first:pt-0"
            data-testid="agent-policy-destructive-mode"
          >
            <div className="mb-[7px] flex flex-wrap items-baseline gap-[7px]">
              <h3 className="text-ui-heading font-[650] leading-[1.45]">
                {t("agentControl.policy.destructiveTitle")}
              </h3>
              <p className="text-ui-body leading-[1.45] text-muted-foreground">
                {t("board.settings.agents.destructiveDescription")}
              </p>
            </div>
            {(["approval", "deny"] as const).map((value) => {
              const checked = draft.destructive === value;
              return (
                <label
                  key={value}
                  className={cn(
                    "relative mb-1.5 flex cursor-pointer items-start gap-2 rounded-[7px] border px-[9px] py-2 transition-colors motion-reduce:transition-none",
                    checked
                      ? "border-[color-mix(in_oklab,var(--primary)_48%,var(--border))] bg-primary/[0.06]"
                      : "border-border bg-[color-mix(in_oklab,var(--surface)_55%,var(--background))] hover:border-[color-mix(in_oklab,var(--muted-foreground)_27%,var(--border))]",
                  )}
                >
                  <input
                    ref={value === "approval" ? destructiveInputRef : undefined}
                    type="radio"
                    name="agent-destructive"
                    value={value}
                    checked={checked}
                    disabled={policy.saving}
                    onChange={() => policy.setField("destructive", value)}
                    data-testid={`agent-policy-destructive-option-${value}`}
                    className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 focus-visible:outline-none disabled:cursor-not-allowed"
                  />
                  <span
                    aria-hidden
                    className={cn(
                      "mt-px grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border bg-popover peer-focus-visible:ring-2 peer-focus-visible:ring-ring",
                      checked ? "border-primary" : "border-muted-foreground/60",
                    )}
                  >
                    {checked ? (
                      <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                    ) : null}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-ui-body font-[650] leading-[1.35]">
                      {t(
                        value === "approval"
                          ? "agentControl.policy.destructiveApproval"
                          : "agentControl.policy.destructiveDeny",
                      )}
                    </span>
                    <span className="mt-px block text-ui-label leading-[1.45] text-muted-foreground">
                      {t(
                        value === "approval"
                          ? "board.settings.agents.destructiveApprovalHint"
                          : "board.settings.agents.destructiveDenyHint",
                      )}
                    </span>
                  </span>
                </label>
              );
            })}
            <p className="mb-[11px] mt-[3px] text-ui-label leading-[1.4] text-muted-foreground">
              {t("board.settings.agents.destructiveCovered")}
            </p>
          </section>

          <section className="min-w-0 border-t border-border pt-2.5">
            <div className="mb-[7px] flex flex-wrap items-baseline gap-[7px]">
              <h3
                ref={limitsHeading}
                tabIndex={-1}
                className="text-ui-heading font-[650] leading-[1.45]"
              >
                {t("board.settings.agents.limitsTitle")}
              </h3>
              <p className="text-ui-body leading-[1.45] text-muted-foreground">
                {t("board.settings.agents.limitsDescription")}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2 @min-[29rem]/policy:grid-cols-3">
              <PolicyNumberField
                id="agent-policy-max-commands"
                testId="agent-policy-max-commands"
                label={t("board.settings.agents.commandsPerRun")}
                value={draft.maxCommandsPerRun}
                onChange={(value) =>
                  policy.setField("maxCommandsPerRun", value)
                }
                min={POLICY_LIMITS.maxCommandsPerRun.min}
                max={POLICY_LIMITS.maxCommandsPerRun.max}
                suffix={t("board.settings.agents.maxCommandsSuffix")}
                invalid={commandsInvalid}
                error={t("board.settings.agents.commandsError")}
                disabled={policy.saving}
              />
              <PolicyNumberField
                id="agent-policy-max-cards"
                testId="agent-policy-max-cards"
                label={t("board.settings.agents.cardsPerRun")}
                value={draft.maxCardsPerRun}
                onChange={(value) => policy.setField("maxCardsPerRun", value)}
                min={POLICY_LIMITS.maxCardsPerRun.min}
                max={POLICY_LIMITS.maxCardsPerRun.max}
                suffix={t("board.settings.agents.maxCardsSuffix")}
                invalid={cardsInvalid}
                error={t("board.settings.agents.cardsError")}
                disabled={policy.saving}
              />
              <PolicyNumberField
                id="agent-policy-ttl"
                testId="agent-policy-ttl"
                label={t("board.settings.agents.approvalTtl")}
                value={draft.approvalTtlMinutes}
                onChange={(value) =>
                  policy.setField("approvalTtlMinutes", value)
                }
                min={POLICY_LIMITS.approvalTtlMinutes.min}
                max={POLICY_LIMITS.approvalTtlMinutes.max}
                suffix={t("board.settings.agents.ttlSuffix")}
                invalid={ttlInvalid}
                error={t("board.settings.agents.ttlError")}
                disabled={policy.saving}
              />
            </div>
            <div className="mt-2.5">
              <p className="mb-[3px] block text-ui-label font-semibold leading-[1.45] text-muted-foreground">
                {t("board.settings.agents.approverRoles")}
              </p>
              <div
                id="agent-policy-approver-roles"
                data-testid="agent-policy-approver-roles"
                role="textbox"
                aria-readonly="true"
                aria-label={t("board.settings.agents.approverRoles")}
                className="flex min-h-7 w-full cursor-not-allowed items-center justify-between gap-1.5 rounded-[5px] border border-border bg-[color-mix(in_oklab,var(--surface)_65%,var(--background))] px-2 py-1 text-ui-body leading-[1.3] text-muted-foreground max-md:min-h-11"
              >
                <span className="min-w-0">
                  {t("board.settings.agents.approverRolesFixed")}
                </span>
                <ChevronDown
                  className="h-3 w-3 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              </div>
              <span className="mt-[3px] block text-ui-label leading-[1.4] text-muted-foreground">
                {t("board.settings.agents.approverRolesHint")}
              </span>
            </div>
          </section>
        </div>

        <section className="mt-0.5 border-t border-border pt-2.5">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <h3 className="text-ui-heading font-[650] leading-[1.45]">
              {t("board.settings.agents.triggersTitle")}
            </h3>
            <span className="text-ui-meta leading-[1.45] text-muted-foreground">
              {t("board.settings.agents.triggersMeta", {
                count: activeTriggerCount,
                total: EDITABLE_POLICY_ACTIONS.length,
              })}
            </span>
            <button
              type="button"
              onClick={() => setShowKeys((value) => !value)}
              data-testid="agents-automation-show-keys"
              className="ml-auto inline-flex max-xl:min-h-11 items-center gap-1 text-ui-label leading-[1.45] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Terminal className="h-[11px] w-[11px]" aria-hidden />
              {showKeys
                ? t("board.settings.agents.hideKeys")
                : t("board.settings.agents.showKeys")}
            </button>
          </div>
          <div
            role="note"
            data-testid="agent-policy-triggers-guide"
            className="mb-2 grid grid-cols-[auto_1fr] items-start gap-2 rounded-[7px] border border-[color-mix(in_oklab,var(--primary)_30%,var(--border))] bg-primary/[0.06] px-2.5 py-2 text-ui-body leading-[1.45]"
          >
            <Info
              className="mt-px h-3.5 w-3.5 shrink-0 text-primary"
              aria-hidden
            />
            <div className="min-w-0">
              <b className="font-[650] text-foreground">
                {t("board.settings.agents.triggersGuideTitle", {
                  count: DESTRUCTIVE_POLICY_ACTIONS.length,
                })}
              </b>{" "}
              <span className="text-muted-foreground">
                {t("board.settings.agents.triggersGuideBody", {
                  count: EDITABLE_POLICY_ACTIONS.length,
                })}
              </span>
            </div>
            <button
              type="button"
              onClick={focusDestructiveMode}
              data-testid="agent-policy-change-destructive"
              className="col-span-2 inline-flex min-h-8 items-center justify-center gap-1 justify-self-start @min-[29rem]/policy:col-start-2 @min-[29rem]/policy:col-span-1 rounded-[5px] border border-border bg-popover px-2 text-ui-label font-[650] leading-[1.45] text-foreground transition-colors hover:border-primary/50 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none max-lg:min-h-11 py-1.5"
            >
              {t("board.settings.agents.changeDestructiveMode")}
              <ArrowUpRight
                className="h-[11px] w-[11px] shrink-0"
                aria-hidden
              />
            </button>
          </div>
          <div
            className="grid grid-cols-1 gap-x-4 @min-[54rem]/policy:grid-cols-2"
            data-testid="agent-policy-require-list"
          >
            {POLICY_TRIGGER_ORDER.map((action) => {
              const covered = isDestructivePolicyAction(action);
              if (covered) {
                return (
                  <div
                    key={action}
                    className="grid grid-cols-[auto_1fr] items-center gap-x-[7px] gap-y-1 @min-[29rem]/policy:grid-cols-[auto_1fr_auto] border-b border-[color-mix(in_oklab,var(--border)_62%,transparent)] py-1.5 text-ui-label leading-[1.45] last:border-b-0 max-md:min-h-11"
                    data-testid={`agent-policy-require-row-${action}`}
                    data-covered="true"
                  >
                    <Lock
                      className="h-[13px] w-[13px] shrink-0 text-muted-foreground/70"
                      aria-hidden
                    />
                    <span className="min-w-0 wrap-anywhere text-foreground">
                      {t(ACTION_KEYS[action])}
                    </span>
                    <span
                      className="col-start-2 justify-self-start @min-[29rem]/policy:col-start-3 rounded-[3px] border border-border px-1 text-ui-meta wrap-anywhere leading-[1.45] text-muted-foreground"
                      data-testid={`agent-policy-covered-status-${action}`}
                      data-mode={draft.destructive}
                      title={t("board.settings.agents.coveredByMode", {
                        mode: destructiveModeLabel,
                      })}
                    >
                      {t("board.settings.agents.coveredStatus", {
                        mode: destructiveModeLabel,
                      })}
                    </span>
                  </div>
                );
              }
              const checked = draft.requireApprovalFor.includes(action);
              return (
                <div
                  key={action}
                  className={cn(
                    "agent-check-row flex flex-wrap min-h-7 items-center gap-[7px] border-b border-[color-mix(in_oklab,var(--border)_62%,transparent)] py-1.5 text-ui-label leading-[1.45] last:border-b-0 max-md:min-h-11",
                    "text-foreground",
                    policy.saving && "is-disabled",
                  )}
                  data-testid={`agent-policy-require-row-${action}`}
                  data-covered="false"
                >
                  <label
                    className={cn(
                      "flex min-w-0 flex-[1_1_16rem] items-center gap-[7px]",
                      policy.saving ? "cursor-not-allowed" : "cursor-pointer",
                    )}
                  >
                    <span className="relative inline-flex h-[13px] w-[13px] shrink-0 items-center justify-center">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={policy.saving}
                        onChange={() => policy.toggleAction(action)}
                        data-testid={`agent-policy-require-${action}`}
                        aria-label={t(ACTION_KEYS[action])}
                        className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                      />
                      <span
                        aria-hidden
                        className="agent-check"
                        data-testid={`agent-policy-check-${action}`}
                      >
                        <Check />
                      </span>
                    </span>
                    <span className="min-w-0 wrap-anywhere">
                      {t(ACTION_KEYS[action])}
                    </span>
                  </label>
                  {showKeys ? (
                    <code className="pl-5 wrap-anywhere font-mono text-ui-meta text-muted-foreground">
                      {action}
                    </code>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>

        <div
          className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border pt-[9px] text-ui-label leading-[1.45] text-muted-foreground"
          data-testid="agent-policy-effective-limits"
        >
          <span
            aria-hidden
            className={cn(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              policy.usingDefaults
                ? "bg-success shadow-[0_0_0_2.5px_color-mix(in_oklab,var(--success)_14%,transparent)]"
                : "bg-muted-foreground",
            )}
          />
          <span>
            {policy.usingDefaults
              ? t("board.settings.agents.safeDefaults")
              : t("board.settings.agents.customPolicy")}
          </span>
          <span className="h-[11px] w-px bg-border" aria-hidden />
          <span>
            {t("board.settings.agents.effective", {
              commands: state?.effective.maxCommandsPerRun ?? 0,
              cards: state?.effective.maxCardsPerRun ?? 0,
              ttl: state?.effective.approvalTtlMinutes ?? 0,
            })}
          </span>
        </div>
      </div>

      <footer
        data-testid="agents-automation-footer"
        className="flex min-h-12 shrink-0 flex-wrap items-center gap-2.5 border-t border-border bg-[color-mix(in_oklab,var(--surface)_82%,var(--background))] px-4 py-[9px] pb-[max(9px,env(safe-area-inset-bottom))] max-lg:flex-col max-lg:items-stretch max-lg:gap-2.5 max-lg:px-2.5 max-lg:pt-2"
      >
        <div className="flex min-w-0 flex-[1_1_25rem] flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ui-label leading-[1.45] text-muted-foreground max-lg:w-full max-lg:flex-none">
          <span
            aria-hidden
            className={cn(
              "h-[5px] w-[5px] shrink-0 rounded-full",
              footerTone,
              !policy.saving &&
                (conflict || policy.dirty
                  ? "shadow-[0_0_0_3px_color-mix(in_oklab,var(--warning)_14%,transparent)]"
                  : "shadow-[0_0_0_3px_color-mix(in_oklab,var(--success)_14%,transparent)]"),
            )}
          />
          <span
            aria-live="polite"
            data-testid="agents-automation-dirty"
            className="shrink-0 text-foreground"
          >
            {footerStatus}
          </span>
          <span
            aria-hidden
            className="h-3 w-px shrink-0 bg-border @max-[42rem]/policy:hidden"
          />
          <span className="min-w-0 wrap-anywhere leading-[1.35] text-muted-foreground">
            {secondaryStatus}
          </span>
        </div>
        <div className="ml-auto flex flex-none items-center justify-end gap-1.5 max-lg:w-full">
          <button
            type="button"
            onClick={() => {
              policy.discard();
              const field = lastField.current;
              (field?.isConnected ? field : limitsHeading.current)?.focus({
                preventScroll: true,
              });
            }}
            disabled={!policy.dirty || policy.saving}
            data-testid="agents-automation-discard"
            className="inline-flex h-8 flex-1 items-center justify-center rounded-[6px] border border-transparent px-[9px] text-ui-label font-[650] leading-tight text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none max-lg:h-11 md:flex-none"
          >
            {t("board.settings.agents.discard")}
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!policy.canSave}
            data-testid="agent-policy-save"
            className="inline-flex h-8 flex-1 items-center justify-center rounded-[6px] bg-[var(--agent-primary-strong)] px-[9px] text-ui-label font-[650] leading-tight text-primary-foreground shadow-[inset_0_1px_rgba(255,255,255,0.16)] transition-colors hover:bg-[color-mix(in_oklab,var(--agent-primary-strong)_88%,#fff)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none max-lg:h-11 md:flex-none"
          >
            {policy.saving
              ? t("board.settings.agents.saving")
              : t("board.settings.agents.save")}
          </button>
        </div>
      </footer>

      <PolicyResetDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        title={t("agentControl.policy.resetTitle")}
        description={t("agentControl.policy.resetDescription")}
        impact={t("agentControl.policy.resetImpact")}
        confirmLabel={t("agentControl.policy.reset")}
        onConfirm={confirmReset}
        onClosed={() => {
          (resetConfirmed.current
            ? limitsHeading.current
            : resetButton.current
          )?.focus({ preventScroll: true });
        }}
      />
    </div>
  );
}
