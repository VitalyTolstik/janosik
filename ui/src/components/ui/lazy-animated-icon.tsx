import type { LucideIcon } from "lucide-react";
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Bell,
  Bot,
  Clock,
  ExternalLink,
  Keyboard,
  Languages,
  LogOut,
  Menu,
  Moon,
  Palette,
  Search,
  Settings,
  SquarePen,
  SunDim,
  UserPlus,
} from "lucide-react";
import type { ComponentType, LazyExoticComponent, ReactNode } from "react";
import { Component, Suspense, lazy, useEffect, useState } from "react";

// TASK-21.9 (motion-lazy): the lucide-animated icons pull the whole `motion`
// runtime (~40 KB gzip) onto the critical path. They live behind this wrapper
// so the animated chunk is fetched only after the page goes idle — the first
// paint shows a static `lucide-react` twin, which is already in the bundle.
export type AnimatedIconName =
  | "archive"
  | "arrow-left"
  | "arrow-right"
  | "bell"
  | "bot"
  | "clock"
  | "external-link"
  | "keyboard"
  | "languages"
  | "logout"
  | "menu"
  | "moon"
  | "palette"
  | "search"
  | "settings"
  | "square-pen"
  | "sun-dim"
  | "user-plus";

export interface AnimatedIconProps {
  size?: number;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
  "aria-label"?: string;
  /** Test hook: marks the rendered branch (`static` or `animated`). */
  "data-lazy-state"?: "static" | "animated";
  /**
   * Open state consumed by icons whose animation encodes open/closed (the
   * menu burger). Only forwarded to the animated branch; the static lucide
   * twin has no animation, so it ignores it.
   */
  open?: boolean;
}

type AnimatedIcon = ComponentType<AnimatedIconProps>;

interface IconEntry {
  Fallback: LucideIcon;
  Lazy: LazyExoticComponent<AnimatedIcon>;
}

// Only the wrapper is imported eagerly; each `import()` becomes its own chunk
// whose motion dependency lands in the `motion` vendor group (vite.config.ts).
const ICONS: Record<AnimatedIconName, IconEntry> = {
  archive: {
    Fallback: Archive,
    Lazy: lazy(() =>
      import("@/components/ui/archive-icon").then((m) => ({
        default: m.ArchiveIcon,
      })),
    ),
  },
  "arrow-left": {
    Fallback: ArrowLeft,
    Lazy: lazy(() =>
      import("@/components/ui/arrow-left-icon").then((m) => ({
        default: m.ArrowLeftIcon,
      })),
    ),
  },
  "arrow-right": {
    Fallback: ArrowRight,
    Lazy: lazy(() =>
      import("@/components/ui/arrow-right-icon").then((m) => ({
        default: m.ArrowRightIcon,
      })),
    ),
  },
  bell: {
    Fallback: Bell,
    Lazy: lazy(() =>
      import("@/components/ui/bell-icon").then((m) => ({
        default: m.BellIcon,
      })),
    ),
  },
  bot: {
    Fallback: Bot,
    Lazy: lazy(() =>
      import("@/components/ui/bot-icon").then((m) => ({
        default: m.BotIcon,
      })),
    ),
  },
  clock: {
    Fallback: Clock,
    Lazy: lazy(() =>
      import("@/components/ui/clock-icon").then((m) => ({
        default: m.ClockIcon,
      })),
    ),
  },
  "external-link": {
    Fallback: ExternalLink,
    Lazy: lazy(() =>
      import("@/components/ui/external-link-icon").then((m) => ({
        default: m.ExternalLinkIcon,
      })),
    ),
  },
  keyboard: {
    Fallback: Keyboard,
    Lazy: lazy(() =>
      import("@/components/ui/keyboard").then((m) => ({
        default: m.KeyboardIcon,
      })),
    ),
  },
  languages: {
    Fallback: Languages,
    Lazy: lazy(() =>
      import("@/components/ui/languages-icon").then((m) => ({
        default: m.LanguagesIcon,
      })),
    ),
  },
  logout: {
    Fallback: LogOut,
    Lazy: lazy(() =>
      import("@/components/ui/logout-icon").then((m) => ({
        default: m.LogoutIcon,
      })),
    ),
  },
  menu: {
    Fallback: Menu,
    Lazy: lazy(() =>
      import("@/components/ui/menu-icon").then((m) => ({
        default: m.MenuIcon,
      })),
    ),
  },
  moon: {
    Fallback: Moon,
    Lazy: lazy(() =>
      import("@/components/ui/moon-icon").then((m) => ({
        default: m.MoonIcon,
      })),
    ),
  },
  palette: {
    Fallback: Palette,
    Lazy: lazy(() =>
      import("@/components/ui/palette-icon").then((m) => ({
        default: m.PaletteIcon,
      })),
    ),
  },
  search: {
    Fallback: Search,
    Lazy: lazy(() =>
      import("@/components/ui/search").then((m) => ({ default: m.SearchIcon })),
    ),
  },
  settings: {
    Fallback: Settings,
    Lazy: lazy(() =>
      import("@/components/icons/settings").then((m) => ({
        default: m.SettingsIcon,
      })),
    ),
  },
  "square-pen": {
    Fallback: SquarePen,
    Lazy: lazy(() =>
      import("@/components/ui/square-pen-icon").then((m) => ({
        default: m.SquarePenIcon,
      })),
    ),
  },
  "sun-dim": {
    Fallback: SunDim,
    Lazy: lazy(() =>
      import("@/components/ui/sun-dim-icon").then((m) => ({
        default: m.SunDimIcon,
      })),
    ),
  },
  "user-plus": {
    Fallback: UserPlus,
    Lazy: lazy(() =>
      import("@/components/ui/user-plus-icon").then((m) => ({
        default: m.UserPlusIcon,
      })),
    ),
  },
};

