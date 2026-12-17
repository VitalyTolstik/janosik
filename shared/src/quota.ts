/** Survives a truncated HTTP error so transports can suppress automatic resends. */
export const QUOTA_HEADER = "X-Janosik-Quota";

const counters = [
  "used",
  "reserved",
  "limit",
  "remaining",
  "requested",
  "resetAt",
] as const;

export type QuotaDetailsV1 = Readonly<
  {
    version: 1;
    metric: string;
    scope: "account" | "board" | "card" | "checklist" | "comment";
    unit: string;
    dimension?: string;
  } & Partial<Record<(typeof counters)[number], number>>
>;

export type QuotaAuditFact = Readonly<
  Pick<QuotaDetailsV1, "version" | "metric" | "scope"> & {
    revision: number;
    decision: "observed" | "blocked" | "near" | "exhausted";
    before?: number;
    after?: number;
    limit?: number;
  }
>;

export const MAX_QUOTA_AUDIT_FACTS = 24;
const auditCounters = ["before", "after", "limit"] as const;
const quotaScopes = ["account", "board", "card", "checklist", "comment"];

function token(value: unknown): value is string {
  return (
    typeof value === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(value)
  );
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isQuotaScope(value: unknown): value is QuotaDetailsV1["scope"] {
  return typeof value === "string" && quotaScopes.includes(value);
}

/** The journal may store only typed, bounded diagnostics from the policy. */
export function readQuotaAuditFact(value: unknown): QuotaAuditFact | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  const { version, revision, metric, scope, decision } = raw;
  if (
    version !== 1 ||
    !nonnegativeInteger(revision) ||
    revision === 0 ||
    !token(metric) ||
    /^(?:jnk_|ghp_|github_pat_|eyJ)/i.test(metric) ||
    !isQuotaScope(scope) ||
    (decision !== "observed" &&
      decision !== "blocked" &&
      decision !== "near" &&
      decision !== "exhausted")
  )
    return;
  const counts: Partial<Record<(typeof auditCounters)[number], number>> = {};
  for (const key of auditCounters) {
    const field = raw[key];
    if (field === undefined) continue;
    if (!nonnegativeInteger(field)) return;
    counts[key] = field;
  }
  return { version, revision, metric, scope, decision, ...counts };
}

/** Merge bounded reports from the same request without repeating a fact. */
export function appendQuotaAuditFact(
  facts: QuotaAuditFact[],
  fact: QuotaAuditFact,
): void {
  if (
    facts.length < MAX_QUOTA_AUDIT_FACTS &&
    !facts.some(
      (row) =>
        row.revision === fact.revision &&
        row.metric === fact.metric &&
        row.scope === fact.scope &&
        row.decision === fact.decision &&
        row.before === fact.before &&
        row.after === fact.after &&
        row.limit === fact.limit,
    )
  )
    facts.push(fact);
}

export function readQuotaAuditFacts(value: unknown): QuotaAuditFact[] {
  const result: QuotaAuditFact[] = [];
  if (!Array.isArray(value)) return result;
  for (const input of value.slice(0, MAX_QUOTA_AUDIT_FACTS)) {
    const fact = readQuotaAuditFact(input);
    if (fact) appendQuotaAuditFact(result, fact);
  }
  return result;
}

/** Copy documented JSON fields only, including zero but never absent counters. */
export function readQuotaDetails(value: unknown): QuotaDetailsV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  const { version, metric, scope, unit, dimension } = raw;
  if (
    version !== 1 ||
    !token(metric) ||
    !isQuotaScope(scope) ||
    typeof unit !== "string" ||
    unit.length > 64 ||
    !unit
      .split("/")
      .every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) ||
    (dimension !== undefined && !token(dimension))
  )
    return;
  const counts: Partial<Record<(typeof counters)[number], number>> = {};
  for (const key of counters) {
    const field = raw[key];
    if (field === undefined) continue;
    if (!nonnegativeInteger(field)) return;
    counts[key] = field;
  }
  return {
    version,
    metric,
    scope,
    unit,
    ...(dimension === undefined ? {} : { dimension }),
    ...counts,
  };
}
