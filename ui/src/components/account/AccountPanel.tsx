import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ChevronLeft,
  ChevronRight,
  Database,
  KeyRound,
  LogOut,
  Palette,
  ShieldCheck,
  UserRound,
  type LucideIcon,
} from "lucide-react";

import { isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { UserAvatar } from "@/components/ui/user-avatar";
import { Button } from "@/components/ui/button";
import { formatDateOnly, useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n/i18n";
import { cn } from "@/lib/utils";
import { userLabel } from "@/utils/avatar";
import { copySearchParamsWithoutLanguageHandoff } from "@/utils/search-params";
import {
  ACCOUNT_QUERY_PARAM,
  ACCOUNT_TOKEN_PARAM,
  ACCOUNT_VIEW_PARAM,
  type AccountSection,
  type AccountView,
} from "@/utils/account-nav";
import { ApiTokensSection } from "./ApiTokensSection";
import { DataPrivacySection } from "./DataPrivacySection";
import { EmailChangeSteps } from "./EmailChangeSteps";
import { PreferencesSection } from "./PreferencesSection";
import { ProfileSection } from "./ProfileSection";
import { SecuritySection } from "./SecuritySection";
import { TokenCreateView } from "./TokenCreateView";
import { TokenEditView } from "./TokenEditView";

const SECTIONS: {
  id: AccountSection;
  labelKey: MessageKey;
  icon: LucideIcon;
}[] = [
  { id: "profile", labelKey: "account.sections.profile", icon: UserRound },
  { id: "security", labelKey: "account.sections.security", icon: ShieldCheck },
  { id: "tokens", labelKey: "account.sections.tokens", icon: KeyRound },
  {
    id: "preferences",
    labelKey: "account.sections.preferences",
    icon: Palette,
  },
  { id: "data", labelKey: "account.sections.data", icon: Database },
];

/**
 * The personal account as a routed workspace panel (RP-08): an identity band,
 * a six-section rail (profile, security, API keys, preferences, data, agents)
 * and one scrollable section at a time. Nested forms (email change, key
 * create/edit) replace the section content and travel in the URL, so Back
 * lands on the section; sign-out confirms inline instead of a modal.
 *
 * Rendered without a server session (local mode, tests) the panel draws
 * nothing — the same guard the header trigger keeps.
 */
export function AccountPanel({
  section,
  view,
  tokenId,
}: {
  section: AccountSection;
  view: AccountView | null;
  tokenId: string | null;
}) {
  const { user, logout } = useAuth();
  const { t, lang } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [railEdges, setRailEdges] = useState({ start: true, end: false });
  const navRail = useRef<HTMLElement>(null);
  const sectionButtons = useRef<
    Partial<Record<AccountSection, HTMLButtonElement | null>>
  >({});
  const logoutConfirmRef = useRef<HTMLDivElement>(null);
  const emailField = useRef<HTMLInputElement>(null);
  const changeEmailButton = useRef<HTMLButtonElement>(null);
  const previousView = useRef(view);
  const [lastTokenId, setLastTokenId] = useState(tokenId);
  const [returnFocusTokenId, setReturnFocusTokenId] = useState<string | null>(
    null,
  );
  if (lastTokenId !== tokenId) {
    setLastTokenId(tokenId);
    if (section === "tokens" && view === null)
      setReturnFocusTokenId(lastTokenId);
  }
  const clearTokenReturnFocus = useCallback(
    () => setReturnFocusTokenId(null),
    [],
  );

  useLayoutEffect(() => {
    const previous = previousView.current;
    previousView.current = view;
    if (view === "email-change") emailField.current?.focus();
    else if (previous === "email-change") changeEmailButton.current?.focus();
  }, [view]);

  /** Section switch: replace, so Back keeps leaving the panel, not walking tabs. */
  const openSection = useCallback(
    (target: AccountSection) => {
      const params = copySearchParamsWithoutLanguageHandoff(location.search);
      params.set(ACCOUNT_QUERY_PARAM, target);
      params.delete(ACCOUNT_VIEW_PARAM);
      params.delete(ACCOUNT_TOKEN_PARAM);
      navigate(
        { pathname: location.pathname, search: params.toString() },
        { replace: true },
      );
    },
    [location.pathname, location.search, navigate],
  );

  /** Nested form: push, so Back/Escape land on the section again. */
  const openView = useCallback(
    (target: AccountView, id?: string) => {
      const params = copySearchParamsWithoutLanguageHandoff(location.search);
      params.set(ACCOUNT_QUERY_PARAM, section);
      params.set(ACCOUNT_VIEW_PARAM, target);
      if (id === undefined) params.delete(ACCOUNT_TOKEN_PARAM);
      else params.set(ACCOUNT_TOKEN_PARAM, id);
      navigate(
        { pathname: location.pathname, search: params.toString() },
        { state: { accountViewFromSection: section } },
      );
    },
    [location.pathname, location.search, navigate, section],
  );

  const closeEmailChange = () => {
    if (location.state?.accountViewFromSection === "profile") navigate(-1);
    else openSection("profile");
  };

  // TASK-177.6: agents surfaces and approvals deep-link to the keys via a
  // window event; the routed panel moves to the tokens section in response.
  useEffect(() => {
    const openTokens = () => openSection("tokens");
    window.addEventListener("janosik:open-api-keys", openTokens);
    return () =>
      window.removeEventListener("janosik:open-api-keys", openTokens);
  }, [openSection]);

  const measureRail = useCallback(() => {
    const rail = navRail.current;
    if (!rail) return;
    const max = rail.scrollWidth - rail.clientWidth;
    const start = rail.scrollLeft <= 1;
    const end = max <= 1 || rail.scrollLeft >= max - 1;
    setRailEdges((current) =>
      current.start === start && current.end === end ? current : { start, end },
    );
  }, []);

  /**
   * The rail is a horizontal scroller below `sm`. Center the active tab so
   * neither edge cue covers it, and keep the cues in step with the scroll.
   */
  const revealSection = useCallback((target: AccountSection) => {
    const button = sectionButtons.current[target];
    if (button && typeof button.scrollIntoView === "function") {
      button.scrollIntoView({ block: "nearest", inline: "center" });
    }
  }, []);

  useEffect(() => {
    // The rail mounts with the panel; wait one layout pass before measuring.
    const timer = window.setTimeout(() => {
      revealSection(section);
      measureRail();
    }, 0);
    window.addEventListener("resize", measureRail);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", measureRail);
    };
  }, [lang, measureRail, revealSection, section]);

  // The inline sign-out confirmation owns focus while it is open.
  useEffect(() => {
    if (!confirmingLogout) return;
    logoutConfirmRef.current
      ?.querySelector<HTMLButtonElement>(
        '[data-testid="account-logout-confirm-yes"]',
      )
      ?.focus();
  }, [confirmingLogout]);

  if (!isApiEnabled() || user === null) return null;

  const name = userLabel(user.displayName, user.email);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="account-panel">
      {/* Identity band: who you are, at a glance. */}
      <div className="relative flex shrink-0 items-center gap-4 border-b bg-gradient-to-br from-primary/15 via-secondary/10 to-transparent px-5 py-4">
        <UserAvatar
          userId={user.id}
          displayName={user.displayName}
          email={user.email}
          color={user.avatarColor}
          avatarPath={user.avatarPath}
          size="xl"
          className="shadow-sm"
        />
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-ui-title font-semibold">{name}</p>
          <p className="truncate text-ui-label text-muted-foreground">
            {user.email}
          </p>
          <p className="text-ui-meta text-muted-foreground">
            {t("account.memberSince", {
              date: formatDateOnly(user.createdAt, lang),
            })}
          </p>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <aside
          data-testid="account-rail"
          className="flex shrink-0 flex-col border-b sm:w-40 sm:border-b-0 sm:border-r"
        >
          <div className="relative min-w-0">
            <nav
              ref={navRail}
              aria-label={t("account.nav")}
              onScroll={measureRail}
              className="flex gap-1 overflow-x-auto p-2 sm:flex-col sm:overflow-visible sm:p-3"
            >
              {SECTIONS.map(({ id, labelKey, icon: Icon }) => (
                <button
                  key={id}
                  ref={(node) => {
                    sectionButtons.current[id] = node;
                  }}
                  type="button"
                  data-testid={`account-nav-${id}`}
                  aria-current={section === id ? "page" : undefined}
                  onClick={() => openSection(id)}
                  className={cn(
                    "flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-ui-body transition-colors max-lg:min-h-11 sm:w-full sm:px-2",
                    section === id
                      ? "bg-primary/10 font-medium text-(--agent-tone-primary)"
                      : "text-muted-foreground hover:bg-hover hover:text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="min-w-0 wrap-anywhere">{t(labelKey)}</span>
                </button>
              ))}
              {/* Let the last real tab scroll clear of the right edge cue. */}
              <span
                aria-hidden="true"
                className="h-11 w-9 shrink-0 sm:hidden"
              />
            </nav>
            {!railEdges.start ? (
              <span
                aria-hidden="true"
                data-testid="account-nav-overflow-start"
                className="pointer-events-none absolute inset-y-0 left-0 w-9 bg-gradient-to-r from-popover via-popover/80 to-transparent sm:hidden"
              >
                <ChevronLeft className="absolute left-1 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              </span>
            ) : null}
            {/* A fade plus chevron is the mobile cue that the rail continues
                past the last tab; it never intercepts a swipe. */}
            {!railEdges.end ? (
              <span
                aria-hidden="true"
                data-testid="account-nav-overflow"
                className="pointer-events-none absolute inset-y-0 right-0 w-9 bg-gradient-to-l from-popover via-popover/80 to-transparent sm:hidden"
              >
                <ChevronRight className="absolute right-1 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              </span>
            ) : null}
          </div>
          <div className="border-t p-2 sm:mt-auto sm:border-t-0 sm:p-3">
            {confirmingLogout ? (
              <div
                ref={logoutConfirmRef}
                data-testid="account-logout-confirm"
                className="space-y-2 rounded-lg border border-danger/40 bg-danger/5 p-2"
              >
                <p className="text-ui-label font-medium">
                  {t("auth.logoutConfirmTitle")}
                </p>
                <p className="text-ui-meta break-words text-muted-foreground">
                  {t("auth.logoutConfirmDescription", { email: user.email })}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    data-testid="account-logout-confirm-yes"
                    className="max-lg:min-h-11"
                    onClick={() => void logout()}
                  >
                    {t("auth.logout")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="account-logout-confirm-cancel"
                    className="max-lg:min-h-11"
                    onClick={() => setConfirmingLogout(false)}
                  >
                    {t("common.cancel")}
                  </Button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="account-logout"
                onClick={() => setConfirmingLogout(true)}
                className="flex w-full shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-ui-body text-(--agent-tone-danger) transition-colors hover:bg-danger/10 max-lg:min-h-11"
              >
                <LogOut className="h-4 w-4 shrink-0" aria-hidden />
                <span className="whitespace-nowrap">{t("auth.logout")}</span>
              </button>
            )}
          </div>
        </aside>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-5">
          {(section === "profile" || view === "email-change") && (
            <ProfileSection
              suspended={view === "email-change"}
              onOpenEmailChange={() => openView("email-change")}
              changeEmailButtonRef={changeEmailButton}
            />
          )}
          {view === "email-change" ? (
            <EmailChangeSteps
              onExit={closeEmailChange}
              onDone={closeEmailChange}
              emailFieldRef={emailField}
            />
          ) : view === "token-create" ? (
            <TokenCreateView onDone={() => openSection("tokens")} />
          ) : view === "token-edit" ? (
            <TokenEditView
              tokenId={tokenId}
              onDone={() => openSection("tokens")}
            />
          ) : section === "security" ? (
            <SecuritySection />
          ) : section === "tokens" ? (
            <ApiTokensSection
              onOpenCreate={() => openView("token-create")}
              onOpenEdit={(tokenId) => openView("token-edit", tokenId)}
              returnFocusTokenId={returnFocusTokenId}
              onReturnFocus={clearTokenReturnFocus}
            />
          ) : section === "preferences" ? (
            <PreferencesSection />
          ) : section === "data" ? (
            <DataPrivacySection key={user?.id} />
          ) : section !== "profile" ? (
            <div data-testid="account-unreachable" />
          ) : null}
        </div>
      </div>
    </div>
  );
}
