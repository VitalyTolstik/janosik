import { CloudOff, Timer, WifiOff } from "lucide-react";

import type { BootError } from "@/auth/AuthContext";
import { BoardShellSkeleton } from "@/components/board/BoardSkeleton";
import { BrandMark } from "@/components/BrandMark";
import { ServiceFallback } from "@/components/errors/ServiceFallback";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";

import "./boot-unavailable.css";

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
  title:
    | "auth.bootOffline"
    | "auth.bootServer"
    | "auth.bootTimeout"
    | "recovery.rateTitle";
  hint:
    | "auth.bootOfflineHint"
    | "auth.bootServerHint"
    | "auth.bootTimeoutHint"
    | "recovery.rateHint";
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
    Icon: Timer,
  },
  rateLimited: {
    title: "recovery.rateTitle",
    hint: "recovery.rateHint",
    Icon: Timer,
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
  requestId,
}: {
  reason: BootError;
  onRetry: () => void;
  requestId?: string;
}) {
  const { t } = useI18n();
  const copy = BOOT_COPY[reason];
  const Icon = copy.Icon;

  return (
    <ServiceFallback
      testId="app-boot-unavailable"
      retryTestId="app-boot-retry"
      title={t(copy.title)}
      hint={t(copy.hint)}
      onRetry={onRetry}
      failure={{
        kind:
          reason === "offline"
            ? "network"
            : reason === "timeout"
              ? "timeout"
              : "api",
        requestId,
      }}
      illustration={
        <div className="boot-unavailable-illustration" aria-hidden="true">
          <div className="boot-unavailable-lane boot-unavailable-lane-sent">
            <span />
            <span />
          </div>
          <div className="boot-unavailable-signal">
            <Icon />
          </div>
          <div className="boot-unavailable-lane boot-unavailable-lane-waiting">
            <span />
            <span />
          </div>
        </div>
      }
    />
  );
}
