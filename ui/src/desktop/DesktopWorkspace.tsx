import type { AuthUserDto } from "@janosik/shared";
import { lazy, Suspense, useRef, useState } from "react";
import { Archive, Inbox, Redo2, Undo2 } from "lucide-react";
import {
  createMemoryRouter,
  Link,
  RouterProvider,
  useLocation,
  useNavigate,
} from "react-router-dom";

import { AuthContext, type AuthValue } from "@/auth/AuthContext";
import { BoardSection } from "@/components/BoardSection";
import { BrandMark } from "@/components/BrandMark";
import { NotificationsBell } from "@/components/NotificationsBell";
import { ToastProvider } from "@/components/Toast";
import { ArchiveDialog } from "@/components/board/ArchiveDialog";
import { BoardShellSkeleton } from "@/components/board/BoardSkeleton";
import { BoardTitle } from "@/components/board/BoardTitle";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { BoardBackgroundProvider } from "@/hooks/use-board-background";
import { BoardGlassProvider } from "@/hooks/use-board-glass";
import { useI18n } from "@/i18n";
import { routes } from "@/routes";
import {
  BoardProvider,
  useBoard,
  useBoardActions,
  useBoardHistory,
} from "@/store/BoardContext";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { DesktopStart } from "./DesktopStart";
import { DesktopControls } from "./DesktopControls";
import { BoardTransfer } from "./transfer/BoardTransfer";
import { DesktopWorkflow } from "./DesktopWorkflow";

const Agents = lazy(() =>
  import("./agents/DesktopAgents").then(({ DesktopAgents }) => ({
    default: DesktopAgents,
  })),
);

const InboxPage = lazy(() =>
  import("@/components/notifications/InboxPage").then(({ InboxPage }) => ({
    default: InboxPage,
  })),
);

async function unavailable(): Promise<never> {
  throw new Error("Account actions are unavailable in desktop mode");
}

function HistoryButtons() {
  const { t } = useI18n();
  const { undo, redo } = useBoardActions();
  const { canUndo, canRedo } = useBoardHistory();
  return (
    <div className="flex items-center gap-0.5">
      <Button
        size="icon"
        variant="ghost"
        className="size-8"
        disabled={!canUndo}
        aria-label={t("undo.aria")}
        title={t("undo.tooltip")}
        onClick={undo}
      >
        <Undo2 aria-hidden="true" size={16} />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="size-8"
        disabled={!canRedo}
        aria-label={t("redo.aria")}
        title={t("redo.tooltip")}
        onClick={redo}
      >
        <Redo2 aria-hidden="true" size={16} />
      </Button>
    </div>
  );
}

function ArchiveButton({ boardId }: { boardId: string }) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = t("archive.title");
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        size="icon"
        variant="ghost"
        className="size-8"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Archive aria-hidden="true" size={16} />
      </Button>
      <ArchiveDialog
        boardId={boardId}
        open={open}
        onOpenChange={setOpen}
        returnFocusRef={trigger}
      />
    </>
  );
}

