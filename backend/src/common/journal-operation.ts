const METHODS = new Set([
  "get",
  "head",
  "post",
  "put",
  "patch",
  "delete",
  "options",
]);

const ROUTES: [RegExp, string][] = [
  [/^auth\/oauth\/:provider\/start$/, "oauth.start"],
  [/^auth\/oauth\/:provider\/link$/, "oauth.link"],
  [/^auth\/oauth\/:provider\/callback$/, "oauth.callback"],
  [/^auth\/login$/, "auth.login"],
  [/^auth\/register$/, "auth.register"],
  [/^auth\/refresh$/, "auth.refresh"],
  [/^auth\/logout$/, "auth.logout"],
  [/^auth\/password(?:\/|$)/, "auth.password"],
  [/^auth\/email(?:\/|$)|^auth\/verify-email(?:\/|$)/, "auth.email"],
  [/^boards\/:id\/events$/, "boards.events"],
  [/^users\/me\/events$/, "inbox.events"],
  [/^share\/:token\/events$/, "share.events"],
  [/^share\/:token\/attachments\/:attachmentId\/content$/, "share.download"],
  [/^admin\/.*\/download$/, "admin.download"],
  [
    /^attachments\/:attachmentId\/(?:content|thumbnail|poster)$/,
    "attachments.download",
  ],
  [/^cards\/:cardId\/attachments(?:\/|$)|^attachments(?:\/|$)/, "attachments"],
  [/^cards\/:cardId\/comments(?:\/|$)|^comments(?:\/|$)/, "comments"],
  [/^boards\/:id\/cards(?:\/|$)|^cards(?:\/|$)/, "cards"],
  [/^boards\/:id\/epics(?:\/|$)/, "epics"],
  [/^boards\/:id\/shares(?:\/|$)/, "board_shares"],
  [/^boards(?:\/|$)/, "boards"],
  [/^share\//, "share"],
  [
    /^admin\/(?:auth|users|boards|observability|security|exports|settings)(?:\/|$)/,
    "admin",
  ],
  [/^auth(?:\/|$)/, "auth"],
];

const SPECIFIC_EVENTS = new Set([
  "oauth.start",
  "oauth.link",
  "oauth.callback",
  "auth.login",
  "auth.register",
  "auth.refresh",
  "auth.logout",
  "boards.events",
  "share.events",
  "inbox.events",
  "share.download",
  "admin.download",
  "attachments.download",
]);

export function journalOperation(route: unknown, method: string): string {
  const lower = method.toLowerCase();
  const verb = METHODS.has(lower) ? lower : "other";
  const template =
    typeof route === "string"
      ? /^\/api\/v1\/(.+)$/.exec(route)?.[1]
      : undefined;
  const family =
    template && ROUTES.find(([pattern]) => pattern.test(template))?.[1];
  if (!family) return `http.${verb}`;
  return SPECIFIC_EVENTS.has(family) ? family : `${family}.${verb}`;
}

export function isJournalTransfer(event: string): boolean {
  return event.endsWith(".events") || event.endsWith(".download");
}
