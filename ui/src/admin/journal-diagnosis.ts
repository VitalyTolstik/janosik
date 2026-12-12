import type { JournalRecord } from "@janosik/shared";
import type { Lang } from "@/i18n";
import type { AdminT, AdminMessageKey } from "./admin-i18n";
import {
  actions,
  domainLabels,
  events,
  hints,
  labels,
  outcomes,
  routeNames,
} from "./journal-catalog";
import { historyOutcome, journalRoute } from "./journal-details";

const move = "admin.journal.move";
const EVENT_LABELS = new Map<string, AdminMessageKey>([
  ["move_card", move],
  ["card.move", move],
  ["janosik_move_card", move],
  ["add_card", "admin.journal.event.addCard"],
  ["janosik_create_card", "admin.journal.event.addCard"],
  ["card.patch", "admin.journal.event.patchCard"],
  ["janosik_update_card", "admin.journal.event.patchCard"],
  ["card.claim", "admin.journal.event.claimCard"],
  ["janosik_claim_card", "admin.journal.event.claimCard"],
  ["commands.create", "admin.journal.event.command"],
  ["commands.batch", "admin.journal.event.batch"],
  ["run_applied", "admin.journal.event.runApplied"],
  ["run_reverted", "admin.journal.event.runReverted"],
  ["approval_created", "admin.journal.event.approvalCreated"],
  ["approval_decided", "admin.journal.event.approvalDecided"],
  ["agent_paused", "admin.journal.event.agentPaused"],
  ["agent_resumed", "admin.journal.event.agentResumed"],
  ["journal.dropped", "admin.journal.event.dropped"],
  ["http_request", "admin.journal.event.gatewayRequest"],
  ["upstream_response", "admin.journal.event.upstream"],
  ["auth_failed", "admin.journal.event.authFailed"],
  ["auth.login", "admin.journal.event.auth.login"],
  ["auth.register", "admin.journal.event.auth.register"],
  ["auth.refresh", "admin.journal.event.auth.refresh"],
  ["auth.logout", "admin.journal.event.auth.logout"],
  ["oauth.start", "admin.journal.event.oauth.start"],
  ["oauth.callback", "admin.journal.event.oauth.callback"],
  ["oauth.link", "admin.journal.event.oauth.link"],
  ["attachments.download", "admin.journal.event.attachments.download"],
  ["admin.download", "admin.journal.event.admin.download"],
  ["share.download", "admin.journal.event.share.download"],
  ["boards.events", "admin.journal.event.boards.events"],
  ["share.events", "admin.journal.event.share.events"],
  ["inbox.events", "admin.journal.event.inbox.events"],
  ["browser.javascript", "admin.journal.event.browser.javascript"],
  [
    "browser.unhandled_rejection",
    "admin.journal.event.browser.unhandled_rejection",
  ],
  ["browser.react", "admin.journal.event.browser.react"],
  ["browser.route", "admin.journal.event.browser.route"],
  ["browser.chunk", "admin.journal.event.browser.chunk"],
  ["browser.network", "admin.journal.event.browser.network"],
  ["browser.timeout", "admin.journal.event.browser.timeout"],
  ["browser.unavailable", "admin.journal.event.browser.unavailable"],
  ["browser.local_storage", "admin.journal.event.browser.localStorage"],
  ["browser.startup", "admin.journal.event.browser.startup"],
  ["browser.pwa_registration", "admin.journal.event.browser.pwa_registration"],
  ["browser.pwa_update", "admin.journal.event.browser.pwa_update"],
  ["browser.pwa_precache", "admin.journal.event.browser.pwa_precache"],
  ["runtime.api", "admin.journal.event.runtime.api"],
  ["runtime.deploy", "admin.journal.event.runtime.deploy"],
  ["runtime.db", "admin.journal.event.runtime.db"],
  ["runtime.redis", "admin.journal.event.runtime.redis"],
  ["runtime.redis_throttle", "admin.journal.event.runtime.redis_throttle"],
  ["runtime.redis_realtime", "admin.journal.event.runtime.redis_realtime"],
  ["runtime.redis_subscribe", "admin.journal.event.runtime.redis_subscribe"],
  ["runtime.redis_connection", "admin.journal.event.runtime.redis_connection"],
  ["proxy.gateway", "admin.journal.event.proxy.gateway"],
  ["frontend.gateway", "admin.journal.event.proxy.gateway"],
  ["proxy.asset", "admin.journal.event.proxy.asset"],
  ["queue.exports", "admin.journal.event.queue.exports"],
  ["queue.transcode", "admin.journal.event.queue.transcode"],
  ["queue.media", "admin.journal.event.queue.media"],
  ["queue.mail", "admin.journal.event.queue.mail"],
  ["queue.broadcast", "admin.journal.event.queue.broadcast"],
  ["queue.maintenance", "admin.journal.event.queue.maintenance"],
  ["queue.demo", "admin.journal.event.queue.demo"],
  ["queue.comms", "admin.journal.event.queue.comms"],
]);

