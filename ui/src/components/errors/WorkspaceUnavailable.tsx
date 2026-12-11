import { RotateCcw, Wrench } from "lucide-react";

import { ServiceFallback } from "@/components/errors/ServiceFallback";
import type { FailureDiagnostics } from "@/utils/failure-diagnostics";
import { useI18n } from "@/i18n";

export function WorkspaceUnavailable({
  reason,
  onRetry,
  failure = { kind: "api" },
}: {
  reason: "maintenance" | "boards";
  onRetry: () => void;
  failure?: FailureDiagnostics;
}) {
  const { t } = useI18n();
  const maintenance = reason === "maintenance";

  return (
    <ServiceFallback
      appearance={`service-fallback-${reason}`}
      title={t(maintenance ? "sync.maintenanceTitle" : "sync.loadFailed")}
      hint={t(maintenance ? "sync.maintenanceHint" : "sync.loadFailedHint")}
      testId={maintenance ? "maintenance-screen" : "boards-unavailable"}
      retryTestId="sync-retry"
      onRetry={onRetry}
      failure={failure}
      illustration={
        <div className="service-fallback-board-art" aria-hidden="true">
          <div className="service-fallback-board-outline" />
          <div className="service-fallback-board-preview">
            <span />
            <span />
            <span />
          </div>
          <div className="service-fallback-board-signal">
            {maintenance ? <Wrench /> : <RotateCcw />}
          </div>
        </div>
      }
    />
  );
}
