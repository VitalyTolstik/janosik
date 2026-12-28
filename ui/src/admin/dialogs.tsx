import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
import { useEffect, useRef, useState } from "react";
import { Check, Copy, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/Toast";
import { ApiError } from "@/api/client";
import { useI18n } from "@/i18n";
import { useDocsBaseUrl } from "@/hooks/use-docs-base-url";
import { docsPageUrl } from "@/utils/docs-url";
import {
  adminApi,
  withAdminRequestTimeout,
  AdminRequestTimeoutError,
} from "./admin-client";
import { useAdminT } from "./admin-i18n";
import {
  ADMIN_PASSWORD_MAX,
  ADMIN_PASSWORD_MIN,
  LIMITS,
} from "@janosik/shared";
import { CharCount, Field } from "./ui";
import { fieldError, isValid } from "./validation";

/** QA review: a hung reset must fall back to a closable error state. */
const RESET_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Creation dialogs for the generic entity pages (TASK-48): users (with the
 * one-time generated password) and boards (with an owner email). The server
 * re-validates everything and writes the audit trail.
 */

export function CreateUserButton({ reload }: { reload: () => void }) {
  const t = useAdminT();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string>();
  const [temporary, setTemporary] = useState<{
    email: string;
    password: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const requestRef = useRef(0);

  const emailError = fieldError(t, email, { required: true, email: true });
  const nameError = fieldError(t, displayName, { max: 50 });
  const passwordError = fieldError(t, password, {
    min: ADMIN_PASSWORD_MIN,
    max: ADMIN_PASSWORD_MAX,
  });
  const valid =
    isValid(t, email, { required: true, email: true }) &&
    isValid(t, displayName, { max: 50 }) &&
    (password === "" ||
      isValid(t, password, {
        min: ADMIN_PASSWORD_MIN,
        max: ADMIN_PASSWORD_MAX,
      }));

  const reset = () => {
    setEmail("");
    setDisplayName("");
    setPassword("");
    setError(null);
    setRequestId(undefined);
    setTemporary(null);
    setCopied(false);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const request = ++requestRef.current;
    setBusy(true);
    setError(null);
    setRequestId(undefined);
    try {
      const response = await withAdminRequestTimeout((signal) =>
        adminApi.createUser(
          {
            email: email.trim(),
            displayName: displayName.trim() || undefined,
            password: password === "" ? undefined : password,
          },
          { signal },
        ),
      );
      if (requestRef.current !== request) return;
      toast.success(
        t("admin.users.toast.created", { email: response.user.email }),
      );
      reload();
      if (response.temporaryPassword !== null) {
        setTemporary({
          email: response.user.email,
          password: response.temporaryPassword,
        });
      } else {
        setOpen(false);
        reset();
      }
    } catch (cause) {
      if (requestRef.current !== request) return;
      setRequestId(failureRequestId(cause));
      if (cause instanceof AdminRequestTimeoutError) {
        setError(t("admin.users.create.timeout"));
      } else if (cause instanceof ApiError && cause.status === 409) {
        setError(t("admin.users.changeEmail.taken"));
      } else if (cause instanceof ApiError && cause.messageText) {
        setError(cause.messageText);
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
    setOpen(false);
    reset();
  };

  return (
    <>
      <Button
        size="sm"
        className="bg-action-primary hover:bg-[#1d4ed8] max-lg:min-h-11"
        data-testid="admin-create-user"
        onClick={() => setOpen(true)}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
        {t("admin.users.create")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => (next || busy ? undefined : closeAll())}
      >
        <DialogContent className="max-w-sm" hideClose={busy}>
          {temporary ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("admin.users.created.title")}</DialogTitle>
                <DialogDescription className="text-ui-label">
                  {temporary.email}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <p className="text-ui-micro uppercase tracking-wide text-muted-foreground">
                  {t("admin.users.created.passwordOnce")}
                </p>
                <div className="flex items-center gap-2">
                  <code
                    data-testid="admin-created-password"
                    className="flex-1 overflow-x-auto rounded-lg border border-border bg-background/70 px-3 py-2 font-mono text-ui-label text-foreground"
                  >
                    {temporary.password}
                  </code>
                  <Button
                    size="icon"
                    variant="outline"
                    aria-label={t("admin.common.copy")}
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(temporary.password)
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
                <Button size="sm" onClick={closeAll}>
                  {t("admin.users.created.done")}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form
              noValidate
              onSubmit={(event) => void submit(event)}
              className="space-y-3"
            >
              <DialogHeader>
                <DialogTitle>{t("admin.users.create.title")}</DialogTitle>
              </DialogHeader>
              <Field
                htmlFor="admin-user-email"
                label={t("admin.users.create.email")}
                error={email.trim() === "" ? null : emailError}
              >
                <Input
                  id="admin-user-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  invalid={email.trim() !== "" && emailError !== null}
                  onChange={(event) => setEmail(event.target.value)}
                  data-testid="admin-user-email"
                />
              </Field>
              <Field
                htmlFor="admin-user-display-name"
                label={t("admin.users.create.name")}
                error={displayName.trim() === "" ? null : nameError}
                counter={<CharCount value={displayName} max={50} />}
              >
                <Input
                  id="admin-user-display-name"
                  value={displayName}
                  maxLength={50}
                  invalid={nameError !== null}
                  onChange={(event) => setDisplayName(event.target.value)}
                />
              </Field>
              <Field
                htmlFor="admin-user-password"
                label={t("admin.users.create.password")}
                error={password === "" ? null : passwordError}
                hint={t("admin.users.create.passwordHint")}
              >
                <Input
                  id="admin-user-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  invalid={password !== "" && passwordError !== null}
                  onChange={(event) => setPassword(event.target.value)}
                  data-testid="admin-user-password"
                />
              </Field>
              {error ? (
                <div className="space-y-2">
                  <p
                    role="alert"
                    className="text-ui-label text-(--agent-tone-danger)"
                  >
                    {error}
                  </p>
                  <SupportCode requestId={requestId} />
                </div>
              ) : null}
              <DialogFooter className="gap-2">
                <Button
                  size="sm"
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={closeAll}
                >
                  {t("admin.common.cancel")}
                </Button>
                <Button
                  size="sm"
                  type="submit"
                  disabled={busy || !valid}
                  data-testid="admin-user-submit"
                >
                  {t("admin.users.create.submit")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function CreateBoardButton({ reload }: { reload: () => void }) {
  const t = useAdminT();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const titleError = fieldError(t, title, {
    required: true,
    max: LIMITS.boardTitle,
  });
  const ownerError = fieldError(t, ownerEmail, {
    required: true,
    email: true,
  });
  const valid =
    isValid(t, title, { required: true, max: LIMITS.boardTitle }) &&
    isValid(t, ownerEmail, { required: true, email: true });

  const reset = () => {
    setTitle("");
    setOwnerEmail("");
    setError(null);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const board = await adminApi.createBoard({
        title: title.trim(),
        ownerEmail: ownerEmail.trim(),
      });
      toast.success(t("admin.boards.toast.created", { title: board.title }));
      setOpen(false);
      reset();
      reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        setError(t("admin.boards.create.ownerHint"));
      } else if (cause instanceof ApiError && cause.messageText) {
        setError(cause.messageText);
      } else {
        setError(t("admin.common.error"));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        size="sm"
        className="bg-action-primary hover:bg-[#1d4ed8] max-lg:min-h-11"
        data-testid="admin-create-board"
        onClick={() => setOpen(true)}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
        {t("admin.boards.create")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => (next ? undefined : setOpen(false))}
      >
        <DialogContent className="max-w-sm">
          <form
            noValidate
            onSubmit={(event) => void submit(event)}
            className="space-y-3"
          >
            <DialogHeader>
              <DialogTitle>{t("admin.boards.create.title")}</DialogTitle>
            </DialogHeader>
            <Field
              htmlFor="admin-board-title"
              label={t("admin.boards.create.titleField")}
              error={title.trim() === "" ? null : titleError}
              counter={<CharCount value={title} max={LIMITS.boardTitle} />}
            >
              <Input
                id="admin-board-title"
                value={title}
                maxLength={LIMITS.boardTitle}
                invalid={titleError !== null}
                onChange={(event) => setTitle(event.target.value)}
                data-testid="admin-board-title"
              />
            </Field>
            <Field
              htmlFor="admin-board-owner"
              label={t("admin.boards.create.owner")}
              error={ownerEmail.trim() === "" ? null : ownerError}
              hint={t("admin.boards.create.ownerHint")}
            >
              <Input
                id="admin-board-owner"
                type="email"
                value={ownerEmail}
                invalid={ownerEmail.trim() !== "" && ownerError !== null}
                onChange={(event) => setOwnerEmail(event.target.value)}
                data-testid="admin-board-owner"
              />
            </Field>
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
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                {t("admin.common.cancel")}
              </Button>
              <Button
                size="sm"
                type="submit"
                disabled={busy || !valid}
                data-testid="admin-board-submit"
              >
                {t("admin.boards.create.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Master override of the sign-in address (TASK-51). Unlike the self-service
 * flow in the account panel there is no verification code: the master is
 * accountable through the audit trail, every user session is revoked
 * server-side and the old address receives a notice.
 */
export function ChangeUserEmailDialog({
  user,
  onClose,
  onDone,
  returnFocus,
}: {
  user: { id: string; email: string } | null;
  onClose: () => void;
  onDone: () => void;
  /** Explicit opener restore for state-driven dialogs opened from a menu. */
  returnFocus?: () => void;
}) {
  const t = useAdminT();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const emailError = fieldError(t, email, { required: true, email: true });

  /** Closing always resets, so reopening starts from a clean form. */
  const close = () => {
    setEmail("");
    setError(null);
    setBusy(false);
    onClose();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (user === null || busy || emailError !== null) return;
    setBusy(true);
    setError(null);
    try {
      const next = await adminApi.updateUser(user.id, {
        email: email.trim(),
      });
      toast.success(
        t(
          next.emailVerifiedAt === null
            ? "admin.users.toast.emailChangedUnverified"
            : "admin.users.toast.emailChanged",
          { email: next.email },
        ),
      );
      onDone();
      close();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setError(t("admin.users.changeEmail.taken"));
      } else if (cause instanceof ApiError && cause.status === 400) {
        setError(t("admin.users.changeEmail.invalid"));
      } else {
        setError(t("admin.common.actionFailed"));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={user !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent
        className="max-w-sm"
        data-testid="admin-change-email-dialog"
        onCloseAutoFocus={(event) => {
          if (returnFocus === undefined) return;
          event.preventDefault();
          returnFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("admin.users.changeEmail.title")}</DialogTitle>
          {user !== null ? (
            <DialogDescription className="text-ui-label">
              {user.email}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <form noValidate onSubmit={submit} className="space-y-3">
          <Field
            htmlFor="admin-change-email"
            label={t("admin.users.changeEmail.newLabel")}
            error={email.trim() === "" ? null : emailError}
          >
            <Input
              id="admin-change-email"
              data-testid="admin-change-email-input"
              type="email"
              autoComplete="email"
              value={email}
              invalid={email.trim() !== "" && emailError !== null}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </Field>
          <p className="text-ui-meta text-muted-foreground">
            {t("admin.users.changeEmail.warning")}
          </p>
          {error !== null ? (
            <p
              role="alert"
              data-testid="admin-change-email-error"
              className="text-ui-label text-(--agent-tone-danger)"
            >
              {error}
            </p>
          ) : null}
          <DialogFooter className="gap-2">
            <Button
              size="sm"
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={close}
            >
              {t("admin.common.cancel")}
            </Button>
            <Button
              size="sm"
              type="submit"
              disabled={busy || !email.trim()}
              data-testid="admin-change-email-submit"
            >
              {t("admin.users.changeEmail.title")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * TASK-59: issues a temporary password and shows it exactly once. Mounted
 * with a non-null `user` (that opens it); the request fires on open so the
 * password exists the moment the dialog appears.
 */
export function ResetUserPasswordDialog({
  user,
  onClose,
  returnFocus,
}: {
  user: { id: string; email: string } | null;
  onClose: () => void;
  returnFocus?: () => void;
}) {
  const t = useAdminT();
  const toast = useToast();
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // QA-A2: while the one-time password is in flight the dialog must not be
  // dismissible — closing it would leave the account with an unknown password.
  const [busy, setBusy] = useState(false);
  const requestRef = useRef(0);

  // Fire the reset whenever a user is opened. A generation guard plus a
  // timeout/abort means a late or hung response can never keep the dialog
  // trapped or reveal a secret from an older attempt.
  useEffect(() => {
    if (user === null) return;
    const request = ++requestRef.current;
    let active = true;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("reset_timeout"));
      }, RESET_REQUEST_TIMEOUT_MS);
    });
    setPassword(null);
    setError(null);
    setCopied(false);
    setBusy(true);
    void Promise.race([
      adminApi.resetUserPassword(user.id, { signal: controller.signal }),
      timeout,
    ])
      .then((result) => {
        if (!active || requestRef.current !== request) return;
        setPassword(result.temporaryPassword);
        toast.success(t("admin.userDetail.reset.done"));
      })
      .catch(() => {
        if (!active || requestRef.current !== request) return;
        setError(
          timedOut
            ? t("admin.userDetail.reset.timeout")
            : t("admin.common.actionFailed"),
        );
      })
      .finally(() => {
        clearTimeout(timer);
        if (active && requestRef.current === request) setBusy(false);
      });
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on user id
  }, [user?.id]);

  const close = () => {
    if (busy) return;
    requestRef.current += 1;
    setPassword(null);
    onClose();
  };

  const copy = () => {
    if (!password) return;
    void navigator.clipboard
      ?.writeText(password)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  return (
    <Dialog
      open={user !== null}
      onOpenChange={(next) => (next ? undefined : close())}
    >
      <DialogContent
        className="max-w-sm"
        data-testid="admin-reset-password-dialog"
        onCloseAutoFocus={(event) => {
          if (returnFocus === undefined) return;
          event.preventDefault();
          returnFocus();
        }}
        hideClose={busy}
        aria-busy={busy}
      >
        <DialogHeader>
          <DialogTitle>
            {t("admin.userDetail.action.resetPassword")}
          </DialogTitle>
          <DialogDescription>{user?.email}</DialogDescription>
        </DialogHeader>
        {error !== null ? (
          <p role="alert" className="text-ui-label text-(--agent-tone-danger)">
            {error}
          </p>
        ) : password === null ? (
          <p className="text-ui-label text-muted-foreground">
            {t("admin.common.loading")}
          </p>
        ) : (
          <div className="space-y-2">
            <code
              className="block break-all rounded-md bg-hover p-2 font-mono text-ui-body"
              data-testid="admin-reset-password-value"
            >
              {password}
            </code>
            <div className="flex items-center justify-between gap-2">
              <p className="text-ui-meta text-muted-foreground">
                {t("admin.userDetail.reset.oneTime")}
              </p>
              <Button
                size="sm"
                variant="outline"
                type="button"
                aria-label={
                  copied ? t("admin.common.copied") : t("admin.common.copy")
                }
                title={
                  copied ? t("admin.common.copied") : t("admin.common.copy")
                }
                onClick={copy}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden />
                )}
              </Button>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            disabled={busy}
            onClick={close}
          >
            {t("admin.common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The local deletion warning is required even with documentation disabled. */
export function SnapshotNotice() {
  const t = useAdminT();
  const { lang } = useI18n();
  const policy = docsPageUrl(useDocsBaseUrl(), lang, "security");
  return (
    <>
      {t("admin.userDetail.delete.snapshotNotice")}
      {policy && (
        <>
          {" "}
          <a
            className="underline"
            href={policy}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("admin.userDetail.delete.securityPolicy")}
          </a>
        </>
      )}
    </>
  );
}

/**
 * TASK-59 erase: the destructive twin of disable. The confirmation requires
 * typing the account's exact email, so a stray click can never erase a user.
 */
export function DeleteUserDialog({
  user,
  onClose,
  onDone,
  returnFocus,
}: {
  user: { id: string; email: string } | null;
  onClose: () => void;
  onDone: () => void;
  /** Explicit opener restore for state-driven dialogs opened from a menu. */
  returnFocus?: () => void;
}) {
  const t = useAdminT();
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);

  const close = () => {
    setTyped("");
    onClose();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!user || typed.trim().toLowerCase() !== user.email.toLowerCase())
      return;
    setBusy(true);
    try {
      await adminApi.deleteUser(user.id);
      toast.success(t("admin.userDetail.delete.done"));
      onDone();
      close();
    } catch {
      toast.error(t("admin.common.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const mismatch =
    typed.trim() !== "" &&
    user !== null &&
    typed.trim().toLowerCase() !== user.email.toLowerCase();

  return (
    <Dialog
      open={user !== null}
      onOpenChange={(next) => (next ? undefined : close())}
    >
      <DialogContent
        className="max-w-sm"
        data-testid="admin-delete-user-dialog"
        onCloseAutoFocus={(event) => {
          if (returnFocus === undefined) return;
          event.preventDefault();
          returnFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("admin.userDetail.action.deleteUser")}</DialogTitle>
          <DialogDescription>
            {t("admin.userDetail.confirm.delete.body")} <SnapshotNotice />
          </DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={submit} className="space-y-3">
          <Field
            label={t("admin.userDetail.delete.prompt", {
              email: user?.email ?? "",
            })}
            error={mismatch ? t("admin.userDetail.delete.mismatch") : null}
          >
            <Input
              value={typed}
              invalid={mismatch}
              data-testid="admin-delete-user-input"
              onChange={(event) => setTyped(event.target.value)}
            />
          </Field>
          <DialogFooter className="gap-2">
            <Button size="sm" type="button" variant="ghost" onClick={close}>
              {t("admin.common.cancel")}
            </Button>
            <Button
              size="sm"
              type="submit"
              variant="destructive"
              disabled={
                busy ||
                user === null ||
                typed.trim().toLowerCase() !== user.email.toLowerCase()
              }
              data-testid="admin-delete-user-submit"
            >
              {t("admin.common.delete")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * TASK-59 promote: creates an OPERATOR master from a user. A warning-styled,
 * double-confirm dialog — the operator types the account's email (like the
 * erase flow), then the generated temporary password is shown exactly once.
 */
export function PromoteUserDialog({
  user,
  onClose,
  onDone,
  returnFocus,
}: {
  user: { id: string; email: string } | null;
  onClose: () => void;
  onDone: () => void;
  returnFocus?: () => void;
}) {
  const t = useAdminT();
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const close = () => {
    if (busy) return;
    requestRef.current += 1;
    setTyped("");
    setPassword(null);
    setCopied(false);
    setError(null);
    onClose();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (
      !user ||
      busy ||
      typed.trim().toLowerCase() !== user.email.toLowerCase()
    )
      return;
    const request = ++requestRef.current;
    setBusy(true);
    setError(null);
    try {
      const result = await withAdminRequestTimeout((signal) =>
        adminApi.promoteUser(user.id, { signal }),
      );
      if (requestRef.current !== request) return;
      setPassword(result.temporaryPassword);
      toast.success(t("admin.userDetail.promote.done"));
      onDone();
    } catch (cause) {
      if (requestRef.current !== request) return;
      if (cause instanceof AdminRequestTimeoutError) {
        setError(t("admin.userDetail.promote.timeout"));
      } else {
        toast.error(t("admin.common.actionFailed"));
      }
    } finally {
      if (requestRef.current === request) setBusy(false);
    }
  };

  const mismatch =
    typed.trim() !== "" &&
    user !== null &&
    typed.trim().toLowerCase() !== user.email.toLowerCase();

  const copy = () => {
    if (!password) return;
    void navigator.clipboard
      ?.writeText(password)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  return (
    <Dialog
      open={user !== null}
      onOpenChange={(next) => (next || busy ? undefined : close())}
    >
      <DialogContent
        className="max-w-sm"
        data-testid="admin-promote-user-dialog"
        onCloseAutoFocus={(event) => {
          if (returnFocus === undefined) return;
          event.preventDefault();
          returnFocus();
        }}
        hideClose={busy}
      >
        <DialogHeader>
          <DialogTitle>
            {t("admin.userDetail.confirm.promote.title", {
              email: user?.email ?? "",
            })}
          </DialogTitle>
          <DialogDescription>
            {t("admin.userDetail.confirm.promote.body")}
          </DialogDescription>
        </DialogHeader>
        {password === null ? (
          <form noValidate onSubmit={submit} className="space-y-3">
            <Field
              label={t("admin.userDetail.promote.prompt", {
                email: user?.email ?? "",
              })}
              error={mismatch ? t("admin.userDetail.delete.mismatch") : null}
            >
              <Input
                value={typed}
                invalid={mismatch}
                data-testid="admin-promote-user-input"
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error !== null ? (
              <p
                role="alert"
                className="text-ui-label text-(--agent-tone-danger)"
                data-testid="admin-promote-error"
              >
                {error}
              </p>
            ) : null}
            <DialogFooter className="gap-2">
              <Button
                size="sm"
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={close}
              >
                {t("admin.common.cancel")}
              </Button>
              <Button
                size="sm"
                type="submit"
                disabled={
                  busy ||
                  user === null ||
                  typed.trim().toLowerCase() !== user.email.toLowerCase()
                }
                data-testid="admin-promote-user-submit"
              >
                {t("admin.userDetail.action.promote")}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-2">
            <p className="text-ui-meta text-muted-foreground">
              {t("admin.userDetail.promote.oneTime")}
            </p>
            <div className="flex items-center gap-2">
              <code
                className="block flex-1 break-all rounded-md bg-hover p-2 font-mono text-ui-body"
                data-testid="admin-promote-password"
              >
                {password}
              </code>
              <Button
                size="sm"
                variant="outline"
                type="button"
                aria-label={
                  copied ? t("admin.common.copied") : t("admin.common.copy")
                }
                title={
                  copied ? t("admin.common.copied") : t("admin.common.copy")
                }
                onClick={copy}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden />
                )}
              </Button>
            </div>
            <DialogFooter>
              <Button size="sm" type="button" onClick={close}>
                {t("admin.common.close")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
