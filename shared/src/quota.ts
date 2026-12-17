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

function token(value: unknown): value is string {
  return (
    typeof value === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(value)
  );
}

/** Copy documented JSON fields only, including zero but never absent counters. */
export function readQuotaDetails(value: unknown): QuotaDetailsV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  const { version, metric, scope, unit, dimension } = raw;
  if (
    version !== 1 ||
    !token(metric) ||
    (scope !== "account" &&
      scope !== "board" &&
      scope !== "card" &&
      scope !== "checklist" &&
      scope !== "comment") ||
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
    if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0)
      return;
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
