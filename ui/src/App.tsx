import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import {
  createBrowserRouter,
  RouterProvider,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import {
  Archive,
  Bot,
  Inbox,
  Info,
  Loader2,
  PanelsTopLeft,
  Plus,
  Sparkles,
  UserRound,
} from "lucide-react";
import {
  LIMITS,
  formatEpicIssueKey,
  isSameCardIssueKey,
  type Board,
  type BoardStarterLocale,
  type BoardTemplateId,
} from "@janosik/shared";

import { BoardPeopleProvider } from "@/components/board/BoardPeopleProvider";
import { api, ApiError, isApiEnabled } from "@/api/client";
import { BoardSection } from "@/components/BoardSection";
import {
  TemplatePickerDialog,
  type TemplateCreateOutcome,
} from "@/components/board/TemplatePickerDialog";
import { LimitCounter } from "@/components/ui/limit-counter";
import { BoardShellSkeleton } from "@/components/board/BoardSkeleton";
import { BoardSwitcher } from "@/components/board/BoardSwitcher";
import { NotFoundPage } from "@/components/errors/NotFoundPage";
import { AnnouncementBanner } from "@/components/AnnouncementBanner";
import { ImpersonationBanner } from "@/components/ImpersonationBanner";
import { DataSafetyBanner } from "@/components/DataSafetyBanner";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RouteErrorScreen } from "@/components/errors/ErrorScreen";
import { WorkspaceUnavailable } from "@/components/errors/WorkspaceUnavailable";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { Button } from "@/components/ui/button";
import { Header } from "@/components/Header";
import { AgentsPanelFooter } from "@/components/agents/AgentsPanelFooter";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { useWorkspacePanel } from "@/components/workspace/workspace-panel";
import { useWorkspaceNavigation } from "@/components/workspace/use-workspace-navigation";
import {
  clearCardScreen,
  workspaceScreenKey,
} from "@/components/workspace/workspace-route";
import {
  useWorkspaceScroll,
  type WorkspaceScrollPositions,
} from "@/components/workspace/use-workspace-scroll";
import { useBoardView } from "@/components/board/BoardViewProvider";
import { WorkspaceRouteGuard } from "@/components/workspace/WorkspaceRouteGuard";
import { NoticeStack } from "@/components/notifications/NoticeStack";
import {
  UpdateAvailabilityProvider,
  UpdatePrompt,
} from "@/components/notifications/UpdatePrompt";
import { UserProfileProvider } from "@/components/board/UserProfileDialog";
import { LoginPage } from "@/components/auth/LoginPage";
import {
  AppBootSkeleton,
  BootUnavailable,
} from "@/components/auth/BootSkeleton";
import { EmailVerificationGate } from "@/components/auth/EmailVerificationGate";
import { ToastProvider, useToast } from "@/components/Toast";
import { ThemeProvider } from "@/hooks/use-theme";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { AuthProvider, useAuth } from "@/auth/AuthContext";
import { hasSessionHint } from "@/auth/session-hint";
import { I18nProvider } from "@/i18n";
import { BoardProvider, useBoard } from "@/store/BoardContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EPIC_DETAIL_PARAM, EPIC_KEY_PARAM, routes } from "@/routes";
import { useI18n } from "@/i18n";
import { APP_BASE } from "@/utils/app-path";
import { CARD_KEY_PARAM } from "@/utils/card-nav";
import { allBoardsArchived } from "@/utils/board-list";
import { useBoardExtension } from "@/extensions/use-board-extension";
import { useSlots } from "@/extensions/slots";

/**
 * The master panel lives on its own route tree and its own chunk: regular
 * users never download it, and neither provider tree can mount the other
 * (TASK-36).
 */
const AdminApp = lazy(() => import("@/admin/AdminApp"));

const InboxPage = lazy(() =>
  import("@/components/notifications/InboxPage").then(({ InboxPage }) => ({
    default: InboxPage,
  })),
);

