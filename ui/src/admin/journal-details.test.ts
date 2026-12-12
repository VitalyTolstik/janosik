import { expect, it } from "vitest";
import type { JournalRecord } from "@janosik/shared";
import { journalDetails } from "./journal-details";

const base: JournalRecord = {
  id: "1:1",
  time: 1,
  event: "runtime.api",
  source: "api",
  level: "info",
};
it("does not fabricate JSON for legacy records, but shows observed metadata on new events without HTTP", () => {
  expect(
    journalDetails({ ...base, context: { actor: "admin" } }).result,
  ).toBeUndefined();
  const details = journalDetails({ ...base, schema: 1, code: "api_started" });
  expect(details.http).toBe(false);
  expect(JSON.parse(details.request!)).toEqual({
    event: "runtime.api",
    source: "api",
  });
  expect(JSON.parse(details.result!)).toEqual({
    level: "info",
    code: "api_started",
  });
});

it("projects only vetted routes, verified references and bounded facts into both JSON panels", () => {
  const input = {
    ...base,
    schema: 1 as const,
    level: "warn" as const,
    code: "version_conflict",
    status: 409,
    commandId: "jnk_private",
    requestId: "req-safe",
    owner: "private",
    body: { name: "private" },
    headers: { authorization: "private" },
    context: {
      method: "POST",
      route: "admin/users/private/impersonate",
      tool: "janosik_jnk_private",
      cardId: "private",
      expectedVersion: 4,
      currentVersion: 32,
      raw: "private",
      count: -10,
    },
    entities: [
      {
        kind: "user",
        role: "actor",
        ref: "ref_" + "a".repeat(40),
        header: "private",
      },
      { kind: "card", role: "target", ref: "private" },
    ],
  };
  const details = journalDetails(input);
  expect(JSON.parse(details.request!)).toMatchObject({
    method: "POST",
    requestId: "req-safe",
    expectedVersion: 4,
  });
  expect(JSON.parse(details.result!)).toMatchObject({
    code: "version_conflict",
    status: 409,
  });
  expect(JSON.stringify(details)).not.toMatch(
    /private|currentVersion|authorization|count/,
  );
});

it("limits proxy facts to known cache and route categories", () => {
  const input = {
    ...base,
    source: "proxy" as const,
    schema: 1 as const,
    event: "proxy.gateway",
    context: {
      route: "app",
      proxy: "nginx" as const,
      cache: "hit" as const,
      method: "GET",
      stage: "gateway" as const,
      headers: "secret",
    },
  };
  const details = journalDetails(input);
  expect(JSON.parse(details.request!)).toMatchObject({
    proxy: "nginx",
    route: "app",
    stage: "gateway",
  });
  expect(JSON.parse(details.result!)).toMatchObject({ cache: "hit" });
  expect(JSON.stringify(details)).not.toContain("secret");
  const invalid = journalDetails({
    ...input,
    context: { ...input.context, route: "/app?token=private" },
  });
  expect(invalid.request).not.toContain("private");
});

it("keeps typed command and delivery links separate from ordinary entity references", () => {
  const ref = "cmd:" + "a".repeat(40);
  const deliveryId = "0e1c390d-0aab-48ae-beee-23ac5107a232";
  const details = journalDetails({
    ...base,
    schema: 1 as const,
    deliveryId,
    entities: [
      { kind: "command", ref, role: "target" },
      { kind: "card", ref, role: "target" },
    ],
  } as JournalRecord);
  expect(details.entities).toHaveLength(1);
  expect(details.entities[0].ref).toBe(ref);
  expect(JSON.parse(details.result!).deliveryId).toBe(deliveryId);
});

it("copies only confirmed batch steps and safe journal facts", () => {
  const command = "cmd:" + "b".repeat(40);
  const step = {
    command,
    type: "MOVE_CARD",
    outcome: "rolled_back",
    version: 42,
    expected: 41,
    expectedSeq: 900,
    currentSeq: 901,
    checks: [
      { kind: "item", expected: 0, current: 1, ref: "ref_" + "1".repeat(40) },
    ],
  };
  const input = {
    ...base,
    outcome: "failed",
    delivery: "pending",
    steps: [
      {
        ...step,
        action: { title: "private" },
        checks: [
          ...step.checks,
          { kind: "private", expected: 1 },
          { kind: "column", expected: "private", ref: "jnk_private" },
          null,
        ],
        checksTruncated: "private",
      },
      { ...step, type: "PRIVATE" },
      { ...step, command: "jnk_private" },
      { ...step, outcome: "private" },
      null,
    ],
    context: {
      stage: "worker" as const,
      authMethod: "oauth" as const,
      changedFields: ["title", "private", "title"] as never,
      attemptId: "private",
      delayMs: -1,
      token: "jnk_private",
    },
  };
  const details = journalDetails(input);
  expect(JSON.parse(details.result!)).toMatchObject({
    delivery: "pending",
    steps: [step],
    authMethod: "oauth",
  });
  expect(JSON.parse(details.request!)).toMatchObject({
    stage: "worker",
    changedFields: ["title"],
  });
  expect(JSON.stringify(details)).not.toMatch(/private|delayMs/i);
});

it("keeps safe parent request IDs navigable without relaxing object fields", () => {
  const input = {
    ...base,
    outcome: "read",
    entities: [
      { kind: "request", role: "parent", ref: "trace.123" },
      { kind: "request", role: "parent", ref: "a".repeat(32) },
      { kind: "request", role: "parent", ref: "jnk_private" },
      { kind: "user", role: "actor", ref: "trace.123" },
    ],
  };
  expect(journalDetails(input).entities.map((r) => r.ref)).toEqual([
    "trace.123",
    "a".repeat(32),
  ]);
});

it("keeps implicit HEAD routes without exposing actual paths", () => {
  const read = (route: string) =>
    JSON.parse(
      journalDetails({
        ...base,
        schema: 1,
        event: "health.head",
        status: 200,
        context: { method: "HEAD", route },
      }).request!,
    );
  expect(read("health")).toMatchObject({ method: "HEAD", route: "health" });
  expect(read("cards/private")).not.toHaveProperty("route");
});
