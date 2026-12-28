import { CircleUserRound, MonitorCog } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useLocation } from "react-router-dom";
import { routes } from "@/routes";
import { useBoard } from "@/store/BoardContext";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { WorkspaceDialog } from "@/components/workspace/WorkspaceDialog";
import { useI18n } from "@/i18n";
import { localTransport } from "@/utils/transport-readiness";
import { controlCopy } from "./control-copy";
import { DesktopPreferences } from "./DesktopPreferences";
import {
  readTrayPreference,
  saveTrayPreference,
  useDesktopTheme,
} from "./use-desktop-theme";
import {
  lifecycle,
  Recovery,
  type DesktopStatus,
  type Draft,
  type Goal,
  type NativeEvent,
} from "./lifecycle";
import { setNotifications, type Invoke } from "./notifications";
import { DESKTOP_TOKEN_PAUSE_EVENT } from "./transport";

interface Host {
  invoke: Invoke;
  recovery: Recovery;
  status: DesktopStatus;
}

export function DesktopControls() {
  const { lang } = useI18n();
  const copy = controlCopy[lang];
  const display = useDesktopTheme();
  const messages = useRef(copy);
  useEffect(() => {
    messages.current = copy;
  }, [copy]);
  const toast = useToast();
  const { pathname } = useLocation();
  const { boards } = useBoard();
  // A local panel opened on the temporary home route would be dismissed
  // by the first board redirect, losing the recovery prompt on startup.
  const redirecting =
    pathname === routes.home && boards.some((board) => !board.archivedAt);
  const trigger = useRef<HTMLButtonElement>(null);
  const [host, setHost] = useState<Host>();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<Goal>();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [saving, setSaving] = useState(false);
  const pendingToggle = useRef(false);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    if (!localTransport || !("__TAURI_INTERNALS__" in window)) return;
    const local = localTransport;
    let active = true;
    let disconnect: (() => void) | undefined;
    async function attach() {
      const { invoke, Channel } = await import("@tauri-apps/api/core");
      if (!active) return;
      const recovery = new Recovery(invoke, () => {
        if (active) toast.error(messages.current.failure);
      });
      const connection = lifecycle(
        local,
        recovery,
        invoke,
        (goal) => {
          setFailed(goal);
          setDrafts(recovery.list());
          setOpen(true);
        },
        (ok) => {
          if (ok) {
            window.dispatchEvent(new Event(DESKTOP_TOKEN_PAUSE_EVENT));
            toast.success(messages.current.paused);
          } else toast.error(messages.current.pauseFailed);
        },
      );
      disconnect = connection.dispose;
      const events = new Channel<NativeEvent>();
      events.onmessage = (event) => {
        if (active) void connection.handle(event);
      };
      const status = await invoke<DesktopStatus>("desktop_listen", { events });
      if (!active) return;
      const saved = readTrayPreference();
      if (status.tray && saved !== null && saved !== status.background) {
        try {
          await invoke("desktop_action", {
            action: { type: "background", enabled: saved },
          });
          status.background = saved;
        } catch {
          if (active) toast.error(messages.current.failure);
        }
        if (!active) return;
      }
      setHost({ invoke, recovery, status });
      if (status.earlierDraftsRetained) {
        toast.error(messages.current.earlierDraftsRetained);
      }
      const prior = await recovery.load().catch(() => {
        if (active) toast.error(messages.current.unreadableCopy);
        return [];
      });
      if (active && prior.length) {
        setDrafts(prior);
        setOpen(true);
      }
    }
    void attach().catch(() => {
      if (active) toast.error(messages.current.failure);
    });
    return () => {
      active = false;
      disconnect?.();
    };
  }, [toast]);

  if (!host) return null;
  const { invoke, recovery, status } = host;

  async function toggle(key: "notifications" | "background", enabled: boolean) {
    if (pendingToggle.current) return;
    pendingToggle.current = true;
    setSaving(true);
    try {
      if (key === "notifications") {
        const ok = await setNotifications(invoke, enabled);
        setDenied(!ok);
        if (!ok) return;
      } else {
        await invoke("desktop_action", {
          action: { type: "background", enabled },
        });
        saveTrayPreference(enabled);
      }
      setHost({ invoke, recovery, status: { ...status, [key]: enabled } });
    } catch {
      toast.error(copy.failure);
    } finally {
      pendingToggle.current = false;
      setSaving(false);
    }
  }

  async function request(goal: Goal) {
    setOpen(false);
    setFailed(undefined);
    try {
      await invoke("desktop_action", { action: { type: "request", goal } });
    } catch {
      toast.error(copy.failure);
    }
  }

  return (
    <>
      <Button
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        type="button"
        className="size-8"
        size="icon"
        variant="ghost"
        title={copy.settings}
        aria-label={copy.settings}
        data-testid="desktop-controls"
      >
        <CircleUserRound aria-hidden className="!size-5" />
      </Button>
      <WorkspaceDialog
        open={open && !redirecting}
        onOpenChange={setOpen}
        title={copy.settings}
        testId="desktop-controls-panel"
        icon={CircleUserRound}
        returnFocusRef={trigger}
        contentClassName="flex min-w-0 flex-col gap-5"
      >
        {failed && (
          <div role="alert" className="rounded-md border p-3 text-sm">
            <p>{copy.failure}</p>
            <Button
              type="button"
              className="mt-2"
              size="sm"
              onClick={() => void request(failed)}
            >
              {copy.retry}
            </Button>
          </div>
        )}
        {drafts.length > 0 && (
          <section className="space-y-2 border-t pt-3 text-sm">
            <h3 className="font-medium">{copy.recovery}</h3>
            <p>{copy.hint}</p>
            {drafts.map((draft) => (
              <div
                key={JSON.stringify([
                  draft.field,
                  draft.cardId,
                  draft.field === "commentEdit" ? draft.commentId : null,
                ])}
              >
                <label className="block break-all">
                  {copy[draft.field]} · {draft.cardId}
                  {draft.field === "commentEdit"
                    ? ` · ${draft.commentId}`
                    : null}
                  <textarea
                    className="mt-1 block w-full rounded-md border bg-background p-2"
                    readOnly
                    rows={3}
                    value={draft.text}
                    onFocus={(event) => event.target.select()}
                  />
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-foreground"
                  onClick={() => {
                    if (draft.field === "commentEdit") {
                      recovery.commentEdits.clear(draft);
                    } else {
                      recovery.record(
                        draft.cardId,
                        draft.field,
                        null,
                        draft.field === "title"
                          ? draft.text.trim()
                          : draft.text,
                      );
                    }
                    setDrafts(recovery.list());
                  }}
                >
                  {copy.discard}
                </Button>
              </div>
            ))}
          </section>
        )}
        <DesktopPreferences {...display} />
        <section className="space-y-3">
          <h3 className="flex items-center gap-2 text-ui-heading font-semibold">
            <MonitorCog className="size-4 text-primary" aria-hidden />
            {copy.window}
          </h3>
          <div className="divide-y rounded-lg border bg-muted/30 px-4 text-ui-body">
            {status.tray ? (
              <label className="flex cursor-pointer items-center justify-between gap-4 py-3">
                {copy.background}
                <Switch
                  aria-label={copy.background}
                  aria-disabled={saving}
                  checked={status.background}
                  className="aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                  onCheckedChange={(enabled) =>
                    void toggle("background", enabled)
                  }
                />
              </label>
            ) : (
              <p className="py-3 text-muted-foreground">{copy.fallback}</p>
            )}
            <label className="flex cursor-pointer items-center justify-between gap-4 py-3">
              <span>
                {copy.notifications}
                <span className="mt-0.5 block text-ui-label text-muted-foreground">
                  {copy.private}
                </span>
              </span>
              <Switch
                aria-label={copy.notifications}
                aria-disabled={saving}
                checked={status.notifications}
                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                onCheckedChange={(enabled) =>
                  void toggle("notifications", enabled)
                }
              />
            </label>
            {denied && (
              <p role="status" className="py-3">
                {copy.denied}
              </p>
            )}
          </div>
        </section>
        <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => void request(status.tray ? "hide" : "minimize")}
          >
            {status.tray ? copy.hide : copy.minimize}
          </Button>
          <Button type="button" onClick={() => void request("quit")}>
            {copy.quit}
          </Button>
        </div>
      </WorkspaceDialog>
    </>
  );
}
