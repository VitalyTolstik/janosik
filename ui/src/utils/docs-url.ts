import { normalizeDocsBaseUrl } from "@janosik/shared";

/**
 * The standalone site can run beside Vite on a different local port.
 * Never infer a host from a request, a referrer or the application path.
 */
export function devSiteHomeUrl(lang: string): string | null {
  if (!import.meta.env.DEV || typeof window === "undefined") return null;
  const port = import.meta.env.VITE_DEV_SITE_PORT;
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    return null;
  const { hostname, origin, protocol } = window.location;
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(hostname) ||
    !["http:", "https:"].includes(protocol)
  )
    return null;
  const site = new URL(origin);
  site.port = port;
  if (site.origin === origin) return null;
  if (lang === "ru") site.pathname = "/ru/";
  return site.href;
}

export function siteHomeUrl(base: string | null, lang: string): string | null {
  const root = normalizeDocsBaseUrl(base);
  if (root) return root + (lang === "ru" ? "ru/" : "");
  return base === null ? devSiteHomeUrl(lang) : null;
}

/** Only known pages can be appended. Never forward the current route or query. */
type DocsPage = "mcp" | "security" | "user-guide/agents";

export function docsPageUrl(
  base: string | null,
  lang: string,
  page?: DocsPage,
): string | null {
  const home = siteHomeUrl(base, lang);
  return home ? `${home}docs/${page ? `${page}/` : ""}` : null;
}

export function agentRollbackDocsUrl(
  base: string | null,
  lang: string,
): string | null {
  const guide = docsPageUrl(base, lang, "user-guide/agents");
  if (!guide) return null;
  const anchor =
    lang === "ru"
      ? "откат-и-восстановление-запусков"
      : "rollback-and-run-recovery";
  return `${guide}#${anchor}`;
}
