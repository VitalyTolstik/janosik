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
  [/^auth\/registration\/(?:confirm|resend)$/, "auth.email"],
  [/^boards\/:id\/events$/, "boards.events"],
  [/^users\/me\/events$/, "inbox.events"],
  [/^share\/:token\/events$/, "share.events"],
  [/^share\/:token\/attachments\/:attachmentId\/content$/, "share.download"],
  [/^admin\/.*\/download$/, "admin.download"],
  [/^users\/me\/export\/:id\/download$/, "exports.download"],
  [/^admin\/observability\/logs\/history$/, "journal.history"],
  [/^boards\/import$/, "boards.import"],
  [/^boards\/:id\/runs\/:runId\/revert\/preview$/, "runs.revert_preview"],
  [
    /^attachments\/:attachmentId\/(?:content|thumbnail|poster)$/,
    "attachments.download",
  ],
  [/^cards\/:cardId\/attachments(?:\/|$)|^attachments(?:\/|$)/, "attachments"],
  [/^cards\/:cardId\/comments(?:\/|$)|^comments(?:\/|$)/, "comments"],
  [/^(?:boards\/:id|cards\/:cardId)\/activity$/, "activity"],
  [/^boards\/:id\/cards(?:\/|$)|^cards(?:\/|$)/, "cards"],
  [/^boards\/:id\/epics(?:\/|$)/, "epics"],
  [/^boards\/:id\/shares(?:\/|$)/, "board_shares"],
  [/^cards\/:cardId\/board-context$/, "cards"],
  [/^boards\/(?:search|:id\/search)(?:\/|$)/, "board_search"],
  [/^boards\/(?:ready|:id\/ready)$/, "ready"],
  [/^boards\/:id\/summary$/, "board_summary"],
  [/^boards\/:id\/agent-sessions\/:sessionId\/heartbeat$/, "heartbeat"],
  [/^boards\/:id\/agent-sessions\/:sessionId\/end$/, "end_session"],
  [/^boards\/:id\/agent-sessions(?:\/|$)/, "session"],
  [/^boards\/:id\/agent-policy$/, "agent_policy"],
  [/^boards\/:id\/agents(?:\/|$)|^agents(?:\/|$)/, "agents"],
  [/^boards\/:id\/approvals(?:\/|$)/, "approvals"],
  [/^boards\/:id\/plans(?:\/|$)/, "plans"],
  [/^boards\/:id\/runs(?:\/|$)/, "runs"],
  [/^boards\/:id\/members(?:\/|$)/, "members"],
  [/^boards\/:id\/invitations(?:\/|$)|^invitations(?:\/|$)/, "invites"],
  [/^boards\/:id\/deleted(?:\/|$)/, "deleted"],
  [/^boards\/:id\/export$/, "exports"],
  [/^boards\/:id\/labels(?:\/|$)/, "labels"],
  [/^boards\/:id\/commands(?:\/|$)/, "commands"],
  [/^boards\/:id\/presence$/, "presence"],
  [/^boards(?:\/|$)/, "boards"],
  [/^users\/me\/tokens(?:\/|$)/, "tokens"],
  [/^users\/me\/notifications(?:\/|$)/, "inbox"],
  [/^users\/me\/notification-settings$/, "notification_settings"],
  [/^users\/me\/export(?:\/|$)/, "exports"],
  [/^users\/(?:me|:userId)\/avatar$/, "avatar"],
  [/^users(?:\/|$)/, "users"],
  [/^(?:admin\/)?announcements(?:\/|$)/, "announcements"],
  [/^health(?:\/|$)/, "health"],
  [/^(?:agent|browser)-diagnostics(?:\/|$)/, "diagnostics"],
  [/^share\//, "share"],
  [/^admin\/auth(?:\/|$)/, "admin.auth"],
  [/^admin\/(?:sessions|tokens|masters)(?:\/|$)/, "admin.access"],
  [/^admin\/extensions\/:extensionKey\/user-key-pause$/, "admin.access"],
  [/^admin\/(?:users|admins)(?:\/|$)/, "admin.accounts"],
  [/^admin\/(?:email|email-settings|email-templates)(?:\/|$)/, "admin.mail"],
  [/^admin\/(?:settings|flags|ops)(?:\/|$)/, "admin.settings"],
  [/^admin\/(?:oauth-providers|security)(?:\/|$)/, "admin.security"],
  [/^admin\/(?:traffic|throttle-settings)(?:\/|$)/, "admin.traffic"],
  [/^admin\/demo(?:\/|$)/, "admin.demo"],
  [/^admin\/(?:metrics|observability)(?:\/|$)/, "admin.observability"],
  [/^admin\/(?:commands|audit)(?:\/|$)/, "admin.audit"],
  [
    /^admin\/(?:maintenance|retention|queue-ticket)(?:\/|$)/,
    "admin.maintenance",
  ],
  [/^admin\/(?:search|filter-options)(?:\/|$)/, "admin.search"],
  [/^admin\/cards(?:\/|$)/, "admin.cards"],
  [/^admin\/boards(?:\/|$)/, "admin.boards"],
  [/^admin\/comments(?:\/|$)/, "admin.comments"],
  [/^admin\/shares(?:\/|$)/, "admin.shares"],
  [/^admin\/attachments(?:\/|$)/, "admin.attachments"],
  [/^admin\/exports(?:\/|$)/, "exports"],
  [/^admin(?:\/|$)/, "admin"],
  [/^auth(?:\/|$)/, "auth"],
];

const SPECIFIC_EVENTS = new Set([
  "heartbeat",
  "end_session",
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
  "exports.download",
  "journal.history",
  "boards.import",
  "runs.revert_preview",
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