/**
 * Resolves once the browser reports an idle frame. `requestIdleCallback` is
 * not in Safari, so a `setTimeout` keeps the icons arriving there too.
 */
function scheduleIdle(onIdle: () => void): () => void {
  if (typeof window === "undefined") {
    onIdle();
    return () => {};
  }
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(onIdle);
    return () => window.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(onIdle, 1);
  return () => window.clearTimeout(id);
}

function useIdleOnce(): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (idle) return;
    return scheduleIdle(() => setIdle(true));
  }, [idle]);
  return idle;
}

interface LazyAnimatedIconProps extends AnimatedIconProps {
  name: AnimatedIconName;
}

/**
 * Keeps a decorative animated icon from taking the whole board down. The
 * chunks are prefetched on idle, so a connection that drops in that window
 * rejects the import; without a boundary the global error screen replaces
 * the app even though the static twin is right there.
 */
class AnimatedIconBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * Drop-in lazy replacement for the `lucide-animated` header icons. Before the
 * first idle frame it renders the static lucide twin; afterwards it swaps in
 * the animated component (Suspense keeps the static twin while the chunk
 * loads, so the layout never collapses). A failed chunk load falls back to
 * the same twin instead of crashing the app (offline, half-deployed server).
 */
export function LazyAnimatedIcon({
  name,
  size = 20,
  className,
  open,
  ...rest
}: LazyAnimatedIconProps) {
  const idle = useIdleOnce();
  const { Fallback, Lazy } = ICONS[name];

  const fallback = (
    <Fallback
      size={size}
      className={className}
      data-lazy-state="static"
      {...rest}
    />
  );

  if (!idle) return fallback;

  return (
    <Suspense fallback={fallback}>
      <AnimatedIconBoundary fallback={fallback}>
        <Lazy
          size={size}
          className={className}
          data-lazy-state="animated"
          open={open}
          {...rest}
        />
      </AnimatedIconBoundary>
    </Suspense>
  );
}
