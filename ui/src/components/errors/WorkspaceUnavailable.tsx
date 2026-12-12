import { RotateCcw, Wrench } from "lucide-react";

import { ServiceFallback } from "@/components/errors/ServiceFallback";
import { useI18n } from "@/i18n";

export function WorkspaceUnavailable({
  reason,
  onRetry,
}: {
  reason: "maintenance" | "boards";
  onRetry: () => void;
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
