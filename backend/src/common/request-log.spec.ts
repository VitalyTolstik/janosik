import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Response } from "express";
import type { JournalHistoryService } from "./journal-history.service";
import { requestContext } from "./request-context";
import { RequestLogMiddleware } from "./request-log.middleware";
import {
  buildRequestLogEntry,
  markRequestLog,
  commandContext,
  failureVersions,
  isHeldReadyPoll,
  operationOf,
  sanitizeRequestPath,
  toRequestLogLine,
  type LoggedRequest,
  type RequestLogService,
} from "./request-log";
import { markBackpressure } from "./traffic.service";

function response(
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const values = new Map(Object.entries(headers));
  return {
    statusCode: status,
    headersSent: true,
    getHeader: (name: string) => values.get(name),
  } as unknown as Response;
}

function request(overrides: Partial<LoggedRequest> = {}): LoggedRequest {
  return {
    method: "GET",
    originalUrl: "/api/v1/boards/board-1?token=secret",
    params: {},
    headers: {},
    ...overrides,
  } as unknown as LoggedRequest;
}

describe("sanitizeRequestPath (TASK-166.10)", () => {
  it("drops the query string", () => {
    expect(sanitizeRequestPath("/api/v1/boards/b1?since=1&apiTokenId=t1")).toBe(
      "/api/v1/boards/b1",
    );
  });

  it("redacts a public share token", () => {
    expect(sanitizeRequestPath("/api/v1/share/super-secret-token")).toBe(
      "/api/v1/share/[redacted]",
    );
    expect(
      sanitizeRequestPath("/api/v1/share/super-secret-token/events?since=4"),
    ).toBe("/api/v1/share/[redacted]/events");
  });
});

describe("operationOf", () => {
  it.each([
    ["POST", "/api/v1/boards/b1/approvals", 201, "approval_created"],
    [
      "POST",
      "/api/v1/boards/b1/approvals/a1/decision",
      200,
      "approval_decided",
    ],
    ["POST", "/api/v1/boards/b1/agents/pause", 200, "agent_paused"],
    ["POST", "/api/v1/agents/resume-all", 200, "agent_resumed"],
    ["POST", "/api/v1/boards/b1/commands/batch", 200, "run_applied"],
    ["POST", "/api/v1/boards/b1/plans/apply", 200, "run_applied"],
    ["POST", "/api/v1/boards/b1/runs/r1/revert", 200, "run_reverted"],
  ])("classifies %s %s", (method, path, status, expected) => {
    expect(operationOf(method, path, status)).toBe(expected);
  });

  it("ignores reads and failures", () => {
    expect(operationOf("GET", "/api/v1/boards/b1/approvals", 200)).toBe(
      undefined,
    );
    expect(operationOf("POST", "/api/v1/boards/b1/approvals", 403)).toBe(
      undefined,
    );
  });
});

it("does not invent an HTTP success before the first response headers", () => {
  const req = request({
    method: "POST",
    originalUrl: "/api/v1/boards/board-1/commands/batch",
  });
  const res = Object.assign(response(200, { "x-request-id": "pending" }), {
    headersSent: false,
  });
  const entry = buildRequestLogEntry(req, res, 0, 10, true);
  expect(entry).toMatchObject({
    requestId: "pending",
    status: 0,
    code: "client_disconnected",
    context: { response: "disconnected" },
  });
  expect(entry.operation).toBeUndefined();
  expect(JSON.parse(toRequestLogLine(entry))).not.toHaveProperty("status");
  expect(buildRequestLogEntry(req, response(200), 0, 10, true).status).toBe(
    200,
  );
});

it.each([
  { headersSent: false, finished: false, status: 0 },
  { headersSent: true, finished: false, status: 503 },
  { headersSent: true, finished: true, status: 503 },
])(
  "logs the actual frontend recovery response ($headersSent, $finished)",
  ({ headersSent, finished, status }) => {
    const attemptId = randomUUID();
    const req = Object.assign(
      request({
        originalUrl: "/app/s/private-link",
        headers: { "x-attempt-id": attemptId },
      }),
      {
        get: (name: string) =>
          name === "x-attempt-id" ? attemptId : undefined,
      },
    );
    const headers = new Map<string, string>();
    const get = (name: string) => headers.get(name);
    const res = Object.assign(new EventEmitter(), {
      statusCode: headersSent ? 503 : 200,
      headersSent,
      writableFinished: finished,
      setHeader: (name: string, value: string) => headers.set(name, value),
      getHeader: get,
      get,
    }) as unknown as Response;
    const record = jest.fn(),
      finish = jest.fn();
    const middleware = new RequestLogMiddleware(
      { record } as unknown as RequestLogService,
      {
        durable: true,
        begin: jest.fn(),
        finish,
      } as unknown as JournalHistoryService,
    );
    requestContext(req, res, () =>
      middleware.use(req, res, () => {
        markRequestLog(res, {
          action: "frontend.static",
          context: { stage: "static", route: "app" },
        });
        markRequestLog(res, {
          action: "frontend.gateway",
          code: "service_unavailable",
        });
        if (finished) res.emit("finish");
        res.emit("close");
      }),
    );
    expect(record).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
    const entry = record.mock.calls[0][0];
    expect(finish.mock.calls[0][1]).toBe(entry);
    expect(entry).toMatchObject({
      status,
      requestId: get("x-request-id"),
      path: "/_janosik/gateway",
      action: "frontend.gateway",
      code: headersSent ? "service_unavailable" : "client_disconnected",
      context: { attemptId, response: finished ? "complete" : "disconnected" },
    });
    expect(toRequestLogLine(entry)).not.toContain("private-link");
  },
);

