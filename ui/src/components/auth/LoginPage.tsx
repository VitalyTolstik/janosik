import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";

import { api, ApiError } from "@/api/client";
import { AuthBackground } from "./AuthBackground";
import { PasswordRecovery } from "./PasswordRecovery";
import { RegistrationConfirmation } from "./RegistrationConfirmation";
import { BrandMark } from "@/components/BrandMark";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/auth/AuthContext";
import { useSlots } from "@/extensions/slots";
import { useRetryCountdown } from "@/hooks/use-retry-countdown";
import { useI18n } from "@/i18n";
import { appPath } from "@/utils/app-path";
import { siteHomeUrl } from "@/utils/docs-url";
import type { OAuthProviderDto } from "@janosik/shared";

/**
 * Login / registration screen (TASK-29).
 *
 * One form, two modes: the server needs at least one account before anything
 * can be stored, and self-hosters start from zero, so registration lives on
 * the same screen. Auth errors always use localized messages.
 */

type Mode = "login" | "register";

/** Localized message for a failed auth call. */
function authErrorMessage(
  error: unknown,
  t: ReturnType<typeof useI18n>["t"],
  isRegister: boolean,
  registrationClosed = false,
): string {
  if (error instanceof ApiError) {
    if (error.offline) return t("auth.networkError");
    if (error.status === 429) return t("auth.rateLimited");
    if (error.status === 401)
      return t(
        registrationClosed
          ? "auth.invalidCredentialsClosed"
          : "auth.invalidCredentials",
      );
    if (error.status === 403) {
      return t(isRegister ? "auth.registrationClosed" : "auth.accountDisabled");
    }
    if (error.status === 503) {
      return t(
        isRegister ? "auth.registrationUnavailable" : "auth.loginUnavailable",
      );
    }
    if (error.status === 409) return t("auth.emailTaken");
    if (error.status === 400) return t("auth.invalidInput");
  }
  return t(isRegister ? "auth.registrationFailed" : "auth.genericError");
}

/**
 * `429 {code:"login_backoff", retryAfter}` — the address is locked after
 * repeated failed sign-ins; `retryAfter` is the wait in seconds, shown in
 * seconds under a minute and in whole minutes above.
 */
function loginBackoffMessage(
  seconds: number,
  t: ReturnType<typeof useI18n>["t"],
): string {
  return seconds < 60
    ? t("auth.loginBackoffSeconds", { seconds })
    : t("auth.loginBackoffMinutes", { minutes: Math.ceil(seconds / 60) });
}

