import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { useRef, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  CircleSlash,
  Copy,
  Folder,
  History,
  KeyRound,
  Link as LinkIcon,
  Loader2,
  ShieldCheck,
} from "lucide-react";
import { Link } from "react-router-dom";
import type {
  ApprovalRequestDto,
  ApprovalRisk,
  ApprovalStatus,
} from "@janosik/shared";

import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { shortTokenId } from "@/components/agents/agent-model";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/Toast";
import { StatusBadge, type StatusTone } from "@/components/agents/status-badge";
import { TokenInfoDialog } from "@/components/agents/TokenInfoDialog";
import { useI18n } from "@/i18n";
import { routes } from "@/routes";
import { appShareUrl } from "@/utils/app-path";
import { cn } from "@/lib/utils";
import { APPROVAL_RISK_KEYS, APPROVAL_STATUS_KEYS } from "@/utils/approval";

const RELATED_CLASS =
  "inline-flex h-[22px] items-center gap-1 rounded border border-border bg-[color-mix(in_oklab,var(--surface)_45%,transparent)] px-1.5 text-ui-meta text-muted-foreground hover:border-[color-mix(in_oklab,var(--muted-foreground)_30%,var(--border))] hover:text-foreground max-md:min-h-11";

const RELATED_STATIC_CLASS =
  "inline-flex h-[22px] items-center gap-1 rounded border border-border bg-[color-mix(in_oklab,var(--surface)_45%,transparent)] px-1.5 text-ui-meta text-muted-foreground max-md:min-h-11";

const APPROVAL_STATUS_TONE: Record<ApprovalStatus, StatusTone> = {
  pending: "warn",
  approved: "ok",
  rejected: "bad",
  expired: "muted",
  cancelled: "muted",
  consumed: "primary",
};

const RISK_CLASS: Record<ApprovalRisk, string> = {
  low: "border-border bg-muted text-muted-foreground",
  // Mockup warning chip: warning hue at 36% border / 7% fill, 4 px radius,
  // 11 px micro badge / 600. User decision: use the mockup's raw `--warning` orange on
  // the agent surfaces, overriding the earlier AA-compromised on-tint shade.
  medium:
    "border-[color-mix(in_oklab,var(--warning)_36%,var(--border))] bg-[color-mix(in_oklab,var(--warning)_7%,transparent)] text-[color:var(--warning)]",
  high: "border-danger/40 bg-danger/10 text-[color:var(--agent-tone-danger)]",
};

function approvalStatusLabel(
  t: ReturnType<typeof useI18n>["t"],
  status: ApprovalStatus,
): string {
  return t(APPROVAL_STATUS_KEYS[status]);
}

export function ApprovalStatusBadge({
  status,
  testId = "approval-status",
}: {
  status: ApprovalStatus;
  testId?: string;
}) {
  const { t } = useI18n();
  return (
    <StatusBadge
      label={approvalStatusLabel(t, status)}
      tone={APPROVAL_STATUS_TONE[status]}
      status={status}
      testId={testId}
    />
  );
}

export function ApprovalRiskBadge({
  risk,
  testId = "approval-risk",
}: {
  risk: ApprovalRisk;
  testId?: string;
}) {
  const { t } = useI18n();
  return (
    <span
      data-testid={testId}
      data-risk={risk}
      className={cn(
        "inline-flex h-[21px] shrink-0 items-center rounded border px-1.5 text-ui-micro leading-none font-semibold whitespace-nowrap",
        RISK_CLASS[risk],
      )}
    >
      {t(APPROVAL_RISK_KEYS[risk])}
    </span>
  );
}

