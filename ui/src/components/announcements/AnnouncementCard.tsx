import { AlertTriangle, Check, CircleX, Info, X } from "lucide-react";
import type { ReactNode } from "react";
import { isAnnouncementLink, type AnnouncementLevel } from "@janosik/shared";

import { cn } from "@/lib/utils";

/**
 * The announcement corner card, shared by the real bottom-right surface and
 * the master-panel preview. It owns no data flow: the surface and the editor
 * both pass resolved content, so the preview is literally the same card the
 * user will see.
 */
const TONE_STYLES: Record<
  AnnouncementLevel,
  { icon: ReactNode; surface: string; cta: string }
> = {
  info: {
    icon: <Info aria-hidden />,
    surface:
      "border-primary/25 bg-[color-mix(in_oklab,var(--primary)_7%,var(--card))]",
    cta: "text-primary",
  },
  warning: {
    icon: <AlertTriangle aria-hidden />,
    surface:
      "border-warning/30 bg-[color-mix(in_oklab,var(--warning)_7%,var(--card))]",
    cta: "text-(--warning-strong)",
  },
  danger: {
    icon: <CircleX aria-hidden />,
    surface:
      "border-danger/30 bg-[color-mix(in_oklab,var(--danger)_6%,var(--card))]",
    cta: "text-danger",
  },
  success: {
    icon: <Check aria-hidden />,
    surface:
      "border-success/30 bg-[color-mix(in_oklab,var(--success)_7%,var(--card))]",
    cta: "text-success",
  },
};

const TONE_ICON_CLASSES: Record<AnnouncementLevel, string> = {
  info: "bg-primary",
  warning: "bg-warning",
  danger: "bg-danger",
  success: "bg-success",
};

export interface AnnouncementCardProps {
  level: AnnouncementLevel;
  title: string;
  body: string;
  /** Language of the resolved title/body (announcement content). */
  contentLang?: string | null;
  /** Optional validated http(s) CTA; the link renders only when present. */
  linkUrl?: string | null;
  ctaLabel?: string;
  ctaTestId?: string;
  fallbackNotice?: ReactNode;
  /** Omit for the admin preview: the X stays visible but does nothing. */
  onDismiss?: () => void;
  dismissLabel?: string;
  dismissTestId?: string;
  testId?: string;
  className?: string;
}

export function AnnouncementCard({
  level,
  title,
  body,
  contentLang,
  linkUrl,
  ctaLabel,
  ctaTestId,
  fallbackNotice,
  onDismiss,
  dismissLabel,
  dismissTestId,
  testId,
  className,
}: AnnouncementCardProps) {
  // The backend casts a free-form DB string; an unknown legacy value must not
  // crash the whole announcement stack.
  const toneLevel: AnnouncementLevel = Object.hasOwn(TONE_STYLES, level)
    ? level
    : "info";
  const tone = TONE_STYLES[toneLevel];
  // Server data is re-validated at the DOM boundary: only absolute http(s)
  // links become an href, so javascript:/data:/relative values cannot execute.
  const ctaHref = isAnnouncementLink(linkUrl) ? linkUrl.trim() : null;
  const ctaLinkProps =
    ctaHref === null
      ? null
      : {
          href: ctaHref, // lgtm[js/xss-through-dom] absolute http(s) only, see isAnnouncementLink.
          target: "_blank",
          rel: "noopener noreferrer",
        };
  // Errors and warnings interrupt a screen reader; info/success are polite.
  const role =
    toneLevel === "danger" || toneLevel === "warning" ? "alert" : "status";
  return (
    <article
      data-testid={testId}
      data-tone={toneLevel}
      role={role}
      aria-live={role === "alert" ? "assertive" : "polite"}
      className={cn(
        "pointer-events-auto relative flex w-full items-start gap-3 rounded-2xl border p-3.5 pr-12 text-left shadow-lg shadow-black/10",
        tone.surface,
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full text-white shadow-sm [&>svg]:h-4 [&>svg]:w-4 [&>svg]:stroke-[2.6]",
          TONE_ICON_CLASSES[toneLevel],
        )}
      >
        {tone.icon}
      </span>

      <div className="min-w-0 flex-1">
        {fallbackNotice ? <div className="mb-1.5">{fallbackNotice}</div> : null}
        <h3
          lang={contentLang ?? undefined}
          className="text-ui-body font-semibold leading-snug tracking-tight text-foreground"
        >
          {title}
        </h3>
        <p
          lang={contentLang ?? undefined}
          className="mt-1 whitespace-pre-line break-words text-ui-label leading-relaxed text-muted-foreground"
        >
          {body}
        </p>
        {ctaLinkProps ? (
          <a
            {...ctaLinkProps}
            data-testid={ctaTestId}
            className={cn(
              "mt-2 inline-flex min-h-8 items-center text-ui-label font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card max-sm:min-h-11",
              tone.cta,
            )}
          >
            {ctaLabel}
          </a>
        ) : null}
      </div>

      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          data-testid={dismissTestId}
          className="absolute right-1.5 top-1.5 grid h-8 w-8 place-items-center rounded-lg text-muted-foreground/80 transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card max-lg:right-0 max-lg:top-0 max-lg:h-11 max-lg:w-11"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      ) : (
        // Admin preview: the X belongs to the visual, not to an editor action.
        <span
          aria-hidden
          data-testid="announcement-preview-close"
          className="absolute right-1.5 top-1.5 grid h-8 w-8 place-items-center rounded-lg text-muted-foreground/80"
        >
          <X className="h-4 w-4" aria-hidden />
        </span>
      )}
    </article>
  );
}