export function LoginPage() {
  const { lang, t } = useI18n();
  const { signupSubtitle } = useSlots();
  const { login, register, sessionExpired } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const searchParams = new URLSearchParams(location.search);
  const [recovering, setRecovering] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [oauthFailure, setOAuthFailure] = useState<"busy" | "failed" | null>(
    null,
  );
  const [invalidField, setInvalidField] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const formVersion = useRef(0);
  const [oauthProviders, setOauthProviders] = useState<OAuthProviderDto[]>([]);
  const [registrationConfig, setRegistrationConfig] = useState<
    "loading" | "open" | "closed" | "unavailable"
  >("loading");
  const [docsBaseUrl, setDocsBaseUrl] = useState<string | null>(null);
  const [backoffEmail, setBackoffEmail] = useState<string>();
  const backoff = useRetryCountdown();

  const allowRegistration = registrationConfig === "open";
  const registerRequested = searchParams.get("mode") === "register";
  const isRegister = allowRegistration && registerRequested;
  const signInLocked =
    !isRegister &&
    backoff.seconds > 0 &&
    backoffEmail === email.trim().toLowerCase();
  const formError = signInLocked
    ? loginBackoffMessage(backoff.seconds, t)
    : error;
  const siteUrl = siteHomeUrl(docsBaseUrl, lang);

  // An old submission must not advance a different route to confirmation.
  useLayoutEffect(() => {
    return () => {
      formVersion.current += 1;
    };
  }, [location.key, isRegister]);

  // An OAuth round trip that failed server-side lands back here with
  // ?authError=oauth_failed — surface it and clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has("authError") && !params.has("authRequestId")) return;
    if (params.has("authError")) {
      setOAuthFailure(
        params.get("authError") === "oauth_busy" ? "busy" : "failed",
      );
    }
    params.delete("authError");
    params.delete("authRequestId");
    void navigate(
      {
        pathname: location.pathname,
        search: params.toString(),
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  }, [location, navigate]);

  // Enabled providers only — an unconfigured instance renders no buttons
  // and behaves exactly like before TASK-54.
  useEffect(() => {
    let cancelled = false;
    api
      .listOAuthProviders("auth")
      .then((response) => {
        if (!cancelled) setOauthProviders(response.providers);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Public runtime config (TASK-38a): when the operator closed sign-up, the
  // register form is hidden (the server refuses it anyway — 403).
  useEffect(() => {
    let cancelled = false;
    api
      .authConfig("auth", { requireRegistrationFlag: true })
      .then((config) => {
        if (cancelled) return;
        setRegistrationConfig(
          config.allowRegistration === true ? "open" : "closed",
        );
        setDocsBaseUrl(config.docsBaseUrl);
      })
      .catch(() => {
        if (!cancelled) setRegistrationConfig("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || signInLocked) return;
    setError(null);
    setOAuthFailure(null);
    setInvalidField(null);
    const invalid = Array.from(
      event.currentTarget.querySelectorAll("input"),
    ).find((input) => !input.validity.valid);
    if (invalid) {
      setInvalidField(invalid.id);
      if (invalid.id === "auth-email")
        setError(
          t(
            invalid.validity.valueMissing
              ? "auth.validation.emailRequired"
              : "auth.validation.emailInvalid",
          ),
        );
      else setError(t("auth.validation.passwordRequired"));
      invalid.focus();
      return;
    }
    const version = formVersion.current;
    setPending(true);
    try {
      if (isRegister) {
        const name = displayName.trim();
        const result = await register(
          email.trim(),
          password,
          name === "" ? undefined : name,
        );
        if (
          result?.status === "check_email" &&
          version === formVersion.current
        ) {
          setConfirming(true);
        }
      } else {
        await login(email.trim(), password);
      }
    } catch (caught) {
      if (version === formVersion.current) {
        if (
          !isRegister &&
          caught instanceof ApiError &&
          caught.status === 429 &&
          caught.code === "login_backoff"
        ) {
          const raw = (caught.body as { retryAfter?: unknown } | null)
            ?.retryAfter;
          const seconds =
            typeof raw === "number" && Number.isFinite(raw) && raw > 0
              ? raw
              : 60;
          setBackoffEmail(email.trim().toLowerCase());
          backoff.waitUntil(Date.now() + seconds * 1000);
        } else {
          setError(
            authErrorMessage(
              caught,
              t,
              isRegister,
              registrationConfig === "closed",
            ),
          );
        }
      }
    } finally {
      setPending(false);
    }
  };

  const toggleMode = () => {
    const next: Mode = registerRequested ? "login" : "register";
    setConfirming(false);
    setError(null);
    setOAuthFailure(null);
    setInvalidField(null);
    // Keep the URL in step so a reload lands on the same form.
    const params = new URLSearchParams(searchParams);
    if (next === "register") params.set("mode", "register");
    else params.delete("mode");
    void navigate(
      {
        pathname: location.pathname,
        search: params.toString(),
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  };

  return (
    <main
      className={`relative flex flex-1 items-center-safe justify-center overflow-clip p-6${siteUrl ? " pt-16" : ""}`}
    >
      <AuthBackground />
      {siteUrl && (
        <a
          href={siteUrl}
          referrerPolicy="no-referrer"
          data-testid="auth-back-to-site"
          className="absolute top-6 left-6 z-10 inline-flex min-h-11 items-center gap-1.5 rounded-md text-ui-body text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t("auth.backToSite")}
        </a>
      )}
      {registerRequested && registrationConfig === "loading" ? (
        <div className="relative z-10 w-full max-w-sm space-y-3 rounded-xl border bg-card p-5 text-center shadow-sm">
          <p role="status" className="text-ui-body text-muted-foreground">
            {t("auth.registrationChecking")}
          </p>
          <Button type="button" variant="outline" onClick={toggleMode}>
            {t("auth.switchToLogin")}
          </Button>
        </div>
      ) : confirming && isRegister ? (
        <RegistrationConfirmation
          key={location.key}
          email={email.trim()}
          password={password}
          onEdit={() => setConfirming(false)}
          onSwitch={toggleMode}
          onVerified={async () => {
            const version = formVersion.current;
            try {
              await login(email.trim(), password);
            } catch (caught) {
              if (version !== formVersion.current) return;
              // The code was consumed. Retry sign-in, never confirmation.
              toggleMode();
              setError(authErrorMessage(caught, t, false));
            }
          }}
        />
      ) : recovering ? (
        <div className="relative z-10 w-full max-w-sm">
          <PasswordRecovery
            initialEmail={email}
            onBack={() => setRecovering(false)}
          />
        </div>
      ) : (
        <div className="relative z-10 w-full max-w-sm">
          <div className="mb-6 flex flex-col items-center gap-2 text-center">
            <span aria-hidden className="group">
              <BrandMark size="large" />
            </span>
            <h1 className="text-ui-title font-semibold text-foreground">
              {isRegister ? t("auth.registerTitle") : t("auth.title")}
            </h1>
            <p className="text-ui-body text-muted-foreground">
              {isRegister
                ? (signupSubtitle?.[lang] ?? t("auth.registerSubtitle"))
                : t("auth.subtitle")}
            </p>
          </div>

          <form
            noValidate
            onSubmit={handleSubmit}
            className="flex flex-col gap-3 rounded-xl border bg-card p-5 shadow-sm"
          >
            {registerRequested && !isRegister && (
              <p role="status" className="text-ui-label text-muted-foreground">
                {t(
                  registrationConfig === "closed"
                    ? "auth.registrationClosed"
                    : "auth.registrationUnavailable",
                )}
              </p>
            )}
            {sessionExpired && !isRegister ? (
              <RecoveryNotice
                kind="access"
                testId="session-expired"
                title={t("recovery.sessionTitle")}
                detail={t("recovery.sessionHint")}
              />
            ) : null}
            {oauthFailure ? (
              <RecoveryNotice
                kind="access"
                testId="oauth-recovery"
                title={t(
                  oauthFailure === "busy"
                    ? "recovery.rateTitle"
                    : "recovery.oauthTitle",
                )}
                detail={t(
                  oauthFailure === "busy"
                    ? "recovery.oauthBusy"
                    : "auth.oauthFailed",
                )}
              />
            ) : null}
            {isRegister ? (
              <>
                <label
                  className="text-ui-body font-medium text-foreground"
                  htmlFor="auth-display-name"
                >
                  {t("auth.displayName")}
                </label>
                <Input
                  id="auth-display-name"
                  readOnly={pending}
                  data-testid="login-display-name"
                  name="displayName"
                  className="max-lg:min-h-11"
                  value={displayName}
                  maxLength={50}
                  autoComplete="name"
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </>
            ) : null}

            <label
              className="text-ui-body font-medium text-foreground"
              htmlFor="auth-email"
            >
              {t("auth.email")}
            </label>
            <Input
              id="auth-email"
              readOnly={pending}
              invalid={invalidField === "auth-email"}
              aria-describedby={
                invalidField === "auth-email" ? "login-error" : undefined
              }
              data-testid="login-email"
              name="email"
              type="email"
              className="max-lg:min-h-11"
              required
              autoFocus
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />

            <label
              className="text-ui-body font-medium text-foreground"
              htmlFor="auth-password"
            >
              {t("auth.password")}
            </label>
            <Input
              id="auth-password"
              readOnly={pending}
              invalid={invalidField === "auth-password"}
              aria-describedby={
                invalidField === "auth-password" ? "login-error" : undefined
              }
              data-testid="login-password"
              name="password"
              type="password"
              className="max-lg:min-h-11"
              required
              autoComplete={isRegister ? "new-password" : "current-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />

            {!isRegister && (
              <button
                type="button"
                data-testid="forgot-password"
                disabled={pending}
                onClick={() => setRecovering(true)}
                className="max-lg:inline-flex max-lg:min-h-11 max-lg:items-center self-end text-ui-label text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                {t("auth.recovery.forgot")}
              </button>
            )}

            {formError !== null ? (
              <div className="min-w-0 space-y-2">
                <p
                  role="alert"
                  data-testid="login-error"
                  className="text-ui-label text-danger"
                >
                  {formError}
                </p>
              </div>
            ) : null}

            <Button
              type="submit"
              data-testid="login-submit"
              disabled={pending || signInLocked}
              className="max-lg:min-h-11"
            >
              {isRegister ? t("auth.register") : t("auth.login")}
            </Button>

            {oauthProviders.length > 0 ? (
              <>
                <div className="my-1 flex items-center gap-3">
                  <span className="h-px flex-1 bg-border" />
                  <span className="text-ui-label text-muted-foreground">
                    {t("auth.oauthDivider")}
                  </span>
                  <span className="h-px flex-1 bg-border" />
                </div>
                {oauthProviders.map((provider) => (
                  <Button
                    key={provider.id}
                    variant="outline"
                    asChild
                    data-testid={`login-oauth-${provider.id}`}
                    className="max-lg:min-h-11"
                  >
                    <a
                      href={api.oauthStartUrl(
                        provider.id,
                        appPath(location.pathname) +
                          location.search +
                          location.hash,
                      )}
                    >
                      {t("auth.oauthThrough", { provider: provider.label })}
                    </a>
                  </Button>
                ))}
              </>
            ) : null}

            {allowRegistration ? (
              <button
                type="button"
                data-testid="login-toggle"
                disabled={pending}
                onClick={toggleMode}
                className="max-lg:inline-flex max-lg:min-h-11 max-lg:items-center max-lg:justify-center text-ui-label text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
              >
                {isRegister
                  ? t("auth.switchToLogin")
                  : t("auth.switchToRegister")}
              </button>
            ) : null}
          </form>
        </div>
      )}
    </main>
  );
}
