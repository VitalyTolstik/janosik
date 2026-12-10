import { readFileSync } from "node:fs";

interface QuarantineEntry {
  ticket: string;
  owner: string;
  since: string;
  expires: string;
}

const dayMs = 86_400_000;

function validationDate(value: string) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) &&
    new Date(ms).toISOString().slice(0, 10) === value
    ? ms
    : NaN;
}

export function readQuarantine(
  today = new Date(),
  entries = JSON.parse(
    readFileSync(new URL("./quarantine.json", import.meta.url), "utf8"),
  ) as QuarantineEntry[],
) {
  const date = today.toISOString().slice(0, 10);
  const seen = new Set<string>();
  const active: QuarantineEntry[] = [];
  const expired: QuarantineEntry[] = [];
  for (const entry of entries) {
    const duration =
      validationDate(entry.expires) - validationDate(entry.since);
    if (
      !/^JC-[1-9][0-9]*$/.test(entry.ticket) ||
      !/^@[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(entry.owner) ||
      !(duration >= dayMs && duration <= 7 * dayMs) ||
      entry.since > date ||
      seen.has(entry.ticket)
    ) {
      throw new Error(`Invalid e2e quarantine entry: ${JSON.stringify(entry)}`);
    }
    seen.add(entry.ticket);
    if (entry.expires <= date) expired.push(entry);
    else active.push(entry);
  }
  const pattern =
    active.length > 0
      ? new RegExp(
          `(?:^|\\s)@quarantine:(?:${active.map(({ ticket }) => ticket).join("|")})(?=\\s|$)`,
        )
      : undefined;
  return { active, expired, pattern };
}

if (import.meta.main) {
  const { active, expired } = readQuarantine();
  for (const { ticket, owner, expires } of expired) {
    console.error(
      `${ticket}: quarantine for ${owner} expired on ${expires}; its tests run in the regular suite again.`,
    );
  }
  console.log(active.length);
}
