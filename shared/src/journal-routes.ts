import routes from "./journal-http.json";

/** Registered templates only. Never persist a caller-supplied path. */
export const JOURNAL_ROUTES: readonly string[] = routes;
