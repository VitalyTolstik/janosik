import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronUp, Globe2 } from "lucide-react";
import type { AnnouncementDto } from "@janosik/shared";
import { api, isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { AnnouncementCard } from "@/components/announcements/AnnouncementCard";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * The pre-server banner kept closed ids in one browser-global key. It is no
 * longer read: a dismissal is per user on the server now. The key is removed
 * once so a stale global list cannot be mistaken for this account's state.
 */
const LEGACY_DISMISS_KEY = "janosik.announcements.dismissed";

/** Inline Earlier is a 44 px button plus the 8 px shell gap. */
const EARLIER_BLOCK = 52;
/**
 * Show the inline control only when removing its own block still leaves a
 * useful 80 px scroll window. Below that, use an absolute compact handle that
 * does not change the stack's height.
 */
const EARLIER_INLINE_MIN = 80 + EARLIER_BLOCK;

/**
 * In-app announcements (TASK-62) — news/updates the master panel broadcasts
 * to everyone or a chosen segment. Shown as floating cards in the bottom-right
 * corner: no backdrop, no auto-hide, stacking upward from the corner. Read
 * state is per user on the server (`AnnouncementDismissal`), so a dismissal
 * survives a new device and never leaks to another account in the same
 * browser; editing an announcement bumps its version and shows it again.
 */
export function AnnouncementBanner() {
  const { status } = useAuth();
  const { t, lang } = useI18n();
  const [items, setItems] = useState<AnnouncementDto[]>([]);
  const [itemsLocale, setItemsLocale] = useState<string | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [showCompactEarlier, setShowCompactEarlier] = useState(false);
  // The layout effect measures after mount. Keep the last published values in
  // refs so an unchanged measurement is not a state update (which would also
  // run outside `act` in tests).
  const overflowingRef = useRef(false);
  const showEarlierRef = useRef(false);
  const showCompactEarlierRef = useRef(false);
  const stackRef = useRef<HTMLDivElement>(null);
  const earlierInteractionRef = useRef<() => void>(() => {});
  // Every load takes a sequence number. A response from an older language,
  // account or unmounted render is ignored instead of overwriting the current
  // banner (and the optimistic-restore path uses the same guard).
  const requestRef = useRef(0);
  // `load` is called from event handlers after a render; read the current
  // language from a ref so a failure refetch started under an old render
  // cannot write an old locale after the user switched languages.
  const langRef = useRef(lang);
  useEffect(() => {
    langRef.current = lang;
  }, [lang]);

  useEffect(() => {
    try {
      window.localStorage.removeItem(LEGACY_DISMISS_KEY);
    } catch {
      /* ignore unavailable storage */
    }
  }, []);

  const applyList = useCallback(
    (request: number, locale: string, list: AnnouncementDto[]): boolean => {
      if (request !== requestRef.current) return false;
      setItems(list);
      setItemsLocale(locale);
      return true;
    },
    [],
  );

  const load = useCallback(async (): Promise<"ok" | "failed" | "stale"> => {
    const locale = langRef.current;
    const request = ++requestRef.current;
    try {
      const list = await api.activeAnnouncements(locale);
      return applyList(request, locale, list) ? "ok" : "stale";
    } catch {
      return request === requestRef.current ? "failed" : "stale";
    }
  }, [applyList]);

  useEffect(() => {
    if (!isApiEnabled() || status !== "authenticated") return;
    const request = ++requestRef.current;
    api
      .activeAnnouncements(lang)
      .then((list) => {
        applyList(request, lang, list);
      })
      .catch(() => undefined);
    return () => {
      requestRef.current += 1;
    };
  }, [applyList, status, lang]);

  const visible = itemsLocale === lang ? items : [];

  // Cap the stack against the measured toast bottom and keep the newest card
  // pinned to the corner. When more cards do not fit, expose an explicit
  // "Earlier announcements" control instead of silently hiding the oldest
  // card. The scroll container itself stays click-through; cards receive the
  // pointer/wheel/touch events.
  useEffect(() => {
    const element = stackRef.current;
    if (element === null) return;
    let pinnedOnce = false;
    let wasAtBottom = true;
    let cancelled = false;
    let interactedAt = Number.NEGATIVE_INFINITY;
    const markInteraction = () => {
      interactedAt = performance.now();
      // Any explicit scroll intent stops automatic re-pinning, even when a
      // smooth scroll takes longer than the scroll-event detection window.
      wasAtBottom = false;
    };
    earlierInteractionRef.current = markInteraction;
    const measure = () => {
      const overflows = element.scrollHeight > element.clientHeight + 1;
      if (overflowingRef.current !== overflows) {
        overflowingRef.current = overflows;
        setOverflowing(overflows);
      }
      // The inline Earlier button takes its 52 px from this same stack. Recover
      // that height while it is mounted, otherwise the button would hide
      // itself and the ResizeObserver would oscillate in the 80–131 px range.
      const available =
        element.clientHeight + (showEarlierRef.current ? EARLIER_BLOCK : 0);
      const canShowEarlier = overflows && available >= EARLIER_INLINE_MIN;
      if (showEarlierRef.current !== canShowEarlier) {
        showEarlierRef.current = canShowEarlier;
        setShowEarlier(canShowEarlier);
      }
      // Below the inline threshold keep a compact, absolutely positioned
      // handle. It does not take layout from the stack, so 56–131 px windows
      // still have a discoverable, clickable Earlier affordance.
      const canShowCompact = overflows && !canShowEarlier;
      if (showCompactEarlierRef.current !== canShowCompact) {
        showCompactEarlierRef.current = canShowCompact;
        setShowCompactEarlier(canShowCompact);
      }
    };
    const pinToCorner = () => {
      const cards = element.querySelectorAll("article");
      const newest = cards[cards.length - 1];
      const newestHeight = newest?.getBoundingClientRect().height ?? 0;
      // On very short viewports the full card cannot fit; show its top
      // (title + X) rather than its bottom.
      element.scrollTop =
        newestHeight > element.clientHeight
          ? Math.max(0, element.scrollHeight - newestHeight)
          : element.scrollHeight;
      wasAtBottom = true;
    };
    const onScroll = () => {
      // Resize-induced scroll events must not be mistaken for the viewer
      // scrolling away; only a recent pointer/wheel/touch/key interaction
      // updates the remembered position.
      if (performance.now() - interactedAt < 500) {
        wasAtBottom =
          element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
      }
    };
    const update = () => {
      if (cancelled) return;
      const overflows = element.scrollHeight > element.clientHeight + 1;
      // The first layout after items/language changes must anchor the newest
      // card even if the tab is in the background (rAF is throttled there).
      // A later height change keeps the corner pinned only when the viewer was
      // already at the bottom; scrolling up is never snapped back.
      if ((!pinnedOnce && overflows) || (pinnedOnce && wasAtBottom)) {
        pinToCorner();
        pinnedOnce = true;
      }
      measure();
    };
    window.queueMicrotask(() => {
      if (!cancelled) update();
    });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", markInteraction, { passive: true });
    element.addEventListener("touchstart", markInteraction, { passive: true });
    element.addEventListener("pointerdown", markInteraction);
    element.addEventListener("keydown", markInteraction);
    return () => {
      cancelled = true;
      observer.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", markInteraction);
      element.removeEventListener("touchstart", markInteraction);
      element.removeEventListener("pointerdown", markInteraction);
      element.removeEventListener("keydown", markInteraction);
    };
  }, [items, itemsLocale, lang]);

  if (visible.length === 0) return null;

  const dismiss = (item: AnnouncementDto) => {
    const index = items.findIndex((entry) => entry.id === item.id);
    // Optimistic: the notice disappears immediately. The server remains the
    // source of truth; a failure refetches and, if that also fails, restores
    // the notice so a lost request never hides it for good.
    setItems((current) => current.filter((entry) => entry.id !== item.id));
    void api.dismissAnnouncement(item.id, item.version).catch(() => {
      void load().then((result) => {
        if (result !== "failed") return;
        setItems((current) => {
          if (current.some((entry) => entry.id === item.id)) return current;
          const next = [...current];
          const at = index >= 0 ? Math.min(index, next.length) : next.length;
          next.splice(at, 0, item);
          return next;
        });
      });
    });
  };

  const scrollToEarlier = () => {
    earlierInteractionRef.current();
    stackRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <div
      // `janosik-announcement-shell` caps the height against the measured
      // toast bottom and top chrome. The stack itself stays click-through:
      // cards are interactive, wheel/touch over a card scrolls the region.
      className="janosik-announcement-shell pointer-events-none fixed left-[max(1rem,env(safe-area-inset-left))] right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(1rem_+_env(safe-area-inset-bottom)_+_var(--janosik-bulk-bar-inset,0px))] z-[45] flex flex-col gap-2 sm:left-auto sm:w-[380px]"
      data-testid="announcement-banner"
    >
      {showEarlier ? (
        <button
          type="button"
          onClick={scrollToEarlier}
          data-testid="announcement-earlier"
          className="pointer-events-auto inline-flex min-h-11 items-center gap-1.5 self-end rounded-lg border border-border bg-card px-2.5 text-ui-meta font-medium text-muted-foreground shadow-sm transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronUp className="h-3.5 w-3.5" aria-hidden />
          {t("announcement.earlier")}
        </button>
      ) : null}

      <div
        ref={stackRef}
        className={cn(
          "janosik-announcement-stack pointer-events-none flex min-h-0 w-full flex-1 flex-col gap-3 overscroll-contain",
          overflowing && "janosik-announcement-scrollable overflow-y-auto",
        )}
      >
        {[...visible].reverse().map((item) => {
          const fallbackNotice = item.isFallback ? (
            <p
              lang={lang}
              data-testid={`announcement-fallback-${item.id}`}
              className="flex items-start gap-1.5 rounded-md border border-primary/25 bg-primary/10 px-2 py-1.5 text-ui-label leading-snug text-primary"
            >
              <Globe2 className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
              {item.contentLocale === "ru"
                ? t("announcement.fallback.onlyRu")
                : t("announcement.fallback.onlyEn")}
            </p>
          ) : null;
          return (
            <AnnouncementCard
              key={item.id}
              level={item.level}
              title={item.title}
              body={item.body}
              contentLang={item.contentLocale}
              linkUrl={item.linkUrl}
              ctaLabel={t("announcement.cta")}
              ctaTestId={`announcement-cta-${item.id}`}
              fallbackNotice={fallbackNotice}
              onDismiss={() => dismiss(item)}
              dismissLabel={t("announcement.dismiss")}
              dismissTestId={`announcement-dismiss-${item.id}`}
            />
          );
        })}
      </div>

      {showCompactEarlier ? (
        <button
          type="button"
          onClick={scrollToEarlier}
          aria-label={t("announcement.earlier")}
          title={t("announcement.earlier")}
          data-testid="announcement-earlier-compact"
          className="pointer-events-auto absolute bottom-1 left-1 z-10 grid h-9 w-9 place-items-center rounded-full border border-border bg-card/95 text-muted-foreground shadow-md transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
        >
          <ChevronUp className="h-4 w-4" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
