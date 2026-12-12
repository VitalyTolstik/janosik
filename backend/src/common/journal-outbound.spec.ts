import { JournalDelivery } from "./journal-delivery";
import { recordHistoryEvent } from "./journal-history.service";
import { outboundHttp, outboundSmtp } from "./journal-outbound";
import { Prisma } from "@prisma/client";
import { bootId, bootstrapFailures, dependencyState } from "./journal-runtime";
import { SecurityAuditService } from "./security-audit/security-audit.service";
import { SecurityEventsService } from "@/admin/security-events.service";
import { PasswordResetAuditService } from "@/auth/password-reset-audit.service";

jest.mock("./journal-credentials", () => ({
  journalCredentials: () => async () => ({ Authorization: "Bearer fixture" }),
}));
jest.mock("./journal-history.service", () => ({
  recordHistoryEvent: jest.fn(),
}));
const history = jest.mocked(recordHistoryEvent);
const rows = () => history.mock.calls.map(([entry]) => entry);
beforeEach(() => history.mockClear());
afterEach(() => jest.restoreAllMocks());

it("distinguishes no response, timeout, redirect and a lost body without forwarding internal IDs", async () => {
  const fetch = jest
    .spyOn(global, "fetch")
    .mockRejectedValueOnce(new Error("private"))
    .mockRejectedValueOnce(
      Object.assign(new Error("private"), { name: "TimeoutError" }),
    )
    .mockResolvedValueOnce(
      new Response("", {
        status: 302,
        headers: { location: "https://private", "x-request-id": "private" },
      }),
    )
    .mockResolvedValueOnce(new Response("broken", { status: 200 }))
    .mockResolvedValueOnce(Response.json({ private: true }));
  const call = () =>
    outboundHttp(
      "oauth_token",
      "https://private",
      10000,
      { headers: { Authorization: "private" } },
      async (response) => (response.ok ? response.json() : null),
    );
  await expect(call()).rejects.toThrow();
  await expect(call()).rejects.toThrow();
  await expect(call()).resolves.toBeNull();
  await expect(call()).rejects.toThrow();
  await expect(call()).resolves.toEqual({ private: true });
  const attempts = rows().filter((row) => row.event === "outbound.http");
  expect(attempts.map((row) => row.code)).toEqual([
    "outbound_no_response",
    "outbound_timeout",
    "outbound_redirect",
    "outbound_failed",
    "outbound_response",
  ]);
  expect(attempts.map((row) => row.status)).toEqual([
    undefined,
    undefined,
    302,
    200,
    200,
  ]);
  expect(new Set(attempts.map((row) => row.context?.attemptId)).size).toBe(5);
  expect(attempts[3]).toMatchObject({
    level: "error",
    status: 200,
    context: { result: "interrupted", timeoutMs: 10000 },
  });
  for (const [, init] of fetch.mock.calls) {
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toEqual({ Authorization: "private" });
  }
  expect(JSON.stringify(rows())).not.toContain("private");
});

it("does not convert the SMTP reply into HTTP status or leak a recipient", async () => {
  const error = Object.assign(new Error("private"), { responseCode: 550 });
  await expect(
    outboundSmtp(async () => {
      throw error;
    }, 20000),
  ).rejects.toBe(error);
  await outboundSmtp(undefined, 20000);
  expect(rows()[0]).toMatchObject({
    event: "outbound.smtp",
    code: "smtp_refused",
    context: { protocol: "smtp", smtpStatus: 550 },
  });
  expect(rows()[0].status).toBeUndefined();
  expect(rows()[1].code).toBe("smtp_disabled");
  expect(JSON.stringify(rows())).not.toContain("private");
});

it("reports each swallowed audit gap separately from the account operation, and its own recovery", async () => {
  const write = jest.fn();
  const db = {
    adminAuditLog: { upsert: write },
    securityAuditLog: { create: write },
  } as never;
  const run = [
    () => new PasswordResetAuditService(db).record("private", "private"),
    () =>
      new SecurityEventsService(db).record({
        adminId: null,
        email: "private",
        ip: "private",
        reason: "locked",
        stage: "login",
      }),
    () =>
      new SecurityAuditService(db).record({
        actorId: "private",
        userId: "private",
        action: "private",
      }),
  ];
  for (const operation of run) {
    write.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({});
    await expect(operation()).resolves.toBeUndefined();
    await expect(operation()).resolves.toBeUndefined();
  }
  expect(rows().map((row) => row.code)).toEqual(
    Array(3).fill(["audit_gap", "audit_recovered"]).flat(),
  );
  expect(new Set(rows().map((row) => row.context?.dependency)).size).toBe(3);
  expect(JSON.stringify(rows())).not.toContain("private");
});

