import { UserRound } from "lucide-react";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useOptionalWorkspacePanel } from "@/components/workspace/workspace-panel";
import {
  createContext,
  useContext,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { BoardRole } from "@janosik/shared";

import { useAuth } from "@/auth/AuthContext";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { UserAvatar } from "@/components/ui/user-avatar";
import { formatDateOnly, useI18n, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { useBoardMember, useBoardPresence } from "@/store/board-live";
import { userLabel } from "@/utils/avatar";

const ROLE_KEYS = {
  ADMIN: "board.members.role.admin",
  MEMBER: "board.members.role.member",
  VIEWER: "board.members.role.viewer",
} satisfies Record<BoardRole, MessageKey>;

type OpenProfile = (userId: string, opener?: HTMLElement | null) => void;

const OpenProfileContext = createContext<OpenProfile>(() => undefined);

/**
 * Open the read-only profile of one board member (TASK-36.1 addendum).
 *
 * Callers get the opener from context; one dialog instance serves every
 * trigger on the board. A dialog per row would mount hundreds of Radix roots
 * on a big roster or a 500-card table — and profiles are a single overlay by
 * nature. Components rendered outside a provider (isolated tests) get a
 * no-op opener, the same tolerance `useAuth`/`useBoardLive` have.
 */
export function useOpenProfile(): OpenProfile {
  return useContext(OpenProfileContext);
}

interface UserProfileProviderProps {
  /** The board the faces on screen belong to; `undefined` before hydration. */
  boardId: string | undefined;
  /**
   * Public share/embed contour: show only the sanitized name and avatar.
   * The public roster deliberately has no role, email or access facts, so
   * rendering the member card there would invent them.
   */
  publicView?: boolean;
  children: ReactNode;
}

export function UserProfileProvider({
  boardId,
  publicView = false,
  children,
}: UserProfileProviderProps) {
  const [selection, setSelection] = useState<{
    boardId: string | undefined;
    userId: string;
  } | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  if (selection !== null && selection.boardId !== boardId) setSelection(null);
  const userId = selection?.userId ?? null;

  return (
    <OpenProfileContext.Provider
      value={(userId, opener) => {
        returnFocusRef.current = opener ?? null;
        setSelection({ boardId, userId });
      }}
    >
      {children}
      <UserProfileDialog
        boardId={boardId}
        userId={userId}
        publicView={publicView}
        returnFocusRef={returnFocusRef}
        onOpenChange={(open) => {
          if (!open) setSelection(null);
        }}
      />
    </OpenProfileContext.Provider>
  );
}

interface UserProfileDialogProps {
  boardId: string | undefined;
  /** Who to show; `null` closes the dialog. */
  userId: string | null;
  /** Sanitized public card: name/avatar only, no member facts. */
  publicView?: boolean;
  returnFocusRef?: RefObject<HTMLElement>;
  onOpenChange: (open: boolean) => void;
}

/**
 * The profile card itself: face, name, email, live online status, board role
 * and — for a time-limited VIEWER — the access deadline. Everything comes
 * from the member directory with the presence roster as the fallback, so the
 * card still renders for a face seen before the directory loaded.
 */
export function UserProfileDialog({
  boardId,
  userId,
  publicView = false,
  returnFocusRef,
  onOpenChange,
}: UserProfileDialogProps) {
  const { t } = useI18n();
  const workspace = useOptionalWorkspacePanel();
  if (workspace) {
    return (
      <WorkspaceDialog
        open={userId !== null}
        onOpenChange={onOpenChange}
        returnFocusRef={returnFocusRef}
        title={t("profile.title")}
        icon={UserRound}
        testId="user-profile-dialog"
        contentClassName="flex flex-col gap-4"
        nested
      >
        {userId !== null ? (
          <UserProfileBody
            key={userId}
            boardId={boardId}
            userId={userId}
            publicView={publicView}
            embedded
          />
        ) : null}
      </WorkspaceDialog>
    );
  }
  return (
    <Dialog open={userId !== null} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="user-profile-dialog"
        className="sm:max-w-sm"
        onCloseAutoFocus={(event) => {
          const opener = returnFocusRef?.current;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus({ preventScroll: true });
        }}
      >
        {/* Keyed by member: the body remounts per person, so `now` — frozen
            at mount for the expiry badge — is fresh for every open. */}
        {userId === null ? null : (
          <UserProfileBody
            key={userId}
            boardId={boardId}
            userId={userId}
            publicView={publicView}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function UserProfileBody({
  boardId,
  userId,
  publicView = false,
  embedded = false,
}: {
  boardId: string | undefined;
  userId: string;
  publicView?: boolean;
  embedded?: boolean;
}) {
  const { t, lang } = useI18n();
  const { user } = useAuth();
  const member = useBoardMember(boardId, userId);
  const person = useBoardPresence(boardId).find((row) => row.id === userId);
  // Frozen at mount (react-hooks/purity): the deadline badge never calls
  // `Date.now()` during render, and the key above refreshes it per open.
  const [now] = useState(() => Date.now());

  const displayName = member?.displayName ?? person?.displayName ?? null;
  const email = member?.email ?? "";
  const color = member?.avatarColor ?? person?.avatarColor ?? null;
  const label = userLabel(displayName, email) || t("profile.title");
  const online = person !== undefined;
  const expired = member?.expiresAt != null && member.expiresAt <= now;
  const isSelf = userId === user?.id;

  const Title = embedded ? "h3" : DialogTitle;
  const Description = embedded ? "p" : DialogDescription;
  return (
    <>
      <DialogHeader className="items-center space-y-3 text-center sm:items-center sm:text-center">
        <UserAvatar
          userId={userId ?? ""}
          displayName={displayName}
          email={email}
          color={color}
          avatarPath={member?.avatarPath}
          size="lg"
          className="h-16 w-16 text-xl shadow-sm"
        />
        <div className="space-y-1">
          <Title
            data-testid="user-profile-name"
            className="flex items-center justify-center gap-2 text-ui-title"
          >
            {label}
            {isSelf ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-ui-micro font-normal text-muted-foreground">
                {t("profile.you")}
              </span>
            ) : null}
          </Title>
          <Description
            data-testid="user-profile-email"
            className={cn(!email && "sr-only")}
          >
            {email || t("profile.title")}
          </Description>
        </div>
        {publicView ? null : (
          <span
            data-testid="user-profile-status"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-ui-label font-medium",
              online
                ? "border-success/40 bg-success/10 text-(--chip-green)"
                : "border-border bg-muted text-muted-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                online ? "bg-success" : "bg-muted-foreground/50",
              )}
            />
            {online ? t("profile.online") : t("profile.offline")}
          </span>
        )}
      </DialogHeader>

      {publicView ? null : (
        <dl
          data-testid="user-profile-facts"
          className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg border bg-muted/30 p-3 text-ui-body"
        >
          <dt className="text-muted-foreground">{t("profile.role")}</dt>
          <dd
            data-testid="user-profile-role"
            className="text-right font-medium"
          >
            {member ? t(ROLE_KEYS[member.role]) : "—"}
          </dd>
          {member?.role === "VIEWER" ? (
            <>
              <dt className="text-muted-foreground">{t("profile.access")}</dt>
              <dd
                data-testid="user-profile-access"
                className={cn("text-right", expired && "text-danger")}
              >
                {member.expiresAt === null
                  ? t("board.members.expires.never")
                  : t("board.members.expires.until", {
                      date: formatDateOnly(member.expiresAt, lang),
                    })}
                {expired ? ` · ${t("board.members.expires.expired")}` : ""}
              </dd>
            </>
          ) : null}
        </dl>
      )}
    </>
  );
}
