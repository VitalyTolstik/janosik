import { SupportCode } from "@/components/errors/SupportDiagnostics";
import { failureRequestId } from "@/utils/failure-diagnostics";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import OTPInput from "react-otp-input";
import { MailCheck } from "lucide-react";

import { api, ApiError } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/Toast";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/** Seconds before the "Resend code" button unlocks again. */
const RESEND_COOLDOWN_SECONDS = 60;
const CODE_LENGTH = 6;

type Step = "form" | "code";

/**
 * Email change (TASK-51, RP-08) — the double opt-in the top products use:
 * prove the current password, receive a 6-digit code at the NEW address, type
 * it back. RP-08 renders the two steps as a nested form that replaces the
 * panel content (or the verification card), never as a centered modal; a
 * successful confirmation swaps the signed-in identity app-wide via
 * `updateUser` (the response also rotates the caller's session server-side).
 */
export function EmailChangeSteps({
  onExit,
  onDone,
  emailFieldRef,
}: {
  /** Leave the nested form (Back to the section / verification step). */
  onExit?: () => void;
  /** A confirmation landed; the caller usually returns to its entry view. */
  onDone?: () => void;
  emailFieldRef?: RefObject<HTMLInputElement>;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const { user, updateUser } = useAuth();

  const [step, setStep] = useState<Step>("form");
  const [newEmail, setNewEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const resendTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  /**
   * Identifies the latest request/confirmation. Leaving the form bumps it,
   * so a response that lands after Cancel/reopen cannot move the fresh form
   * back to the code step or write an error into it.
   */
  const requestEpoch = useRef(0);

  /** Leaving always resets — re-entering starts from the form. */
  const handleExit = () => {
    requestEpoch.current += 1;
    setStep("form");
    setNewEmail("");
    setPassword("");
    setCode("");
    setError(null);
    setRequestId(undefined);
    setBusy(false);
    onExit?.();
  };

  useEffect(() => {
    if (resendIn <= 0) {
      if (resendTimer.current) {
        clearInterval(resendTimer.current);
        resendTimer.current = null;
      }
      return;
    }
    if (resendTimer.current) return;
    resendTimer.current = setInterval(() => {
      setResendIn((seconds) => Math.max(0, seconds - 1));
    }, 1000);
    return () => {
      if (resendTimer.current) {
        clearInterval(resendTimer.current);
        resendTimer.current = null;
      }
    };
  }, [resendIn]);

  const mapRequestError = (cause: unknown): string => {
    if (cause instanceof ApiError) {
      if (cause.status === 401) return t("account.email.error.wrongPassword");
      if (cause.status === 409) return t("account.email.error.taken");
      if (cause.status === 429) return t("account.email.error.tooMany");
      if (cause.status === 503) return t("account.email.error.sendFailed");
      if (cause.status === 400 && cause.messageText.includes("differ")) {
        return t("account.email.error.sameEmail");
      }
    }
    return t("account.email.error.generic");
  };

  const requestCode = async (): Promise<boolean> => {
    const epoch = ++requestEpoch.current;
    setBusy(true);
    setError(null);
    setRequestId(undefined);
    try {
      await api.requestEmailChange(newEmail.trim(), password);
      if (epoch !== requestEpoch.current) return false;
      setStep("code");
      setCode("");
      setResendIn(RESEND_COOLDOWN_SECONDS);
      return true;
    } catch (cause) {
      if (epoch !== requestEpoch.current) return false;
      setRequestId(failureRequestId(cause));
      setError(mapRequestError(cause));
      return false;
    } finally {
      if (epoch === requestEpoch.current) setBusy(false);
    }
  };

  const handleRequest = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail.trim())) {
      setRequestId(undefined);
      setError(t("account.email.error.invalidEmail"));
      return;
    }
    await requestCode();
  };

  const handleConfirm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || code.length !== CODE_LENGTH) return;
    const epoch = ++requestEpoch.current;
    setBusy(true);
    setError(null);
    setRequestId(undefined);
    try {
      const response = await api.confirmEmailChange(code);
      // The server has already changed the identity and rotated the session:
      // adopt it even if the form was left while the call was in flight.
      updateUser(response.user);
      toast.success(t("account.email.success"));
      if (epoch === requestEpoch.current) onDone?.();
    } catch (cause) {
      if (epoch !== requestEpoch.current) return;
      setRequestId(failureRequestId(cause));
      if (cause instanceof ApiError && cause.status === 409) {
        setError(t("account.email.error.taken"));
      } else if (cause instanceof ApiError && cause.status === 429) {
        setError(t("account.email.error.tooMany"));
      } else if (cause instanceof ApiError && cause.offline) {
        setError(t("auth.networkError"));
      } else if (cause instanceof ApiError && cause.status === 400) {
        setError(t("account.email.error.invalidCode"));
      } else {
        setError(t("recovery.emailUnavailable"));
      }
    } finally {
      if (epoch === requestEpoch.current) setBusy(false);
    }
  };

  const handleBack = () => {
    setStep("form");
    setCode("");
    setError(null);
    setRequestId(undefined);
  };

  const errorNotice =
    error !== null ? (
      <div className="min-w-0 space-y-2">
        <p
          role="alert"
          data-testid="email-change-error"
          className="rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 text-ui-label text-danger"
        >
          {error}
        </p>
        <SupportCode requestId={requestId} />
      </div>
    ) : null;

  return (
    <section className="space-y-4" data-testid="email-change-view">
      <header className="space-y-1">
        <h3 className="text-ui-heading font-semibold">
          {t("account.email.title")}
        </h3>
        {step === "form" ? (
          <p className="text-ui-body text-muted-foreground">
            {user?.hasPassword === false
              ? t("account.email.oauthHint")
              : t("account.email.passwordHint")}
          </p>
        ) : (
          <p
            data-testid="email-change-code-hint"
            className="flex w-full min-w-0 items-center gap-1.5 text-ui-body text-muted-foreground"
          >
            <MailCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {t("account.email.codeHint", { email: newEmail.trim() })}
            </span>
          </p>
        )}
      </header>

      {step === "form" ? (
        <form noValidate onSubmit={handleRequest} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="email-change-new"
              className="text-ui-label font-medium text-muted-foreground"
            >
              {t("account.email.emailLabel")}
            </label>
            <Input
              id="email-change-new"
              ref={emailFieldRef}
              data-testid="email-change-new"
              type="email"
              autoComplete="email"
              placeholder={t("account.email.newEmailPlaceholder")}
              value={newEmail}
              onChange={(event) => setNewEmail(event.target.value)}
              required
            />
          </div>
          {user?.hasPassword !== false && (
            <div className="space-y-1.5">
              <label
                htmlFor="email-change-password"
                className="text-ui-label font-medium text-muted-foreground"
              >
                {t("account.email.passwordLabel")}
              </label>
              <Input
                id="email-change-password"
                data-testid="email-change-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </div>
          )}
          <p className="text-ui-meta text-muted-foreground">
            {t("account.email.sessionsNote")}
          </p>
          {errorNotice}
          <div className="flex flex-wrap justify-end gap-2">
            {onExit !== undefined ? (
              <Button type="button" variant="ghost" onClick={handleExit}>
                {t("common.cancel")}
              </Button>
            ) : null}
            <Button
              type="submit"
              data-testid="email-change-send"
              disabled={
                busy ||
                !newEmail.trim() ||
                (user?.hasPassword !== false && !password)
              }
            >
              {busy ? t("account.email.submitting") : t("account.email.submit")}
            </Button>
          </div>
        </form>
      ) : (
        <form noValidate onSubmit={handleConfirm} className="space-y-4">
          <div className="flex flex-col items-center gap-3">
            <div className="flex gap-2" data-testid="email-change-code">
              <OTPInput
                value={code}
                onChange={setCode}
                numInputs={CODE_LENGTH}
                inputType="tel"
                shouldAutoFocus
                skipDefaultStyles
                renderInput={(props) => (
                  <input
                    {...props}
                    className={cn(
                      "h-10 w-10 rounded-md border border-input bg-background text-center text-lg font-semibold tabular-nums shadow-sm transition-colors",
                      "focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/40",
                      props.value && "border-ring bg-accent/50",
                    )}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                  />
                )}
              />
            </div>
            {resendIn > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled
                data-testid="email-change-resend"
              >
                {t("account.email.resendIn", { seconds: resendIn })}
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="email-change-resend"
                disabled={busy}
                onClick={() => void requestCode()}
              >
                {t("account.email.resend")}
              </Button>
            )}
          </div>
          {errorNotice}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={handleBack}
              data-testid="email-change-back"
            >
              {t("account.email.back")}
            </Button>
            <Button
              type="submit"
              data-testid="email-change-verify"
              disabled={busy || code.length !== CODE_LENGTH}
            >
              {busy ? t("account.email.verifying") : t("account.email.verify")}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
