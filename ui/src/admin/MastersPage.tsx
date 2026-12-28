import { useRef, useState } from "react";
import {
  Check,
  Copy,
  Crown,
  KeyRound,
  MoreHorizontal,
  ShieldOff,
  ShieldCheck,
  Shield,
  Trash2,
  Unlock,
  UserPlus,
} from "lucide-react";
import type { AdminMasterRowDto } from "@janosik/shared";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import {
  adminApi,
  withAdminRequestTimeout,
  AdminRequestTimeoutError,
} from "./admin-client";
import { useAdminT } from "./admin-i18n";
import { useAdminAuth } from "./AdminAuthContext";
import { EntityListSkeleton } from "./skeletons";
import { useAdminList } from "./use-admin-list";
import { TextCell } from "./cells";
import { fieldError, isValid } from "./validation";
import { Input } from "@/components/ui/input";
import { MasterAllowlistDialog } from "./MasterAllowlistDialog";
import {
  Badge,
  CharCount,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  ForbiddenState,
  IdChip,
  PageHeader,
  Panel,
  Table,
  Td,
  Th,
} from "./ui";

/**
 * Masters (TASK-36) — owner-only. An owner mints operator accounts here
 * instead of using the server CLI; operators never see this page and the
 * server answers 403 to their management calls regardless of the UI.
 */

type PendingAction =
  | { kind: "disable"; master: AdminMasterRowDto }
  | { kind: "enable"; master: AdminMasterRowDto }
  | { kind: "unlock"; master: AdminMasterRowDto }
  | { kind: "reset"; master: AdminMasterRowDto }
  | { kind: "sessions"; master: AdminMasterRowDto }
  | { kind: "remove"; master: AdminMasterRowDto }
  | null;

function OneTimePassword({
  title,
  email,
  password,
  onDone,
}: {
  title: string;
  email: string;
  password: string;
  onDone: () => void;
}) {
  const t = useAdminT();
  const [copied, setCopied] = useState(false);
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="text-ui-label">{email}</DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
          {t("admin.masters.created.passwordOnce")}
        </p>
        <div className="flex items-center gap-2">
          <code
            data-testid="admin-master-password"
            className="flex-1 overflow-x-auto rounded-lg border border-border bg-background/70 px-3 py-2 font-mono text-ui-label text-foreground"
          >
            {password}
          </code>
          <Button
            size="icon"
            variant="outline"
            aria-label={t("admin.common.copy")}
            onClick={() => {
              void navigator.clipboard
                ?.writeText(password)
                .then(() => setCopied(true))
                .catch(() => setCopied(false));
            }}
          >
            {copied ? (
              <Check
                className="h-4 w-4 text-(--agent-tone-success)"
                aria-hidden
              />
            ) : (
              <Copy className="h-4 w-4" aria-hidden />
            )}
          </Button>
        </div>
      </div>
      <DialogFooter>
        <Button size="sm" onClick={onDone} data-testid="admin-master-done">
          {t("admin.masters.created.done")}
        </Button>
      </DialogFooter>
    </>
  );
}

function CreateMasterDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const t = useAdminT();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [owner, setOwner] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{
    email: string;
    password: string;
  } | null>(null);
  const requestRef = useRef(0);

  const emailError = fieldError(t, email, { required: true, email: true });
  const nameError = fieldError(t, displayName, { max: 50 });
  const valid =
    isValid(t, email, { required: true, email: true }) &&
    isValid(t, displayName, { max: 50 });

  const reset = () => {
    setEmail("");
    setDisplayName("");
    setOwner(false);
    setError(null);
    setRevealed(null);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const request = ++requestRef.current;
    setBusy(true);
    setError(null);
    try {
      const response = await withAdminRequestTimeout((signal) =>
        adminApi.createMaster(
          {
            email: email.trim(),
            displayName: displayName.trim() || undefined,
            role: owner ? "OWNER" : "OPERATOR",
          },
          { signal },
        ),
      );
      if (requestRef.current !== request) return;
      toast.success(
        t("admin.masters.toast.created", { email: response.admin.email }),
      );
      onCreated();
      setRevealed({
        email: response.admin.email,
        password: response.temporaryPassword,
      });
    } catch (cause) {
      if (requestRef.current !== request) return;
      if (cause instanceof AdminRequestTimeoutError) {
        setError(t("admin.masters.create.timeout"));
      } else if (cause instanceof ApiError && cause.status === 409) {
        setError(t("admin.masters.exists"));
      } else if (cause instanceof ApiError && cause.status === 403) {
        setError(t("admin.masters.forbidden"));
      } else {
        setError(t("admin.common.error"));
      }
    } finally {
      if (requestRef.current === request) setBusy(false);
    }
  };

  const closeAll = () => {
    requestRef.current += 1;
    setBusy(false);
    onClose();
    reset();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next || busy ? undefined : closeAll())}
    >
      <DialogContent className="max-w-sm" hideClose={busy}>
        {revealed ? (
          <OneTimePassword
            title={t("admin.masters.created.title")}
            email={revealed.email}
            password={revealed.password}
            onDone={closeAll}
          />
        ) : (
          <form
            noValidate
            onSubmit={(event) => void submit(event)}
            className="space-y-3"
          >
            <DialogHeader>
              <DialogTitle>{t("admin.masters.create.title")}</DialogTitle>
            </DialogHeader>
            <Field
              htmlFor="admin-master-email"
              label={t("admin.masters.create.email")}
              error={email.trim() === "" ? null : emailError}
            >
              <Input
                id="admin-master-email"
                type="email"
                autoComplete="email"
                value={email}
                invalid={email.trim() !== "" && emailError !== null}
                onChange={(event) => setEmail(event.target.value)}
                data-testid="admin-master-email"
              />
            </Field>
            <Field
              htmlFor="admin-master-name"
              label={t("admin.masters.create.name")}
              error={displayName.trim() === "" ? null : nameError}
              counter={<CharCount value={displayName} max={50} />}
            >
              <Input
                id="admin-master-name"
                data-testid="admin-master-name"
                value={displayName}
                maxLength={50}
                invalid={nameError !== null}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </Field>
            <div className="flex items-start gap-2 rounded-lg border border-border bg-background/40 px-3 py-2">
              <Checkbox
                checked={owner}
                onCheckedChange={setOwner}
                aria-label={t("admin.masters.create.owner")}
                data-testid="admin-master-owner"
                className="mt-0.5"
              />
              <button
                type="button"
                onClick={() => setOwner(!owner)}
                className="space-y-0.5 text-left"
              >
                <span className="block text-ui-label font-medium text-foreground">
                  {t("admin.masters.create.owner")}
                </span>
                <span className="block text-ui-meta text-muted-foreground">
                  {t("admin.masters.create.ownerHint")}
                </span>
              </button>
            </div>
            {error ? (
              <p
                role="alert"
                className="text-ui-label text-(--agent-tone-danger)"
              >
                {error}
              </p>
            ) : null}
            <DialogFooter className="gap-2">
              <Button
                size="sm"
                variant="outline"
                type="button"
                disabled={busy}
                onClick={closeAll}
              >
                {t("admin.common.cancel")}
              </Button>
              <Button
                size="sm"
                type="submit"
                disabled={busy || !valid}
                data-testid="admin-master-submit"
              >
                {t("admin.masters.create.submit")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function MastersPage() {
  const t = useAdminT();
  const { lang } = useI18n();
  const hour12 = useHour12();
  const toast = useToast();
  const { admin: current } = useAdminAuth();

  const list = useAdminList<AdminMasterRowDto>(() => adminApi.listMasters());
  const [pending, setPending] = useState<PendingAction>(null);
  const masterMenuRefs = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);
  const selectConfirm = (
    kind: NonNullable<PendingAction>["kind"],
    master: AdminMasterRowDto,
  ) => {
    returnFocusRef.current = masterMenuRefs.current.get(master.id) ?? null;
    setPending({ kind, master });
  };
  // QA-A5: a confirm is single-flight; a second click must not mint a second
  // temporary password behind the one already shown.
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [creating, setCreating] = useState(false);
  const [allowlistMaster, setAllowlistMaster] =
    useState<AdminMasterRowDto | null>(null);
  const [allowlistOpen, setAllowlistOpen] = useState(false);
  const [revealed, setRevealed] = useState<{
    email: string;
    password: string;
  } | null>(null);

  const run = async (action: PendingAction) => {
    if (action === null || runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    try {
      if (action.kind === "disable" || action.kind === "enable") {
        const disabled = action.kind === "disable";
        await adminApi.updateMaster(action.master.id, { disabled });
        toast.success(
          disabled
            ? t("admin.masters.toast.disabled", { email: action.master.email })
            : t("admin.masters.toast.enabled", { email: action.master.email }),
        );
      } else if (action.kind === "unlock") {
        await adminApi.updateMaster(action.master.id, { unlock: true });
        toast.success(
          t("admin.masters.toast.unlocked", { email: action.master.email }),
        );
      } else if (action.kind === "reset") {
        const response = await withAdminRequestTimeout((signal) =>
          adminApi.resetMasterPassword(action.master.id, { signal }),
        );
        toast.success(
          t("admin.masters.toast.passwordReset", {
            email: action.master.email,
          }),
        );
        setRevealed({
          email: response.admin.email,
          password: response.temporaryPassword,
        });
      } else if (action.kind === "remove") {
        await adminApi.demoteMaster(action.master.id);
        toast.success(
          t("admin.masters.toast.removed", { email: action.master.email }),
        );
      } else {
        const response = await adminApi.revokeMasterSessions(action.master.id);
        toast.success(
          t("admin.masters.toast.sessionsRevoked", {
            count: response.revoked,
          }),
        );
      }
      list.reload();
    } catch (cause) {
      if (
        action.kind === "reset" &&
        cause instanceof AdminRequestTimeoutError
      ) {
        toast.error(t("admin.masters.reset.timeout"));
      } else {
        toast.error(t("admin.common.error"));
      }
    } finally {
      runningRef.current = false;
      returnFocusRef.current = null;
      setRunning(false);
      setPending(null);
    }
  };

  const confirmText = (action: PendingAction) => {
    if (action === null) return { title: "", body: "", label: "" };
    const email = action.master.email;
    if (action.kind === "disable") {
      return {
        title: t("admin.masters.confirm.disable.title", { email }),
        body: t("admin.masters.confirm.disable.body"),
        label: t("admin.masters.action.disable"),
      };
    }
    if (action.kind === "enable") {
      return {
        title: t("admin.masters.confirm.enable.title", { email }),
        body: t("admin.masters.confirm.enable.body"),
        label: t("admin.masters.action.enable"),
      };
    }
    if (action.kind === "unlock") {
      return {
        title: t("admin.masters.confirm.unlock.title", { email }),
        body: t("admin.masters.confirm.unlock.body"),
        label: t("admin.masters.action.unlock"),
      };
    }
    if (action.kind === "reset") {
      return {
        title: t("admin.masters.confirm.reset.title", { email }),
        body: t("admin.masters.confirm.reset.body"),
        label: t("admin.masters.action.resetPassword"),
      };
    }
    if (action.kind === "remove") {
      return {
        title: t("admin.masters.confirm.remove.title", { email }),
        body: t("admin.masters.confirm.remove.body"),
        label: t("admin.masters.action.remove"),
      };
    }
    return {
      title: t("admin.masters.confirm.sessions.title", { email }),
      body: t("admin.masters.confirm.sessions.body"),
      label: t("admin.masters.action.revokeSessions"),
    };
  };

  const statusBadge = (master: AdminMasterRowDto) => {
    if (master.disabledAt !== null) {
      return (
        <Badge variant="danger">{t("admin.masters.status.disabled")}</Badge>
      );
    }
    if (master.lockedUntil !== null) {
      return (
        <Badge variant="warning">{t("admin.masters.status.locked")}</Badge>
      );
    }
    return <Badge variant="success">{t("admin.masters.status.active")}</Badge>;
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <PageHeader
        title={t("admin.masters.title")}
        subtitle={t("admin.masters.subtitle")}
        actions={
          current?.role === "OWNER" && list.errorStatus !== 403 ? (
            <Button
              size="sm"
              onClick={() => setCreating(true)}
              data-testid="admin-create-master"
            >
              <UserPlus className="h-3.5 w-3.5" aria-hidden />
              {t("admin.masters.create")}
            </Button>
          ) : null
        }
      />

      <Panel
        className="flex min-h-0 flex-1 flex-col"
        aria-busy={list.loading || list.refreshing}
      >
        {list.loading ? (
          <EntityListSkeleton columns={9} testId="admin-masters-skeleton" />
        ) : list.errorStatus === 403 ? (
          <ForbiddenState requestId={list.errorRequestId} />
        ) : list.error ? (
          <ErrorState
            onRetry={list.reload}
            requestId={list.errorRequestId}
            status={list.errorStatus ?? undefined}
          />
        ) : list.items.length === 0 ? (
          <EmptyState />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>{t("admin.masters.column.id")}</Th>
                <Th>{t("admin.masters.column.email")}</Th>
                <Th>{t("admin.masters.column.role")}</Th>
                <Th className="w-28">{t("admin.masters.column.name")}</Th>
                <Th className="w-12 text-right">
                  {t("admin.masters.column.failed")}
                </Th>
                <Th>{t("admin.masters.column.lastLogin")}</Th>
                <Th>{t("admin.masters.column.locked")}</Th>
                <Th>{t("admin.masters.column.status")}</Th>
                <Th className="w-10" />
              </tr>
            </thead>
            <tbody>
              {list.items.map((master) => (
                <tr
                  key={master.id}
                  className="transition-colors hover:bg-hover/50"
                >
                  <Td label={t("admin.masters.column.id")}>
                    <IdChip id={master.id} />
                  </Td>
                  <Td
                    label={t("admin.masters.column.email")}
                    className="font-medium"
                  >
                    {master.email}
                  </Td>
                  <Td label={t("admin.masters.column.role")}>
                    {master.role === "OWNER" ? (
                      <span
                        title={t("admin.masters.ownerBadge")}
                        className="inline-flex items-center gap-0.5 rounded border border-primary/30 bg-primary/10 px-1 py-0.5 text-ui-micro text-(--agent-tone-primary)"
                      >
                        <Crown className="h-2.5 w-2.5" aria-hidden />
                        {t("admin.masters.ownerBadge")}
                      </span>
                    ) : (
                      <span className="rounded border border-border bg-hover/60 px-1 py-0.5 text-ui-micro text-muted-foreground">
                        {t("admin.masters.operatorBadge")}
                      </span>
                    )}
                  </Td>
                  <Td
                    label={t("admin.masters.column.name")}
                    className="text-muted-foreground"
                  >
                    <TextCell value={master.displayName} maxWidth="7rem" />
                  </Td>
                  <Td
                    label={t("admin.masters.column.failed")}
                    className="text-right tabular-nums"
                  >
                    {master.failedLogins}
                  </Td>
                  <Td
                    label={t("admin.masters.column.lastLogin")}
                    className="text-muted-foreground"
                  >
                    {master.lastLoginAt === null
                      ? t("admin.common.never")
                      : formatDate(master.lastLoginAt, lang, hour12)}
                  </Td>
                  <Td
                    label={t("admin.masters.column.locked")}
                    className="text-muted-foreground"
                  >
                    {master.lockedUntil === null
                      ? "—"
                      : formatDate(master.lockedUntil, lang, hour12)}
                  </Td>
                  <Td label={t("admin.masters.column.status")}>
                    {statusBadge(master)}
                  </Td>
                  <Td label="">
                    {/* row actions */}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={t("admin.common.actions")}
                          data-testid={`admin-master-menu-${master.email}`}
                          ref={(element) => {
                            if (element === null)
                              masterMenuRefs.current.delete(master.id);
                            else masterMenuRefs.current.set(master.id, element);
                          }}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground max-lg:h-11 max-lg:w-11"
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        className="w-56 text-ui-label"
                      >
                        <DropdownMenuItem
                          onSelect={() => {
                            setAllowlistMaster(master);
                            setAllowlistOpen(true);
                          }}
                        >
                          <Shield className="h-3.5 w-3.5" aria-hidden />
                          {t("admin.masters.action.allowlist")}
                        </DropdownMenuItem>
                        {master.disabledAt === null ? (
                          <DropdownMenuItem
                            disabled={master.id === current?.id}
                            onSelect={() => selectConfirm("disable", master)}
                            className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                          >
                            <ShieldOff className="h-3.5 w-3.5" aria-hidden />
                            {t("admin.masters.action.disable")}
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem
                            onSelect={() => selectConfirm("enable", master)}
                          >
                            <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                            {t("admin.masters.action.enable")}
                          </DropdownMenuItem>
                        )}
                        {master.lockedUntil !== null ? (
                          <DropdownMenuItem
                            data-testid={`admin-master-unlock-${master.email}`}
                            onSelect={() => selectConfirm("unlock", master)}
                          >
                            <Unlock className="h-3.5 w-3.5" aria-hidden />
                            {t("admin.masters.action.unlock")}
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuItem
                          onSelect={() => selectConfirm("reset", master)}
                        >
                          <KeyRound className="h-3.5 w-3.5" aria-hidden />
                          {t("admin.masters.action.resetPassword")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => selectConfirm("sessions", master)}
                        >
                          <ShieldOff className="h-3.5 w-3.5" aria-hidden />
                          {t("admin.masters.action.revokeSessions")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={master.id === current?.id}
                          className="text-(--agent-tone-danger) focus:text-(--agent-tone-danger)"
                          data-testid={`admin-master-remove-${master.email}`}
                          onSelect={() => selectConfirm("remove", master)}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          {t("admin.masters.action.remove")}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      <CreateMasterDialog
        key={creating ? "create-master-open" : "create-master-closed"}
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={list.reload}
      />

      <MasterAllowlistDialog
        master={allowlistMaster}
        open={allowlistOpen}
        onClose={() => setAllowlistOpen(false)}
      />

      <ConfirmDialog
        open={pending !== null}
        title={confirmText(pending).title}
        body={confirmText(pending).body}
        confirmLabel={confirmText(pending).label}
        destructive={
          pending !== null &&
          pending.kind !== "enable" &&
          pending.kind !== "unlock"
        }
        busy={running}
        returnFocusRef={returnFocusRef}
        onClose={() => {
          if (!running) setPending(null);
        }}
        onConfirm={() => void run(pending)}
      />

      <Dialog
        open={revealed !== null}
        onOpenChange={(next) => (next ? undefined : setRevealed(null))}
      >
        <DialogContent className="max-w-sm">
          {revealed ? (
            <OneTimePassword
              title={t("admin.masters.reset.title")}
              email={revealed.email}
              password={revealed.password}
              onDone={() => setRevealed(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