describe("buildRequestLogEntry", () => {
  it("carries attribution and no request content", () => {
    const entry = buildRequestLogEntry(
      request({
        method: "POST",
        originalUrl: "/api/v1/boards/board-1/commands?token=leak",
        params: { id: "board-1" },
        auth: {
          via: "pat",
          apiTokenId: "token-1",
          apiTokenName: "ci",
          agentSessionId: "session-1",
        },
        agentSession: { id: "session-1" } as never,
        boardMembership: { boardId: "board-1" },
        user: { id: "user-1" },
        body: { action: { title: "Top secret card" } },
        headers: { authorization: "Bearer jnk_super-secret" },
        rateLimit: {
          scope: "token",
          allowed: true,
          limit: 10,
          remaining: 9,
          resetAt: 1_700_000_060_000,
          retryAfter: 60,
        },
      }),
      response(200, { "x-request-id": "req-1" }),
      1_700_000_000_000,
      1_700_000_000_012,
    );

    expect(entry).toMatchObject({
      event: "request",
      requestId: "req-1",
      method: "POST",
      path: "/api/v1/boards/board-1/commands",
      status: 200,
      durationMs: 12,
      actorType: "agent",
      actorId: "user-1",
      boardId: "board-1",
      apiTokenId: "token-1",
      agentSessionId: "session-1",
      rateLimit: { scope: "token", limit: 10, remaining: 9 },
    });

    const line = toRequestLogLine(entry);
    expect(line).not.toContain("Top secret card");
    expect(line).not.toContain("jnk_super-secret");
    expect(line).not.toContain("leak");
    expect(JSON.parse(line)).toEqual(entry);
  });

  it("keeps a public share token out of the line", () => {
    const entry = buildRequestLogEntry(
      request({ originalUrl: "/api/v1/share/secret-token" }),
      response(404),
      Date.now(),
    );
    expect(entry.path).toBe("/api/v1/share/[redacted]");
    expect(toRequestLogLine(entry)).not.toContain("secret-token");
  });

  it("does not mistake the import route for a board id", () => {
    const entry = buildRequestLogEntry(
      request({
        method: "POST",
        originalUrl: "/api/v1/boards/import",
        user: { id: "user-1" },
      }),
      response(201),
      Date.now(),
    );
    expect(entry.boardId).toBeUndefined();
  });

  it("does not mistake the ready or search routes for board ids", () => {
    for (const path of ["/api/v1/boards/ready", "/api/v1/boards/search"]) {
      const entry = buildRequestLogEntry(
        request({ originalUrl: path, user: { id: "user-1" } }),
        response(200),
        Date.now(),
      );
      expect(entry.path).toBe(path);
      expect(entry.boardId).toBeUndefined();
    }
  });

  it("marks only a successful held ready poll for latency exclusion", () => {
    expect(isHeldReadyPoll(204, "1")).toBe(true);
    expect(isHeldReadyPoll(200, "1")).toBe(true);
    expect(isHeldReadyPoll(200, undefined)).toBe(false);
    expect(isHeldReadyPoll(503, "1")).toBe(false);
    expect(isHeldReadyPoll(400, "1")).toBe(false);

    const held = buildRequestLogEntry(
      request({
        originalUrl: "/api/v1/boards/b1/ready?wait=25000",
        user: { id: "user-1" },
        boardMembership: { boardId: "b1" },
      }),
      response(204, { "X-Ready-Held": "1" }),
      Date.now(),
    );
    expect(held.longPoll).toBe(true);

    const refused = buildRequestLogEntry(
      request({
        originalUrl: "/api/v1/boards/b1/ready?wait=25000",
        user: { id: "user-1" },
        boardMembership: { boardId: "b1" },
      }),
      response(503, { "X-Ready-Held": "1" }),
      Date.now(),
    );
    expect(refused.longPoll).toBeUndefined();
  });

  it("marks every 429 as rate limited, including the global throttler", () => {
    const entry = buildRequestLogEntry(
      request({ originalUrl: "/api/v1/boards/board-1" }),
      response(429),
      Date.now(),
    );
    expect(entry.rateLimited).toBe(true);
    const explicit = buildRequestLogEntry(
      request({
        originalUrl: "/api/v1/boards/board-1/commands",
        rateLimited: true,
      }),
      response(503),
      Date.now(),
    );
    expect(explicit.rateLimited).toBe(true);
  });

  it("marks a board-read 503 as read backpressure", () => {
    const response503 = response(503);
    markBackpressure(response503, "board_read");
    const entry = buildRequestLogEntry(
      request({ originalUrl: "/api/v1/boards/board-1" }),
      response503,
      Date.now(),
    );
    expect(entry.backpressure).toBe("board_read");
    expect(entry.rateLimited).toBeUndefined();
  });

  it("marks admin and anonymous callers without inventing ids", () => {
    const admin = buildRequestLogEntry(
      request({
        originalUrl: "/api/v1/AdMiN/metrics/",
        adminSession: { adminId: "admin-1", familyId: "family-1" },
        user: { id: "admin-1" },
      }),
      response(200),
      Date.now(),
    );
    expect(admin).toMatchObject({ actorType: "admin", actorId: "admin-1" });
    expect(admin.apiTokenId).toBeUndefined();

    const user = buildRequestLogEntry(
      request({
        originalUrl: "/api/v1/admin/metrics",
        user: { id: "user-1" },
        auth: { via: "jwt", impersonatedBy: "admin-1" },
      }),
      response(401),
      Date.now(),
    );
    expect(user).toMatchObject({ actorType: "admin", actorId: "admin-1" });

    const anonymous = buildRequestLogEntry(
      request({ originalUrl: "/api/v1/health" }),
      response(200),
      Date.now(),
    );
    expect(anonymous.actorType).toBe("anonymous");
    expect(anonymous.actorId).toBeUndefined();
  });
});