/**
 * The agents console spans every board and is not part of the board view
 * bundle; lazy-load it so ordinary board users never download it (TASK-166.13).
 */
const AgentsPage = lazy(() =>
  import("@/components/agents/AgentsPage").then((module) => ({
    default: module.AgentsPage,
  })),
);
const AgentDetailPage = lazy(() =>
  import("@/components/agents/AgentDetailPage").then((module) => ({
    default: module.AgentDetailPage,
  })),
);
/** Board-scoped agent control (RP-05) lives in the shared workspace panel. */
const BoardAgentsPanel = lazy(() =>
  import("@/components/agent-control/BoardAgentsPanel").then((module) => ({
    default: module.BoardAgentsPanel,
  })),
);

/** The personal account (RP-08) is a routed workspace panel of its own. */
const AccountPanel = lazy(() =>
  import("@/components/account/AccountPanel").then((module) => ({
    default: module.AccountPanel,
  })),
);

/**
 * The public read-only board share (TASK-58) is its own lazy chunk, outside
 * the auth shell: an anonymous visitor downloading a link must not pull in
 * the app's session/board machinery.
 */
const PublicBoardPage = lazy(() =>
  import("@/share/PublicBoardPage").then((m) => ({
    default: m.PublicBoardPage,
  })),
);
const PublicShareNotFound = lazy(() =>
  import("@/share/PublicBoardPage").then((m) => ({
    default: m.PublicShareNotFound,
  })),
);

/**
 * `/` and unknown URLs: the empty-state screen (Trello's boards home).
 * Shown when there are no active boards — nothing yet, or every board
 * archived. Never a dead end: the primary CTA creates a board, and
 * archived boards stay restorable from this screen.
 */
