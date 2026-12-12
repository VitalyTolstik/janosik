import { RefreshCw, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

import { SupportDiagnostics } from "./SupportDiagnostics";
import type { FailureDiagnostics } from "@/utils/failure-diagnostics";

import "./service-fallback.css";

export function ServiceFallback({
  title,
  hint,
  illustration,
  appearance,
  testId,
  retryTestId,
  onRetry,
  secondaryAction,
  actionLabel,
  actionIcon: ActionIcon = RefreshCw,
  failure,
}: {
  title: string;
  hint: string;
  illustration: ReactNode;
  appearance?: string;
  testId: string;
  retryTestId: string;
  onRetry: () => void;
  secondaryAction?: ReactNode;
  actionLabel?: string;
  actionIcon?: LucideIcon;
  failure?: FailureDiagnostics;
}) {
  const { t } = useI18n();

  return (
    <main
      data-testid={testId}
      className={cn(
        "service-fallback grid flex-1 place-items-center overflow-y-auto px-3 py-5 sm:px-8 sm:py-10",
        appearance,
      )}
    >
      <section className="service-fallback-panel w-full max-w-[43rem] overflow-hidden rounded-3xl border border-border bg-card">
        <div className="service-fallback-scene relative isolate grid place-items-center overflow-hidden border-b border-border">
          <div className="absolute start-4 top-4 z-10 flex items-center gap-2.5 sm:start-7 sm:top-6">
            <BrandMark />
            <span className="font-display text-ui-title font-bold tracking-tight">
              Janosik
            </span>
          </div>
          {illustration}
        </div>
        <div className="px-5 py-6 sm:px-8 sm:py-8">
          <h1 className="service-fallback-title font-display font-bold text-foreground">
            {title}
          </h1>
          <p
            role="alert"
            className="mt-2.5 max-w-[48ch] text-ui-body leading-relaxed text-muted-foreground"
          >
            {hint}
          </p>
          <div className="mt-5 flex flex-wrap gap-2.5">
            <Button
              type="button"
              data-testid={retryTestId}
              onClick={onRetry}
              className="h-11 w-full rounded-xl px-5 sm:w-auto"
            >
              <ActionIcon aria-hidden />
              {actionLabel ?? t("sync.retry")}
            </Button>
            {secondaryAction}
          </div>
          {failure ? <SupportDiagnostics failure={failure} /> : null}
        </div>
      </section>
    </main>
  );
}
