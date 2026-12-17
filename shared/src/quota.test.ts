import { describe, expect, it } from "vitest";
import { readQuotaDetails, type QuotaDetailsV1 } from "./quota";

const common = {
  version: 1,
  metric: "changes",
  scope: "account",
  unit: "changes/person/min",
} satisfies QuotaDetailsV1;

describe("public quota details", () => {
  it("preserves zero, omits absent counters and strips unknown data", () => {
    const visible = { ...common, requested: 0 };
    expect(
      readQuotaDetails({
        ...visible,
        ownerId: "private",
        details: { key: "private" },
      }),
    ).toEqual(visible);
    const complete = {
      ...common,
      used: 5,
      reserved: 2,
      limit: 7,
      remaining: 0,
      requested: 1,
      resetAt: 12345,
      dimension: "writes",
    };
    expect(readQuotaDetails(complete)).toEqual(complete);
  });

  it.each([
    { version: 0 },
    { metric: "untrusted value" },
    { dimension: "x".repeat(65) },
    { scope: "member" },
    { unit: "units//window" },
    { used: -1 },
    { remaining: "0" },
    { reserved: 0.1 },
    { requested: null },
    { resetAt: Number.NaN },
    { limit: Number.MAX_SAFE_INTEGER + 1 },
  ])("discards malformed details %j", (other) => {
    expect(readQuotaDetails({ ...common, ...other })).toBeUndefined();
  });
});
