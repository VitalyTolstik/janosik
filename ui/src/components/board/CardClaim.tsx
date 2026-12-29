import { useEffect, useRef, useState } from "react";
import { LockKeyhole } from "lucide-react";

import { localTransport } from "@/utils/transport-readiness";
import { api } from "@/api/client";
import { ConfirmDialog } from "@/components/board/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { formatDate, useHour12, useI18n } from "@/i18n";
import { useBoardActions } from "@/store/BoardContext";
import { useBoardMembersList } from "@/store/board-live";
import { userLabel } from "@/utils/avatar";
import { canReleaseCardClaim } from "@/utils/card-permissions";
import type { BoardRole } from "@janosik/shared";

/**
 * The card's agent work claim (TASK-157): who holds the lease and when it
 * lapses. Releasing clears the claim only — an agent session keeps running,
 * so ending it stays a separate, explicit control-plane action.
 */
export function CardClaim({
  boardId,
  cardId,
  claimedBy,
  claimedBySessionId,
  claimedByTokenId,
  leaseUntil,
  role,
  userId,
  readOnly = false,
  onReleased,
}: {
  boardId: string;
  cardId: string;
  claimedBy?: string;
  claimedBySessionId?: string;
  claimedByTokenId?: string;
  /** Unix ms; absent on a malformed legacy claim, rendered as unknown. */
  leaseUntil?: number;
  role: BoardRole | undefined;
  userId: string | null | undefined;
  readOnly?: boolean;
  /** Focus target after a confirmed release (the pill itself unmounts). */
  onReleased?: () => void;
}) {
  const { t, lang } = useI18n();
  const hour12 = useHour12();
  const { releaseCardClaim } = useBoardActions();
  const members = useBoardMembersList(boardId);
  const [confirm, setConfirm] = useState(false);
  const releaseButtonRef = useRef<HTMLButtonElement>(null);
  const confirmed = useRef(false);
  // Freeze the clock for this render; the pill is reopened with the card, and
  // an expiry that lapses while the dialog is open can wait for the next open.
  const [mountedAt] = useState(() => Date.now());

  if (claimedBy === undefined) return null;

  const member = members.find((entry) => entry.userId === claimedBy);
  const name = member
    ? userLabel(member.displayName, member.email)
    : t("card.claim.unknownHolder", { id: claimedBy });
  const expired = leaseUntil !== undefined && leaseUntil <= mountedAt;
  const date =
    leaseUntil !== undefined
      ? formatDate(leaseUntil, lang, hour12)
      : t("card.claim.unknownLease");
  const canRelease = canReleaseCardClaim({
    role,
    userId,
    claimedBy,
    readOnly,
  });
  const releaseLabel = expired
    ? t("card.claim.clearExpired")
    : t("card.claim.release");

  return (
    <>
      <div
        className={
          expired
            ? "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-ui-label text-muted-foreground"
            : "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-ui-label text-foreground"
        }
        data-testid="card-claim"
      >
        <LockKeyhole
          className={
            expired
              ? "h-3.5 w-3.5 shrink-0 text-muted-foreground"
              : "h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          }
          aria-hidden="true"
        />
        {localTransport ? (
          <AgentClaimLabel
            key={JSON.stringify([
              boardId,
              claimedBySessionId,
              claimedByTokenId,
            ])}
            boardId={boardId}
            sessionId={claimedBySessionId}
            tokenId={claimedByTokenId}
            expired={expired}
          />
        ) : (
          <span
            className="min-w-0 break-words font-medium [overflow-wrap:anywhere]"
            title={name}
          >
            {t("card.claim.claimedBy", { name })}
          </span>
        )}
        <span aria-hidden="true" className="text-muted-foreground/60">
          ·
        </span>
        <span className="min-w-0 break-words text-muted-foreground [overflow-wrap:anywhere]">
          {leaseUntil !== undefined ? (
            <time dateTime={new Date(leaseUntil).toISOString()}>
              {expired
                ? t("card.claim.expired", { date })
                : t("card.claim.until", { date })}
            </time>
          ) : (
            date
          )}
        </span>
        {canRelease ? (
          <Button
            ref={releaseButtonRef}
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto h-7 shrink-0 px-2 text-ui-label max-lg:h-11 no-hover:min-h-11"
            data-testid="card-claim-release"
            onClick={() => setConfirm(true)}
          >
            {releaseLabel}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        onClosed={() => {
          if (confirmed.current) {
            onReleased?.();
          } else {
            releaseButtonRef.current?.focus();
          }
          confirmed.current = false;
        }}
        title={
          expired
            ? t("card.claim.clearExpiredTitle")
            : t("card.claim.releaseTitle")
        }
        description={
          expired
            ? t("card.claim.clearExpiredDescription", { date })
            : t("card.claim.releaseDescription", { name })
        }
        confirmLabel={releaseLabel}
        onConfirm={() => {
          confirmed.current = true;
          releaseCardClaim(cardId);
        }}
      />
    </>
  );
}

/** An agent acts as the profile owner. Resolve only its own session on demand. */
function AgentClaimLabel({
  boardId,
  sessionId,
  tokenId,
  expired,
}: {
  boardId: string;
  expired: boolean;
  sessionId?: string;
  tokenId?: string;
}) {
  const { t } = useI18n();
  const [name, setName] = useState<string>();
  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    void api
      .getAgentSession(boardId, sessionId)
      .then((session) => {
        if (
          !active ||
          session.id !== sessionId ||
          session.boardId !== boardId ||
          (tokenId && session.apiTokenId !== tokenId)
        )
          return;
        const label =
          session.name?.trim() ||
          session.clientName?.trim() ||
          session.tokenName?.trim();
        if (label && label !== sessionId && label !== session.apiTokenId)
          setName(label);
      })
      .catch(() => {
        // The session may have expired or be unavailable. Keep the generic label.
      });
    return () => {
      active = false;
    };
  }, [boardId, sessionId, tokenId]);
  return (
    <span className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">
      {expired || (!tokenId && !sessionId)
        ? name
          ? t("desktop.pastClaim", { name })
          : t("desktop.reservation")
        : name
          ? t("desktop.sessionClaim", { name })
          : t("desktop.agentClaim")}
    </span>
  );
}
