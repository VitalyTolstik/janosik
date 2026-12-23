import { MonitorCog } from "lucide-react";
import { useEffect, useState } from "react";

import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { localTransport } from "@/utils/transport-readiness";
import { controlCopy } from "./control-copy";
import {
  lifecycle,
  Recovery,
  type DesktopStatus,
  type Draft,
  type Goal,
  type NativeEvent,
} from "./lifecycle";
import { setNotifications, type Invoke } from "./notifications";

interface Host {
  invoke: Invoke;
  recovery: Recovery;
  status: DesktopStatus;
}

export function DesktopControls() {
  const { lang } = useI18n();
  const copy = controlCopy[lang];
  const toast = useToast();
  const [host, setHost] = useState<Host>();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<Goal>();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [saving, setSaving] = useState(false);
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
        if (active) toast.error(copy.failure);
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
          if (ok) toast.success(copy.paused);
          else toast.error(copy.pauseFailed);
        },
      );
      disconnect = connection.dispose;
      const events = new Channel<NativeEvent>();
      events.onmessage = (event) => {
        if (active) void connection.handle(event);
      };
      const status = await invoke<DesktopStatus>("desktop_listen", { events });
      if (!active) return;
      setHost({ invoke, recovery, status });
      const prior = await recovery.load();
      if (active && prior.length) {
        setDrafts(prior);
        setOpen(true);
      }
    }
    void attach().catch(() => {
      if (active) toast.error(copy.failure);
    });
    return () => {
      active = false;
      disconnect?.();
    };
  }, [copy, toast]);

  if (!host) return null;
  const { invoke, recovery, status } = host;

  async function toggle(key: "notifications" | "background", enabled: boolean) {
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
      }
      setHost({ invoke, recovery, status: { ...status, [key]: enabled } });
    } catch {
      toast.error(copy.failure);
    } finally {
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
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          className="size-8"
          size="icon"
          variant="ghost"
          title={copy.settings}
          aria-label={copy.settings}
          data-testid="desktop-controls"
        >
          <MonitorCog aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="overflow-y-auto">
        <DialogTitle>{copy.settings}</DialogTitle>
        <DialogDescription className="flex items-center gap-2">
          <span aria-hidden className="size-2 rounded-full bg-emerald-500" />
          {copy.connected} · 127.0.0.1:{status.port}
        </DialogDescription>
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
        <fieldset disabled={saving} className="space-y-3 text-sm">
          {status.tray ? (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={status.background}
                onChange={(e) => void toggle("background", e.target.checked)}
              />
              {copy.background}
            </label>
          ) : (
            <p>{copy.fallback}</p>
          )}
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={status.notifications}
              onChange={(e) => void toggle("notifications", e.target.checked)}
            />
            {copy.notifications}
          </label>
          <p className="text-muted-foreground">{copy.private}</p>
          {denied && <p role="status">{copy.denied}</p>}
        </fieldset>
        {drafts.length > 0 && (
          <section className="space-y-2 border-t pt-3 text-sm">
            <h3 className="font-medium">{copy.recovery}</h3>
            <p>{copy.hint}</p>
            {drafts.map(({ field, cardId, text }) => (
              <div key={field + ":" + cardId}>
                <label className="block break-all">
                  {copy[field]} · {cardId}
                  <textarea
                    className="mt-1 block w-full rounded-md border bg-background p-2"
                    readOnly
                    rows={3}
                    value={text}
                    onFocus={(event) => event.target.select()}
                  />
                </label>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  onClick={() => {
                    recovery.record(
                      cardId,
                      field,
                      null,
                      field === "title" ? text.trim() : text,
                    );
                    setDrafts(recovery.list());
                  }}
                >
                  {copy.discard}
                </Button>
              </div>
            ))}
          </section>
        )}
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
      </DialogContent>
    </Dialog>
  );
}