export function NoBoardRoute() {
  const { t, lang } = useI18n();
  const { boards, addBoard, setHomeRedirectPaused } = useBoard();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState<"empty" | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const submitRef = useRef(false);

  // The provider normally redirects home to the first active board as soon
  // as one exists. Keep the empty state while the picker shows its success
  // panel; closing the picker releases the redirect.
  useEffect(() => {
    if (!pickerOpen) return;
    setHomeRedirectPaused(true);
    return () => setHomeRedirectPaused(false);
  }, [pickerOpen, setHomeRedirectPaused]);

  const allArchived = allBoardsArchived(boards);
  const existingTitles = useMemo(
    () => boards.map((board) => board.title),
    [boards],
  );
  const trimmed = title.trim();
  const canCreate =
    trimmed.length > 0 && trimmed.length <= LIMITS.boardTitle && busy === null;
  // The example supplies its own name, so only a busy empty-board create can
  // disable it. This is deliberately a different flag from `canCreate`.
  const canPickExample = busy === null;
  const templateLocale: BoardStarterLocale = lang.startsWith("ru")
    ? "ru"
    : "en";

  const create = async () => {
    // Two Enter presses (or a click plus Enter) can arrive before the disabled
    // state paints; the ref makes the guard synchronous.
    if (!canCreate || submitRef.current) return;
    submitRef.current = true;
    setBusy("empty");
    try {
      const id = await addBoard(trimmed);
      if (id) navigate(routes.board(id));
    } finally {
      submitRef.current = false;
      setBusy(null);
    }
  };

  const createFromTemplate = (
    name: string,
    template: BoardTemplateId,
    _locale: BoardStarterLocale,
    templateDate: string,
    templateUtcOffsetMinutes: number,
  ): Promise<TemplateCreateOutcome> => {
    // This path must not early-return on `canCreate`: the generated name is
    // already valid and the empty-state field is intentionally untouched.
    if (busy !== null) return Promise.resolve(null);
    return new Promise<TemplateCreateOutcome>((resolve) => {
      const result = addBoard(
        name,
        { template, templateLocale, templateDate, templateUtcOffsetMinutes },
        () => resolve({ code: "template_unavailable" }),
      );
      if (result !== null && typeof result === "object") {
        void result.then(resolve);
        return;
      }
      resolve(result);
    });
  };

  const createEmptyFromPicker = (name: string) => addBoard(name);

  return (
    <main className="flex flex-1 items-center justify-center p-6 max-[620px]:p-4">
      <div className="relative flex w-full max-w-[500px] flex-col items-center text-center">
        <span
          aria-hidden
          className="mb-4 flex h-[54px] w-[54px] items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground shadow-sm"
        >
          <Archive className="h-[23px] w-[23px]" />
        </span>
        <h2 className="mb-[7px] text-[23px] font-semibold leading-tight tracking-[-0.025em] text-foreground">
          {allArchived ? t("board.emptyArchived") : t("board.noBoard")}
        </h2>
        <p className="mx-auto max-w-[360px] text-ui-label leading-[1.55] text-muted-foreground">
          {allArchived ? t("board.emptyArchivedHint") : t("board.emptyNewHint")}
        </p>

        <form
          noValidate
          className="mt-[18px] w-full rounded-[15px] border border-border bg-card p-[17px] text-left shadow-md"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <div className="mb-1.5 flex items-center gap-[7px]">
            <label
              htmlFor="first-board-name"
              className="text-ui-label font-semibold text-foreground"
            >
              {t("board.firstRun.nameLabel")}
            </label>
            <span className="rounded-[4px] border border-border px-1.5 py-px text-ui-micro font-semibold uppercase tracking-[0.04em] text-muted-foreground">
              {t("board.firstRun.nameOptional")}
            </span>
          </div>
          <div className="relative">
            {/* Keep touch inputs at 16px to prevent iOS focus zoom. */}
            <input
              id="first-board-name"
              name="board-title"
              value={title}
              maxLength={LIMITS.boardTitle}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t("board.firstRun.placeholder")}
              aria-describedby="first-board-name-help first-board-name-status"
              data-testid="empty-board-name"
              className="h-10 w-full rounded-lg border border-input bg-background px-3 text-ui-body text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground hover:border-muted-foreground/40 focus:border-primary focus:ring-[3px] focus:ring-primary/20 max-[1024.98px]:text-base"
            />
            <LimitCounter
              length={title.length}
              limit={LIMITS.boardTitle}
              position="static"
              testId="empty-board-limit"
            />
          </div>
          <p
            id="first-board-name-help"
            className="mt-1.5 text-ui-body leading-[1.45] text-muted-foreground"
          >
            {t("board.firstRun.nameHelper")}
          </p>
          <div className="mt-3 flex gap-2 max-[620px]:flex-col">
            <button
              type="button"
              disabled={!canPickExample}
              onClick={() => setPickerOpen(true)}
              data-testid="empty-create-template"
              className="inline-flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-lg bg-action-primary px-3.5 text-ui-body font-medium text-primary-foreground shadow-sm transition-colors hover:bg-[#1d4ed8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:pointer-events-none disabled:opacity-50 max-[620px]:w-full max-[620px]:flex-none"
            >
              <Sparkles className="h-4 w-4" aria-hidden />
              {t("board.firstRun.starterCta")}
            </button>
            <button
              type="submit"
              disabled={!canCreate}
              data-testid="empty-create-board"
              className="inline-flex h-11 min-w-[234px] shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-border bg-card px-3.5 text-ui-body font-medium text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:pointer-events-none disabled:opacity-50 max-[620px]:w-full max-[620px]:flex-none"
            >
              {busy === "empty" ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <Plus className="h-4 w-4" aria-hidden />
              )}
              {busy === "empty"
                ? t("board.firstRun.creating")
                : t("board.firstRun.emptyCta")}
            </button>
          </div>
          <p
            id="first-board-name-status"
            className="mt-2.5 flex items-start gap-1 text-ui-body leading-[1.5] text-muted-foreground"
          >
            <Info
              aria-hidden
              className="mt-0.5 h-3 w-3 shrink-0 text-primary"
            />
            {trimmed.length > 0
              ? t("board.firstRun.exampleHint")
              : t("board.firstRun.emptyDisabledHint")}
          </p>
        </form>
        <p className="mt-3.5 text-ui-body text-muted-foreground">
          {t("board.firstRun.footHint")}
        </p>
        {allArchived ? <BoardSwitcher archivedEntry /> : null}
      </div>
      <TemplatePickerDialog
        open={pickerOpen}
        standalone
        onOpenChange={setPickerOpen}
        existingTitles={existingTitles}
        initialName={title}
        createBoard={createFromTemplate}
        createEmptyBoard={createEmptyFromPicker}
        onOpenBoard={(boardId) => navigate(routes.board(boardId))}
      />
    </main>
  );
}

