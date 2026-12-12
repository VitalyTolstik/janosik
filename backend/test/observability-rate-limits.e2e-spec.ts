import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { PrismaService } from "@/common/prisma/prisma.service";
import { RequestLogService } from "@/common/request-log";
import { JournalService } from "@/common/journal.service";
import { consumeBoardRateLimit, resetRateLimits } from "@/common/rate-limit";
import {
  BOARD_COMMAND_QUEUE_MAX_BYTES,
  boardCommandQueueStats,
  enqueueBoardCommand,
  resetBoardCommandQueues,
} from "@/common/board-rate-limit";
import { TrafficService } from "@/common/traffic.service";
import { recentQueueJobs, resetQueueJobLog } from "@/ops/queue-core";
import {
  setAgentCommandQueueMs,
  setAgentSessionRateLimit,
  setAgentTokenRateLimit,
  setBoardRateLimit,
} from "@/config/rate-limit";
import { wipeAll } from "./support/wipe";

const OWNER_EMAIL = "observability@example.com";
const PASSWORD = "correct horse battery";
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

/**
 * TASK-166.10: agent rate limits, structured request logs, metrics and queue
 * attribution. The spec uses a dedicated board set so the per-board and
 * per-session buckets cannot be exhausted by another case.
 */
describe("Observability and agent rate limits (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let logs: RequestLogService;
  let traffic: TrafficService;
  let session: string;
  let ownerId: string;
  let boardId: string;
  let otherBoardId: string;
  let cardId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    logs = app.get(RequestLogService);
    traffic = app.get(TrafficService);
    await wipeAll(prisma);
    resetRateLimits();
    resetQueueJobLog();

    const registered = await server()
      .post("/api/v1/auth/register")
      .send({ email: OWNER_EMAIL, password: PASSWORD, displayName: "Owner" })
      .expect(201);
    session = registered.body.accessToken as string;
    ownerId = registered.body.user.id as string;

    boardId = await createBoard("Observability board");
    otherBoardId = await createBoard("Other board");
    cardId = "card-obs-1";
    await command({
      type: "ADD_COLUMN",
      newColumnId: "col-obs",
      title: "Todo",
    });
    await command({
      type: "ADD_CARD",
      newCardId: cardId,
      columnId: "col-obs",
      title: "Evidence",
    });
  });

  afterAll(async () => {
    setBoardRateLimit(null);
    setAgentSessionRateLimit(null);
    setAgentTokenRateLimit(null);
    setAgentCommandQueueMs(null);
    resetRateLimits();
    resetBoardCommandQueues();
    await wipeAll(prisma);
    await app.close();
  });

  beforeEach(() => {
    setBoardRateLimit(null);
    setAgentSessionRateLimit(null);
    setAgentTokenRateLimit(null);
    setAgentCommandQueueMs(null);
    resetRateLimits();
    resetBoardCommandQueues();
  });

  const server = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function createBoard(title: string): Promise<string> {
    return server()
      .post("/api/v1/boards")
      .set(auth(session))
      .send({ title })
      .expect(201)
      .then((res) => res.body.id as string);
  }

  async function command(action: Record<string, unknown>): Promise<void> {
    await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(session))
      .send({
        commandId: randomUUID(),
        action: { boardId, at: Date.now(), ...action },
      })
      .expect(200);
  }

  async function createToken(
    name: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    return server()
      .post("/api/v1/users/me/tokens")
      .set(auth(session))
      .send({ name, ...extra })
      .expect(201)
      .then((res) => res.body.token as string);
  }

  async function startSession(pat: string): Promise<string> {
    return server()
      .post(`/api/v1/boards/${boardId}/agent-sessions`)
      .set(auth(pat))
      .send({ name: `session-${randomUUID()}` })
      .expect(201)
      .then((res) => res.body.id as string);
  }

  it("journals rejected bodies under the support code returned by the parser", async () => {
    const journal = jest.spyOn(app.get(JournalService), "push");
    try {
      for (const [body, status, code] of [
        ['{"incomplete":', 400, "validation_failed"],
        [
          JSON.stringify({ email: "x".repeat(300 * 1024) }),
          413,
          "payload_too_large",
        ],
      ] as const) {
        const response = await server()
          .post("/api/v1/auth/login")
          .set("Content-Type", "application/json")
          .send(body)
          .expect(status);
        expect(
          journal.mock.calls
            .flat()
            .filter(
              (entry) => entry.requestId === response.headers["x-request-id"],
            ),
        ).toEqual([expect.objectContaining({ status, code })]);
      }
    } finally {
      journal.mockRestore();
    }
  });

  it("journals rejected commands without using action text from the request", async () => {
    const journal = jest.spyOn(app.get(JournalService), "push");
    try {
      const invalid = {
        commandId: randomUUID(),
        action: { type: "private command text", boardId, at: Date.now() },
      };
      for (const [route, body, event] of [
        ["commands", invalid, "commands.create"],
        ["commands/batch", { commands: [invalid] }, "commands.batch"],
      ] as const) {
        const response = await server()
          .post(`/api/v1/boards/${boardId}/${route}`)
          .set(auth(session))
          .send(body)
          .expect(400);
        expect(
          journal.mock.calls
            .flat()
            .filter(
              (entry) => entry.requestId === response.headers["x-request-id"],
            ),
        ).toEqual([expect.objectContaining({ status: 400, event })]);
      }
    } finally {
      journal.mockRestore();
    }
  });

  it("applies a shared per-board budget to agent traffic and isolates boards", async () => {
    setBoardRateLimit(2);
    const pat = await createToken("board-budget");

    await server().get(`/api/v1/boards/${boardId}`).set(auth(pat)).expect(200);
    const second = await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(pat))
      .expect(200);
    expect(second.headers["x-ratelimit-scope"]).toBe("board");

    const denied = await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(pat))
      .expect(429);
    expect(denied.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      retryAfter: Number(denied.headers["retry-after"]),
      requestId: denied.headers["x-request-id"],
      scope: "board",
    });
    expect(denied.headers["x-ratelimit-scope"]).toBe("board");
    expect(denied.headers["x-ratelimit-remaining"]).toBe("0");
    expect(
      traffic.snapshot().telemetry?.rateLimited.board,
    ).toBeGreaterThanOrEqual(1);

    // Another board is a separate bucket for the same token.
    await server()
      .get(`/api/v1/boards/${otherBoardId}`)
      .set(auth(pat))
      .expect(200);
  });

  it("applies a per-session budget and leaves a sibling session alone", async () => {
    setAgentSessionRateLimit(2);
    const pat = await createToken("session-budget");
    const first = await startSession(pat);
    const second = await startSession(pat);
    const heartbeat = (sessionId: string) =>
      server()
        .post(`/api/v1/boards/${boardId}/agent-sessions/${sessionId}/heartbeat`)
        .set(auth(pat))
        .send({});

    await heartbeat(first).expect(200);
    await heartbeat(first).expect(200);
    const denied = await heartbeat(first).expect(429);
    expect(denied.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "session",
    });
    expect(denied.headers["x-ratelimit-scope"]).toBe("session");

    await heartbeat(second).expect(200);
  });

  it("keeps a noisy token from starving the board", async () => {
    setBoardRateLimit(100);
    setAgentTokenRateLimit(2);
    const noisy = await createToken("noisy-token");
    const quiet = await createToken("quiet-token");

    await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(noisy))
      .expect(200);
    await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(noisy))
      .expect(200);
    const limited = await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(noisy))
      .expect(429);
    expect(limited.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "token",
    });
    expect(limited.headers["x-ratelimit-scope"]).toBe("token");

    // The board still has room for an unrelated agent.
    await server()
      .get(`/api/v1/boards/${boardId}`)
      .set(auth(quiet))
      .expect(200);
  });

  it("caps an explicit token limit at the derived agent share", async () => {
    setBoardRateLimit(1_000);
    setAgentTokenRateLimit(2);
    const noisy = await createToken("explicit-noisy", {
      rateLimitPerMinute: 100_000,
    });
    const quiet = await createToken("explicit-quiet");

    // The 100k/min key is capped at the derived share while a parallel quiet
    // agent on the same board keeps working.
    const responses = await Promise.all([
      server().get(`/api/v1/boards/${boardId}`).set(auth(noisy)),
      server().get(`/api/v1/boards/${boardId}`).set(auth(noisy)),
      server().get(`/api/v1/boards/${boardId}`).set(auth(noisy)),
      server().get(`/api/v1/boards/${boardId}`).set(auth(quiet)),
    ]);
    expect(responses.map((res) => res.status).sort()).toEqual([
      200, 200, 200, 429,
    ]);
    expect(responses[3]!.status).toBe(200);
    const limited = responses.find((res) => res.status === 429)!;
    expect(limited.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "token",
    });
  });

  it("charges a batch by its command count on the board and token budgets", async () => {
    setBoardRateLimit(2);
    setAgentCommandQueueMs(0);
    const pat = await createToken("batch-cost");
    const batch = (titles: string[]) =>
      server()
        .post(`/api/v1/boards/${boardId}/commands/batch`)
        .set(auth(pat))
        .send({
          commands: titles.map((title) => ({
            commandId: randomUUID(),
            action: {
              boardId,
              at: Date.now(),
              type: "RENAME_BOARD",
              title,
            },
          })),
        });

    await batch(["Batch one", "Batch two"]).expect(200);
    const denied = await batch(["Batch three"]).expect(503);
    expect(denied.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "board",
      retryAfter: Number(denied.headers["retry-after"]),
    });

    // A two-command batch also spends two tokens of the token budget.
    resetRateLimits();
    setBoardRateLimit(1_000);
    setAgentTokenRateLimit(3);
    await batch(["Batch four", "Batch five"]).expect(200);
    const tokenDenied = await batch(["Batch six", "Batch seven"]).expect(429);
    expect(tokenDenied.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "token",
    });

    const quiet = await createToken("batch-quiet");
    await server()
      .post(`/api/v1/boards/${boardId}/commands/batch`)
      .set(auth(quiet))
      .send({
        commands: [
          {
            commandId: randomUUID(),
            action: {
              boardId,
              at: Date.now(),
              type: "RENAME_BOARD",
              title: "Quiet batch",
            },
          },
        ],
      })
      .expect(200);
  });

  it("charges a batch to the session budget too", async () => {
    setBoardRateLimit(1_000);
    setAgentTokenRateLimit(1_000);
    setAgentSessionRateLimit(3);
    const pat = await createToken("batch-session-cost");
    const sessionId = await startSession(pat);
    const batch = () =>
      server()
        .post(`/api/v1/boards/${boardId}/commands/batch`)
        .set(auth(pat))
        .set("X-Agent-Session", sessionId)
        .send({
          commands: [1, 2].map((index) => ({
            commandId: randomUUID(),
            action: {
              boardId,
              at: Date.now(),
              type: "RENAME_BOARD",
              title: `Session batch ${index}`,
            },
          })),
        });

    await batch().expect(200);
    const denied = await batch().expect(429);
    expect(denied.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "session",
    });
  });

  it("charges a gzip batched body by its serialized parsed queue bytes", async () => {
    setBoardRateLimit(1);
    setAgentCommandQueueMs(5_000);
    const pat = await createToken("gzip-batch");
    consumeBoardRateLimit(boardId, 1);

    const commands = Array.from({ length: 100 }, (_, index) => ({
      commandId: `gzip-cmd-${index}`,
      action: {
        boardId,
        at: Date.now(),
        type: "RENAME_BOARD",
        title: `Gzip batch ${index} ${"g".repeat(2_048)}`,
      },
    }));
    const parsed = Buffer.from(JSON.stringify({ commands }));
    const compressed = gzipSync(parsed);
    expect(parsed.length).toBeGreaterThan(100_000);
    expect(compressed.length).toBeLessThan(parsed.length / 10);

    const fillBytes = BOARD_COMMAND_QUEUE_MAX_BYTES - compressed.length - 1;
    expect(fillBytes).toBeGreaterThan(0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const filler = enqueueBoardCommand(boardId, () => gate, {
      bytes: fillBytes,
      maxBytes: BOARD_COMMAND_QUEUE_MAX_BYTES,
    });
    try {
      const started = Date.now();
      const response = await server()
        .post(`/api/v1/boards/${boardId}/commands/batch`)
        .set(auth(pat))
        .set("Content-Type", "application/json")
        .set("Content-Encoding", "gzip")
        .serialize((data) => data)
        .send(compressed);
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({
        code: "rate_limited",
        retryable: true,
        scope: "board",
      });
      expect(response.headers["x-ratelimit-queued-ms"]).toBe("0");
      // A compressed Content-Length would fit the 1 KiB headroom and wait for
      // the 5 s queue; the decompressed bytes must reject it immediately.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(boardCommandQueueStats(boardId).bytes).toBe(fillBytes);
    } finally {
      release();
      await filler;
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it("rejects a deep JSON body instead of queueing it as zero bytes", async () => {
    setBoardRateLimit(1);
    setAgentCommandQueueMs(5_000);
    const pat = await createToken("deep-json");
    const deep = '{"a":'.repeat(6_000) + "null" + "}".repeat(6_000);
    const body =
      '{"commands":[{"commandId":"deep","action":{"type":"RENAME_BOARD",' +
      '"title":"Deep","at":' +
      Date.now() +
      ',"pad":"' +
      "x".repeat(2_000_000) +
      '","deep":' +
      deep +
      "}}]}";

    const first = await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(pat))
      .set("Content-Type", "application/json")
      .send(body);
    expect(first.status).toBe(400);
    expect(first.body).toMatchObject({
      code: "validation_failed",
    });
    expect(first.body.message).toMatch(/deeply nested/i);

    // The first request spent the board token. Leave one byte in the queue
    // so the second request is rejected whether V8 can serialize it or not.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const filler = enqueueBoardCommand(boardId, () => gate, {
      bytes: BOARD_COMMAND_QUEUE_MAX_BYTES - 1,
      maxBytes: BOARD_COMMAND_QUEUE_MAX_BYTES,
    });
    try {
      const second = await server()
        .post(`/api/v1/boards/${boardId}/commands`)
        .set(auth(pat))
        .set("Content-Type", "application/json")
        .send(body);
      expect(second.status).toBe(503);
      expect(second.body).toMatchObject({
        code: "rate_limited",
        retryable: true,
        scope: "board",
      });
      expect(second.headers["x-ratelimit-queued-ms"]).toBe("0");
    } finally {
      release();
      await filler;
    }
  });

  it("queues a command until the next board token and reports the wait", async () => {
    setBoardRateLimit(60);
    setAgentCommandQueueMs(1_500);
    const pat = await createToken("queue-succeed");
    // 60/min refills exactly one token per second. Drain the bucket; the
    // command then waits ~1 s, inside the queue budget.
    for (let i = 0; i < 60; i += 1) {
      consumeBoardRateLimit(boardId, 60);
    }

    const response = await server()
      .post(`/api/v1/boards/${boardId}/commands`)
      .set(auth(pat))
      .send({
        commandId: randomUUID(),
        action: {
          boardId,
          at: Date.now(),
          type: "RENAME_BOARD",
          title: "Queued rename",
        },
      })
      .expect(200);
    expect(Number(response.headers["x-ratelimit-queued-ms"])).toBeGreaterThan(
      500,
    );
  });

  it("answers a burst command with 503 Retry-After instead of an instant 429", async () => {
    setBoardRateLimit(1);
    setAgentCommandQueueMs(0);
    const pat = await createToken("command-burst");
    const commandId = randomUUID();
    const send = (title: string) =>
      server()
        .post(`/api/v1/boards/${boardId}/commands`)
        .set(auth(pat))
        .send({
          commandId,
          action: {
            boardId,
            at: Date.now(),
            type: "RENAME_BOARD",
            title,
          },
        });

    await send("One rename").expect(200);
    const denied = await send("One rename").expect(503);
    expect(denied.body).toMatchObject({
      code: "rate_limited",
      retryable: true,
      scope: "board",
      retryAfter: Number(denied.headers["retry-after"]),
    });
    expect(denied.headers["retry-after"]).toBeDefined();
    expect(denied.headers["x-ratelimit-scope"]).toBe("board");
    expect(
      traffic.snapshot().telemetry?.rateLimited.board,
    ).toBeGreaterThanOrEqual(1);

    // The write was refused before the handler, so the same command is still
    // safe to send after the budget refills.
    resetRateLimits("board");
    await send("One rename").expect(200);
  });

  it("does not charge an owner's session for a foreign token's lifecycle requests", async () => {
    setAgentSessionRateLimit(2);
    const owner = await createToken("session-budget-owner");
    const foreign = await createToken("session-budget-foreign");
    const owned = await startSession(owner);
    const sibling = await startSession(owner);
    const lifecycle = (
      token: string,
      sessionId: string,
      operation: "heartbeat" | "end",
    ) =>
      server()
        .post(
          `/api/v1/boards/${boardId}/agent-sessions/${sessionId}/${operation}`,
        )
        .set(auth(token))
        .send({});
    for (const operation of ["heartbeat", "end"] as const) {
      const refused = await lifecycle(foreign, owned, operation).expect(403);
      expect(refused.body.code).toBe("agent_session_invalid");
    }
    await lifecycle(owner, owned, "heartbeat").expect(200);
    await lifecycle(owner, owned, "heartbeat").expect(200);
    const limited = await lifecycle(owner, owned, "heartbeat").expect(429);
    expect(limited.body.scope).toBe("session");
    expect(limited.headers["x-ratelimit-scope"]).toBe("session");
    await lifecycle(owner, sibling, "heartbeat").expect(200);
  });

  it("logs attributed requests and redacts public share tokens", async () => {
    logs.clear();
    const pat = await createToken("log-attribution");
    const startedAt = Date.now();

    await server().get(`/api/v1/boards/${boardId}`).set(auth(pat)).expect(200);
    await server().get("/api/v1/share/super-secret-share-token").expect(404);

    const entries = logs
      .recentEntries()
      .filter((entry) => entry.durationMs >= 0 && entry.requestId !== "");
    const boardEntry = entries.find(
      (entry) =>
        entry.path === `/api/v1/boards/${boardId}` &&
        entry.actorType === "agent",
    );
    expect(boardEntry).toMatchObject({
      method: "GET",
      status: 200,
      actorType: "agent",
      actorId: ownerId,
      boardId,
    });
    expect(boardEntry?.apiTokenId).toBeTruthy();
    expect(boardEntry?.requestId).toBeTruthy();

    const shareEntry = entries.find((entry) =>
      entry.path.startsWith("/api/v1/share/"),
    );
    expect(shareEntry?.path).toBe("/api/v1/share/[redacted]");
    const logged = JSON.stringify(logs.recentEntries());
    expect(logged).not.toContain("super-secret-share-token");
    expect(logged).not.toContain(PNG.toString("base64").slice(0, 16));
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(0);
  });

  it("puts token/session attribution on queued attachment jobs", async () => {
    resetQueueJobLog();
    const pat = await createToken("queue-attribution");
    const sessionId = await startSession(pat);

    await server()
      .post(`/api/v1/cards/${cardId}/attachments`)
      .set(auth(pat))
      .set("X-Agent-Session", sessionId)
      .attach("file", PNG, {
        filename: "evidence.png",
        contentType: "image/png",
      })
      .expect(201);

    const event = recentQueueJobs().find(
      (candidate) => candidate.queue === "media",
    );
    expect(event).toMatchObject({
      event: "queue.job",
      queue: "media",
      attribution: {
        actorType: "agent",
        actorId: ownerId,
        boardId,
        agentSessionId: sessionId,
      },
    });
    expect(event?.attribution?.apiTokenId).toBeTruthy();
    const line = JSON.stringify(event);
    expect(line).not.toContain("evidence.png");
    expect(line).not.toContain("PNG");
  });

  it("exposes attributable counters on the existing traffic snapshot", async () => {
    const pat = await createToken("metrics");
    await server().get(`/api/v1/boards/${boardId}`).set(auth(pat)).expect(200);

    const snapshot = traffic.snapshot();
    expect(snapshot.telemetry?.requests.agent).toBeGreaterThan(0);
    expect(snapshot.telemetry?.writes).toBeGreaterThan(0);
    expect(snapshot.telemetry?.latencyMs.count).toBeGreaterThan(0);
  });
});
