import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Request, Response } from "express";
import { HttpException } from "@nestjs/common";
import { ExecutionContextHost } from "@nestjs/core/helpers/execution-context-host";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { hash } from "argon2";
import request from "supertest";
import {
  API_ERROR_CODES,
  BOARD_ACTION_TYPES,
  BROWSER_JOURNAL_EVENTS,
  JOURNAL_ROUTES,
  type JournalRecord,
  type JournalEntityKind,
  type Board,
} from "@janosik/shared";
import { SecurityService } from "@/admin/security.service";
import { AppModule } from "@/app.module";
import { ACTION_REGISTRY } from "@/commands/command-validation";
import { setupApp } from "@/common/app-setup";
import { ApiExceptionFilter } from "@/common/api-exception.filter";
import { JournalHistoryService } from "@/common/journal-history.service";
import { outboundHttp, outboundSmtp } from "@/common/journal-outbound";
import * as tracking from "@/common/throttle-tracker";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { serveFrontends } from "@/common/serve-frontends";
import { REFRESH_COOKIE } from "@/auth/auth.types";
import { ADMIN_REFRESH_COOKIE } from "@/admin/admin.types";
import { FeatureFlagsService } from "@/ops/feature-flags.service";
import { QUEUE_NAMES } from "@/ops/queue-core";
import { enqueueJob, jobTrace, runJob } from "@/ops/queue-journal";
import {
  collector,
  JournalAudit,
  manifest,
} from "../../scripts/ci/journal-contract";
import { exerciseJournalActions } from "./support/journal-actions";
import { wipeAll } from "./support/wipe";

type Probe = {
  key: string;
  expected: Partial<JournalRecord> & { requestId: string };
};
const marker = "private-probe";
const prefix = "/api/v1/";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const routes: Record<string, string> = manifest.routes;