/**
 * The board route is keyed by board id, so switching boards remounts
 * `BoardSection`: per-board UI state (the card filter above all) cannot leak
 * from the previous board, whose label ids do not exist here.
 */
function BoardRoute({
  scroll,
  emptyFallback,
}: {
  scroll: WorkspaceScrollPositions;
  emptyFallback: boolean;
}) {
  const { board } = useBoard();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const cardKey = params.has("card") ? null : params.get(CARD_KEY_PARAM);
  const epicKey = params.has(EPIC_DETAIL_PARAM)
    ? null
    : params.get(EPIC_KEY_PARAM);
  const { view } = useBoardView();
  const root = useRef<HTMLDivElement>(null);
  useWorkspaceScroll(root, JSON.stringify([board?.id, view]), scroll);
  // The shell only renders once the boards are loaded, so a missing board here
  // is a genuinely unknown id — show the 404 rather than an empty board.
  if (!board)
    return emptyFallback ? <NoBoardRoute /> : <NotFoundPage variant="board" />;
  const issueKey = cardKey || epicKey;
  if (issueKey) {
    return (
      <BoardKeyRoute
        key={location.key}
        board={board}
        issueKey={issueKey}
        target={cardKey ? "card" : "epic"}
      />
    );
  }
  return (
    <div ref={root} key={board.id} className="flex min-h-0 min-w-0 flex-1">
      <BoardSection />
    </div>
  );
}

function BoardKeyRoute({
  board,
  issueKey,
  target,
}: {
  board: Board;
  issueKey: string;
  target: "card" | "epic";
}) {
  const toast = useToast();
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const usesCardApi = target === "card" && isApiEnabled();
  const localId =
    target === "epic"
      ? board.epics?.find(
          ({ issueNumber }) =>
            issueNumber !== undefined &&
            formatEpicIssueKey(issueNumber) === issueKey.trim().toUpperCase(),
        )?.id
      : usesCardApi
        ? undefined
        : Object.values(board.cards).find(
            (card) =>
              card.issueKey && isSameCardIssueKey(card.issueKey, issueKey),
          )?.id;

  useEffect(() => {
    let cancelled = false;
    const finish = (id: string | undefined) => {
      if (cancelled) return;
      const params = new URLSearchParams(location.search);
      params.delete(target === "card" ? CARD_KEY_PARAM : EPIC_KEY_PARAM);
      if (id) {
        params.set(target === "card" ? "card" : EPIC_DETAIL_PARAM, id);
      } else {
        if (target === "card") clearCardScreen(params);
        const message = t(
          target === "card" ? "card.notFound" : "epic.notFound",
        );
        toast.error(message);
      }
      navigate(
        {
          pathname: location.pathname,
          search: params.toString(),
          hash: location.hash,
        },
        { replace: true, state: location.state },
      );
    };

    if (usesCardApi) {
      void api.resolveBoardCardIssueKey(board.id, issueKey).then(
        ({ cardId }) => finish(cardId),
        (error: unknown) => {
          if (cancelled) return;
          if (
            error instanceof ApiError &&
            (error.status === 403 || error.status === 404)
          ) {
            finish(undefined);
          } else {
            setUnavailable(true);
          }
        },
      );
    } else {
      finish(localId);
    }
    return () => {
      cancelled = true;
    };
  }, [
    attempt,
    board.id,
    issueKey,
    localId,
    location,
    navigate,
    target,
    usesCardApi,
    t,
    toast,
  ]);

  return unavailable ? (
    <WorkspaceUnavailable
      reason="boards"
      onRetry={() => {
        setUnavailable(false);
        setAttempt((previous) => previous + 1);
      }}
    />
  ) : (
    <BoardShellSkeleton />
  );
}