const RESULT_LABELS = new Map<string, AdminMessageKey>([
  ["version_conflict", "admin.journal.versionConflict"],
  ["oauth_completed", "admin.journal.code.oauth_completed"],
  ["oauth_failed", "admin.journal.code.oauth_failed"],
  ["transfer_failed", "admin.journal.code.transfer_failed"],
  ["transfer_completed", "admin.journal.code.transfer_completed"],
  ["client_disconnected", "admin.journal.code.client_disconnected"],
  ["slow_consumer", "admin.journal.code.slow_consumer"],
  ["stream_capacity", "admin.journal.code.stream_capacity"],
  ["tool_completed", "admin.journal.code.tool_completed"],
  ["tool_rejected", "admin.journal.code.tool_rejected"],
  ["tool_cancelled", "admin.journal.code.tool_cancelled"],
  ["tool_timeout", "admin.journal.code.tool_timeout"],
  ["unknown_tool", "admin.journal.code.unknown_tool"],
  ["network_error", "admin.journal.code.network_error"],
  ["job_queued", "admin.journal.code.job_queued"],
  ["job_started", "admin.journal.code.job_started"],
  ["job_completed", "admin.journal.code.job_completed"],
  ["job_retry", "admin.journal.code.job_retry"],
  ["job_failed", "admin.journal.code.job_failed"],
  ["job_skipped", "admin.journal.code.job_skipped"],
  ["job_partial_failure", "admin.journal.code.job_partial_failure"],
  ["dependency_unavailable", "admin.journal.code.dependency_unavailable"],
  ["dependency_recovered", "admin.journal.code.dependency_recovered"],
  ["gateway_timeout", "admin.journal.code.gateway_timeout"],
  ["gateway_failed", "admin.journal.code.gateway_failed"],
  ["asset_missing", "admin.journal.code.asset_missing"],
  ["workflow_conflict", "admin.journal.code.workflowConflict"],
  ["limit_exceeded", "admin.journal.code.limitExceeded"],
  ["validation_failed", "admin.journal.code.validationFailed"],
  ["bad_request", "admin.journal.code.validationFailed"],
  ["payload_too_large", "admin.journal.code.payloadTooLarge"],
  ["unauthorized", "admin.journal.code.unauthorized"],
  ["forbidden", "admin.journal.code.forbidden"],
  ["not_found", "admin.journal.code.notFound"],
  ["approval_required", "admin.journal.code.approvalRequired"],
  ["rate_limited", "admin.journal.code.rateLimited"],
  ["board_read_busy", "admin.journal.code.boardBusy"],
  ["board_read_timeout", "admin.journal.code.boardTimeout"],
  ["service_unavailable", "admin.journal.code.unavailable"],
  ["internal_error", "admin.journal.code.internalError"],
]);

