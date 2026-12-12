import routes from "./journal-http.json";

/** Registered templates only. Never persist a caller-supplied path. */
export const JOURNAL_ROUTES: readonly string[] = routes;

const registered = new Set(JOURNAL_ROUTES);

/** Express serves HEAD from a matching GET handler unless explicitly overridden. */
export function isJournalRoute(
  method: string | undefined,
  route: string | undefined,
) {
  return (
    typeof method === "string" &&
    typeof route === "string" &&
    (registered.has(method + " " + route) ||
      (method === "HEAD" && registered.has("GET " + route)))
  );
}