/**
 * Every top-of-page message in the authenticated app, in priority order.
 * One component so the loading screen and the ready shell cannot drift into
 * two different stacks.
 */
function BoardNotices() {
  const { t } = useI18n();
  const { recoveryNotice, reconnecting, dismissRecoveryNotice } = useBoard();
  const title =
    recoveryNotice === "access"
      ? t("board.accessRevoked")
      : recoveryNotice === "deleted"
        ? t("board.deleted")
        : recoveryNotice === "offline"
          ? t("sync.offline")
          : recoveryNotice === "uncertain"
            ? t("recovery.uncertainTitle")
            : t("recovery.livePaused");
  return (
    <>
      <NoticeStack>
        <ImpersonationBanner />
        <DataSafetyBanner />
        {recoveryNotice || reconnecting ? (
          <RecoveryNotice
            kind={
              recoveryNotice === "access"
                ? "access"
                : recoveryNotice === "deleted"
                  ? "missing"
                  : "connection"
            }
            testId="board-recovery-notice"
            title={title}
            detail={
              recoveryNotice === "uncertain"
                ? t("recovery.uncertainHint")
                : !recoveryNotice
                  ? t("recovery.liveHint")
                  : undefined
            }
            actions={
              recoveryNotice ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={dismissRecoveryNotice}
                >
                  {t("common.close")}
                </Button>
              ) : undefined
            }
          />
        ) : null}
        <UpdatePrompt variant="inline" />
      </NoticeStack>
      {/* Floating corner surface: it must not reserve a slot in the notice
          stack, which stays a single top-of-page column. */}
      <AnnouncementBanner />
    </>
  );
}

/**
 * The authenticated shell. In server mode the boards are still being
 * fetched on the first paint — showing the empty state then would claim
 * "no boards" when the truth is "not loaded yet", so the shell waits; a
 * failed load (offline boot, server down) offers a retry instead of an
 * empty board list (TASK-29).
 */
function BoardShell() {
  const { syncStatus } = useBoard();

  if (syncStatus === "loading") {
    return (
      <>
        <BoardNotices />
        <BoardShellSkeleton />
      </>
    );
  }

  if (syncStatus === "error" || syncStatus === "maintenance") {
    return (
      <>
        <BoardNotices />
        <WorkspaceUnavailable
          reason={syncStatus === "maintenance" ? "maintenance" : "boards"}
          onRetry={() => window.location.reload()}
        />
      </>
    );
  }

  return <WorkspaceRoutes />;
}

