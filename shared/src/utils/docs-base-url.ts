/** Only a configured HTTPS site root can enable documentation links. */
export function normalizeDocsBaseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  // Reject ambiguous WHATWG URL repairs and empty credentials/query/fragment.
  if (
    !/^https:\/\/[^/]/i.test(raw) ||
    /[\\?#\s]/.test(raw) ||
    raw.split("/", 3)[2]?.includes("@")
  ) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (
      url.username ||
      url.password ||
      /\/(?:docs|ru)\/*$/i.test(url.pathname)
    ) {
      return null;
    }
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.href;
  } catch {
    return null;
  }
}
