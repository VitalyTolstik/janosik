import type { UserTokenDto } from "@janosik/shared";
import { CirclePause, CirclePlay, Copy, KeyRound, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/api/client";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { useBoard } from "@/store/BoardContext";
import { copyText } from "@/utils/clipboard";
import { desktopMcpUrl } from "../transport";
import { KeyDialog } from "./KeyDialog";
import { KeyRow } from "./KeyRow";
import { live, type KeyAction } from "./key-model";

function Endpoint({ url }: { url: string }) {
  const { t } = useI18n();
  const toast = useToast();
  async function copy() {
    if (await copyText(url)) toast.success(t("desktop.keys.urlCopied"));
    else toast.error(t("desktop.keys.urlCopyError"));
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-muted/40 py-1 pl-4 pr-1 text-ui-label">
      <span className="font-medium">{t("desktop.keys.endpoint")}</span>
      <code className="select-all break-all font-mono">{url}</code>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="ml-auto max-lg:size-11"
        aria-label={t("desktop.keys.copyUrl")}
        title={t("desktop.keys.copyUrl")}
        onClick={() => void copy()}
      >
        <Copy aria-hidden />
      </Button>
    </div>
  );
}

export function DesktopKeys() {
  const { t } = useI18n();
  const { boards } = useBoard();
  const toast = useToast();
  const url = desktopMcpUrl();
  const [tokens, setTokens] = useState<UserTokenDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [dialog, setDialog] = useState<{
    id: number;
    action: KeyAction;
  } | null>(null);
  const lastDialog = useRef(0);
  const [now, setNow] = useState(Date.now);
  const heading = useRef<HTMLHeadingElement>(null);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++request.current;
    setBusy(true);
    try {
      const list = await api.listTokens();
      if (current !== request.current) return;
      setTokens(list);
      setFailed(false);
      setNow(Date.now());
    } catch {
      if (current === request.current) setFailed(true);
    } finally {
      if (current === request.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
    };
  }, [refresh]);

  // Expiry removes actions even if this view stays open overnight.
  useEffect(() => {
    let next = Infinity;
    for (const token of tokens ?? []) {
      if (live(token, now) && token.expiresAt !== null)
        next = Math.min(next, token.expiresAt);
    }
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(next - Date.now(), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [tokens, now]);

  function openDialog(action: KeyAction) {
    // Radix returns focus asynchronously. A new action can already be open
    // when the previous dialog's close callback runs.
    setDialog({ id: ++lastDialog.current, action });
  }

  async function togglePause(token?: UserTokenDto, resumeGroup = false) {
    if (busy) return;
    setBusy(true);
    try {
      if (token) {
        if (token.individualPausedAt !== null) await api.resumeToken(token.id);
        else await api.pauseToken(token.id);
      } else if (resumeGroup) await api.resumeAllTokens();
      else await api.pauseAllTokens();
    } catch {
      toast.error(t("desktop.keys.unknown"));
    } finally {
      await refresh();
    }
  }

  const current = tokens?.filter((token) => live(token, now)) ?? [];
  const groupPaused = current.some((token) => token.stopAllPausedAt !== null);
  const canPause = current.some((token) => token.stopAllPausedAt === null);
  const titles = new Map(boards.map((board) => [board.id, board.title]));
  return (
    <main
      className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background"
      data-testid="desktop-keys"
    >
      <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-8 sm:py-10">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-[1_1_21rem] space-y-1.5">
            <h1
              className="text-xl font-semibold tracking-tight focus:outline-none"
              tabIndex={-1}
              ref={heading}
            >
              {t("agents.title")}
            </h1>
            <p className="max-w-xl text-ui-body text-muted-foreground">
              {t("desktop.keys.intro")}
            </p>
          </div>
          <Button
            type="button"
            data-testid="desktop-key-create"
            disabled={busy || failed || !boards.length}
            className="max-lg:min-h-11"
            onClick={() => openDialog({ kind: "create" })}
          >
            <Plus aria-hidden />
            {t("account.tokens.create")}
          </Button>
        </header>
        {url && <Endpoint url={url} />}
        <section aria-labelledby="desktop-key-list" aria-busy={busy}>
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
            <h2
              className="flex items-center gap-2 text-ui-heading font-semibold"
              id="desktop-key-list"
            >
              <KeyRound className="size-4 text-muted-foreground" aria-hidden />{" "}
              {t("account.tokens.title")}
            </h2>
            {!failed && current.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {canPause && (
                  <Button
                    variant="outline"
                    type="button"
                    size="sm"
                    className="max-lg:min-h-11"
                    disabled={busy}
                    onClick={() => void togglePause()}
                    data-testid="desktop-keys-pause"
                  >
                    <CirclePause aria-hidden />
                    {t("desktop.keys.pause")}
                  </Button>
                )}
                {groupPaused && (
                  <Button
                    variant="outline"
                    type="button"
                    size="sm"
                    className="max-lg:min-h-11"
                    disabled={busy}
                    onClick={() => void togglePause(undefined, true)}
                    data-testid="desktop-keys-resume"
                  >
                    <CirclePlay aria-hidden />
                    {t("desktop.keys.resume")}
                  </Button>
                )}
              </div>
            )}
          </div>
          {failed ? (
            <div
              className="flex flex-wrap items-center gap-3 text-ui-body"
              role="alert"
            >
              {t("account.tokens.loadError")}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void refresh()}
              >
                {t("sync.retry")}
              </Button>
            </div>
          ) : !tokens ? (
            <p className="text-ui-body text-muted-foreground" role="status">
              {t("account.tokens.loading")}
            </p>
          ) : !tokens.length ? (
            <p className="rounded-lg border border-dashed py-10 text-center text-ui-body text-muted-foreground">
              {t(boards.length ? "account.tokens.empty" : "desktop.empty")}
            </p>
          ) : (
            <>
              {current.length > 0 && (
                <p className="pb-3 text-ui-label text-muted-foreground">
                  {t("desktop.keys.pauses")}
                </p>
              )}
              <ul className="divide-y border-y">
                {tokens.map((token) => (
                  <KeyRow
                    key={token.id}
                    token={token}
                    busy={busy}
                    now={now}
                    boardName={
                      token.boardId === null
                        ? t("account.tokens.boardAll")
                        : (titles.get(token.boardId) ??
                          t("desktop.keys.unavailableBoard"))
                    }
                    onOpen={openDialog}
                    onPause={() => void togglePause(token)}
                  />
                ))}
              </ul>
            </>
          )}
        </section>
      </div>
      {dialog && (
        <KeyDialog
          key={dialog.id}
          action={dialog.action}
          groupPaused={groupPaused}
          refresh={refresh}
          onDismiss={(restoreFocus) => {
            if (dialog.id !== lastDialog.current) return false;
            setDialog(null);
            if (restoreFocus) heading.current?.focus();
            return true;
          }}
        />
      )}
    </main>
  );
}