const EVENT_FAMILIES = new Map<string, AdminMessageKey>([
  ["boards", "admin.journal.family.boards"],
  ["cards", "admin.journal.family.cards"],
  ["epics", "admin.journal.family.epics"],
  ["comments", "admin.journal.family.comments"],
  ["attachments", "admin.journal.family.attachments"],
  ["board_shares", "admin.journal.family.board_shares"],
  ["share", "admin.journal.family.share"],
  ["admin", "admin.journal.family.admin"],
  ["auth", "admin.journal.family.auth"],
  ["auth.password", "admin.journal.family.auth.password"],
  ["auth.email", "admin.journal.family.auth.email"],
]);

const HTTP_CODES = new Map<number, string>([
  [400, "validation_failed"],
  [401, "unauthorized"],
  [403, "forbidden"],
  [404, "not_found"],
  [405, "method_not_allowed"],
  [408, "request_timeout"],
  [409, "conflict"],
  [410, "gone"],
  [413, "payload_too_large"],
  [415, "unsupported_media_type"],
  [416, "range_not_satisfiable"],
  [422, "validation_failed"],
  [429, "rate_limited"],
  [500, "internal_error"],
  [502, "gateway_failed"],
  [503, "service_unavailable"],
  [504, "gateway_timeout"],
]);

