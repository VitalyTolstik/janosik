/**
 * The app's deploy base — Vite's `base`, e.g. `/app/` when the marketing site
 * owns the site root, or `/` standalone. Keeps its trailing slash.
 */
export let APP_BASE = import.meta.env.BASE_URL;

/** A library consumer chooses its base at the final application build. */
export function setAppBase(base: string) {
  if (
    !base.startsWith("/") ||
    base.startsWith("//") ||
    !base.endsWith("/") ||
    new URL(base, window.location.origin).pathname !== base
  ) {
    throw new Error("Invalid application base");
  }
  APP_BASE = base;
}

/**
 * Site-root-relative path for an in-app path:
 * `appPath("/board/1")` → `/app/board/1`. Use it wherever a path is written
 * as a raw string (an `<a href>`, `window.location.assign`, a copied link)
 * rather than through the router.
 */
export function appPath(path: string): string {
  // Idempotent (TASK-156): callers sometimes pass a link already built by
  // `cardHref`, and doubling the base produced `/app/app/board/…`.
  if (APP_BASE !== "/" && path.startsWith(APP_BASE)) return path;
  return APP_BASE + path.replace(/^\/+/, "");
}

/** Absolute URL for sharing an in-app path (share links, card links). */
export function appShareUrl(path: string): string {
  return new URL(appPath(path), window.location.origin).href;
}
