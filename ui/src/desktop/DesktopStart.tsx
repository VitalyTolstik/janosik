import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";

export function DesktopStart({ onRetry }: { onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-5 bg-background px-6 text-center text-foreground">
      <BrandMark size="large" />
      <h1 className="font-display text-3xl font-bold tracking-tight">
        Janosik Desktop
      </h1>
      <p className="max-w-sm text-sm text-muted-foreground" role="status">
        {t(onRetry ? "desktop.unavailable" : "desktop.starting")}
      </p>
      {onRetry && <Button onClick={onRetry}>{t("board.retryRead")}</Button>}
    </main>
  );
}
