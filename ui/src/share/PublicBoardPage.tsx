import { SupportCode } from "@/components/errors/SupportDiagnostics";
import {
  failureDiagnostics,
  failureRequestId,
  timeoutDiagnostics,
  unavailableDiagnostics,
  type FailureDiagnostics,
} from "@/utils/failure-diagnostics";
import { BoardWorkspace } from "@/components/workspace/BoardWorkspace";
import { useEffect, useMemo, useRef, useState } from "react";
import { Lock } from "lucide-react";
import { useParams, useSearchParams } from "react-router-dom";

import type {
  Board,
  BoardMemberDto,
  CommandSseEvent,
  PublicBoardDto,
} from "@janosik/shared";
import { boardReducer } from "@janosik/shared";
import { ApiError } from "@/api/client";
import { BoardTitle } from "@/components/board/BoardTitle";
import { UserProfileProvider } from "@/components/board/UserProfileDialog";
import { BrandMark } from "@/components/BrandMark";
import { DndBoard } from "@/components/board/DndBoard";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import { WorkspaceUnavailable } from "@/components/errors/WorkspaceUnavailable";
import { useI18n } from "@/i18n";
import { ShareBoardProvider } from "@/store/BoardContext";
import { BoardRealtime } from "@/store/realtime";
import { PublicCardDialog } from "@/share/PublicCardDialog";
import { PublicBoardSkeleton } from "@/share/PublicBoardSkeleton";
import { ShareUnavailable } from "@/share/ShareUnavailable";
import {
  fetchPublicBoard,
  openPublicEvents,
  publicOgUrl,
} from "@/share/share-api";

type PageStatus =
  "loading" | "ready" | "gone" | "missing" | "error" | "maintenance";

export function PublicShareNotFound() {
  return (
    <main className="flex min-h-dvh flex-col justify-center bg-background text-foreground">
      <ShareUnavailable variant="missing" />
    </main>
  );
}

/**
 * The page state for a refused request: `410` — the board behind a live link
 * is gone; `404`/`403` — the link itself is no longer available (revoked,
 * expired, sharing switched off); anything else is a retryable failure.
 */
function refusedStatus(code: number | undefined): "gone" | "missing" | "error" {
  if (code === 410) return "gone";
  if (code === 404 || code === 403) return "missing";
  return "error";
}

/**
 * The public read-only board page (TASK-58, §7.9): `/s/:token`.
 *
 * Mounted outside the auth shell, it holds the whole read-only contour — no
 * session, no writes. A snapshot renders its frozen `board`; a live share
 * follows the board over SSE and re-reduces incoming commands, so a demo
 * swarm is visible move-by-move. `?embed=1` drops the chrome for an iframe.
 */
export function PublicBoardPage() {
  const { token = "" } = useParams();
  return <PublicBoardContent key={token} token={token} />;
}