function WorkspaceRoutes() {
  const { board } = useBoard();
  const extension = useBoardExtension();
  const extensionKey = useSlots().boardPanel?.key;
  const { t } = useI18n();
  const location = useLocation();
  const {
    address: { boardId, global, screen },
    routePanel,
    back,
    workspaceSearch,
    searchUnderlay,
  } = useWorkspaceNavigation(board, extensionKey);
  const [boardScroll] = useState<WorkspaceScrollPositions>(() => new Map());
  const [panelScroll] = useState<WorkspaceScrollPositions>(() => new Map());
  const inbox = screen?.kind === "inbox";
  const agents = screen?.kind === "agents" || screen?.kind === "agent";
  const boardAgents = screen?.kind === "board-agents";
  const underlay = searchUnderlay?.screen;
  const suspendedAccount = underlay?.kind === "account";
  const accountScreen =
    screen?.kind === "account" ? screen : suspendedAccount ? underlay : null;
  const routeKey = workspaceScreenKey(location, extensionKey);
  const verifyingExtension =
    routePanel?.id === "board-extension" && extension?.checking;
  return (
    <BoardWorkspace
      routePanel={
        routePanel?.id === "board-extension" &&
        (!extension || verifyingExtension)
          ? undefined
          : routePanel
      }
      suspendedRouteId={
        verifyingExtension ? "board-extension" : searchUnderlay?.panelId
      }
      searchUnderlayKey={
        searchUnderlay
          ? workspaceScreenKey(
              {
                pathname: location.pathname,
                search: searchUnderlay.params.toString(),
              },
              extensionKey,
            )
          : undefined
      }
      routeKey={routeKey}
      boardSearch={workspaceSearch}
      back={back}
      wrap={(content) => (
        <UserProfileProvider boardId={board?.id}>
          <BoardPeopleProvider>{content}</BoardPeopleProvider>
        </UserProfileProvider>
      )}
      chrome={
        <>
          <Header workspace />
          <BoardNotices />
          <WorkspaceRouteGuard />
        </>
      }
    >
      {boardId || global ? (
        <BoardRoute scroll={boardScroll} emptyFallback={global !== null} />
      ) : (
        <Routes>
          <Route path={routes.home} element={<NoBoardRoute />} />
          <Route
            path={routes.impersonate}
            element={<Navigate to={routes.home} replace />}
          />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      )}
      {(screen?.kind === "board-extension" ||
        underlay?.kind === "board-extension") &&
      extension ? (
        <WorkspacePanel
          id="board-extension"
          title={extension.label}
          subtitle={board?.title}
          icon={PanelsTopLeft}
          focusableScroll
          preserveWhenNested
        >
          <Suspense
            fallback={<Loader2 className="h-5 w-5 animate-spin" aria-hidden />}
          >
            <extension.Page
              key={extension.props.boardId}
              {...extension.props}
            />
          </Suspense>
        </WorkspacePanel>
      ) : boardAgents ? (
        <Suspense
          fallback={
            <GlobalWorkspacePanel
              scroll={panelScroll}
              scrollKey={location.pathname + location.search}
              id="board-agents"
              title={t("agentControl.panel.title")}
              subtitle={board?.title}
              icon={Bot}
              testId="agent-control-dialog"
              flush
              fill
            >
              <div className="grid min-h-24 place-items-center">
                <Loader2
                  className="h-5 w-5 animate-spin text-muted-foreground"
                  aria-hidden
                />
              </div>
            </GlobalWorkspacePanel>
          }
        >
          <BoardAgentsPanel
            scroll={panelScroll}
            scrollKey={location.pathname + location.search}
          />
        </Suspense>
      ) : inbox || agents ? (
        <GlobalWorkspacePanel
          scroll={panelScroll}
          scrollKey={location.pathname + location.search}
          id={screen.kind}
          title={
            inbox
              ? t("notifications.inbox.title")
              : screen.kind === "agents"
                ? t("agents.shell.allAgents")
                : screen.kind === "agent"
                  ? t("agents.shell.agent")
                  : t("agents.title")
          }
          subtitle={
            screen.kind === "agents"
              ? t("agents.shell.allAgentsHint")
              : undefined
          }
          icon={inbox ? Inbox : Bot}
          testId={inbox ? "inbox-workspace-panel" : undefined}
          viewKey={screen.kind === "agent" ? screen.id : screen.kind}
          footer={screen.kind === "agents" ? <AgentsPanelFooter /> : undefined}
          flush
          fill={inbox}
        >
          <Suspense
            fallback={
              <div className="grid min-h-24 place-items-center">
                <Loader2
                  className="h-5 w-5 animate-spin text-muted-foreground"
                  aria-hidden
                />
              </div>
            }
          >
            {inbox ? (
              <InboxPage embedded />
            ) : screen.kind === "agent" ? (
              <AgentDetailPage embedded workspaceTokenId={screen.id} />
            ) : (
              <AgentsPage embedded />
            )}
          </Suspense>
        </GlobalWorkspacePanel>
      ) : accountScreen !== null ? (
        <GlobalWorkspacePanel
          scroll={panelScroll}
          scrollKey={
            location.pathname +
            (suspendedAccount && searchUnderlay
              ? `?${searchUnderlay.params.toString()}`
              : location.search)
          }
          id="account"
          title={t("account.panel.title")}
          icon={UserRound}
          testId="account-workspace-panel"
          viewKey={accountScreen.section}
          flush
          fill
        >
          <Suspense
            fallback={
              <div className="grid min-h-24 place-items-center">
                <Loader2
                  className="h-5 w-5 animate-spin text-muted-foreground"
                  aria-hidden
                />
              </div>
            }
          >
            <AccountPanel
              section={accountScreen.section}
              view={accountScreen.view}
              tokenId={accountScreen.tokenId}
            />
          </Suspense>
        </GlobalWorkspacePanel>
      ) : null}
    </BoardWorkspace>
  );
}

