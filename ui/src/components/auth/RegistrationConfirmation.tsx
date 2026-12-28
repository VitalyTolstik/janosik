import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { api, ApiError } from "@/api/client";
import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";

const RESEND_COOLDOWN_SECONDS = 60;

interface RegistrationConfirmationProps {
  email: string;
  password: string;
  onEdit: () => void;
  onSwitch: () => void;
  onVerified: () => Promise<void>;
}

/** Anonymous verification uses the current form's credentials, never a stored session. */
export function RegistrationConfirmation({
  email,
  password,
  onEdit,
  onSwitch,
  onVerified,
}: RegistrationConfirmationProps) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [resent, setResent] = useState(false);
  const [resendIn, setResendIn] = useState(RESEND_COOLDOWN_SECONDS);
  const coolingDown = resendIn > 0;
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  // Hidden tabs can miss ticks, so always calculate from the deadline.
  useEffect(() => {
    if (!coolingDown) return;
    const deadline = Date.now() + RESEND_COOLDOWN_SECONDS * 1000;
    const timer = setInterval(() => {
      setResendIn(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [coolingDown]);

  async function submit(action: "confirm" | "resend") {
    if (pending || (action === "confirm" ? code.length !== 6 : coolingDown))
      return;
    setPending(true);
    setResent(false);
    setError(null);
    try {
      if (action === "resend") {
        await api.resendRegistration(email, password);
        if (!active.current) return;
        // A neutral acknowledgement cannot tell us whether the old code changed.
        setResendIn(RESEND_COOLDOWN_SECONDS);
        setResent(true);
        input.current?.select();
      } else {
        await api.confirmRegistration(email, password, code);
        if (active.current) await onVerified();
      }
    } catch (caught) {
      if (!active.current) return;
      const status = caught instanceof ApiError ? caught.status : 0;
      if (status === 400 && action === "confirm") {
        setError(t("auth.registrationConfirmationFailed"));
        input.current?.select();
      } else if (status === 403) setError(t("auth.registrationClosed"));
      else if (status === 429) setError(t("auth.rateLimited"));
      else if (caught instanceof ApiError && caught.offline)
        setError(t("auth.networkError"));
      else
        setError(
          t(
            action === "confirm"
              ? "auth.registrationVerifyFailed"
              : "auth.registrationResendFailed",
          ),
        );
    } finally {
      if (active.current) setPending(false);
    }
  }

  function confirm(event: FormEvent) {
    event.preventDefault();
    void submit("confirm");
  }

  return (
    <div className="relative z-10 w-full min-w-0 max-w-sm">
      <div className="mb-6 flex flex-col items-center gap-2 text-center">
        <span aria-hidden className="group">
          <BrandMark size="large" />
        </span>
        <h1 className="text-ui-title font-semibold text-foreground">
          {t("auth.verifyEmail.title")}
        </h1>
        <p
          id="registration-hint"
          className="text-ui-body text-muted-foreground [overflow-wrap:anywhere]"
        >
          {t("auth.registrationCheckEmail", { email })}
        </p>
      </div>
      <form
        noValidate
        onSubmit={confirm}
        className="flex flex-col gap-3 rounded-xl border bg-card p-5 shadow-sm"
      >
        <label
          className="text-ui-body font-medium text-foreground"
          htmlFor="registration-code"
        >
          {t("auth.registrationCode")}
        </label>
        <Input
          ref={input}
          id="registration-code"
          data-testid="login-registration-code"
          className="tabular-nums max-lg:min-h-11"
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-describedby={error ? "registration-error" : "registration-hint"}
          autoFocus
          required
          maxLength={6}
          readOnly={pending}
          value={code}
          onChange={(event) => {
            setCode(event.target.value.replace(/\D/g, ""));
            setError(null);
            setResent(false);
          }}
        />
        {error && (
          <p
            role="alert"
            id="registration-error"
            data-testid="login-error"
            className="text-ui-label text-danger"
          >
            {error}
          </p>
        )}
        {resent && (
          <p role="status" className="text-ui-label text-muted-foreground">
            {t("auth.registrationResent")}
          </p>
        )}
        <Button
          type="submit"
          data-testid="login-registration-confirm"
          disabled={pending || code.length !== 6}
          className="max-lg:min-h-11"
        >
          {t("auth.verifyEmail.verify")}
        </Button>
        <Button
          variant="outline"
          type="button"
          data-testid="login-registration-resend"
          disabled={pending || coolingDown}
          onClick={() => void submit("resend")}
          className="max-lg:min-h-11"
        >
          {coolingDown
            ? t("auth.verifyEmail.resendIn", { seconds: resendIn })
            : t("auth.verifyEmail.resend")}
        </Button>
        <Button
          variant="ghost"
          type="button"
          data-testid="login-registration-edit"
          disabled={pending}
          onClick={onEdit}
          className="max-lg:min-h-11"
        >
          {t("auth.verifyEmail.changeEmail")}
        </Button>
        <button
          type="button"
          data-testid="login-toggle"
          disabled={pending}
          onClick={onSwitch}
          className="text-ui-label text-muted-foreground underline-offset-4 hover:text-foreground hover:underline max-lg:min-h-11"
        >
          {t("auth.switchToLogin")}
        </button>
      </form>
    </div>
  );
}