function PublicBoardContent({ token }: { token: string }) {
  const [params] = useSearchParams();
  const embed = params.get("embed") === "1";
  const { t } = useI18n();

  const [dto, setDto] = useState<PublicBoardDto | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [status, setStatus] = useState<PageStatus>("loading");
  const [failure, setFailure] = useState<FailureDiagnostics>();
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [reconnecting, setReconnecting] = useState(false);
  const [streamRequestId, setStreamRequestId] = useState<string>();
  // A live update or resync can remove the open card. Close its workspace
  // panel as part of the same render so the mobile board stays interactive.
  if (
    status === "ready" &&
    board !== null &&
    openCardId !== null &&
    board.cards[openCardId] === undefined
  ) {
    setOpenCardId(null);
  }
  // Focus return for the public card panel (U-04): remember the read-only
  // card face that opened it, then restore after the host state closes it.
  const cardOpenerRef = useRef<HTMLElement | null>(null);
  const cardWasOpenRef = useRef(false);
  const openCard = (cardId: string) => {
    const active = document.activeElement;
    cardOpenerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    setOpenCardId(cardId);
  };
  useEffect(() => {
    if (openCardId !== null) {
      cardWasOpenRef.current = true;
      return;
    }
    if (!cardWasOpenRef.current) return;
    cardWasOpenRef.current = false;
    const opener = cardOpenerRef.current;
    const timer = window.setTimeout(() => {
      // On desktop, a live deletion can close the panel while the reader is
      // using another control on the board. Only recover focus if it was lost.
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected) return;
      const target =
        opener?.isConnected === true
          ? opener
          : document.querySelector<HTMLElement>(
              '[data-testid="public-board-main"]',
            );
      target?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [openCardId]);

  // Load the payload once per token (and again on a manual retry).
  useEffect(() => {
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset before the token's payload is fetched
    setStatus("loading");
    const deadline = window.setTimeout(() => {
      controller.abort();
      setFailure(timeoutDiagnostics());
      setStatus("error");
    }, 10_000);
    fetchPublicBoard(token, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setDto(data);
        setBoard(data.board);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setFailure(unavailableDiagnostics(error));
        setStatus(
          error instanceof ApiError && error.maintenance
            ? "maintenance"
            : refusedStatus(
                error instanceof ApiError ? error.status : undefined,
              ),
        );
      })
      .finally(() => window.clearTimeout(deadline));
    return () => {
      window.clearTimeout(deadline);
      controller.abort();
    };
  }, [token, reloadKey]);

  // Sanitized roster in the shape the board components expect (email never
  // exists on the public contour — an empty string is never rendered).
  const members = useMemo<BoardMemberDto[]>(
    () =>
      (dto?.members ?? []).map((member) => ({
        userId: member.id,
        displayName: member.displayName,
        email: "",
        role: "VIEWER" as const,
        expiresAt: null,
        avatarColor: member.avatarColor,
        avatarPath: member.avatarPath,
      })),
    [dto?.members],
  );

  // Live mode: follow the board's commands, read-only.
  const baselineRef = useRef(0);
  useEffect(() => {
    if (status !== "ready" || dto === null || dto.mode !== "live") return;
    baselineRef.current = dto.seq ?? 0;
    const controller = new AbortController();
    const apply = (event: CommandSseEvent): void => {
      if (event.seq <= baselineRef.current) return;
      baselineRef.current = event.seq;
      setBoard((prev) => {
        if (prev === null) return prev;
        const next = boardReducer([prev], event.action);
        return next[0] ?? prev;
      });
    };
    // A `resync` frame: the server could not replay the whole gap since our
    // baseline (the catch-up was truncated), so only a fresh payload brings
    // the board up to date. Commands arriving meanwhile are held and applied
    // on top of it (the baseline check drops what it already covers).
    let held: CommandSseEvent[] | null = null;
    const resync = async (): Promise<void> => {
      if (held !== null) return;
      held = [];
      try {
        const data = await fetchPublicBoard(token, controller.signal);
        if (controller.signal.aborted) return;
        baselineRef.current = data.seq ?? baselineRef.current;
        setBoard(data.board);
      } catch (error) {
        if (controller.signal.aborted) return;
        // The link died in between: the same dead-end as a failed load. A
        // transient failure keeps the live board and its stream going.
        const status = refusedStatus((error as { status?: number }).status);
        if (status === "gone" || status === "missing") {
          setFailure(failureDiagnostics(error));
          setStatus(status);
        }
      } finally {
        const pending = held ?? [];
        held = null;
        if (!controller.signal.aborted) pending.forEach(apply);
      }
    };
    const connection = new BoardRealtime({
      open: async (_boardId, since, signal) => {
        try {
          return await openPublicEvents(token, since, signal);
        } catch (error) {
          if (!signal.aborted) {
            setStreamRequestId(failureRequestId(error));
            setReconnecting(true);
          }
          throw error;
        }
      },
      onConnected: () => {
        setReconnecting(false);
        setStreamRequestId(undefined);
      },
      onDisconnected: () => {
        if (!controller.signal.aborted) setReconnecting(true);
      },
      onEvent: (event) => {
        if (event.type === "resync") {
          void resync();
          return;
        }
        if (event.type !== "command") return;
        if (held !== null) held.push(event);
        else apply(event);
      },
      getSince: () => baselineRef.current,
      // TASK-104: a revoked/expired live share (the server ends the stream,
      // the reconnect is refused) or a deleted board must not leave the page
      // silently frozen — drop to the same "unavailable" state as a failed
      // initial load.
      onFatal: (_boardId, status, error) => {
        setFailure(failureDiagnostics(error));
        setStatus(refusedStatus(status));
      },
    });
    connection.watch(dto.board.id);
    return () => {
      controller.abort();
      connection.stop();
    };
  }, [dto, status, token]);

  // Meta: title + the messenger preview tags. Client-side only (the API
  // origin owns the OG image); noindex so a link is never crawled.
  useEffect(() => {
    if (board === null) return;
    const previous = document.title;
    document.title = `${board.title} — Janosik`;
    const image = new URL(publicOgUrl(token), window.location.origin).href;
    const metas: Array<[string, string, string]> = [
      ["name", "robots", "noindex, nofollow"],
      ["property", "og:title", board.title],
      ["property", "og:type", "website"],
      ["property", "og:image", image],
      ["property", "og:description", t("share.public.description")],
      ["name", "twitter:card", "summary_large_image"],
    ];
    const created: HTMLMetaElement[] = [];
    for (const [attr, key, content] of metas) {
      let el = document.head.querySelector<HTMLMetaElement>(
        `meta[${attr}="${key}"]`,
      );
      if (el === null) {
        el = document.createElement("meta");
        el.setAttribute(attr, key);
        document.head.appendChild(el);
        created.push(el);
      }
      el.setAttribute("content", content);
    }
    return () => {
      document.title = previous;
      for (const el of created) el.remove();
    };
  }, [board, token, t]);

  if (status === "maintenance") {
    return (
      <div className="flex min-h-dvh flex-col bg-background text-foreground">
        <WorkspaceUnavailable
          reason="maintenance"
          failure={failure}
          onRetry={() => setReloadKey((key) => key + 1)}
        />
      </div>
    );
  }

  if (status !== "ready" || dto === null || board === null) {
    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-background pb-[env(safe-area-inset-bottom)] text-foreground">
        {!embed ? <PublicHeaderChrome /> : null}
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {status === "loading" ? (
            <PublicBoardSkeleton />
          ) : (
            <ShareUnavailable
              failure={failure}
              variant={
                status === "gone"
                  ? "gone"
                  : status === "missing"
                    ? "missing"
                    : "error"
              }
              onRetry={() => setReloadKey((key) => key + 1)}
            />
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background pb-[env(safe-area-inset-bottom)] text-foreground">
      {dto.mode === "live" && reconnecting ? (
        <RecoveryNotice
          className="mx-3 my-2"
          kind="connection"
          testId="public-share-reconnecting"
          title={t("recovery.livePaused")}
          detail={t("recovery.liveHint")}
        >
          <SupportCode requestId={streamRequestId} />
        </RecoveryNotice>
      ) : null}
      <ShareBoardProvider board={board} members={members}>
        <BoardWorkspace
          chrome={!embed ? <PublicHeader mode={dto.mode} /> : null}
          routeKey={openCardId ?? ""}
          routePanel={
            openCardId === null
              ? undefined
              : {
                  id: "public-card",
                  close: (restoreFocus) => {
                    if (!restoreFocus) cardWasOpenRef.current = false;
                    setOpenCardId(null);
                  },
                }
          }
        >
          <main
            data-testid="public-board-main"
            tabIndex={-1}
            className="flex min-h-0 flex-1 flex-col outline-none"
          >
            <DndBoard readOnly onCardClick={openCard} />
            {openCardId !== null ? (
              <UserProfileProvider boardId={board.id} publicView>
                <PublicCardDialog
                  token={token}
                  board={board}
                  members={members}
                  cardId={openCardId}
                  includeComments={dto.includeComments}
                  includeAttachments={dto.includeAttachments}
                />
              </UserProfileProvider>
            ) : null}
          </main>
        </BoardWorkspace>
      </ShareBoardProvider>
    </div>
  );
}

/**
 * The app header, read-only (TASK-58): the exact same shell as
 * `components/Header` — brand mark, gradient band, the board title rendered
 * by `BoardTitle` (which draws the VIEWER heading when the role is VIEWER,
 * as it is on the public contour) — plus a "read-only" badge in place of the
 * editing controls, which the public route must not offer.
 */
function PublicHeader({ mode }: { mode?: "snapshot" | "live" }) {
  const { t } = useI18n();
  return (
    <header className="sticky top-0 z-40 flex h-[calc(3.5rem_+_env(safe-area-inset-top))] shrink-0 items-center justify-between border-b bg-background/80 bg-gradient-to-br from-primary/15 via-secondary/10 to-transparent pt-[env(safe-area-inset-top)] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] backdrop-blur-md sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]">
      <div className="flex items-center gap-2 sm:gap-3">
        <div className="group flex items-center gap-1.5">
          <BrandMark />
          <BoardTitle />
        </div>
      </div>
      <div className="flex items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-1 text-ui-label text-muted-foreground">
        <Lock className="h-3.5 w-3.5" aria-hidden />
        <span>
          {mode === "live"
            ? t("share.public.badgeLive")
            : t("share.public.badge")}
        </span>
      </div>
    </header>
  );
}

/** The same chrome without a title — shown before the payload (no provider). */
function PublicHeaderChrome() {
  const { t } = useI18n();
  return (
    <header className="sticky top-0 z-40 flex h-[calc(3.5rem_+_env(safe-area-inset-top))] shrink-0 items-center justify-between border-b bg-background/80 bg-gradient-to-br from-primary/15 via-secondary/10 to-transparent pt-[env(safe-area-inset-top)] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] backdrop-blur-md sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]">
      <div className="group flex items-center gap-1.5">
        <BrandMark />
      </div>
      <div className="flex items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-1 text-ui-label text-muted-foreground">
        <Lock className="h-3.5 w-3.5" aria-hidden />
        <span>{t("share.public.badge")}</span>
      </div>
    </header>
  );
}