export function ApprovalPlanBlock({
  approval,
  title,
  countLabel,
}: {
  approval: ApprovalRequestDto;
  title?: string;
  countLabel?: string;
}) {
  const { t } = useI18n();
  const commands = approval.plan?.commands ?? [];
  const operations = approval.plan?.operations ?? [];
  return (
    <section className="space-y-2" data-testid="approval-plan">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-ui-body font-semibold">
          {title ?? t("agentControl.approvals.plan")}
        </h4>
        {countLabel !== undefined ? (
          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-ui-micro text-muted-foreground">
            {countLabel}
          </span>
        ) : null}
      </div>
      {commands.length === 0 && operations.length === 0 ? (
        <p className="text-ui-body text-muted-foreground">
          {t("agentControl.approvals.noPlan")}
        </p>
      ) : null}
      {commands.length > 0 ? (
        <ol className="w-full space-y-1.5">
          {commands.map((command, index) => (
            <li
              key={command.commandId}
              data-testid="approval-plan-command"
              className="rounded-md border bg-muted/30 p-2"
            >
              <p className="flex items-center gap-1.5 text-ui-label font-medium">
                <span className="rounded bg-background px-1 text-ui-micro text-muted-foreground">
                  {index + 1}
                </span>
                {String(command.action.type)}
              </p>
              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-ui-meta text-muted-foreground">
                {JSON.stringify(command.action, null, 2)}
              </pre>
            </li>
          ))}
        </ol>
      ) : null}
      {operations.length > 0 ? (
        <ol className="space-y-1.5">
          {operations.map((operation, index) => (
            <li
              key={`${operation.op}-${index}`}
              data-testid="approval-plan-operation"
              className="rounded-md border bg-muted/30 p-2"
            >
              <p className="text-ui-label font-medium">{operation.op}</p>
              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-ui-meta text-muted-foreground">
                {JSON.stringify(
                  { target: operation.target, body: operation.body },
                  null,
                  2,
                )}
              </pre>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

export function ApprovalHash({
  hash,
  title,
  badge,
  hint,
}: {
  hash: string;
  title?: string;
  badge?: string;
  hint?: string;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  const copy = () => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) return;
    void clipboard.writeText(hash).then(
      () => {
        setCopied(true);
        toast.success(t("agents.approvals.copiedToast"));
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-ui-body font-semibold">
          {title ?? t("agentControl.approvals.planHash")}
        </h4>
        {badge !== undefined ? (
          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-ui-micro text-muted-foreground">
            {badge}
          </span>
        ) : null}
      </div>
      <div className="flex items-start gap-2">
        <code
          data-testid="approval-plan-hash"
          className="min-w-0 flex-1 break-all rounded-md border bg-muted/30 p-2 font-mono text-ui-meta text-muted-foreground"
        >
          {hash}
        </code>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 max-md:h-11 max-md:w-11"
          onClick={copy}
          aria-label={t("agentControl.approvals.copyHash")}
          data-testid="approval-copy-hash"
        >
          {copied ? (
            <Check
              className="h-3.5 w-3.5 text-[color:var(--agent-tone-success)]"
              aria-hidden
            />
          ) : (
            <Copy className="h-3.5 w-3.5" aria-hidden />
          )}
        </Button>
      </div>
      {hint !== undefined ? (
        <p className="text-ui-meta leading-5 text-muted-foreground">{hint}</p>
      ) : null}
      <span className="sr-only" aria-live="polite">
        {copied ? t("agentControl.approvals.copied") : ""}
      </span>
    </div>
  );
}

/** Deep links always carry the board id; the token opens an info dialog. */
export function ApprovalLinks({
  approval,
  tokenName,
  tokenOwnership = "unknown",
}: {
  approval: ApprovalRequestDto;
  /** Resolved agent/token name; the short id is the fallback. */
  tokenName?: string | null;
  /**
   * `own` opens the owner-only token-info dialog. `other` keeps the token
   * read-only and adds the prototype's explicit attribution. `unknown`
   * fails closed: a token name/id is shown, but no settings action.
   */
  tokenOwnership?: "own" | "other" | "unknown";
}) {
  const { t } = useI18n();
  const toast = useToast();
  const base = `${routes.agents}?board=${encodeURIComponent(approval.boardId)}&section=attention`;
  const sessionHref =
    approval.agentSessionId === null
      ? null
      : `${routes.agents}?board=${encodeURIComponent(approval.boardId)}&section=sessions&session=${encodeURIComponent(approval.agentSessionId)}`;
  const runHref =
    approval.runId === null
      ? null
      : `${routes.agents}?board=${encodeURIComponent(approval.boardId)}&section=runs&run=${encodeURIComponent(approval.runId)}`;
  const [copied, setCopied] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const resolvedToken =
    tokenName !== undefined &&
    tokenName !== null &&
    tokenName.trim() !== "" &&
    tokenName !== approval.requestedByTokenId
      ? tokenName
      : shortTokenId(approval.requestedByTokenId);

  const copyLink = () => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) return;
    const url = appShareUrl(
      `${base}&approval=${encodeURIComponent(approval.id)}`,
    );
    void clipboard.writeText(url).then(
      () => {
        setCopied(true);
        toast.success(t("agents.approvals.copiedToast"));
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };

  return (
    <>
      <div className="flex flex-wrap gap-1.5" data-testid="approval-links">
        <Link
          to={routes.agentControl(approval.boardId, "inbox")}
          className={RELATED_CLASS}
          data-testid="approval-board-link"
        >
          <Folder className="h-2.5 w-2.5" aria-hidden />
          {t("agents.approvals.openBoard")}
        </Link>
        {sessionHref !== null ? (
          <Link
            to={sessionHref}
            className={RELATED_CLASS}
            data-testid="approval-session-link"
          >
            <Activity className="h-2.5 w-2.5" aria-hidden />
            {t("agentControl.approvals.openSession")}
          </Link>
        ) : null}
        {runHref !== null ? (
          <Link
            to={runHref}
            className={RELATED_CLASS}
            data-testid="approval-run-link"
          >
            <History className="h-2.5 w-2.5" aria-hidden />
            {t("agentControl.approvals.openRun")}
          </Link>
        ) : null}
        {tokenOwnership === "own" ? (
          <button
            type="button"
            className={RELATED_CLASS}
            data-testid="approval-token-link"
            onClick={() => setTokenOpen(true)}
          >
            <KeyRound className="h-2.5 w-2.5" aria-hidden />
            {t("agents.approvals.tokenLabel", { token: resolvedToken })}
          </button>
        ) : (
          <span
            className={RELATED_STATIC_CLASS}
            data-testid="approval-token-static"
            data-ownership={tokenOwnership}
          >
            <KeyRound className="h-2.5 w-2.5" aria-hidden />
            {tokenOwnership === "other"
              ? t("agents.approvals.tokenOtherLabel", {
                  token: resolvedToken,
                })
              : t("agents.approvals.tokenLabel", { token: resolvedToken })}
          </span>
        )}
        <button
          type="button"
          onClick={copyLink}
          className={RELATED_CLASS}
          data-testid="approval-copy-link"
        >
          {copied ? (
            <Check
              className="h-2.5 w-2.5 text-[color:var(--agent-tone-success)]"
              aria-hidden
            />
          ) : (
            <LinkIcon className="h-2.5 w-2.5" aria-hidden />
          )}
          {t("agents.approvals.copyLink")}
        </button>
      </div>
      <span className="sr-only" aria-live="polite">
        {copied ? t("agentControl.approvals.copied") : ""}
      </span>

      {tokenOwnership === "own" ? (
        <TokenInfoDialog
          open={tokenOpen}
          onOpenChange={setTokenOpen}
          tokenName={resolvedToken}
          testIdPrefix="approval-token"
          onOpenAccount={() =>
            window.dispatchEvent(new Event("janosik:open-api-keys"))
          }
        />
      ) : null}
    </>
  );
}

export function ApprovalDecisionForm({
  busy,
  planHash,
  impactTitle,
  impactText,
  initialMode = null,
  onDecide,
  onNextPending,
  footerHash,
  layout = "stacked",
}: {
  busy: boolean;
  planHash: string;
  /** Human impact shown in the approve confirmation, mock-style. */
  impactTitle?: string;
  impactText?: string;
  /** Quick-reject opens straight into the reason form. */
  initialMode?: "reject" | null;
  onDecide: (
    decision: "approve" | "reject",
    comment: string,
  ) => Promise<boolean>;
  /** Select the next pending request, as the mockup's footer does. */
  onNextPending?: () => void;
  /** Board panel shows the exact hash; the global panel keeps the wording. */
  footerHash?: string;
  /** Board detail keeps helper and actions on one row, like the mockup. */
  layout?: "stacked" | "inline";
}) {
  const { t } = useI18n();
  const approveButtonRef = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"reject" | null>(initialMode);
  const [approveOpen, setApproveOpen] = useState(false);
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const reasonRequired = comment.trim() === "";

  const resetReject = () => {
    setMode(null);
    setComment("");
  };

  const submitReject = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || busy || reasonRequired) return;
    setSubmitting(true);
    try {
      const ok = await onDecide("reject", comment.trim());
      if (ok) resetReject();
    } finally {
      setSubmitting(false);
    }
  };

  const submitApprove = async () => {
    if (submitting || busy) return;
    setSubmitting(true);
    try {
      const ok = await onDecide("approve", "");
      if (ok) setApproveOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  if (mode === "reject") {
    return (
      <form noValidate onSubmit={submitReject} className="space-y-1.5">
        <label
          htmlFor="approval-comment"
          className="block text-ui-label font-semibold text-foreground"
        >
          {t("agents.approvals.rejectReason")}{" "}
          <span className="font-semibold text-muted-foreground">
            {t("agents.approvals.required")}
          </span>
        </label>
        <Textarea
          id="approval-comment"
          data-testid="approval-comment"
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          rows={2}
          maxLength={2000}
          placeholder={t("agentControl.approvals.rejectReasonPlaceholder")}
          className="min-h-14 resize-y rounded-[5px] border-border bg-background px-2 py-1.5 text-ui-body focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-primary/15"
          autoFocus
        />
        <div className="flex items-center justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={resetReject}
            disabled={submitting}
            className="!py-0 h-7 min-w-[61px] gap-[6px] rounded-[6px] px-[9px] text-ui-label font-[650] !leading-none text-muted-foreground max-xl:min-h-11"
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="destructive"
            data-testid="approval-confirm"
            disabled={submitting || busy || reasonRequired}
            className="!py-0 h-7 min-w-[117px] gap-[6px] rounded-[6px] px-[9px] text-ui-label font-[650] !leading-none !bg-[var(--agent-danger-strong)] shadow-[inset_0_1px_0_rgb(255_255_255/0.12)] hover:!bg-[color-mix(in_oklab,var(--agent-danger-strong)_88%,#000)] disabled:opacity-40 max-xl:min-h-11"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : null}
            {t("agents.approvals.rejectConfirm")}
          </Button>
        </div>
      </form>
    );
  }

  if (layout === "inline" && approveOpen) {
    const closeApprove = () => {
      setApproveOpen(false);
      window.requestAnimationFrame(() => approveButtonRef.current?.focus());
    };
    return (
      <div
        role="group"
        aria-label={t("agents.approvals.approveTitle")}
        data-testid="approval-approve-dialog"
        data-inline="true"
        className="rounded-[7px] border border-warning/40 bg-[color-mix(in_oklab,var(--warning)_6%,var(--surface))] p-2.5"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          closeApprove();
        }}
      >
        <div className="flex items-start gap-2">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-[6px] border border-border bg-background/40 text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
          </span>
          <div className="min-w-0">
            <b className="block text-ui-label font-[650] leading-[1.35]">
              {t("agents.approvals.approveTitle")}
            </b>
            <p className="mt-0.5 text-ui-meta leading-[1.45] text-muted-foreground">
              {t("agents.approvals.approveDescription")}
            </p>
          </div>
        </div>
        <div className="mt-2 rounded-r-[5px] border-l-2 border-warning bg-[color-mix(in_oklab,var(--warning)_6%,transparent)] px-2 py-1.5 text-ui-meta leading-[1.5] text-foreground">
          <b className="font-[650]">
            {impactTitle ?? t("agents.approvals.approveImpactTitle")}
          </b>{" "}
          {impactText ?? t("agents.approvals.approveImpactBody")}
        </div>
        <div className="mt-1.5 flex min-w-0 items-center gap-1.5 rounded-[5px] border border-border bg-background/30 px-1.5 py-1">
          <code
            title={planHash}
            className="min-w-0 flex-1 overflow-hidden font-mono text-ui-micro whitespace-nowrap text-ellipsis text-muted-foreground"
          >
            {planHash.slice(0, 26)}…
          </code>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={closeApprove}
            disabled={submitting}
            className="min-h-9 min-w-[61px]"
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="approval-confirm"
            autoFocus
            onClick={() => void submitApprove()}
            disabled={submitting || busy}
            className="min-h-9 min-w-[103px]"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : null}
            {t("agents.approvals.confirmApprove")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className={cn(
          layout === "inline" &&
            "flex w-full items-center gap-2 max-[760px]:flex-col max-[760px]:items-stretch",
        )}
      >
        <p
          className={cn(
            "mb-2 flex items-start gap-[5px] text-ui-meta leading-[1.45] text-muted-foreground",
            layout === "inline" && "mb-0 min-w-0 flex-1",
          )}
        >
          <ShieldCheck
            className="mt-px h-[11px] w-[11px] shrink-0 text-[color:var(--agent-tone-success)]"
            aria-hidden
          />
          {footerHash !== undefined ? (
            <>
              <span>
                {t("agents.approvals.footerBefore")}{" "}
                {t("agents.approvals.only")}
              </span>
              <b className="font-semibold text-foreground">
                {footerHash.slice(0, 10)}…
              </b>
              <span>{t("agents.approvals.footerBoardAfter")}</span>
            </>
          ) : (
            <span>
              {t("agents.approvals.footerBefore")}{" "}
              <b className="font-semibold text-foreground">
                {t("agents.approvals.footerHash")}
              </b>
              {t("agents.approvals.footerAfter")}
            </span>
          )}
        </p>
        <div
          className={cn(
            "flex items-center gap-1.5",
            layout === "inline" &&
              "shrink-0 max-[760px]:w-full [&>button]:max-[760px]:flex-1",
          )}
        >
          {onNextPending !== undefined ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="approval-next-pending"
              onClick={onNextPending}
              disabled={busy}
              className={cn(
                "h-7 rounded-[6px] px-[9px] text-ui-label leading-none font-[650] text-muted-foreground hover:text-foreground max-xl:min-h-11",
                layout === "inline"
                  ? "shrink-0"
                  : "max-md:flex-1 max-md:basis-0",
              )}
              title={t("agents.approvals.nextPendingHint")}
            >
              {t("agents.approvals.nextPending")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="approval-reject"
            onClick={() => setMode("reject")}
            disabled={busy}
            className={cn(
              "gap-1.5 rounded-[6px] bg-[color-mix(in_oklab,var(--surface)_65%,transparent)] !leading-none font-[650] max-xl:min-h-11",
              layout === "inline"
                ? "h-7 flex-none px-[9px] text-ui-label"
                : "h-8 flex-1 px-[11px] text-ui-label",
            )}
          >
            {t("agentControl.approvals.reject")}
          </Button>
          <Button
            ref={approveButtonRef}
            type="button"
            size="sm"
            data-testid="approval-approve"
            onClick={() => setApproveOpen(true)}
            disabled={busy}
            className={cn(
              "gap-1.5 rounded-[6px] border border-transparent !bg-[var(--agent-primary-strong)] !leading-none font-[650] shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:!bg-[color-mix(in_oklab,var(--agent-primary-strong)_88%,#fff)] max-xl:min-h-11",
              layout === "inline"
                ? "h-7 flex-none px-[9px] text-ui-label"
                : "h-8 flex-1 px-[11px] text-ui-label",
            )}
          >
            {t("agents.approvals.confirmApprove")}
          </Button>
        </div>
      </div>

      <Dialog
        open={layout !== "inline" && approveOpen}
        onOpenChange={setApproveOpen}
      >
        <DialogContent
          className="w-[min(440px,calc(100vw-1.5rem))] max-w-[440px] gap-0 overflow-hidden rounded-[10px] border-border bg-surface p-0 font-agent-surface sm:rounded-[10px]"
          data-testid="approval-approve-dialog"
          hideClose
        >
          <DialogHeader className="flex flex-row items-start gap-2.5 px-4 pt-3.5 pb-[6.3px] text-left">
            <span className="grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[7px] border border-border bg-background/40 text-muted-foreground">
              <ShieldCheck className="h-[15px] w-[15px]" aria-hidden />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-ui-heading font-[650] leading-[1.3] tracking-normal">
                {t("agents.approvals.approveTitle")}
              </DialogTitle>
              <DialogDescription className="mt-[3px] text-ui-body leading-[1.5] text-muted-foreground">
                {t("agents.approvals.approveDescription")}
              </DialogDescription>
            </div>
          </DialogHeader>
          <div className="px-4 pb-0.5">
            <div className="mt-2.5 rounded-r-[5px] border-l-2 border-warning bg-[color-mix(in_oklab,var(--warning)_6%,transparent)] px-2.5 py-2 text-ui-body text-foreground">
              <p className="text-ui-body leading-[1.5] text-foreground">
                <b className="font-[650]">
                  {impactTitle ?? t("agents.approvals.approveImpactTitle")}
                </b>{" "}
                {impactText ?? t("agents.approvals.approveImpactBody")}
              </p>
            </div>
            <div className="mt-2.5 flex min-w-0 items-center gap-1.5 rounded-[5px] border border-border bg-background/30 px-1.5 py-1">
              <code
                title={planHash}
                className="min-w-0 flex-1 overflow-hidden font-mono text-ui-micro whitespace-nowrap text-ellipsis text-muted-foreground"
              >
                {planHash.slice(0, 34)}…
              </code>
            </div>
          </div>
          <DialogFooter className="!flex-row items-center justify-end gap-1.5 px-4 pt-3 pb-3.5">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setApproveOpen(false)}
              disabled={submitting}
              className="h-7 rounded-[6px] px-2.5 text-ui-label font-[650] text-muted-foreground max-xl:min-h-11 max-md:min-w-[61px]"
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              data-testid="approval-confirm"
              onClick={() => void submitApprove()}
              disabled={submitting || busy}
              className="h-7 rounded-[6px] px-2.5 text-ui-label font-[650] max-xl:min-h-11 max-md:min-w-[103px]"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : null}
              {t("agents.approvals.confirmApprove")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ApprovalCancelButton({
  busy,
  onCancel,
  disabled = false,
  className,
}: {
  busy: boolean;
  onCancel: () => Promise<boolean>;
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-testid="approval-cancel"
        disabled={busy || disabled}
        onClick={() => setOpen(true)}
        className={cn(
          "text-muted-foreground hover:text-foreground max-xl:min-h-11",
          className,
        )}
      >
        <CircleSlash className="h-2.5 w-2.5" aria-hidden />
        {t("agentControl.approvals.cancelRequest")}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("agentControl.approvals.cancelTitle")}
        description={t("agentControl.approvals.cancelDescription")}
        confirmLabel={t("agentControl.approvals.cancelConfirm")}
        destructive
        onConfirm={() => {
          void onCancel();
        }}
      />
    </>
  );
}

export function ApprovalMetaRow({
  label,
  children,
  testId,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className="min-w-0 space-y-0.5" data-testid={testId}>
      <dt className="text-ui-micro uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words text-ui-label">{children}</dd>
    </div>
  );
}

export function ApprovalDetailError({
  onRetry,
  requestId,
}: {
  onRetry: () => void;
  requestId?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-ui-body text-muted-foreground">
      <AlertTriangle
        className="h-5 w-5 text-[color:var(--agent-tone-warning)]"
        aria-hidden
      />
      <p>{t("agentControl.approvals.detailError")}</p>
      <SupportCode requestId={requestId} />
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={onRetry}
        className="max-xl:min-h-11"
      >
        {t("agentControl.retry")}
      </Button>
    </div>
  );
}