it("keeps typed preconditions on command errors and takes retry delay from the actual response", () => {
  const id = "56b434ca-c123-48fb-b60c-a8508457d730";
  const res = response(409);
  markRequestLog(res, {
    action: "card.move",
    context: commandContext(id, { ["card:" + id]: 6 }),
  });
  markRequestLog(
    res,
    { code: "version_conflict", context: { currentVersion: 7 } },
    true,
  );
  expect(buildRequestLogEntry(request(), res, 0)).toMatchObject({
    action: "card.move",
    code: "version_conflict",
    context: { cardId: id, expectedVersion: 6, currentVersion: 7 },
  });
  expect(commandContext("not-a-safe-id")).toEqual({});
  expect(
    buildRequestLogEntry(request(), response(429, { "Retry-After": "42" }), 0)
      .context?.retryAfter,
  ).toBe(42);
  expect(
    buildRequestLogEntry(request(), response(503), 0).context?.retryAfter,
  ).toBeUndefined();
});

it("separates the board sequence from the selected card version", () => {
  const id = "56b434ca-c123-48fb-b60c-a8508457d730";
  const res = response(409);
  markRequestLog(res, { context: commandContext(id, { ["card:" + id]: 5 }) });
  expect(
    failureVersions(res, 983, { ["card:" + id]: 6, ["column:" + id]: 8 }),
  ).toEqual({ currentVersion: 6, boardVersion: 983 });
  expect(failureVersions(res, 983, { ["column:" + id]: 8 })).toEqual({
    boardVersion: 983,
  });
});
it("does not grant actor status from the admin URL or expose unregistered routes", () => {
  const entry = buildRequestLogEntry(
    request({
      originalUrl: "/api/v1/admin/users",
      route: { path: "/api/v1/admin/users" },
    }),
    response(401),
    0,
  );
  expect(entry.context).toMatchObject({
    actor: "anonymous",
    method: "GET",
    route: "admin/users",
  });
  expect(
    buildRequestLogEntry(
      request({ route: { path: "/api/v1/admin/private-input" } }),
      response(404),
      0,
    ).context?.route,
  ).toBeUndefined();
});
it("identifies a preview even when the revert endpoint answers 200", () => {
  const res = response(200);
  markRequestLog(res, {
    action: "runs.revert_preview",
    context: { mode: "preview", canRevert: false },
  });
  const entry = buildRequestLogEntry(
    request({
      method: "POST",
      originalUrl: "/api/v1/boards/board/runs/run/revert",
    }),
    res,
    0,
  );
  expect(entry.operation).toBeUndefined();
  expect(entry.action).toBe("runs.revert_preview");
  expect(entry.context?.canRevert).toBe(false);
});

it("classifies a personal download using the actual transfer result", () => {
  const logged = request({
    route: { path: "/api/v1/users/me/export/:id/download" },
  });
  const res = response(200);
  expect(buildRequestLogEntry(logged, res, 0).code).toBe("transfer_completed");
  expect(buildRequestLogEntry(logged, res, 0, 1, true).code).toBe(
    "client_disconnected",
  );
  markRequestLog(res, { code: "transfer_failed", journalLevel: "error" });
  expect(buildRequestLogEntry(logged, res, 0, 1, true)).toMatchObject({
    status: 200,
    code: "transfer_failed",
    journalLevel: "error",
    context: { response: "failed" },
  });
});
