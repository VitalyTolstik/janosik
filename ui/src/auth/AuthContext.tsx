import {
  missingServiceCode,
  timeoutDiagnostics,
} from "@/utils/failure-diagnostics";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type {
  AuthResponseDto,
  AuthUserDto,
  RegistrationChallengeResponse,
} from "@janosik/shared";
import {
  api,
  hasPendingLogout,
  isApiEnabled,
  PENDING_LOGOUT,
} from "@/api/client";
import { clearCommentDrafts } from "@/components/board/use-comment-draft";
import { useToast } from "@/components/Toast";
import { clearAvatarCache } from "@/hooks/use-avatar-object-url";
import { ensureLocale, defaultI18n, type Lang } from "@/i18n/i18n";
import {
  clearImpersonation,
  consumeImpersonationHash,
  getImpersonationToken,
} from "@/impersonation";
import { hasSessionHint, setSessionHint } from "@/auth/session-hint";
import { resetInboxSummary } from "@/utils/inbox-summary-events";

/**
 * Session state (TASK-29).
 *
 * Server builds boot by trying `POST /auth/refresh` once (the access token
 * lives in memory, the refresh token rides the httpOnly cookie); until the
 * answer arrives the app shows a layout-matched skeleton, then either the
 * login screen or the boards. A transport/5xx failure is an `unavailable`
 * state with the failure reason, not a sign-out. A session that dies later
 * (rotation/reuse) is reported by the API client through `onAuthLost`, which
 * drops straight back to anonymous — the token and every board in memory go
 * with it.
 *
 * Without an API (the unit-test environment) the provider is a no-op that
 * reports an authenticated local session, so components can be rendered
 * standalone exactly like before TASK-29.
 */

export type AuthStatus = "boot" | "anonymous" | "authenticated" | "unavailable";

/** Why the boot refresh produced no session but was not a 401. */
export type BootError = "offline" | "server" | "timeout" | "rateLimited";

/**
 * A hung `POST /auth/refresh` (captive portal, dead proxy) must not leave the
 * user on a skeleton forever. The request itself is not aborted: a late answer
 * still resolves the gate, and the deadline only changes what is on screen.
 */
export const BOOT_REFRESH_TIMEOUT_MS = 10_000;

export interface AuthValue {
  status: AuthStatus;
  user: AuthUserDto | null;
  /** Set only while `status === "unavailable"`. */
  bootError?: BootError | null;
  sessionExpired?: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (
    email: string,
    password: string,
    displayName?: string,
  ) => Promise<void | RegistrationChallengeResponse>;
  /**
   * Replace the cached profile after a self-service update (TASK-36.1):
   * the `PATCH /users/me` response is the fresh user, so the header avatar
   * and every other consumer see the new name/color at once.
   */
  updateUser: (user: AuthUserDto) => void;
  logout: () => Promise<void>;
  /**
   * Run `task` before logout revokes the session — the board provider
   * drains its command queue here so no pending edit is dropped (U-3).
   * Returns the unregister function.
   */
  registerBeforeLogout?: (task: () => Promise<void>) => () => void;
  /** True while a master "view as" session is active (TASK-59). */
  impersonating?: boolean;
  /** Ends the view-as session and reloads into the master's own session. */
  exitImpersonation?: () => void;
}

const LOCAL_AUTH: AuthValue = {
  status: "authenticated",
  user: null,
  bootError: null,
  login: async () => {},
  register: async () => {},
  updateUser: () => {},
  logout: async () => {},
  registerBeforeLogout: () => () => {},
  impersonating: false,
  exitImpersonation: () => {},
};

const AuthContext = createContext<AuthValue | null>(null);

/** Exposed for tests that need a signed-in user without a network session. */
export { AuthContext };

function clearSessionCaches(): void {
  clearAvatarCache();
  clearCommentDrafts();
  // The inbox summary replay cache is per signed-in user. A logout or 401
  // must not leak user A's aggregate badge into user B's late subscription.
  resetInboxSummary();
}

