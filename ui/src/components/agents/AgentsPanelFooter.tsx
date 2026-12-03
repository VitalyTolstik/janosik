import { KeyRound } from "lucide-react";

import { useI18n } from "@/i18n";

/**
 * RP-06: the global agents panel keeps the current board visible behind it, so
 * the API-key entry stays in the panel chrome instead of disappearing with the
 * old full-page rail.
 */
export function AgentsPanelFooter() {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-testid="agents-panel-api-keys"
      onClick={() => window.dispatchEvent(new Event("janosik:open-api-keys"))}
      className="inline-flex min-h-11 items-center gap-1.5 text-ui-label font-semibold text-foreground hover:underline"
    >
      <KeyRound className="h-3.5 w-3.5" aria-hidden />
      {t("agents.shell.apiKeys")}
    </button>
  );
}