function GlobalWorkspacePanel({
  scroll,
  scrollKey,
  ...props
}: React.ComponentProps<typeof WorkspacePanel> & {
  scroll: WorkspaceScrollPositions;
  scrollKey: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { outlet } = useWorkspacePanel();
  // The portal target is registered after the first commit.
  useWorkspaceScroll(ref, scrollKey, scroll, undefined, outlet);
  return <WorkspacePanel {...props} onScrollRef={ref} />;
}

/**
 * Auth gate (TASK-29): the session decides what the shell shows. While the
 * refresh cookie is being checked the app draws a layout-matched skeleton
 * instead of a spinner, so a hard reload never flashes the sign-in screen for
 * a valid session (and never draws boards for an expired one). A returning
 * profile gets the app-shell skeleton; a first visit gets a neutral one.
 * An anonymous session gets the login screen; an authenticated one mounts
 * the board provider — and unmounts it again on logout, so no board data
 * outlives the session. An authenticated account with an unconfirmed email
 * sees the verification gate instead of the boards (TASK-53) until the code
 * from the signup email is presented.
 */
function AuthenticatedOAuthNotice() {
  const { t } = useI18n();
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has("authError") && !params.has("authRequestId")) return;
    const authError = params.get("authError");
    if (authError === "oauth_failed" || authError === "oauth_busy") {
      toast.error(
        t(
          authError === "oauth_busy"
            ? "recovery.oauthBusy"
            : "auth.oauthFailed",
        ),
        {
          key: "oauth-failure",
        },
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
  }, [location, navigate, t, toast]);
  return null;
}

function AppGate() {
  const { status, user, bootError } = useAuth();
  const location = useLocation();
  // Read the returning-profile hint once per app mount; a full reload is the
  // only way back to `boot`, so it cannot change while this gate is mounted.
  const [bootSkeletonVariant] = useState<"app" | "neutral">(() =>
    hasSessionHint() ? "app" : "neutral",
  );

  const needsVerification =
    status === "authenticated" && user !== null && user.emailVerifiedAt == null;

  if (status === "authenticated") {
    const params = new URLSearchParams(location.search);
    if (params.has("mode")) {
      params.delete("mode");
      return (
        <Navigate
          to={{
            pathname: location.pathname,
            search: params.toString(),
            hash: location.hash,
          }}
          state={location.state}
          replace
        />
      );
    }
  }

  if (status === "authenticated" && !needsVerification) {
    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
        <BoardProvider>
          <AuthenticatedOAuthNotice />
          <BoardShell />
        </BoardProvider>
      </div>
    );
  }

  if (status === "boot") {
    return (
      <>
        <AppBootSkeleton variant={bootSkeletonVariant} />
        {/* The boot screens have no notice stack; this compact floating copy
            is the single fallback there. */}
        <UpdatePrompt />
      </>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      {needsVerification ? (
        <>
          {/* No header yet, but the support session still has to be visible. */}
          <NoticeStack>
            <ImpersonationBanner />
          </NoticeStack>
          <EmailVerificationGate />
        </>
      ) : status === "anonymous" ? (
        <LoginPage />
      ) : (
        <BootUnavailable
          reason={bootError ?? "server"}
          onRetry={() => window.location.reload()}
        />
      )}
      {/* Login, verification and the boot error have no notice stack; this
          compact floating copy is the single fallback for those screens. */}
      <UpdatePrompt />
    </div>
  );
}