export function AuthProvider({
  children,
  bootTimeoutMs = BOOT_REFRESH_TIMEOUT_MS,
}: {
  children: ReactNode;
  /** Boot deadline; tests shorten it to exercise the timeout branch. */
  bootTimeoutMs?: number;
}) {
  const toast = useToast();
  const serverMode = isApiEnabled();
  const [status, setStatus] = useState<AuthStatus>(() =>
    serverMode ? "boot" : "authenticated",
  );
  const [user, setUser] = useState<AuthUserDto | null>(null);
  const [bootError, setBootError] = useState<BootError | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [impersonating, setImpersonating] = useState(false);
  const bootTimerRef = useRef<number | null>(null);

  const clearBootTimer = useCallback(() => {
    if (bootTimerRef.current !== null) {
      window.clearTimeout(bootTimerRef.current);
      bootTimerRef.current = null;
    }
  }, []);

  const finishSignOut = useCallback(
    (expired: boolean) => {
      clearSessionCaches();
      clearBootTimer();
      setSessionHint(false);
      setSessionExpired(expired);
      setBootError(null);
      setUser(null);
      setStatus("anonymous");
    },
    [clearBootTimer],
  );

  useEffect(() => {
    if (!serverMode) return;
    let cancelled = false;
    // A dead view-as session (TASK-85) must not be refreshed into the master
    // session: clear it and reload into the master's own session instead.
    // While the boot check below confirms a view-as token, its own failure
    // path falls back to the normal session — no reload.
    let confirming = false;

    /**
     * One exit from the boot gate for the normal session check and the
     * view-as fallback. A `null` session is only anonymous when the client
     * says the server actually refused it; transport/5xx failures keep a
     * clear offline state instead of pretending the user signed out.
     */
    const bootOperation = {};
    let timedOut = false;
    const settleBoot = (session: AuthResponseDto | null): void => {
      if (cancelled) return;
      clearBootTimer();
      if (session !== null) {
        setSessionHint(true);
        setBootError(null);
        setUser(session.user);
        setStatus("authenticated");
        return;
      }
      // A login/register that landed while the boot refresh was in flight
      // owns the session now; that path already set the authenticated state.
      if (api.getAccessToken() !== null) return;
      const failure = api.getRefreshFailure();
      if (failure && failure !== "anonymous") {
        if (timedOut) return;
        setBootError(failure);
        if (failure === "server" && !api.getRefreshRequestId())
          missingServiceCode(bootOperation);
        setStatus("unavailable");
        return;
      }
      setSessionExpired(hasSessionHint());
      setSessionHint(false);
      setBootError(null);
      setStatus("anonymous");
    };

    const onLost = (): void => {
      if (cancelled || confirming) return;
      if (api.isImpersonating()) {
        clearSessionCaches();
        clearBootTimer();
        setSessionHint(false);
        clearImpersonation();
        window.location.reload();
        return;
      }
      finishSignOut(true);
    };
    api.onAuthLost = onLost;
    const onStorage = (event: StorageEvent) => {
      if (
        event.key !== PENDING_LOGOUT ||
        event.newValue !== "1" ||
        event.storageArea !== window.localStorage ||
        api.isImpersonating()
      )
        return;
      // The originating tab owns cookie revocation. End this tab's in-memory
      // session as well, including any refresh that was already in flight.
      api.clearAccessToken();
      finishSignOut(false);
    };
    window.addEventListener("storage", onStorage);

    // A hung refresh must not keep the skeleton forever. The request still
    // runs: a late 200 upgrades to the board, a late 401 to the sign-in page.
    bootTimerRef.current = window.setTimeout(() => {
      bootTimerRef.current = null;
      if (cancelled) return;
      timedOut = true;
      setBootError("timeout");
      timeoutDiagnostics(bootOperation);
      setStatus("unavailable");
    }, bootTimeoutMs);

    const stop = () => {
      cancelled = true;
      clearBootTimer();
      api.onAuthLost = null;
      window.removeEventListener("storage", onStorage);
    };

    if (hasPendingLogout()) {
      setSessionHint(false);
      void api
        .retryPendingLogout()
        .catch(() => undefined)
        .finally(() => {
          if (cancelled || api.getAccessToken() !== null) return;
          clearBootTimer();
          setSessionHint(false);
          setBootError(null);
          setStatus("anonymous");
        });
      return stop;
    }
    // A support "view as" session (TASK-59) wins over the refresh cookie:
    // the impersonation token is adopted for this tab, then `/auth/me`
    // resolves the profile it belongs to. Only a genuine impersonation
    // token on the dedicated route qualifies (U-8, see `impersonation.ts`):
    // the token's own `imp` claim is a first, client-side filter, and the
    // server then confirms it — `/auth/me` names the impersonating master in
    // `impersonatedBy` only for a verified view-as token. Anything else (a
    // forged claim, a normal token, a 401) is dropped and the tab falls back
    // to its own session.
    const impersonationToken =
      getImpersonationToken() ?? consumeImpersonationHash();
    if (impersonationToken !== null) {
      api.setAccessToken(impersonationToken);
      api.setImpersonating(true);
      setImpersonating(true);
      confirming = true;
      void api
        .me()
        .then((profile) => {
          if (
            typeof profile.impersonatedBy !== "string" ||
            profile.impersonatedBy === ""
          ) {
            throw new Error("Not a view-as session");
          }
          confirming = false;
          if (cancelled) return;
          clearBootTimer();
          setSessionHint(true);
          setBootError(null);
          setUser(profile);
          setStatus("authenticated");
        })
        .catch(() => {
          confirming = false;
          if (cancelled) return;
          clearImpersonation();
          api.setImpersonating(false);
          api.clearAccessToken();
          setImpersonating(false);
          void api.refreshSession(bootOperation).then(settleBoot);
        });
      return stop;
    }
    void api.refreshSession(bootOperation).then(settleBoot);
    return stop;
  }, [serverMode, bootTimeoutMs, clearBootTimer, finishSignOut]);

  useEffect(() => {
    if (!serverMode) return;
    const retry = () => {
      if (hasPendingLogout())
        void api.retryPendingLogout().catch(() => undefined);
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [serverMode]);

  const applySession = useCallback(
    (session: AuthResponseDto) => {
      clearBootTimer();
      setSessionHint(true);
      setSessionExpired(false);
      setBootError(null);
      setUser(session.user);
      setStatus("authenticated");
    },
    [clearBootTimer],
  );

  const login = useCallback(
    async (email: string, password: string) => {
      applySession(await api.login(email, password));
    },
    [applySession],
  );

  const register = useCallback(
    async (email: string, password: string, displayName?: string) => {
      const result = await api.register(email, password, displayName);
      if ("status" in result) return result;
      applySession(result);
    },
    [applySession],
  );

  const beforeLogoutRef = useRef(new Set<() => Promise<void>>());
  const registerBeforeLogout = useCallback((task: () => Promise<void>) => {
    const tasks = beforeLogoutRef.current;
    tasks.add(task);
    return () => {
      tasks.delete(task);
    };
  }, []);

  const logout = useCallback(async () => {
    // Pending edits go out while the session is still valid (U-3); a task
    // that fails or hangs must not keep the user from logging out (each one
    // bounds its own wait).
    await Promise.allSettled(
      [...beforeLogoutRef.current].map((task) => task()),
    );
    try {
      await api.logout();
    } catch {
      toast.error(defaultI18n.t("auth.logoutPending"));
    }
    finishSignOut(false);
  }, [toast, finishSignOut]);

  const updateUser = useCallback((next: AuthUserDto) => {
    // TASK-166: `authMethod` is a property of the session, not the profile —
    // a profile PATCH response does not carry it, so keep the boot value.
    setUser((current) =>
      current === null || current.id !== next.id
        ? current
        : { ...next, authMethod: current.authMethod },
    );
  }, []);

  // Announcement localization: the server profile is the source of truth for
  // the interface language. `?lng=` (a documentation/marketing handoff) still
  // wins. An account without a stored locale adopts the current UI language
  // once, which keeps existing users on the language they already had.
  const localeAdoptionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!serverMode || status !== "authenticated" || !user) return;
    if (impersonating) return;
    if (new URLSearchParams(window.location.search).has("lng")) return;
    const current: Lang = defaultI18n.language.startsWith("ru") ? "ru" : "en";
    const stored = user.locale;
    if (stored === "en" || stored === "ru") {
      if (stored === current) return;
      void ensureLocale(stored).then((ok) => {
        if (ok && defaultI18n.language !== stored) {
          void defaultI18n.changeLanguage(stored);
        }
      });
      return;
    }
    // Defensive: a malformed/legacy DTO must not crash `ensureLocale`.
    if (stored !== undefined && stored !== null) return;
    const adoptionKey = `${user.id}:${current}`;
    if (localeAdoptionRef.current === adoptionKey) return;
    localeAdoptionRef.current = adoptionKey;
    void api
      .updateProfile({ locale: current })
      .then(updateUser)
      .catch(() => {
        // Offline/best-effort: allow a later render/session to retry.
        localeAdoptionRef.current = null;
      });
  }, [serverMode, status, user, impersonating, updateUser]);

  const exitImpersonation = useCallback(() => {
    clearImpersonation();
    api.setImpersonating(false);
    setImpersonating(false);
    // Reloading re-boots the app on the master's own refresh cookie — the
    // cleanest way back, with no half-torn session left in memory.
    window.location.reload();
  }, []);

  const value = useMemo<AuthValue>(
    () => ({
      status,
      user,
      bootError,
      sessionExpired,
      login,
      register,
      updateUser,
      logout,
      registerBeforeLogout,
      impersonating,
      exitImpersonation,
    }),
    [
      status,
      user,
      bootError,
      sessionExpired,
      login,
      register,
      updateUser,
      logout,
      registerBeforeLogout,
      impersonating,
      exitImpersonation,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * The session. A component rendered outside `AuthProvider` (standalone
 * component tests) sees the local authenticated session — the pre-TASK-29
 * behaviour, with no network.
 */
export function useAuth(): AuthValue {
  return useContext(AuthContext) ?? LOCAL_AUTH;
}