function Workspace() {
  const { t } = useI18n();
  const {
    board,
    boards,
    roleOf,
    syncStatus,
    reconnecting,
    recoveryNotice,
    dismissRecoveryNotice,
  } = useBoard();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  if (syncStatus === "loading") return <BoardShellSkeleton />;
  if (syncStatus === "error" || syncStatus === "maintenance") {
    return <DesktopStart onRetry={() => window.location.reload()} />;
  }
  const agents =
    pathname === routes.agents || pathname.startsWith(routes.agents + "/");
  const inbox = pathname === routes.inbox;
  const agentBoard = new URLSearchParams(search).get("board");
  const agentBoardId =
    boards.find((item) => item.id === agentBoard)?.id ?? board?.id;
  const chrome = (
    <>
      <header className="flex h-14 shrink-0 items-center gap-1.5 border-b bg-background px-2 sm:gap-3 sm:px-4">
        <Link to={routes.home} aria-label="Janosik">
          <BrandMark />
        </Link>
        {boards.length > 1 && (
          <select
            className="min-w-0 max-w-56 truncate rounded-md border bg-background p-1.5 text-sm"
            aria-label={t("board.switcher.aria")}
            value={board?.id ?? ""}
            onChange={(event) => navigate(routes.board(event.target.value))}
          >
            {boards.map((item) => (
              <option value={item.id} key={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        )}
        {board && <BoardTitle />}
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-3">
          {!agents &&
            board &&
            board.archivedAt === undefined &&
            roleOf(board.id) === "ADMIN" && (
              <>
                <HistoryButtons />
                <DesktopWorkflow key={board.id} board={board} />
              </>
            )}
          {!agents && board && (
            <ArchiveButton key={board.id} boardId={board.id} />
          )}
          {!agents && (
            <BoardTransfer
              boardId={board?.id}
              onImported={(id) => navigate(routes.board(id))}
            />
          )}
          <DesktopControls />
          <NotificationsBell />
          <Link
            data-testid="desktop-agents-toggle"
            className="text-sm font-medium hover:underline"
            to={agents ? routes.home : routes.agents}
          >
            {t(agents ? "common.close" : "agents.title")}
          </Link>
        </div>
      </header>
      {reconnecting && recoveryNotice !== "uncertain" && (
        <RecoveryNotice
          kind="warning"
          testId="desktop-reconnecting"
          title={t("recovery.livePaused")}
          detail={t("recovery.liveHint")}
        />
      )}
      {recoveryNotice === "uncertain" && (
        <RecoveryNotice
          kind="warning"
          testId="board-recovery-notice"
          title={t("recovery.uncertainTitle")}
          detail={t("recovery.uncertainHint")}
          actions={
            <button
              type="button"
              className="text-sm underline"
              onClick={dismissRecoveryNotice}
            >
              {t("common.close")}
            </button>
          }
        />
      )}
    </>
  );
  return (
    <BoardWorkspace chrome={chrome}>
      <WorkspaceDialog
        open={inbox}
        onOpenChange={(open) => {
          if (!open && inbox)
            navigate(board ? routes.board(board.id) : routes.home, {
              replace: true,
            });
        }}
        title={t("notifications.inbox.title")}
        icon={Inbox}
        testId="inbox-workspace-panel"
        fill
        contentClassName="flex min-h-0 flex-1 flex-col"
      >
        <Suspense fallback={<BoardShellSkeleton />}>
          <InboxPage embedded />
        </Suspense>
      </WorkspaceDialog>
      {agents ? (
        <Suspense fallback={<BoardShellSkeleton />}>
          <Agents key={search} boardId={agentBoardId} />
        </Suspense>
      ) : board ? (
        <div key={board.id} className="flex min-h-0 min-w-0 flex-1">
          <BoardSection />
        </div>
      ) : (
        <p className="m-auto text-sm text-muted-foreground" role="status">
          {t("desktop.empty")}
        </p>
      )}
    </BoardWorkspace>
  );
}

export default function DesktopWorkspace({ owner }: { owner: AuthUserDto }) {
  const [user, updateUser] = useState(owner);
  const [router] = useState(() =>
    createMemoryRouter([
      {
        path: "*",
        element: (
          <BoardProvider>
            <Workspace />
          </BoardProvider>
        ),
      },
    ]),
  );
  const auth: AuthValue = {
    status: "authenticated",
    user,
    updateUser,
    login: unavailable,
    register: unavailable,
    logout: unavailable,
  };
  return (
    <BoardBackgroundProvider>
      <BoardGlassProvider>
        <ToastProvider>
          <TooltipProvider delayDuration={150}>
            <AuthContext.Provider value={auth}>
              <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
                <RouterProvider router={router} />
              </div>
            </AuthContext.Provider>
          </TooltipProvider>
        </ToastProvider>
      </BoardGlassProvider>
    </BoardBackgroundProvider>
  );
}