/** Suspense fallback while the master-panel chunk is fetched. */
function RouteSplash() {
  return (
    <div
      data-testid="route-splash"
      className="flex h-screen items-center justify-center bg-background"
    >
      <Loader2
        className="h-5 w-5 animate-spin text-muted-foreground"
        aria-hidden
      />
    </div>
  );
}

export function createAppRouter() {
  // Hosts can serve the SPA directly from the bare base. Canonicalize it
  // before the router starts so root links and URL cleanup keep the slash.
  const { pathname, search, hash } = window.location;
  if (APP_BASE !== "/" && pathname === APP_BASE.replace(/\/$/, "")) {
    window.history.replaceState(
      window.history.state,
      "",
      APP_BASE + search + hash,
    );
  }

  return createBrowserRouter(
    [
      {
        path: "*",
        errorElement: <RouteErrorScreen />,
        element: (
          <UpdateAvailabilityProvider>
            <Suspense fallback={<RouteSplash />}>
              <Routes>
                <Route
                  path={routes.adminPattern}
                  element={
                    <>
                      <AdminApp />
                      {/* No notice stack in the master panel — the
                                    compact fallback is the only copy. */}
                      <UpdatePrompt />
                    </>
                  }
                />
                <Route
                  path={routes.sharePattern}
                  element={
                    <>
                      <PublicBoardPage />
                      <UpdatePrompt />
                    </>
                  }
                />
                <Route path="/s/*" element={<PublicShareNotFound />} />
                <Route
                  path="*"
                  element={
                    <AuthProvider>
                      <AppGate />
                    </AuthProvider>
                  }
                />
              </Routes>
            </Suspense>
          </UpdateAvailabilityProvider>
        ),
      },
    ],
    { basename: APP_BASE },
  );
}

export default function App({
  router,
}: {
  router: ReturnType<typeof createAppRouter>;
}) {
  // First paint is done — drop the preflight kill-switch style (which
  // forced transition:none to avoid a theme-flash) and mark the document
  // as ready so the global color transitions in index.css take effect.
  useEffect(() => {
    document.documentElement.classList.add("__janosik-ready");
    document.getElementById("__janosik_preflight")?.remove();
    document.getElementById("janosik-document-recovery")?.remove();
  }, []);

  // Input modality (TASK-31): on touch, a tap focuses an icon-only header
  // button and its tooltip stays open over the neighbouring controls — the
  // bubble then intercepts the next tap. CSS hides tooltips while the last
  // pointer was touch; a mouse pointer flips the marker back.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      document.documentElement.dataset.input =
        event.pointerType === "mouse" ? "mouse" : "touch";
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  return (
    <ThemeProvider>
      <BoardBackgroundProvider>
        <BoardGlassProvider>
          <I18nProvider>
            <ToastProvider>
              <ErrorBoundary>
                <TooltipProvider delayDuration={150}>
                  <RouterProvider router={router} />
                </TooltipProvider>
              </ErrorBoundary>
            </ToastProvider>
          </I18nProvider>
        </BoardGlassProvider>
      </BoardBackgroundProvider>
    </ThemeProvider>
  );
}
