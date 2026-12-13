import { normalizeDocsBaseUrl } from "@janosik/shared";

/** Only known pages can be appended. Never forward the current route or query. */
type DocsPage = "mcp" | "security" | "user-guide/agents";

export function docsPageUrl(
  base: string | null,
  lang: string,
  page?: DocsPage,
): string | null {
  const root = normalizeDocsBaseUrl(base);
  if (!root) return null;
  return `${root}${lang === "ru" ? "ru/" : ""}docs/${page ? `${page}/` : ""}`;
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
