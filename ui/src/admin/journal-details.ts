import {
  JOURNAL_ENTITY_KINDS,
  JOURNAL_CHECK_KINDS,
  JOURNAL_STEP_CHECKS_LIMIT,
  type JournalVersionCheck,
  JOURNAL_ROUTES,
  journalFacts,
  isBoardActionType,
  type JournalStep,
  supportRequestId,
  browserSection,
  type JournalContext,
  type JournalEntityRef,
  type JournalRecord,
  type JournalHistoryRecord,
} from "@janosik/shared";

const routes = new Set(JOURNAL_ROUTES);
const objectId =
  /^(?:c[a-z0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|ref_[a-f0-9]{40})$/i;
const issueKey = /^[A-Z0-9]{1,12}-[0-9]{1,18}$/;
const eventCode = /^[a-z][a-z0-9_.-]{0,63}$/;

function checked(value: string | undefined, pattern: RegExp) {
  return typeof value === "string" &&
    pattern.test(value) &&
    !/jnk_/i.test(value)
    ? value
    : undefined;
}

function count(value?: number) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function allowed<T extends string>(
  value: unknown,
  values: readonly T[],
): T | undefined {
  return values.find((item) => item === value);
}

function lookupFacts(
  lookup?: JournalContext["cardLookup"],
): JournalContext["cardLookup"] {
  if (lookup?.reason === "invalid_key") return { reason: lookup.reason };
  if (lookup?.reason === "id_not_found")
    return { reason: lookup.reason, id: checked(lookup.id, objectId) };
  if (lookup?.reason === "key_as_id" || lookup?.reason === "key_not_found") {
    return { reason: lookup.reason, key: checked(lookup.key, issueKey) };
  }
}

function entityFacts(entity: JournalEntityRef): JournalEntityRef[] {
  if (!entity || typeof entity !== "object") return [];
  const role = allowed(entity.role, [
    "actor",
    "target",
    "source",
    "destination",
    "parent",
    "returned",
    "scope",
  ] as const);
  const kind = allowed(entity.kind, JOURNAL_ENTITY_KINDS);
  const ref =
    (kind === "request" &&
      supportRequestId(entity.ref) &&
      checked(entity.ref, /^[a-zA-Z0-9._:-]{1,64}$/)) ||
    (kind === "command" && checked(entity.ref, /^cmd:[a-f0-9]{40}$/)) ||
    checked(entity.ref, objectId);
  return role && kind && ref
    ? [
        {
          role,
          kind,
          ref,
          boardId: checked(entity.boardId, objectId),
          key: checked(entity.key, issueKey),
        },
      ]
    : [];
}

function versionChecks(value: unknown) {
  if (!Array.isArray(value)) return;
  const checks: JournalVersionCheck[] = [];
  for (const raw of value.slice(0, JOURNAL_STEP_CHECKS_LIMIT)) {
    if (!raw || typeof raw !== "object") continue;
    const check = raw as Partial<JournalVersionCheck>;
    const kind = allowed(check.kind, JOURNAL_CHECK_KINDS);
    const expected = count(check.expected);
    if (kind && expected !== undefined)
      checks.push({
        kind,
        ref: checked(check.ref, objectId),
        expected,
        current: count(check.current),
      });
  }
  return checks.length ? checks : undefined;
}

function confirmedSteps(value: unknown) {
  if (!Array.isArray(value)) return;
  const steps: JournalStep[] = [];
  for (const item of value.slice(0, 100)) {
    if (!item || typeof item !== "object") continue;
    const step = item as Partial<JournalStep>;
    const command = checked(
      step.command,
      /^(?:cmd:[0-9a-f]{40}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i,
    );
    const outcome = allowed<JournalStep["outcome"]>(step.outcome, [
      "changed",
      "unchanged",
      "replayed",
      "rejected",
      "rolled_back",
    ]);
    if (
      command &&
      outcome &&
      typeof step.type === "string" &&
      isBoardActionType(step.type)
    )
      steps.push({
        command,
        type: step.type,
        outcome,
        expected: count(step.expected),
        version: count(step.version),
        expectedSeq: count(step.expectedSeq),
        currentSeq: count(step.currentSeq),
        checks: versionChecks(step.checks),
        checksTruncated: step.checksTruncated === true ? true : undefined,
      });
  }
  return steps.length ? steps : undefined;
}

export function historyOutcome(record: JournalRecord) {
  if ("outcome" in record)
    return allowed<JournalHistoryRecord["outcome"]>(record.outcome, [
      "changed",
      "read",
      "failed",
      "unknown",
      "pending",
      "preview",
      "replayed",
      "accepted",
    ]);
}

export function journalRoute(context?: JournalContext) {
  const route = context?.method + " " + context?.route;
  return routes.has(route) ? route : undefined;
}

/** Never stringify a server DTO, even when copying just one half of a record. */
export function journalDetails(input: JournalRecord) {
  const raw = input.context;
  const context: JournalContext = {
    ...journalFacts(raw),
    method: allowed(raw?.method, [
      "GET",
      "POST",
      "HEAD",
      "PATCH",
      "PUT",
      "DELETE",
      "OPTIONS",
      "OTHER",
    ]),
    route:
      input.source === "proxy" || input.event === "frontend.static"
        ? allowed(raw?.route, [
            "api",
            "asset",
            "app",
            "site",
            "docs",
            "health",
            "other",
          ])
        : journalRoute(raw)
          ? raw?.route
          : undefined,
    proxy: allowed(raw?.proxy, ["nginx", "caddy"]),
    cache: allowed(raw?.cache, [
      "off",
      "hit",
      "miss",
      "bypass",
      "expired",
      "stale",
      "updating",
      "revalidated",
    ]),
    mode: allowed(raw?.mode, ["read", "write", "preview"]),
    section: browserSection(raw?.section),
    actor: allowed(raw?.actor, ["admin", "agent", "human", "anonymous"]),
    stage: allowed(raw?.stage, [
      "static",
      "message",
      "gateway",
      "sdk",
      "api",
      "readiness",
      "authentication",
      "enqueue",
      "worker",
      "outbound",
      "service",
      "audit",
    ]),
    publisher: allowed(raw?.publisher, ["api", "mcp"]),
    transport: allowed(raw?.transport, ["stdio", "http"]),
    tool: checked(raw?.tool, /^janosik_[a-z_]{1,56}$/),
    operation: allowed(raw?.operation, ["byKey", "byId", "cardsList"]),
    boardId: checked(raw?.boardId, objectId),
    cardId: checked(raw?.cardId, objectId),
    expectedVersion: count(raw?.expectedVersion),
    batchSize: count(raw?.batchSize),
    attempt: count(raw?.attempt),
    maxAttempts: count(raw?.maxAttempts),
    response: allowed(raw?.response, ["complete", "disconnected", "failed"]),
    boardVersion: count(raw?.boardVersion),
    currentVersion:
      input.code === "version_conflict" &&
      count(raw?.boardVersion) === undefined
        ? undefined
        : count(raw?.currentVersion),
    count: count(raw?.count),
    skipped: count(raw?.skipped),
    withinLimit:
      typeof raw?.withinLimit === "boolean" ? raw.withinLimit : undefined,
    canRevert: typeof raw?.canRevert === "boolean" ? raw.canRevert : undefined,
    current: count(raw?.current),
    limit: count(raw?.limit),
    retryAfter: count(raw?.retryAfter),
    cardLookup: lookupFacts(raw?.cardLookup),
  };
  const outcome = historyOutcome(input);
  const entities: JournalEntityRef[] =
    "entities" in input && Array.isArray(input.entities)
      ? input.entities.flatMap(entityFacts)
      : [];
  const delivery =
    outcome && "delivery" in input
      ? allowed(input.delivery, [
          "pending",
          "sent",
          "failed",
          "disabled",
        ] as const)
      : undefined;
  const record: JournalRecord = {
    id: input.id,
    time: input.time,
    occurredAt: input.occurredAt,
    source: input.source,
    level: input.level,
    event: checked(input.event, eventCode) ?? "unknown",
    code: checked(input.code, eventCode),
    status: count(input.status),
    dropped: count(input.dropped),
    durationMs: count(input.durationMs),
    release: checked(input.release, /^[a-z0-9._+-]{1,64}$/i),
    requestId: supportRequestId(input.requestId),
    upstreamRequestId: supportRequestId(input.upstreamRequestId),
    deliveryId: checked(
      input.deliveryId,
      /^[0-9a-f]{8}(?:-[a-f0-9]{4}){3}-[0-9a-f]{12}$/,
    ),
    commandId: supportRequestId(input.commandId),
    runId: supportRequestId(input.runId),
    context,
    ...(outcome ? { outcome, delivery } : {}),
  };
  const http =
    !!context.method ||
    input.source === "proxy" ||
    context.transport === "http" ||
    (context.transport !== "stdio" && record.status !== undefined);
  const hasDetails = input.schema === 1 || !!outcome;
  if (!hasDetails) return { record, entities, http };
  const {
    method,
    proxy,
    route,
    actor,
    mode,
    stage,
    section,
    transport,
    tool,
    operation,
    boardId,
    cardId,
    expectedVersion,
    batchSize,
    attempt,
    maxAttempts,
    changedFields,
    requestType,
    variant,
    timeoutMs,
    hasRange,
    hasCursor,
    filtered,
    pageSize,
    desired,
    wasDone,
    previousPosition,
    versionBefore,
    operationId,
    attemptId,
    parentRequestId,
    parentAttemptId,
    parentRunId,
    clientRelease,
    ...resultFacts
  } = context;
  const request = JSON.stringify(
    {
      event: record.event,
      source: record.source,
      method,
      proxy,
      route,
      actor,
      mode,
      stage,
      section,
      transport,
      tool,
      operation,
      boardId,
      cardId,
      expectedVersion,
      batchSize,
      attempt,
      maxAttempts,
      changedFields,
      requestType,
      variant,
      timeoutMs,
      hasRange,
      hasCursor,
      filtered,
      pageSize,
      desired,
      wasDone,
      previousPosition,
      versionBefore,
      operationId,
      attemptId,
      parentRequestId,
      parentAttemptId,
      parentRunId,
      clientRelease,
      requestId: record.requestId,
      commandId: record.commandId,
      runId: record.runId,
    },
    null,
    2,
  );
  const result = JSON.stringify(
    {
      outcome,
      delivery,
      steps:
        outcome && "steps" in input ? confirmedSteps(input.steps) : undefined,
      level: record.level,
      code: record.code,
      status: record.status,
      durationMs: record.durationMs,
      deliveryId: record.deliveryId,
      upstreamRequestId: record.upstreamRequestId,
      dropped: record.dropped,
      ...resultFacts,
      entities: entities.length ? entities : undefined,
    },
    null,
    2,
  );
  return { record, entities, http, request, result };
}
