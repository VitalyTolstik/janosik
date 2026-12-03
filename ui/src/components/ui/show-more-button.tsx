import { RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * One append-page control for the inbox, Sessions and Runs. The parent owns
 * what a page means (a cursor request or a locally revealed slice), so the
 * label and visual treatment cannot drift between surfaces.
 */
export function ShowMoreButton({
  onClick,
  testId,
  loading = false,
  className,
}: {
  onClick: () => void;
  testId: string;
  loading?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={onClick}
      disabled={loading}
      aria-busy={loading}
      data-testid={testId}
      className={cn(
        "h-9 w-full gap-1.5 text-ui-label max-lg:min-h-11",
        className,
      )}
    >
      {loading ? (
        <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden />
      ) : null}
      {t("common.showMore")}
    </Button>
  );
}