describe("Journal coverage against registered HTTP handlers and real storage", () => {
  const audit = new JournalAudit();
  const probes: Probe[] = [];
  const ids = new Set<string>();
  const commandsByRequest = new Map<
    string,
    {
      type: string;
      commandId: string;
      boardId: string;
      kind: JournalEntityKind;
      ref: string;
    }
  >();
  let app: NestExpressApplication;
  let database: PrismaService;
  let history: JournalHistoryService;
  let sink: Awaited<ReturnType<typeof collector>>;
  const dir = mkdtempSync(join(tmpdir(), "journal-static-"));
  const server = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: "Bearer " + token });

  beforeAll(async () => {
    sink = await collector();
    process.env.JOURNAL_TEST_ENDPOINT = sink.url;
    process.env.JANOSIK_JOURNAL_WRITE_TOKEN_FILE = sink.files.write;
    process.env.JANOSIK_JOURNAL_READ_TOKEN_FILE = sink.files.read;
    process.env.JANOSIK_JOURNAL_MANAGE_TOKEN_FILE = sink.files.manage;
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    // Exercise every typed code through the real exception filter in isolation
    // from operations whose failures require an outage or an external provider.
    app.use("/api/_journal-code", (req: Request, res: Response) => {
      const code = String(req.query.code);
      const error = new HttpException({ code, message: marker }, 400);
      new ApiExceptionFilter().catch(
        error,
        new ExecutionContextHost([req, res]),
      );
    });
    writeFileSync(join(dir, "index.html"), "app");
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "bundle.js"), "void 0");
    serveFrontends(app, { appBase: "/app/", appDir: dir, siteDir: "" });
    await app.init();
    database = app.get(PrismaService);
    history = app.get(JournalHistoryService);
    await wipeAll(database);
    expect(history.durable).toBe(true);
  });

  afterAll(async () => {
    try {
      await history?.flush();
      await app?.close();
    } finally {
      await sink?.stop();
      delete process.env.JOURNAL_TEST_ENDPOINT;
      delete process.env.JANOSIK_JOURNAL_WRITE_TOKEN_FILE;
      delete process.env.JANOSIK_JOURNAL_READ_TOKEN_FILE;
      delete process.env.JANOSIK_JOURNAL_MANAGE_TOKEN_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function capture(
    key: string,
    response: request.Response,
    event: string,
    context: JournalRecord["context"] = {},
    extra: Partial<JournalRecord> = {},
  ) {
    const requestId: string = response.headers["x-request-id"];
    audit.check(key, uuid.test(requestId), "missing server ID");
    if (!requestId) return;
    audit.check(key, !ids.has(requestId), "reused server ID");
    ids.add(requestId);
    const status = response.status;
    const endpoint = context.method + " " + context.route;
    if (Object.hasOwn(routes, endpoint))
      audit.check(
        "probe " +
          endpoint +
          (status < 400 && extra.code !== "oauth_failed"
            ? " accepted"
            : " rejected"),
        true,
        "",
      );
    probes.push({
      key,
      expected: {
        source: "api",
        requestId,
        event,
        status,
        level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        context: { response: "complete", ...context },
        ...extra,
      },
    });
    return requestId;
  }

  async function drain() {
    await history.flush();
    const until = Date.now() + 10000;
    while (await database.journalDelivery.count()) {
      if (Date.now() > until)
        throw new Error("Unacknowledged journal deliveries");
      await sleep(20);
    }
  }

  async function verify() {
    await drain();
    const rows = await database.journalAttempt.findMany({
      where: { requestId: { in: [...ids] } },
      include: { links: true },
    });
    for (const { key, expected } of probes) {
      const { requestId, event, status, level, context } = expected;
      const records = await sink.records(requestId);
      audit.record(key, records, expected);
      if (expected.source !== "api") continue;
      const found = rows.filter((row) => row.requestId === requestId);
      audit.check(
        key,
        found.length === 1,
        "missing or duplicate PostgreSQL attempt",
      );
      for (const row of found) {
        audit.check(
          key,
          row.event === event && row.status === status && row.level === level,
          "history differs from technical detail",
        );
        audit.check(
          key,
          row.delivery === "sent" && row.links.length > 0,
          "not delivered or no entity",
        );
        audit.check(
          key,
          !JSON.stringify(row.links, (_k, v) =>
            typeof v === "bigint" ? String(v) : v,
          ).includes(marker),
          "unsafe entity reference",
        );
        audit.check(
          key,
          row.route === (context?.route ?? null),
          "route mismatch",
        );
      }
      const page = await history.list({ kind: "request", value: requestId });
      const visible = page.records.filter(
        (record) => record.requestId === requestId,
      );
      audit.check(
        key,
        visible.length === 1 &&
          visible[0].event === event &&
          visible[0].entities.length > 0,
        "not visible in admin history",
      );
      if (expected.commandId && expected.code === "validation_failed")
        audit.check(
          key,
          visible[0]?.outcome === "failed",
          "wrong rejected command outcome",
        );
      const command = commandsByRequest.get(requestId);
      if (command) {
        const item = visible[0];
        const step = item?.steps?.[0];
        audit.check(
          key,
          item?.outcome === "changed" &&
            item.steps?.length === 1 &&
            step?.type === command.type &&
            step.outcome === "changed" &&
            step.command === command.commandId,
          "wrong command outcome",
        );
        const relations = new Map<JournalEntityKind, string>([
          ["command", command.commandId],
          ["board", command.boardId],
          [command.kind, command.ref],
        ]);
        for (const [kind, ref] of relations) {
          audit.check(
            key,
            item?.entities.some(
              (e) =>
                e.kind === kind &&
                e.ref === ref &&
                e.boardId === command.boardId,
            ),
            "missing " + kind + " relation",
          );
        }
        audit.check(
          key,
          !/removedLink|private-probe/.test(JSON.stringify(item)),
          "unsafe command history",
        );
      }
    }
  }

  it("reconciles all live entry points and anonymous outcomes", async () => {
    const router = app.getHttpAdapter().getInstance().router as {
      stack: Array<{
        route?: { path: string | string[]; methods: Record<string, boolean> };
      }>;
    };
    const registered: string[] = [];
    for (const { route } of router.stack) {
      if (!route) continue;
      for (const path of [route.path].flat()) {
        if (!path.startsWith(prefix)) continue;
        for (const [method, active] of Object.entries(route.methods))
          if (active)
            registered.push(
              method.toUpperCase() + " " + path.slice(prefix.length),
            );
      }
    }
    const keys = Object.keys(routes);
    audit.registry("Nest", keys, registered);
    audit.registry("collector templates", keys, JOURNAL_ROUTES);
    audit.registry("shared action", manifest.actions, BOARD_ACTION_TYPES);
    audit.registry(
      "validated action",
      manifest.actions,
      Object.keys(ACTION_REGISTRY),
    );
    audit.registry("API code", manifest.codes, API_ERROR_CODES);
    audit.registry("browser", manifest.browser, BROWSER_JOURNAL_EVENTS);
    audit.registry("queue", manifest.queues, Object.values(QUEUE_NAMES));
    for (const key of keys) {
      const [method, route] = key.split(" ");
      const path = route.replace(/:[a-zA-Z]+|\{\*rest\}/g, marker);
      const verb = method.toLowerCase() as
        "get" | "post" | "delete" | "patch" | "put";
      const operationId = randomUUID(),
        attemptId = randomUUID();
      const client = server();
      const req = client[verb](prefix + path)
        .set("X-Attempt-Id", attemptId)
        .set("X-Operation-Id", operationId)
        .set("X-Client-Section", "app")
        .set("X-Client-Request", "json")
        .set("X-Client-Release", "0.3.0")
        .query({ search: marker });
      const response = await req.timeout({ response: 5000, deadline: 6000 });
      const level =
        key === "GET auth/oauth/:provider/callback"
          ? { level: "warn" as const, code: "oauth_failed" }
          : {};
      capture(
        key,
        response,
        routes[key],
        {
          method,
          route,
          actor: "anonymous",
          operationId,
          attemptId,
          section: "app",
          requestType: "json",
          clientRelease: "0.3.0",
        },
        level,
      );
      audit.check(key, response.status < 500, "unexpected server error");
    }
  }, 60000);

  it("records dependency failures on public configuration and idempotent logout routes", async () => {
    // These handlers accept anonymous requests and unknown refresh cookies.
    // Fail only the dependency read. Keep the route, exception filter,
    // middleware, journal writes and master-panel lookup live.
    const unavailable = new Error(marker);
    const cases = [
      {
        method: "get",
        route: "auth/config",
        fail: () =>
          jest
            .spyOn(app.get(FeatureFlagsService), "isEnabled")
            .mockRejectedValueOnce(unavailable),
      },
      {
        method: "get",
        route: "auth/oauth/providers",
        fail: () =>
          jest
            .spyOn(database.oAuthProviderSettings, "findMany")
            .mockRejectedValueOnce(unavailable),
      },
      {
        method: "post",
        route: "auth/logout",
        cookie: REFRESH_COOKIE,
        fail: () =>
          jest
            .spyOn(database.refreshToken, "findUnique")
            .mockRejectedValueOnce(unavailable),
      },
      {
        method: "post",
        route: "admin/auth/logout",
        cookie: ADMIN_REFRESH_COOKIE,
        fail: () =>
          jest
            .spyOn(database.adminRefreshToken, "findUnique")
            .mockRejectedValueOnce(unavailable),
      },
    ] as const;
    for (const entry of cases) {
      const fault = entry.fail();
      const method = entry.method === "post" ? "POST" : "GET";
      const route = entry.route;
      const key = method + " " + route;
      const client = server();
      try {
        const req = client[entry.method](prefix + route);
        if ("cookie" in entry) req.set("Cookie", entry.cookie + "=" + marker);
        const response = await req.expect(500);
        expect(fault).toHaveBeenCalled();
        capture(
          "dependency failure " + key,
          response,
          routes[key],
          { method, route, actor: "anonymous" },
          { code: "internal_error" },
        );
      } finally {
        fault.mockRestore();
      }
    }
  });

  it("accounts for each browser event, API error, malformed input, unknown routes, static files and protocol methods", async () => {
    for (const event of manifest.browser) {
      const release =
        event === "browser.javascript"
          ? "0.3.0-janosik-aaaa0001"
          : event === "browser.unhandled_rejection"
            ? "0.3.0-janosik-aaaa0002"
            : "0.3.0";
      const requestId = "web_" + randomUUID();
      const attemptId = randomUUID(),
        operationId = randomUUID();
      // The registry has more events than the per-browser minute budget.
      // Give each probe its own synthetic browser, keeping rate limits intact.
      const browser = jest
        .spyOn(tracking, "principalTracker")
        .mockReturnValueOnce("fixture:" + requestId);
      let response: request.Response;
      try {
        response = await server()
          .post(prefix + "browser-diagnostics")
          .set("Sec-Fetch-Site", "same-origin")
          .send({
            event,
            requestId,
            release,
            attemptId,
            operationId,
            requestType: "asset",
            section: "app",
            ignored: marker,
          });
      } finally {
        browser.mockRestore();
      }
      audit.check(
        event,
        response.status === 204,
        `browser delivery not acknowledged (HTTP ${response.status})`,
      );
      capture(event + " receipt", response, "diagnostics.post", {
        method: "POST",
        route: "browser-diagnostics",
      });
      probes.push({
        key: event,
        expected: {
          requestId,
          event,
          source: "browser",
          release,
          level: [
            "browser.react",
            "browser.route",
            "browser.javascript",
            "browser.unhandled_rejection",
          ].includes(event)
            ? "error"
            : "warn",
          context: {
            attemptId,
            operationId,
            section: "app",
            requestType: "asset",
          },
        },
      });
    }
    for (const code of manifest.codes) {
      const response = await server()
        .post("/api/_journal-code")
        .query({ code });
      capture(
        "code " + code,
        response,
        "http.post",
        { method: "POST" },
        { code },
      );
    }
    capture(
      "early parser",
      await server()
        .post(prefix + "auth/login")
        .type("json")
        .send("{")
        .expect(400),
      "http.post",
      { method: "POST" },
    );
    capture(
      "unmatched",
      await server()
        .get(prefix + marker)
        .expect(404),
      "http.get",
      { method: "GET" },
    );
    capture("HEAD", await server().head(prefix + "health"), "health.head", {
      method: "HEAD",
      route: "health",
      payload: "empty",
    });
    capture(
      "OPTIONS",
      await server().options(prefix + "health"),
      "http.options",
      { method: "OPTIONS" },
    );
    for (const [path, route] of [
      ["/app/s/" + marker, "app"],
      ["/app/assets/bundle.js", "asset"],
    ]) {
      const response = await server().get(path).expect(200);
      capture("static " + route, response, "frontend.static", {
        method: "GET",
        stage: "static",
        route,
        cache: "off",
      });
      const cached = await server()
        .get(path)
        .set("If-None-Match", response.headers.etag)
        .expect(304);
      capture("cached " + route, cached, "frontend.static", {
        method: "GET",
        stage: "static",
        route,
        cache: "off",
        payload: "empty",
      });
    }
  }, 60000);

  it("records typed command attempts and verifies real read, write, replay and master-panel access", async () => {
    const email = "coverage@example.test",
      password = "test journal coverage password";
    const registration = await server()
      .post(prefix + "auth/register")
      .send({ email, password, displayName: marker })
      .expect(201);
    capture("registration", registration, "auth.register", {
      method: "POST",
      route: "auth/register",
    });
    const user = bearer(registration.body.accessToken);
    const board = await server()
      .post(prefix + "boards")
      .set(user)
      .send({ title: marker })
      .expect(201);
    const id = board.body.id;
    capture("create board", board, "boards.post", {
      method: "POST",
      route: "boards",
      actor: "human",
    });
    const commands = prefix + "boards/" + id + "/commands";
    for (const type of manifest.actions) {
      const commandId = randomUUID();
      const response = await server()
        .post(commands)
        .set(user)
        .send({ commandId, action: { type, at: "invalid", private: marker } });
      const key = "command " + type + " rejected";
      audit.check(
        key,
        response.status === 400 && response.body.code === "validation_failed",
        "expected command validation failure",
      );
      capture(
        key,
        response,
        type.toLowerCase(),
        {
          method: "POST",
          route: "boards/:id/commands",
          actor: "human",
          boardId: id,
        },
        { commandId, code: "validation_failed" },
      );
    }
    const commandId = randomUUID(),
      operationId = randomUUID();
    const payload = {
      commandId,
      action: {
        type: "RENAME_BOARD",
        at: Date.now(),
        title: "renamed " + marker,
      },
    };
    const changes: string[] = [];
    for (const outcome of ["changed", "replayed"]) {
      const attemptId = randomUUID();
      const response = await server()
        .post(commands)
        .set(user)
        .set("X-Operation-Id", operationId)
        .set("X-Attempt-Id", attemptId)
        .send(payload)
        .expect(200);
      const requestId = capture(
        outcome,
        response,
        "rename_board",
        {
          method: "POST",
          route: "boards/:id/commands",
          actor: "human",
          boardId: id,
          attemptId,
          operationId,
        },
        { commandId },
      );
      if (requestId) changes.push(requestId);
    }
    const read = await server()
      .get(prefix + "boards/" + id)
      .set(user)
      .query({ projection: "full" })
      .expect(200);
    capture("read board", read, "boards.get", {
      method: "GET",
      route: "boards/:id",
      actor: "human",
      boardId: id,
    });
    const owner = await database.adminUser.create({
      data: { email, role: "OWNER", passwordHash: await hash(password) },
    });
    const login = await server()
      .post(prefix + "admin/auth/login")
      .send({ email, password })
      .expect(200);
    capture("admin login", login, "admin.auth.post", {
      method: "POST",
      route: "admin/auth/login",
    });
    const admin = bearer(login.body.accessToken);
    for (const route of [
      "admin/auth/me",
      "admin/boards/:id/content",
      "admin/boards/:id/meta",
      "admin/demo",
      "admin/email-templates",
      "admin/flags",
      "admin/masters/:id/allowlist",
      "admin/metrics",
      "admin/oauth-providers",
      "admin/ops",
      "admin/retention",
      "admin/security",
      "admin/throttle-settings",
      "admin/traffic",
      "admin/users/:id/export",
      "boards/:id/agent-sessions",
      "boards/:id/approvals",
      "boards/:id/invitations",
      "users/me/notification-settings",
      "users/me/export/latest",
    ]) {
      const master = route.startsWith("admin/");
      const value = route.startsWith("admin/masters/")
        ? owner.id
        : route.startsWith("admin/users/")
          ? registration.body.user.id
          : id;
      const response = await server()
        .get(prefix + route.replace(":id", value))
        .set(master ? admin : user);
      audit.check(
        route,
        response.status === 200,
        "authorized read returned " + response.status,
      );
      capture("authorized read " + route, response, routes["GET " + route], {
        route,
        method: "GET",
        actor: master ? "admin" : "human",
        changedFields: undefined,
      });
    }
    await drain();
    // Reach operator and browser handlers whose success path is not part
    // of an ordinary application scenario. Use real guards and DB writes.
    const actorId: string = registration.body.user.id;
    const call = async (
      method: "patch" | "put" | "post" | "delete" | "get",
      route: string,
      params: Record<string, string>,
      body?: Record<string, unknown>,
    ) => {
      const master = route.startsWith("admin/");
      const key = method.toUpperCase() + " " + route;
      const path = route.replace(/:(\w+)/g, (_, name: string) => params[name]);
      const client = server();
      const req = client[method](prefix + path).set(master ? admin : user);
      if (body) req.send(body);
      const response = await req;
      if (response.status < 200 || response.status >= 300)
        throw new Error(key + " returned " + response.status);
      capture("authorized " + key, response, routes[key], {
        method: method.toUpperCase() as
          "GET" | "PATCH" | "POST" | "PUT" | "DELETE",
        route,
        actor: master ? "admin" : "human",
      });
      return response.body;
    };
    const column = await database.column.create({
      data: { id: randomUUID(), boardId: id, title: marker, position: 1 },
    });
    const cardId = randomUUID();
    await database.card.create({
      data: {
        id: cardId,
        columnId: column.id,
        title: marker,
        position: 999,
        acceptanceCriteria: [],
        definitionOfDone: [],
      },
    });
    const comment = await database.comment.create({
      data: { cardId, authorId: actorId, text: marker },
    });
    await call("get", "cards/:cardId/comments/:commentId/revisions", {
      cardId,
      commentId: comment.id,
    });
    const provider = { provider: "google" };
    await call("put", "admin/oauth-providers/:provider", provider, {
      clientId: marker,
      clientSecret: marker,
      enabled: true,
    });
    await call("post", "auth/oauth/:provider/link", provider, { password });
    const share = await database.boardShare.create({
      data: {
        token: randomUUID(),
        mode: "live",
        createdBy: actorId,
        boardId: id,
      },
    });
    await call("post", "admin/shares/:id/revoke", { id: share.id });
    const invitee = await database.user.create({
      data: { email: "member@example.test", displayName: marker },
    });
    const subject = { id: invitee.id };
    await call("post", "admin/users/:id/verification/resend", subject);
    await call("post", "admin/users/:id/password/reset", subject);
    const promoted = await call("post", "admin/users/:id/promote", subject);
    await call("post", "admin/admins/:id/sessions/revoke", {
      id: promoted.admin.id,
    });
    await call(
      "post",
      "admin/email/send",
      {},
      { subject: marker, body: marker, to: invitee.email },
    );
    await call(
      "patch",
      "admin/flags/:key",
      { key: "registration_open" },
      { enabled: true },
    );
    await call("put", "admin/ops", {}, { maintenanceMessage: marker });
    process.env.JOURNAL_TEST_QUEUE_TICKET = "1";
    try {
      await call("post", "admin/queue-ticket", {});
    } finally {
      delete process.env.JOURNAL_TEST_QUEUE_TICKET;
    }
    await call(
      "post",
      "admin/boards/:id/members",
      { id },
      { email: invitee.email, role: "VIEWER" },
    );
    const member = await database.boardMember.findFirstOrThrow({
      where: { boardId: id, userId: invitee.id },
    });
    const target = { id, memberId: member.id };
    await call("patch", "admin/boards/:id/members/:memberId", target, {
      role: "MEMBER",
      accepted: true,
    });
    await call(
      "post",
      "admin/boards/:id/owner",
      { id },
      { userId: invitee.id },
    );
    await call("post", "admin/boards/:id/owner", { id }, { userId: actorId });
    await call("delete", "admin/boards/:id/members/:memberId", target);
    await drain();
    const path = prefix + "admin/observability/logs";
    const details = await server()
      .get(path)
      .set(admin)
      .query({ requestId: changes[0] })
      .expect(200);
    audit.check(
      "master detail",
      details.body.records.length === 1 &&
        details.body.records[0].event === "rename_board",
      "wrong technical detail",
    );
    capture("master detail", details, "admin.observability.get", {
      method: "GET",
      route: "admin/observability/logs",
      actor: "admin",
    });
    const query = { kind: "command", value: commandId };
    const timeline = await server()
      .get(path + "/history")
      .set(admin)
      .query(query)
      .expect(200);
    capture("master history", timeline, "journal.history", {
      method: "GET",
      route: "admin/observability/logs/history",
      actor: "admin",
    });
    expect(
      timeline.body.records.map((r: { outcome: string }) => r.outcome),
    ).toEqual(["replayed", "changed"]);
    expect(
      timeline.body.records.map((r: { requestId: string }) => r.requestId),
    ).toEqual(changes.reverse());
    capture(
      "history refused",
      await server()
        .get(path + "/history")
        .set(user)
        .query(query)
        .expect(401),
      "journal.history",
      { method: "GET", route: "admin/observability/logs/history" },
    );
  }, 60000);

  it("records successful commands against their actual objects and changed steps", async () => {
    const registration = await server()
      .post(prefix + "auth/register")
      .send({
        email: "actions@example.test",
        password: "test journal actions password",
        displayName: marker,
      })
      .expect(201);
    capture("command owner", registration, "auth.register", {
      method: "POST",
      route: "auth/register",
    });
    const user = bearer(registration.body.accessToken);
    const me = await server()
      .get(prefix + "auth/me")
      .set(user)
      .expect(200);
    capture("command identity", me, routes["GET auth/me"], {
      method: "GET",
      route: "auth/me",
    });
    const created = await server()
      .post(prefix + "boards")
      .set(user)
      .send({ title: marker })
      .expect(201);
    capture("command board", created, "boards.post", {
      method: "POST",
      route: "boards",
    });
    const boardId = created.body.id as string;
    const url = prefix + "boards/" + boardId;
    const seen = new Set<string>();
    await exerciseJournalActions(
      boardId,
      me.body.id,
      async () => {
        const read = await server()
          .get(url)
          .query({ projection: "full" })
          .set(user)
          .expect(200);
        capture("command snapshot", read, "boards.get", {
          method: "GET",
          route: "boards/:id",
          boardId,
        });
        return read.body as Board;
      },
      async (action, kind, ref, change) => {
        const commandId = randomUUID();
        const response = await server()
          .post(url + "/commands")
          .set(user)
          .send({ commandId, action });
        const key = "command " + action.type + " changed";
        const requestId = capture(
          key,
          response,
          action.type.toLowerCase(),
          {
            method: "POST",
            route: "boards/:id/commands",
            actor: "human",
            boardId,
            mode: "write",
            index: 0,
            change,
          },
          { commandId },
        );
        if (requestId)
          commandsByRequest.set(requestId, {
            type: action.type,
            commandId,
            boardId,
            kind,
            ref,
          });
        const didChange =
          response.status === 200 &&
          Object.keys(response.body.versions ?? {}).length > 0;
        audit.check(key, didChange, "missing committed change");
        if (!didChange)
          throw new Error(
            key +
              " HTTP " +
              response.status +
              " " +
              (response.body.code ?? "no change"),
          );
        seen.add(action.type);
      },
    );
    audit.registry("successful command", manifest.actions, [...seen]);
  }, 60000);

  it("distinguishes confirmed settings writes from probes, replay, policy refusal and staged TOTP", async () => {
    const email = "probe@example.test",
      password = "journal probes password";
    const passwordHash = await hash(password);
    await database.adminUser.create({
      data: { email, role: "OWNER", passwordHash, totpEnabled: true },
    });
    const security = app.get(SecurityService);
    // Keep clock-based token generation out of this logging contract. The
    // real authenticator is exercised by the authz-admin end-to-end suite.
    const verification = jest
      .spyOn(security, "freshTotpStep")
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(1);
    let admin: ReturnType<typeof bearer>;
    try {
      const submit = () =>
        server()
          .post(prefix + "admin/auth/login")
          .send({ email, password, totpCode: "123456" });
      capture("TOTP refused", await submit().expect(401), "admin.auth.post", {
        route: "admin/auth/login",
        authMethod: "totp",
        phase: "rejected",
      });
      const login = await submit().expect(200);
      capture("TOTP accepted", login, "admin.auth.post", {
        route: "admin/auth/login",
        authMethod: "totp",
        phase: "issued",
      });
      admin = bearer(login.body.accessToken);
    } finally {
      verification.mockRestore();
      await database.adminUser.update({
        where: { email },
        data: { totpEnabled: false, lastTotpStep: null },
      });
    }
    const route = "admin/observability/logs/retention";
    const payload = {
      segmentMiB: 200,
      expectedSegmentMiB: 100,
      operationId: randomUUID(),
    };
    const apply = () =>
      server()
        .put(prefix + route)
        .set(admin)
        .send(payload);
    capture(
      "retention applied",
      await apply().expect(200),
      "admin.observability.put",
      { route, change: "updated", changedFields: ["retention"] },
    );
    capture(
      "retention replayed",
      await apply().expect(200),
      "admin.observability.put",
      { route, change: "replayed", changedFields: undefined },
    );
    capture(
      "retention conflicted",
      await server()
        .put(prefix + route)
        .set(admin)
        .send({ ...payload, operationId: randomUUID() })
        .expect(409),
      "admin.observability.put",
      { route, changedFields: undefined },
    );
    capture(
      "TOTP setup",
      await server()
        .post(prefix + "admin/security/totp")
        .set(admin)
        .send({})
        .expect(201),
      "admin.security.post",
      { route: "admin/security/totp", changedFields: undefined },
    );
    capture(
      "empty security form",
      await server()
        .put(prefix + "admin/security")
        .set(admin)
        .send({})
        .expect(200),
      "admin.security.put",
      {
        route: "admin/security",
        change: "unchanged",
        changedFields: undefined,
      },
    );
    capture(
      "allowlist applied",
      await server()
        .put(prefix + "admin/security")
        .set(admin)
        .send({ ipAllowlist: "127.0.0.1" })
        .expect(200),
      "admin.security.put",
      { route: "admin/security", change: "updated", changedFields: ["access"] },
    );
    capture(
      "test mail",
      await server()
        .post(prefix + "admin/email-settings/test")
        .set(admin)
        .send({ to: email })
        .expect(200),
      "admin.mail.post",
      { route: "admin/email-settings/test", changedFields: undefined },
    );
    const operatorEmail = "op@example.test";
    await database.adminUser.create({
      data: { email: operatorEmail, role: "OPERATOR", passwordHash },
    });
    const login = await server()
      .post(prefix + "admin/auth/login")
      .send({ email: operatorEmail, password })
      .expect(200);
    capture("password accepted", login, "admin.auth.post", {
      route: "admin/auth/login",
      authMethod: "password",
    });
    capture(
      "operator denied",
      await server()
        .put(prefix + route)
        .set(bearer(login.body.accessToken))
        .send(payload)
        .expect(403),
      "admin.observability.put",
      { route, changedFields: undefined },
    );
    const signup = await server()
      .post(prefix + "auth/register")
      .send({ email, password })
      .expect(201);
    capture("account created", signup, "auth.register", {
      route: "auth/register",
    });
    const user = bearer(signup.body.accessToken);
    const notificationSettings = "users/me/notification-settings";
    const patch = () =>
      server()
        .patch(prefix + notificationSettings)
        .set(user);
    capture(
      "notification settings unchanged",
      await patch().send({}).expect(200),
      "notification_settings.patch",
      {
        route: notificationSettings,
        changedFields: undefined,
        change: "unchanged",
      },
    );
    capture(
      "notification settings updated",
      await patch().send({ notifyDigest: false }).expect(200),
      "notification_settings.patch",
      {
        route: notificationSettings,
        changedFields: ["notifications"],
        change: "updated",
      },
    );
  }, 60000);

  it("persists worker stages and outbound outcomes with their exact dependency", async () => {
    const journal = app.get(JournalService);
    for (const queue of Object.values(QUEUE_NAMES)) {
      for (const fail of [false, true]) {
        const trace = jobTrace();
        enqueueJob(journal, queue, trace, "memory");
        const task = runJob(journal, queue, trace, async () => {
          if (fail) throw new Error(marker);
          return true;
        });
        if (fail) await expect(task).rejects.toThrow(marker);
        else await task;
        await drain();
        const rows = await database.journalAttempt.findMany({
          where: {
            event: "queue." + queue,
            links: { some: { kind: "run", ref: trace.runId } },
          },
        });
        // Deferred transactions may commit in a different order. A worker
        // shares one request ID across the start and terminal events.
        const terminal = fail ? "job_failed" : "job_completed";
        const codes = ["job_queued", "job_started", terminal];
        const phase = (code: string) =>
          rows.find((row) => row.code === code)?.requestId;
        audit.check(
          queue,
          phase("job_started") === phase(terminal) &&
            phase("job_queued") !== phase(terminal),
          "broken worker trace",
        );
        audit.registry(
          queue,
          codes,
          rows.map((row) => row.code ?? "missing"),
        );
        for (const code of codes) {
          const requestId = phase(code);
          if (!requestId) continue;
          const matches = (await sink.records(requestId)).filter(
            (record) => record.code === code,
          );
          audit.record(queue + " " + code, matches, {
            requestId,
            event: "queue." + queue,
            code,
            source: "api",
            level: code === "job_failed" ? "error" : "info",
            runId: trace.runId,
            context: {
              stage: code === "job_queued" ? "enqueue" : "worker",
              backend: "memory",
              dependency: "queue",
            },
          });
        }
      }
    }
    for (const dependency of manifest.outbound) {
      for (const fail of [false, true]) {
        const key = dependency + (fail ? " refused" : " accepted");
        const previous = await database.journalAttempt.aggregate({
          _max: { seq: true },
        });
        const smtp = dependency === "smtp";
        if (smtp) {
          const send = outboundSmtp(async () => {
            if (fail)
              throw Object.assign(new Error(marker), { responseCode: 550 });
            return { response: "250 " + marker };
          }, 1000);
          if (fail) await expect(send).rejects.toThrow(marker);
          else await send;
        } else {
          await outboundHttp(
            dependency as Parameters<typeof outboundHttp>[0],
            sink.url + (fail ? "/missing" : "/health") + "?ignored=" + marker,
            2000,
            {},
            async (r) => r.text(),
          );
        }
        await drain();
        const event = smtp ? "outbound.smtp" : "outbound.http";
        const rows = await database.journalAttempt.findMany({
          where: { seq: { gt: previous._max.seq ?? 0n }, event },
        });
        audit.check(key, rows.length === 1, "outbound history cardinality");
        for (const row of rows)
          audit.record(key, await sink.records(row.requestId), {
            requestId: row.requestId,
            event,
            source: "api",
            level: fail ? (smtp ? "error" : "warn") : "info",
            code: smtp
              ? fail
                ? "smtp_refused"
                : "smtp_accepted"
              : "outbound_response",
            status: smtp ? undefined : fail ? 404 : 200,
            context: {
              stage: "outbound",
              smtpStatus: smtp ? (fail ? 550 : 250) : undefined,
              dependency: dependency as NonNullable<
                JournalRecord["context"]
              >["dependency"],
            },
          });
      }
    }
  }, 60000);

  it("reconciles journal ingress, proxy packets and per-attempt upstream responses", async () => {
    for (const [path, method, event, status] of [
      ["/health", "GET", "journal.health", 200],
      ["/records", "GET", "journal.read", 200],
      ["/history?after=0:0:0", "GET", "journal.read", 200],
      ["/records", "POST", "journal.ingest", 400],
      ["/retention", "PUT", "journal.retention", 400],
      ["/" + marker, "GET", "journal.unknown", 404],
    ] as const) {
      const response = await fetch(sink.url + path, {
        method,
        headers: sink.headers(
          method === "GET" ? "read" : method === "PUT" ? "manage" : "write",
        ),
        body: method === "GET" ? undefined : "{}",
      });
      await response.text();
      const requestId = response.headers.get("x-request-id") ?? "";
      audit.check(
        event,
        response.status === status && uuid.test(requestId),
        "wrong receipt",
      );
      audit.record(event, await sink.records(requestId), {
        source: "api",
        event,
        requestId,
        status,
        level: status >= 400 ? "warn" : "debug",
      });
    }
    for (const proxy of ["nginx", "caddy"] as const) {
      for (const [route, status, code] of [
        ["app", 200, undefined],
        ["asset", 404, "asset_missing"],
        ["api", 413, "payload_too_large"],
        ["api", 499, "client_disconnected"],
        ["api", 502, "gateway_failed"],
        ["api", 504, "gateway_timeout"],
      ] as const) {
        const key = proxy + " " + route + " " + status;
        const requestId = randomUUID(),
          upstreamId = randomUUID();
        const data = {
          proxy,
          route,
          method: "GET",
          status,
          request_id: requestId,
          query: marker,
          ...(status === 200
            ? {
                upstream_id: upstreamId,
                ...(proxy === "nginx"
                  ? {
                      attempt_time: "0.1, 0.2",
                      header_time: "-, 0.12",
                      attempt_status: "502, 200",
                    }
                  : {
                      retries: 1,
                      attempt_ms: 200,
                      header_ms: 120,
                      attempt_status: 200,
                    }),
              }
            : {}),
        };
        const frame = proxy === "nginx" ? "<13>Jan  1 01:02:03 janosik: " : "";
        const packet = frame + JSON.stringify(data);
        await sink.proxy(packet);
        await sink.proxy(packet);
        const all = await sink.records(requestId, true);
        audit.check(
          key,
          all.length === (status === 200 ? 3 : 1),
          "incorrect proxy event count",
        );
        audit.record(
          key,
          all.filter((row) => row.requestId === requestId),
          {
            requestId,
            status,
            source: "proxy",
            event: route === "asset" ? "proxy.asset" : "proxy.gateway",
            level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
            code,
            upstreamRequestId: status === 200 ? upstreamId : undefined,
            context: {
              route,
              method: "GET",
              stage: "gateway",
              proxy,
              response: status === 499 ? "disconnected" : "complete",
            },
          },
        );
        if (status === 200)
          for (const attempt of [1, 2]) {
            const success = attempt === 2;
            const rows = all.filter((row) => row.context?.attempt === attempt);
            audit.record(key + " attempt " + attempt, rows, {
              source: "proxy",
              event: "proxy.upstream",
              level: success ? "info" : "error",
              code: success ? "outbound_response" : "outbound_no_response",
              status: success ? 200 : undefined,
              upstreamRequestId: success ? upstreamId : undefined,
              context: {
                stage: "outbound",
                attempt,
                parentRequestId: requestId,
                proxy,
                dependency: "api",
                attemptId: rows[0]?.requestId,
              },
            });
          }
      }
    }
  });

  it("detects removed delivery, changed operation, unreviewed route, duplicates and extra data", async () => {
    const response = await server()
      .get(prefix + "health")
      .expect(200);
    const requestId = response.headers["x-request-id"];
    const expected = { requestId, event: routes["GET health"] };
    await drain();
    const [row] = await sink.records(expected.requestId);
    const mutations = new JournalAudit();
    mutations.record("control", [row], expected);
    expect(mutations.gaps.size).toBe(0);
    mutations.record("deleted", [], expected);
    mutations.record("changed", [{ ...row, event: "http.delete" }], expected);
    mutations.registry("Nest", Object.keys(routes), [
      ...Object.keys(routes),
      "POST unseen",
    ]);
    mutations.record("duplicate", [row, row], expected);
    const leaked = { ...row, body: "not-allowed" };
    mutations.record("leaked", [leaked], expected);
    const nested = {
      ...row,
      context: {
        ...row.context,
        cardLookup: { reason: "invalid_key" as const, body: "not-allowed" },
      },
    };
    mutations.record("nested", [nested], expected);
    expect([...mutations.gaps]).toEqual([
      "deleted / not stored",
      "changed / wrong event",
      "Nest POST unseen / unreviewed registration",
      "duplicate / duplicate terminal event",
      "leaked / unapproved record field",
      "nested / unapproved context field",
    ]);
  });

  it("compares response IDs with PostgreSQL history, SQLite and admin views", async () => {
    try {
      await verify();
    } finally {
      audit.finish("http");
    }
  }, 90000);
});
