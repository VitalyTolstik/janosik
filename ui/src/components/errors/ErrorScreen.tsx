import { AlertCircle, ArrowLeft, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useRouteError } from "react-router-dom";
import {
  failureDiagnostics,
  type FailureDiagnostics,
} from "@/utils/failure-diagnostics";
import { recordBrowserIncident } from "@/utils/browser-diagnostics";
import { SupportDiagnostics } from "./SupportDiagnostics";

export function RouteErrorScreen() {
  const error = useRouteError();
  const [incident, setIncident] = useState<{
    error: unknown;
    requestId: string;
  }>();
  useEffect(() => {
    const failure = failureDiagnostics(error);
    if (failure.kind === "browser" && !failure.requestId) {
      const requestId = recordBrowserIncident("browser.route");
      if (requestId) queueMicrotask(() => setIncident({ error, requestId }));
    }
  }, [error]);
  const failure = failureDiagnostics(error);
  return (
    <ErrorScreen
      failure={{
        ...failure,
        requestId:
          failure.requestId ??
          (incident?.error === error ? incident?.requestId : undefined),
      }}
    />
  );
}

import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { reloadAfterRecovery } from "@/pwa/register-sw";
import { APP_BASE } from "@/utils/app-path";

export function ErrorScreen({
  recovery,
  confirmation,
  failure = { kind: "browser" },
}: {
  recovery?: ReactNode;
  confirmation?: ReactNode;
  failure?: FailureDiagnostics;
}) {
  const russian = document.documentElement.lang.toLowerCase().startsWith("ru");
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    titleRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <main
      data-testid="app-error-screen"
      className="relative grid min-h-dvh place-items-center overflow-hidden bg-background px-5 py-10 text-foreground sm:px-8"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_24%,color-mix(in_srgb,var(--primary)_15%,transparent),transparent_60%)]"
      />
      <section
        aria-labelledby={confirmation ? undefined : "app-error-title"}
        className="relative w-full max-w-[34rem] rounded-2xl border border-border bg-card p-5 shadow-xl sm:p-8"
      >
        <div className="flex items-center gap-2.5">
          <div className="group">
            <BrandMark />
          </div>
          <span className="text-ui-body font-bold tracking-tight">Janosik</span>
        </div>
        {confirmation ?? (
          <>
            <div
              aria-hidden="true"
              className="relative mt-5 grid h-32 grid-cols-3 gap-2.5 overflow-hidden rounded-xl border border-border bg-background/70 p-3 sm:h-36"
            >
              <div className="space-y-2 rounded-md border border-border/70 p-2">
                <div className="h-1 w-8 rounded-full bg-muted-foreground/30" />
                <div className="h-8 rounded border border-border bg-card" />
                <div className="h-5 rounded border border-border bg-card" />
              </div>
              <div className="rounded-md border border-dashed border-primary/40 bg-primary/5" />
              <div className="space-y-2 rounded-md border border-border/70 p-2">
                <div className="h-1 w-8 rounded-full bg-muted-foreground/30" />
                <div className="h-8 rounded border border-border bg-card" />
              </div>
              <div className="absolute left-1/2 top-1/2 flex h-14 w-[42%] -translate-x-1/2 -translate-y-1/2 -rotate-6 items-center gap-2 overflow-hidden rounded-lg border border-border bg-card px-3 shadow-lg">
                <div className="absolute inset-x-0 top-0 h-0.5 bg-primary" />
                <AlertCircle className="size-4 shrink-0 text-primary" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="h-1.5 w-3/4 rounded-full bg-muted-foreground/40" />
                  <div className="h-1 w-1/2 rounded-full bg-muted-foreground/25" />
                </div>
              </div>
            </div>
            <h1
              id="app-error-title"
              ref={titleRef}
              tabIndex={-1}
              className="mt-5 text-2xl font-bold tracking-tight outline-none"
            >
              {russian ? "Не удалось открыть экран" : "Something went wrong"}
            </h1>
            <p className="mt-2 text-ui-body leading-relaxed text-muted-foreground">
              {russian
                ? "Обновите страницу. Если ошибка повторится, откройте список досок."
                : "Reload this page. If the problem persists, open your boards."}
            </p>
            <div className="mt-5 flex flex-wrap gap-2.5">
              <Button className="min-h-11" onClick={reloadAfterRecovery}>
                <RotateCcw className="size-4" aria-hidden="true" />
                {russian ? "Обновить страницу" : "Reload page"}
              </Button>
              <Button asChild variant="outline" className="min-h-11">
                <a href={APP_BASE} referrerPolicy="no-referrer">
                  <ArrowLeft className="size-4" aria-hidden="true" />
                  {russian ? "К доскам" : "Go to boards"}
                </a>
              </Button>
            </div>
            <SupportDiagnostics failure={failure} />
            {recovery}
          </>
        )}
      </section>
    </main>
  );
}
