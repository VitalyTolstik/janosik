import { CloudOff, RefreshCw, WifiOff } from "lucide-react";

import type { BootError } from "@/auth/AuthContext";
import { BoardShellSkeleton } from "@/components/board/BoardSkeleton";
import { BrandMark } from "@/components/BrandMark";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";

/**
 * The two boot placeholders shown while `POST /auth/refresh` is in flight.
 *
 * `app` reproduces the authenticated shell (header, filter row, columns and
 * cards) so a hard reload of a signed-in tab goes skeleton → board without a
 * spinner or a layout shift. `neutral` is the first-visit variant: it does
 * not draw board chrome before we know whether a session exists.
 *
 * Neither variant moves focus or exposes a control: the only live region is
 * the `role="status"` inside `SkeletonRegion`, and every bar is aria-hidden.
 */
export function AppBootSkeleton({ variant }: { variant: "app" | "neutral" }) {
  const { t } = useI18n();

  // The skeleton's own header/main are aria-hidden bars, so the accessible
  // page needs its landmark and one heading outside that hidden subtree.
  const accessibleName = <h1 className="sr-only">{t("auth.bootLoading")}</h1>;

  if (variant === "app") {
    return (
      <main
        data-testid="app-boot-skeleton"
        data-variant="app"
        className="flex h-screen flex-col overflow-hidden bg-background text-foreground"
      >
        {accessibleName}
        <BoardShellSkeleton
          label={t("common.loading")}
          testId="app-boot-skeleton-region"
        />
      </main>
    );
  }

  return (
    <main
      data-testid="app-boot-skeleton"
      data-variant="neutral"
      className="flex min-h-dvh flex-col bg-background text-foreground"
    >
      {accessibleName}
      <SkeletonRegion
        label={t("common.loading")}
        testId="app-boot-skeleton-region"
        className="flex flex-1 flex-col items-center justify-center p-6"
        contentClassName="flex w-full max-w-sm flex-col items-center gap-4"
        delayMs={100}
      >
        <BrandMark size="large" />
        <Skeleton width={176} height={20} />
        <Skeleton width={248} height={12} />
        <Skeleton width={208} height={12} />
      </SkeletonRegion>
    </main>
  );
}

interface BootCopy {
  title: "auth.bootOffline" | "auth.bootServer" | "auth.bootTimeout";
  hint: "auth.bootOfflineHint" | "auth.bootServerHint" | "auth.bootTimeoutHint";
  Icon: typeof WifiOff;
}

const BOOT_COPY: Record<BootError, BootCopy> = {
  offline: {
    title: "auth.bootOffline",
    hint: "auth.bootOfflineHint",
    Icon: WifiOff,
  },
  server: {
    title: "auth.bootServer",
    hint: "auth.bootServerHint",
    Icon: CloudOff,
  },
  timeout: {
    title: "auth.bootTimeout",
    hint: "auth.bootTimeoutHint",
    Icon: CloudOff,
  },
};

/**
 * A boot refresh that failed for a reason other than "no session": offline,
 * a 5xx, or the boot deadline. The text says what happened and offers a
 * reload, which starts a fresh request; the old one cannot be reused because
 * it is still the shared in-flight refresh. A 401 never reaches this screen —
 * it is a normal anonymous boot and goes to the sign-in page.
 */
export function BootUnavailable({
  reason,
  onRetry,
}: {
  reason: BootError;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const copy = BOOT_COPY[reason];
  const Icon = copy.Icon;

  return (
    <main
      data-testid="app-boot-unavailable"
      className="flex flex-1 items-center justify-center p-6"
    >
      <div className="flex w-full max-w-[360px] flex-col items-center gap-3 text-center">
        <span
          aria-hidden
          className="flex h-12 w-12 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground shadow-sm"
        >
          <Icon className="h-5 w-5" />
        </span>
        <h1 className="text-ui-title font-semibold text-foreground">
          {t(copy.title)}
        </h1>
        <p
          role="alert"
          className="text-ui-body leading-[1.55] text-muted-foreground"
        >
          {t(copy.hint)}
        </p>
        <button
          type="button"
          data-testid="app-boot-retry"
          onClick={onRetry}
          className="inline-flex h-9 items-center gap-2 rounded-lg bg-action-primary px-4 text-ui-body font-medium text-primary-foreground shadow-sm transition-colors hover:bg-[#1d4ed8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <RefreshCw className="h-4 w-4" aria-hidden />
          {t("sync.retry")}
        </button>
      </div>
    </main>
  );
}
