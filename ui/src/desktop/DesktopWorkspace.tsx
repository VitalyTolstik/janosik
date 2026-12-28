import type { AuthUserDto } from "@janosik/shared";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  Archive,
  Bot,
  FileImage,
  Inbox,
  Redo2,
  Trash2,
  Undo2,
} from "lucide-react";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import {
  registerImagePreview,
  type ImagePreview,
} from "@/utils/embedAttachments";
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
import { BoardSwitcher } from "@/components/board/BoardSwitcher";
import { BoardTitle } from "@/components/board/BoardTitle";
import { RecentlyDeletedDialog } from "@/components/board/RecentlyDeletedDialog";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { WorkspacePanel } from "@/components/workspace/WorkspacePanel";
import { WorkspaceRouteGuard } from "@/components/workspace/WorkspaceRouteGuard";
import { useWorkspaceNavigation } from "@/components/workspace/use-workspace-navigation";
import { workspaceScreenKey } from "@/components/workspace/workspace-route";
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

function EmbeddedImagePanel() {
  const { t } = useI18n();
  const [image, setImage] = useState<ImagePreview>();
  useEffect(() => registerImagePreview(setImage), []);
  useEffect(() => image?.release, [image]);
  return (
    <WorkspaceDialog
      open={!!image}
      nested
      icon={FileImage}
      title={t("card.attachments.previewLabel")}
      testId="attachment-lightbox"
      closeTestId="attachment-lightbox-close"
      onOpenChange={(open) => {
        if (!open) setImage(undefined);
      }}
    >
      {image && (
        <img
          className="w-full object-contain"
          src={image.src}
          alt={image.alt}
        />
      )}
    </WorkspaceDialog>
  );
}

function TrashButton({ boardId }: { boardId?: string }) {
  const { t } = useI18n();
  const { refreshBoards } = useBoard();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = t("deleted.title");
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
        <Trash2 aria-hidden="true" size={16} />
      </Button>
      <RecentlyDeletedDialog
        boardId={boardId}
        open={open}
        onOpenChange={setOpen}
        returnFocusRef={trigger}
        onBoardRestored={refreshBoards}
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
  const location = useLocation();
  const { address, routePanel, back, workspaceSearch } =
    useWorkspaceNavigation(board);
  const navigate = useNavigate();
  const selectingBoard =
    !board && boards.some(({ archivedAt }) => archivedAt === undefined);
  if (syncStatus === "loading") return <BoardShellSkeleton />;
  if (syncStatus === "error" || syncStatus === "maintenance") {
    return <DesktopStart onRetry={() => window.location.reload()} />;
  }
  const agents =
    address.screen?.kind === "agents" || address.screen?.kind === "agent";
  const inbox = address.screen?.kind === "inbox";
  const agentBoard = address.params.get("board");
  const agentBoardId =
    boards.find((item) => item.id === agentBoard)?.id ?? board?.id;
  const chrome = (
    <>
      <WorkspaceRouteGuard />
      <EmbeddedImagePanel />
      <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-1.5 border-b bg-background px-2 py-1 sm:h-14 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-0">
        <Link className="group" to={routes.home} aria-label="Janosik">
          <BrandMark />
        </Link>
        <div className="flex min-w-0 items-center gap-1">
          {board && <BoardTitle />}
          <BoardSwitcher />
        </div>
        <div className="ml-auto flex max-w-full items-center gap-1 max-sm:w-full max-sm:flex-wrap max-sm:justify-end sm:shrink-0 lg:gap-2">
          {board &&
            board.archivedAt === undefined &&
            roleOf(board.id) === "ADMIN" && (
              <>
                <HistoryButtons />
                <DesktopWorkflow key={board.id} board={board} />
              </>
            )}
          {board && <ArchiveButton key={board.id} boardId={board.id} />}
          <TrashButton boardId={board?.id} />
          <BoardTransfer
            boardId={board?.id}
            onImported={(id) => navigate(routes.board(id))}
          />
          <NotificationsBell />
          <Link
            data-testid="desktop-agents-toggle"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            to={
              agents && board
                ? routes.board(board.id)
                : agents
                  ? routes.home
                  : routes.agents
            }
          >
            <Bot aria-hidden size={16} />
            {t(agents ? "common.close" : "agents.title")}
          </Link>
          <DesktopControls />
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
    <BoardWorkspace
      chrome={chrome}
      routePanel={routePanel}
      routeKey={workspaceScreenKey(location)}
      boardSearch={workspaceSearch}
      back={back}
    >
      {(agents || inbox) && routePanel && (
        <WorkspacePanel
          id={routePanel.id}
          title={t(inbox ? "notifications.inbox.title" : "agents.title")}
          icon={inbox ? Inbox : Bot}
          testId={inbox ? "inbox-workspace-panel" : "desktop-agents-panel"}
          preserveWhenNested
          avoidToastOverlap={agents}
          flush
          fill
        >
          <Suspense fallback={<BoardShellSkeleton />}>
            {inbox ? (
              <InboxPage embedded />
            ) : (
              <Agents
                key={JSON.stringify([
                  agentBoardId,
                  address.params.get("section"),
                  address.params.get("approval"),
                ])}
                boardId={agentBoardId}
              />
            )}
          </Suspense>
        </WorkspacePanel>
      )}
      {board ? (
        <div key={board.id} className="flex min-h-0 min-w-0 flex-1">
          <BoardSection />
        </div>
      ) : (
        <p className="m-auto text-sm text-muted-foreground" role="status">
          {t(selectingBoard ? "sync.loading" : "desktop.empty")}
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
              <div className="flex h-dvh flex-col overflow-clip bg-background text-foreground">
                <RouterProvider router={router} />
              </div>
            </AuthContext.Provider>
          </TooltipProvider>
        </ToastProvider>
      </BoardGlassProvider>
    </BoardBackgroundProvider>
  );
}