it.each(["postgres", "redis", "cache", "queue", "journal"] as const)(
  "coalesces repeated %s failure states and captures recovery",
  (dependency) => {
    for (const down of [false, true, true, false, false])
      dependencyState(dependency, down, Date.now());
    expect(rows().map((row) => row.code)).toEqual([
      "dependency_unavailable",
      "dependency_recovered",
    ]);
    expect(rows()[1].context?.count).toBe(2);
  },
);

it("never journals delivery of its own transition and coalesces repeated 503s", async () => {
  const record = (event: string) => [
    {
      id: "70ed7ef5-c8a9-4c72-96f6-9968e2a04cab",
      tries: 1,
      record: { event, context: { dependency: "journal" } },
    },
  ];
  const claim = jest.fn().mockResolvedValue(record("boards.get"));
  const db = {
    $queryRaw: claim,
    $executeRaw: jest.fn(),
    journalDelivery: { updateMany: jest.fn() },
  };
  const transport = new JournalDelivery(db as never);
  Object.defineProperty(transport, "endpoint", {
    value: new URL("https://collector.invalid"),
  });
  const fetch = jest
    .spyOn(global, "fetch")
    .mockImplementation(async () => new Response(null, { status: 503 }));
  for (let i = 0; i < 3; i++) await transport.drain();
  expect(rows().map((row) => row.code)).toEqual(["dependency_unavailable"]);
  fetch.mockImplementation(async () => Response.json({ accepted: 1 }));
  claim.mockResolvedValueOnce(record("runtime.dependency"));
  await transport.drain();
  expect(rows()).toHaveLength(1);
  await transport.drain();
  expect(rows().map((row) => row.code)).toEqual([
    "dependency_unavailable",
    "dependency_recovered",
  ]);
  claim.mockResolvedValueOnce(record("runtime.dependency"));
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await transport.drain();
  expect(rows()).toHaveLength(2);
  expect(fetch).toHaveBeenCalledTimes(6);
  await transport.stop();
});

it("keeps database delivery failure separate from application success and stops retries on shutdown", async () => {
  jest.useFakeTimers();
  try {
    const claim = jest.fn().mockRejectedValue(new Error("private"));
    const transport = new JournalDelivery({ $queryRaw: claim } as never);
    Object.defineProperty(transport, "endpoint", {
      value: new URL("https://collector.invalid"),
    });
    transport.wake();
    await jest.advanceTimersByTimeAsync(6100);
    expect(claim).toHaveBeenCalledTimes(4);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      event: "runtime.dependency",
      code: "dependency_unavailable",
      context: { dependency: "journal" },
    });
    expect(JSON.stringify(rows())).not.toContain("private");
    await transport.stop();
    await jest.advanceTimersByTimeAsync(6100);
    expect(claim).toHaveBeenCalledTimes(4);
  } finally {
    jest.useRealTimers();
  }
});

it("reports PostgreSQL failure before Nest initialization without any DB or fallback secrets", () => {
  const failure = new Prisma.PrismaClientInitializationError(
    "private query and DSN",
    "private version",
    "P1001",
  );
  const entries = bootstrapFailures(failure, Date.now());
  expect(entries).toMatchObject([
    {
      event: "runtime.dependency",
      code: "dependency_unavailable",
      level: "error",
      runId: bootId,
      context: { bootId, operationId: bootId, dependency: "postgres" },
    },
    {
      event: "runtime.api",
      code: "api_start_failed",
      level: "error",
      runId: bootId,
      context: { bootId, operationId: bootId, dependency: "runtime" },
    },
  ]);
  expect(JSON.stringify(entries)).not.toMatch(/private|query|DSN|P1001/);
  expect(
    bootstrapFailures(new Error("prefix not reserved"), Date.now()),
  ).toHaveLength(1);
  expect(history).not.toHaveBeenCalled();
});