/** Use observed operation outcomes ahead of transport status, even on HTTP 200. */
export function journalDiagnosis(record: JournalRecord, t: AdminT, lang: Lang) {
  const text = (key: string) => labels(key, lang) ?? key;
  const { status, level, context, event: raw } = record;
  const lookup = context?.cardLookup;
  const target =
    lookup &&
    ("key" in lookup ? lookup.key : "id" in lookup ? lookup.id : undefined);
  const eventKey = EVENT_LABELS.get(raw);
  const command = raw.replace(/^(?:tool\.)?janosik_/, "");
  const method =
    /^([a-z_.]+)\.(get|post|put|patch|delete|head|options|other)$/.exec(raw);
  const familyKey = method && EVENT_FAMILIES.get(method[1]);
  const family = familyKey ? t(familyKey) : method && labels(method[1], lang);
  const operation = record.context?.operation;
  const action = actions(command, lang);
  const route = journalRoute(context);
  const title =
    route === "PATCH admin/boards/:id/members/:memberId" ||
    route === "PATCH boards/:id/members/:userId"
      ? text("roleChange")
      : route === "PATCH admin/admins/:id"
        ? text("adminChange")
        : route && context?.route
          ? routeNames(context.route, lang)
          : undefined;
  const event =
    title ??
    (lookup
      ? [text("card"), target].filter(Boolean).join(" · ")
      : operation && labels(operation, lang)
        ? text(operation)
        : eventKey
          ? t(eventKey)
          : (action ??
            (family && method
              ? text(method[2]) + " · " + family
              : raw.startsWith("tool.janosik_")
                ? t("admin.journal.event.tool", { tool: raw.slice(5) })
                : text("service"))));
  const code =
    record.code ?? (status !== undefined ? HTTP_CODES.get(status) : undefined);
  const codeKey = code && RESULT_LABELS.get(code);
  const known = codeKey ? t(codeKey) : code && outcomes(code, lang);
  const failed =
    level === "warn" ||
    level === "error" ||
    (status !== undefined && status >= 400);
  const transport =
    status === 304
      ? "fresh"
      : status === 201
        ? "created"
        : status === 202
          ? "accepted"
          : status === 204
            ? "empty"
            : status !== undefined && status >= 300 && status < 400
              ? "redirect"
              : status !== undefined && status >= 200 && status < 300
                ? "ok"
                : undefined;
  const fallback = code
    ? "unknown"
    : failed
      ? level === "warn"
        ? "warn"
        : "error"
      : (transport ?? level);
  const outcome = historyOutcome(record);
  const result = lookup
    ? text("lookup." + lookup.reason)
    : (known ??
      (outcome
        ? text("outcome." + outcome)
        : context?.mode === "preview" && !failed
          ? text("preview")
          : text("status." + fallback)));
  const legacy = raw === "cards.get" && status === 404 && !lookup && !operation;
  const batch = context?.batchSize
    ? text(
        status === 200 && !failed && !code
          ? "batchAccepted"
          : code &&
              [
                "validation_failed",
                "workflow_conflict",
                "version_conflict",
                "forbidden",
                "role_not_allowed",
              ].includes(code)
            ? "batchRejected"
            : "batchUnknown",
      )
    : undefined;
  const why = lookup
    ? text("why." + lookup.reason)
    : legacy
      ? text("tip.legacy")
      : code === "version_conflict"
        ? t(
            eventKey === move
              ? "admin.journal.moveConflictExplanation"
              : "admin.journal.conflictExplanation",
          )
        : undefined;
  const hint = lookup
    ? text("next." + lookup.reason)
    : legacy || (code === "version_conflict" && eventKey === move)
      ? undefined
      : ((code ? hints(code, lang) : undefined) ??
        events(raw, lang) ??
        (failed || (code && !known)
          ? text("tip.unknown")
          : fallback === "debug" ||
              fallback === "fresh" ||
              fallback === "accepted" ||
              fallback === "redirect"
            ? text("tip." + fallback)
            : undefined));
  const facts: [string, string | number][] = [];
  if (route) facts.push([text("route"), route]);
  for (const field of [
    "change",
    "phase",
    "scope",
    "authMethod",
    "delivery",
  ] as const) {
    const value =
      field === "delivery"
        ? "delivery" in record
          ? record.delivery
          : undefined
        : context?.[field];
    if (typeof value !== "string") continue;
    const label = domainLabels(field, lang),
      detail = domainLabels(field + "." + value, lang);
    if (label && detail) facts.push([label, detail]);
  }
  if (context?.stage)
    facts.push([text("stage"), text("stage." + context.stage)]);
  if (context?.proxy) facts.push([text("proxy"), context.proxy]);
  if (context?.cache) facts.push([text("cache"), context.cache]);
  if (context?.actor) facts.push([text("actor"), text(context.actor)]);
  if (context?.section)
    facts.push([text("section"), text("section." + context.section)]);
  for (const field of [
    "boardId",
    "cardId",
    "batchSize",
    "operationId",
    "attemptId",
    "parentAttemptId",
    "parentRequestId",
    "responseRequestId",
    "parentRunId",
    "bootId",
    "delayMs",
    "timeoutMs",
    "versionBefore",
    "versionAfter",
    "affected",
    "removed",
    "remaining",
    "completed",
    "recipients",
    "byteCount",
    "smtpStatus",
    "count",
    "skipped",
    "boardVersion",
    "expectedVersion",
    "currentVersion",
    "limit",
    "current",
    "retryAfter",
    "attempt",
    "maxAttempts",
  ] as const) {
    if (
      field === "currentVersion" &&
      record.code === "version_conflict" &&
      context?.boardVersion === undefined
    )
      continue;
    const value = context?.[field];
    if (value !== undefined) facts.push([text(field), value]);
  }
  for (const field of [
    "withinLimit",
    "canRevert",
    "canApply",
    "paused",
    "stale",
  ] as const) {
    if (context?.[field] !== undefined)
      facts.push([text(field), text(context[field] ? "yes" : "no")]);
  }
  const unconfirmed =
    code === "version_conflict" &&
    context?.expectedVersion !== undefined &&
    (context.boardVersion === undefined ||
      context.currentVersion === undefined);
  return {
    event,
    result,
    why:
      [why, batch, unconfirmed && text("versionUnknown")]
        .filter(Boolean)
        .join(" ") || undefined,
    hint,
    facts,
    next: text("next"),
    recognized: !!known || !!lookup,
  };
}
