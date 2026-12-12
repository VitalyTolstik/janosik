import type { JournalContext } from "./log-journal";
import schema from "./journal-facts.json";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const request = /^[a-zA-Z0-9._:-]{1,128}$/;

/** Projection for typed facts only. Generic HTTP fields have their own route-aware validators. */
export function journalFacts(raw: JournalContext | undefined): JournalContext {
  if (!raw) return {};
  const obj = raw as Record<string, unknown>,
    out: Record<string, unknown> = {};
  for (const [key, allowed] of Object.entries(schema.enums)) {
    const value = obj[key];
    if (typeof value === "string" && allowed.includes(value)) out[key] = value;
  }
  if (Array.isArray(raw.changedFields)) {
    const changed = schema.fields.filter((field) =>
      (obj.changedFields as unknown[]).includes(field),
    );
    if (changed.length) out.changedFields = changed;
  }
  for (const key of schema.counts) {
    const value = obj[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      out[key] = value;
  }
  for (const key of schema.flags)
    if (typeof obj[key] === "boolean") out[key] = obj[key];
  for (const key of schema.ids) {
    const value = obj[key];
    if (typeof value === "string" && uuid.test(value)) out[key] = value;
  }
  for (const key of schema.ids2) {
    const value = obj[key];
    if (
      typeof value === "string" &&
      request.test(value) &&
      !/(?:jnk_|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)/i.test(value)
    )
      out[key] = value;
  }
  if (
    typeof raw.clientRelease === "string" &&
    /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?$/.test(
      raw.clientRelease,
    )
  )
    out.clientRelease = raw.clientRelease;
  if (
    typeof raw.parentRunId === "string" &&
    (uuid.test(raw.parentRunId) ||
      /^(?:[a-f0-9]{32}|c[a-z0-9]{24})$/i.test(raw.parentRunId))
  )
    out.parentRunId = raw.parentRunId;
  if (
    typeof raw.smtpStatus === "number" &&
    Number.isInteger(raw.smtpStatus) &&
    raw.smtpStatus >= 100 &&
    raw.smtpStatus < 600
  )
    out.smtpStatus = raw.smtpStatus;
  return out as JournalContext;
}
