import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  Check,
  CircleX,
  Info,
  X,
  type LucideIcon,
} from "lucide-react";

import { useI18n } from "@/i18n";

/**
 * Lightweight toast notifications — a fixed top-right stack of surface cards
 * with a filled tone icon, a localized title, the caller's message and an X.
 * Newest toast is first and the stack grows downward. The API is stable
 * (useCallback/useMemo) so consumers can safely depend on it, and auto-dismiss,
 * queueing and keyed toast behaviour are unchanged.
 *
 * `useToast` falls back to a no-op outside the provider so tests and
 * non-wired components never crash.
 */

export type ToastVariant = "success" | "error" | "warning" | "info";

interface ToastItem {
  id: number;
  message: string;
  variant: ToastVariant;
  /** Opt-in key: one visible toast per key (TASK-182.1). */
  key?: string;
}

export interface ToastOptions {
  key?: string;
}

export interface ToastApi {
  success: (message: string, options?: ToastOptions) => void;
  error: (message: string) => void;
  warning: (message: string, options?: ToastOptions) => void;
  info: (message: string, options?: ToastOptions) => void;
  /** Remove the keyed toast and cancel its timer (TASK-182.1). */
  clear: (key: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const noop = () => {};
const emptyToast: ToastApi = {
  success: noop,
  error: noop,
  warning: noop,
  info: noop,
  clear: noop,
};

const VARIANT_META = {
  success: {
    icon: Check,
    titleKey: "toast.title.success",
    iconClass: "bg-success",
  },
  error: {
    icon: CircleX,
    titleKey: "toast.title.error",
    iconClass: "bg-danger",
  },
  warning: {
    icon: AlertTriangle,
    titleKey: "toast.title.warning",
    iconClass: "bg-warning",
  },
  info: {
    icon: Info,
    titleKey: "toast.title.info",
    iconClass: "bg-primary",
  },
} satisfies Record<
  ToastVariant,
  {
    icon: LucideIcon;
    titleKey:
      | "toast.title.success"
      | "toast.title.error"
      | "toast.title.warning"
      | "toast.title.info";
    iconClass: string;
  }
>;

const DISMISS_AFTER_MS = 4500;

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextIdRef = useRef(0);
  // Pending auto-dismiss timers, keyed by toast id. Tracked so unmount can
  // clear them — an orphaned timer fires after the environment is torn down
  // and `remove` then touches a gone `window` (`ReferenceError`).
  const timersRef = useRef(new Map<number, number>());
  // Active key -> toast id and toast id -> key, kept in step by push/remove.
  const keyedRef = useRef(new Map<string, number>());
  const toastKeysRef = useRef(new Map<number, string>());
  const regionRef = useRef<HTMLDivElement>(null);

  const clearTimer = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const remove = useCallback(
    (id: number) => {
      clearTimer(id);
      const key = toastKeysRef.current.get(id);
      if (key !== undefined) {
        toastKeysRef.current.delete(id);
        if (keyedRef.current.get(key) === id) keyedRef.current.delete(key);
      }
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    },
    [clearTimer],
  );

  const clear = useCallback(
    (key: string) => {
      const id = keyedRef.current.get(key);
      if (id !== undefined) remove(id);
    },
    [remove],
  );

  const push = useCallback(
    (message: string, variant: ToastVariant, options?: ToastOptions) => {
      const key = options?.key;
      // A keyed toast is a fresh item: remove the previous one (and its timer)
      // so the live region sees a removal/insertion and re-announces identical
      // text. Unkeyed toasts stay additive.
      if (key !== undefined) {
        const existing = keyedRef.current.get(key);
        if (existing !== undefined) remove(existing);
      }
      const id = ++nextIdRef.current;
      // Newest first: the stack grows downward and the newest toast owns the
      // top-right corner without moving the older ones on hover.
      setToasts((prev) => [{ id, message, variant, key }, ...prev]);
      const timer = window.setTimeout(() => {
        timersRef.current.delete(id);
        remove(id);
      }, DISMISS_AFTER_MS);
      timersRef.current.set(id, timer);
      if (key !== undefined) {
        keyedRef.current.set(key, id);
        toastKeysRef.current.set(id, key);
      }
    },
    [remove],
  );

  useEffect(() => {
    const timers = timersRef.current;
    const keyed = keyedRef.current;
    const toastKeys = toastKeysRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
      keyed.clear();
      toastKeys.clear();
    };
  }, []);

