import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Globe2, Megaphone } from "lucide-react";
import type { AnnouncementDto } from "@janosik/shared";
import { api, isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { AnnouncementCard } from "@/components/announcements/AnnouncementCard";
import { shouldCollapseAnnouncements } from "@/components/announcements/announcement-layout";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * The pre-server banner kept closed ids in one browser-global key. It is no
 * longer read: a dismissal is per user on the server now. The key is removed
 * once so a stale global list cannot be mistaken for this account's state.
 */
const LEGACY_DISMISS_KEY = "janosik.announcements.dismissed";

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
  // Short landscape viewports cannot fit both stacks. Collapse the
  // announcements into an explicit "Announcements (N)" button; expanding
  // raises a scrollable panel above the transient toasts.
  const [mode, setMode] = useState({ compact: false, expanded: false });
  const stackRef = useRef<HTMLDivElement>(null);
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
  // "Earlier announcements" control (and make the scroll region interactive)
  // instead of silently hiding the oldest card.
  useEffect(() => {
    const element = stackRef.current;
    if (element === null) return;
    let pinnedOnce = false;
    let wasAtBottom = true;
    let interactedAt = Number.NEGATIVE_INFINITY;
    const markInteraction = () => {
      interactedAt = performance.now();
    };
    const measure = () => {
      setOverflowing((current) => {
        const next = element.scrollHeight > element.clientHeight + 1;
        return current === next ? current : next;
      });
    };
    const pinToCorner = () => {
      element.scrollTop = element.scrollHeight;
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
    window.queueMicrotask(update);
    const observer = new ResizeObserver(update);
    observer.observe(element);
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", markInteraction, { passive: true });
    element.addEventListener("touchstart", markInteraction, { passive: true });
    element.addEventListener("pointerdown", markInteraction);
    element.addEventListener("keydown", markInteraction);
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", markInteraction);
      element.removeEventListener("touchstart", markInteraction);
      element.removeEventListener("pointerdown", markInteraction);
      element.removeEventListener("keydown", markInteraction);
    };
  }, [items, itemsLocale, lang, mode.compact, mode.expanded]);

  useEffect(() => {
    const root = document.documentElement;
    let cancelled = false;
    const compute = () => {
      const styles = window.getComputedStyle(root);
      const toastBottom =
        Number.parseFloat(
          styles.getPropertyValue("--janosik-toast-stack-bottom"),
        ) || 0;
      const topBase =
        Number.parseFloat(
          styles.getPropertyValue("--janosik-toast-top-base"),
        ) || 0;
      const compact = shouldCollapseAnnouncements({
        viewportHeight: window.innerHeight,
        toastBottom,
        topBase,
      });
      setMode((current) => {
        if (current.compact === compact) return current;
        return { compact, expanded: compact ? current.expanded : false };
      });
    };
    window.queueMicrotask(() => {
      if (!cancelled) compute();
    });
    const observer = new MutationObserver(compute);
    observer.observe(root, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", compute);
    return () => {
      cancelled = true;
      observer.disconnect();
      window.removeEventListener("resize", compute);
    };
  }, []);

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

  const compact = mode.compact;
  const expanded = mode.expanded;
  const setExpanded = (next: boolean) =>
    setMode((current) => ({ ...current, expanded: next }));
  const cornerClass =
    "pointer-events-none fixed left-[max(1rem,env(safe-area-inset-left))] right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(1rem_+_env(safe-area-inset-bottom)_+_var(--janosik-bulk-bar-inset,0px))] sm:left-auto sm:w-[380px]";

  if (compact && !expanded) {
    return (
      <div
        className={cn(cornerClass, "z-[45] flex justify-end")}
        data-testid="announcement-banner"
      >
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label={t("announcement.expand")}
          data-testid="announcement-expand"
          className="pointer-events-auto inline-flex min-h-11 items-center gap-2 rounded-xl border border-primary/25 bg-card px-3 text-ui-label font-medium text-foreground shadow-lg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
        >
          <Megaphone className="h-4 w-4 text-primary" aria-hidden />
          {t("announcement.collapsed", { count: visible.length })}
        </button>
      </div>
    );
  }

  return (
    <div
      // `janosik-announcement-shell` caps the height against the measured
      // toast bottom (and header/toolbar top), so the two notification
      // surfaces never overlap. Older cards stay reachable through the
      // explicit control and an interactive scroll region.
      className={cn(
        "janosik-announcement-shell pointer-events-none fixed left-[max(1rem,env(safe-area-inset-left))] right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(1rem_+_env(safe-area-inset-bottom)_+_var(--janosik-bulk-bar-inset,0px))] flex flex-col gap-2 sm:left-auto sm:w-[380px]",
        expanded ? "janosik-announcement-shell--expanded z-[65]" : "z-[45]",
      )}
      data-testid="announcement-banner"
    >
      {expanded ? (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          aria-label={t("announcement.collapse")}
          data-testid="announcement-collapse"
          className="pointer-events-auto inline-flex min-h-11 items-center gap-1.5 self-end rounded-lg px-2 text-ui-label font-medium text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown className="h-4 w-4" aria-hidden />
          {t("announcement.collapse")}
        </button>
      ) : null}

      {overflowing ? (
        <button
          type="button"
          onClick={() =>
            stackRef.current?.scrollTo({ top: 0, behavior: "smooth" })
          }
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
          "janosik-announcement-stack flex min-h-0 w-full flex-1 flex-col gap-3 overflow-y-auto overscroll-contain",
          overflowing
            ? "janosik-announcement-scrollable pointer-events-auto"
            : "pointer-events-none",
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
    </div>
  );
}