  // Publish the chrome and toast geometry for the other notification surface.
  // The toast top offset follows the real header and board toolbar, so admin,
  // agents and the board do not share a hard-coded 232/112 px guess. The
  // announcement stack reads the toast bottom to cap itself above it.
  useEffect(() => {
    const root = document.documentElement;
    const region = regionRef.current;
    let frame: number | null = null;
    let lastBase = -1;
    let lastBottom = -1;
    let regionObserver: ResizeObserver | null = null;
    const sync = () => {
      // The toast must clear whatever chrome currently sits at the top of this
      // surface: the app header, the board toolbar, an admin page title, an
      // admin table header or an agents tab strip. Measuring first matches is
      // enough — they are the topmost ones in the document.
      const chromeCandidates = [
        "header",
        '[data-testid="board-toolbar"]',
        '#admin-main [data-testid="admin-page-header"]',
        "#admin-main h1",
        "#admin-main thead",
        "main h1",
        'main [role="tablist"]',
      ];
      let chromeBottom = 0;
      for (const selector of chromeCandidates) {
        const rect = document
          .querySelector<HTMLElement>(selector)
          ?.getBoundingClientRect();
        if (rect !== undefined && rect.height > 0) {
          chromeBottom = Math.max(chromeBottom, rect.bottom);
        }
      }
      const base = Math.ceil(chromeBottom + 8);
      if (base !== lastBase) {
        lastBase = base;
        root.style.setProperty("--janosik-toast-top-base", `${base}px`);
      }
      const rect = region?.getBoundingClientRect();
      const bottom =
        rect !== undefined && rect.height > 0 ? Math.ceil(rect.bottom) : 0;
      if (bottom !== lastBottom) {
        lastBottom = bottom;
        root.style.setProperty("--janosik-toast-stack-bottom", `${bottom}px`);
      }
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };
    sync();
    const bodyObserver = new ResizeObserver(schedule);
    bodyObserver.observe(document.body);
    if (region !== null) {
      regionObserver = new ResizeObserver(schedule);
      regionObserver.observe(region);
    }
    const mutation = new MutationObserver(schedule);
    mutation.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    return () => {
      bodyObserver.disconnect();
      regionObserver?.disconnect();
      mutation.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      root.style.removeProperty("--janosik-toast-top-base");
      root.style.removeProperty("--janosik-toast-stack-bottom");
    };
  }, []);

  // DEV-only visual-review hook. `import.meta.env.DEV` is folded to false in
  // the production build, so neither the function nor the window property
  // ships. The reviewer can trigger every tone from the console without
  // editing code: __janosikToastDemo.success(), .error(), .warning(), .info().
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const demoWindow = window as typeof window & {
      __janosikToastDemo?: Record<ToastVariant, (message?: string) => void>;
    };
    demoWindow.__janosikToastDemo = {
      success: (message = "Worklog has been successfully created") =>
        push(message, "success"),
      error: (message = "Could not save the board") => push(message, "error"),
      warning: (message = "Connection is unstable") => push(message, "warning"),
      info: (message = "A new version is available") => push(message, "info"),
    };
    return () => {
      delete demoWindow.__janosikToastDemo;
    };
  }, [push]);

  const api = useMemo<ToastApi>(
    () => ({
      success: (message, options) => push(message, "success", options),
      error: (message) => push(message, "error"),
      warning: (message, options) => push(message, "warning", options),
      info: (message, options) => push(message, "info", options),
      clear,
    }),
    [push, clear],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        ref={regionRef}
        // The measured header + board toolbar keep the stack below real
        // controls; the sheet adds its own header inset when open. Side insets
        // follow safe-area-left/right in landscape.
        className="janosik-toast-region pointer-events-none fixed left-[max(1rem,env(safe-area-inset-left))] right-[max(1rem,env(safe-area-inset-right))] z-[60] flex flex-col gap-2 sm:left-auto sm:w-80"
        style={{
          top: "max(calc(1rem + env(safe-area-inset-top)), var(--janosik-toast-top-base, 0px), var(--janosik-toast-top-inset, 0px))",
        }}
        role="region"
        aria-label={t("common.notifications")}
      >
        {toasts.map((item) => {
          const meta = VARIANT_META[item.variant];
          const Icon = meta.icon;
          const role =
            item.variant === "error" || item.variant === "warning"
              ? "alert"
              : "status";
          return (
            <article
              key={item.id}
              data-testid="toast"
              data-variant={item.variant}
              role={role}
              aria-live={role === "alert" ? "assertive" : "polite"}
              className="janosik-toast pointer-events-auto relative flex w-full items-start gap-3 rounded-2xl border border-border bg-card p-4 pr-12 text-left shadow-xl shadow-black/10"
            >
              <span
                aria-hidden
                className={`grid h-9 w-9 shrink-0 place-items-center rounded-full text-white shadow-sm ${meta.iconClass}`}
              >
                <Icon className="h-4 w-4" strokeWidth={2.6} aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-ui-body font-semibold leading-snug tracking-tight text-foreground">
                  {t(meta.titleKey)}
                </h3>
                <p className="mt-1 break-words text-ui-label leading-relaxed text-muted-foreground">
                  {item.message}
                </p>
              </div>
              <button
                type="button"
                onClick={() => remove(item.id)}
                aria-label={t("common.dismissNotification")}
                className="absolute right-1.5 top-1.5 grid h-8 w-8 place-items-center rounded-lg text-muted-foreground/80 transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card max-lg:h-11 max-lg:w-11"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </article>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  return ctx ?? emptyToast;
}
