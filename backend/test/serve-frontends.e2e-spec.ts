import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { AppModule } from "@/app.module";
import "@/config/env";
import { setupApp } from "@/common/app-setup";
import { serveFrontends } from "@/common/serve-frontends";
import { RequestLogService } from "@/common/request-log";
import { TrafficService } from "@/common/traffic.service";

/** Single-container routing mirrors the static and scale proxies. */
describe("Static frontends serving (e2e)", () => {
  let app: NestExpressApplication;
  let appDir: string;

  beforeAll(async () => {
    appDir = mkdtempSync(path.join(tmpdir(), "janosik-app-"));
    writeFileSync(
      path.join(appDir, "index.html"),
      "<!doctype html><title>Janosik app</title>",
    );
    mkdirSync(path.join(appDir, "assets"));
    writeFileSync(
      path.join(appDir, "assets", "index-abc.js"),
      "console.log(1)",
    );
    writeFileSync(path.join(appDir, "sw.js"), "self.addEventListener('fetch')");

    writeFileSync(path.join(appDir, "manifest.webmanifest"), "{}");
    writeFileSync(path.join(appDir, "version.json"), "{}");

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    serveFrontends(app, { appDir, appBase: "/app/" });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    rmSync(appDir, { recursive: true, force: true });
  });

  const server = () => request(app.getHttpServer());

  it("records every static response by support code without a raw path", async () => {
    const logs = app.get(RequestLogService);
    const requests = [
      [() => server().get("/?private"), 302, "app"],
      [() => server().head("/docs/"), 404, "docs"],
      [() => server().get("/docs"), 404, "docs"],
      [() => server().get("/app/s/private?lng=en"), 200, "app"],
      [
        () =>
          server().get("/app/assets/index-abc.js").set("Range", "bytes=0-2"),
        206,
        "asset",
      ],
      [
        () =>
          server().get("/app/assets/index-abc.js").set("If-None-Match", "*"),
        304,
        "asset",
      ],
      [() => server().get("/app/assets/private.js"), 404, "asset"],
      [() => server().get("/private"), 404, "site"],
    ] as const;
    const ids = new Set<string>();
    for (const [req, status, route] of requests) {
      const response = await req().expect(status);
      const requestId = response.headers["x-request-id"];
      expect(requestId).toBeTruthy();
      ids.add(requestId);
      const records = logs
        .recentEntries()
        .filter((entry) => entry.requestId === requestId);
      expect(records).toMatchObject([
        {
          action: "frontend.static",
          status,
          context: { route, stage: "static", mode: "read", cache: "off" },
        },
      ]);
      expect(JSON.stringify(records)).not.toContain("private");
    }
    expect(ids.size).toBe(requests.length);
  });

  it.each([
    ["/", "/app/"],
    [
      "/?mode=register&lng=ru&next=https://example.com",
      "/app/?lng=ru&mode=register",
    ],
    ["/?token=private&mode=login", "/app/?mode=login"],
    ["/?lng=en&mode=private&lng=ru", "/app/?lng=en"],
    ["/?lng=ru%26token%3Dprivate&mode=register%0A", "/app/"],
  ])("redirects only safe entry parameters on %s", async (url, location) => {
    for (const method of ["get", "head"] as const) {
      const res = await server()[method](url).expect(302);
      expect(res.headers.location).toBe(location);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
    }
  });

  it("does not redirect a POST to the UI", async () => {
    await server().post("/").expect(404);
  });

  it("canonicalises the UI base and preserves its own query", async () => {
    await server()
      .get("/app?lng=ru")
      .expect(301)
      .expect("Location", "/app/?lng=ru");
  });

  it.each([
    "/docs/",
    "/ru/docs/",
    "/pricing",
    "/_astro/index.css",
    "/nope",
    "/api",
    "/api/v1/missing",
    "/app/assets/missing.js",
    "/app/icons/missing.png",
  ])("does not serve the shell at %s", async (url) => {
    const res = await server().get(url).expect(404);
    expect(res.text).not.toContain("Janosik app");
  });

  it("keeps the root-mounted app and API namespaces independent", async () => {
    const module = await Test.createTestingModule({}).compile();
    const standalone = module.createNestApplication<NestExpressApplication>();
    serveFrontends(standalone, { appDir, appBase: "/" });
    await standalone.init();
    try {
      const api = request(standalone.getHttpServer());
      await api.get("/?mode=register").expect(200, /Janosik app/);
      await api.head("/").expect(200);
      await api.get("/board/test?cardKey=JC-100").expect(200, /Janosik app/);
      await api.get("/admin/settings").expect(200, /Janosik app/);
      await api.get("/assets/index-abc.js").expect(200);
      for (const url of [
        "/api",
        "/api/v1/missing",
        "/docs/",
        "/ru/docs/",
        "/missing",
        "/_astro/main.js",
      ]) {
        await api.get(url).expect(404);
      }
    } finally {
      await standalone.close();
    }
  });

  it("leaves API-only deployments unchanged", async () => {
    const module = await Test.createTestingModule({}).compile();
    const apiOnly = module.createNestApplication<NestExpressApplication>();
    serveFrontends(apiOnly, { appDir: "", appBase: "/app/" });
    await apiOnly.init();
    try {
      const api = request(apiOnly.getHttpServer());
      await api.get("/").expect(404);
      await api.head("/").expect(404);
      await api.get("/app/").expect(404);
      await api.get("/_janosik/gateway.css").expect(404);
    } finally {
      await apiOnly.close();
    }
  });

  it("serves the app shell under its base", async () => {
    const res = await server().get("/app/").expect(200);
    expect(res.text).toContain("Janosik app");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it.each([
    "/app/board/abc?card=xyz",
    "/app/board/abc?epicKey=EP-18",
    "/app/inbox?tab=invitations",
    "/app/admin/settings",
    "/app/?mode=login",
    "/app/?mode=register&lng=ru",
    "/app/?reset=example",
    "/app/?oauth=example",
  ])("falls back to the shell for %s", async (url) => {
    const res = await server().get(url).expect(200);
    expect(res.text).toContain("Janosik app");
  });

  it("correlates the recovery document with its response and logs", async () => {
    const index = path.join(appDir, "index.html");
    const traffic = app.get(TrafficService);
    const at = Date.now();
    const before = traffic.snapshot(at).telemetry;
    rmSync(index);
    try {
      const res = await server().get("/app/s/private-link?lng=ru").expect(503);
      const requestId = res.headers["x-request-id"];
      expect(requestId).toBeTruthy();
      expect(res.text).toContain('<html lang="ru">');
      expect(res.text).toContain("Повторить");
      expect(res.text).not.toContain(requestId);
      expect(res.text).not.toMatch(/support-code|clipboard|Код для поддержки/);
      expect(res.text).not.toContain("http.request.uuid");
      expect(app.get(RequestLogService).recentEntries()).toContainEqual(
        expect.objectContaining({
          requestId,
          status: 503,
          path: "/_janosik/gateway",
        }),
      );
      expect(traffic.snapshot(at).telemetry).toEqual(before);
    } finally {
      writeFileSync(index, "<!doctype html><title>Janosik app</title>");
    }
  });

  it("serves the app's hashed assets as immutable", async () => {
    const res = await server().get("/app/assets/index-abc.js").expect(200);
    expect(res.headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it.each(["/app/sw.js", "/app/version.json", "/app/manifest.webmanifest"])(
    "revalidates %s",
    async (url) => {
      const res = await server().get(url).expect(200);
      expect(res.headers["cache-control"]).toBe("no-cache");
    },
  );

  it("never swallows the API", async () => {
    const res = await server().get("/api/v1/health").expect(200);
    expect(res.body.status).toBe("ok");
    expect(res.text).not.toContain("Janosik");
  });

  it("does not grant script or network exceptions for third-party services", async () => {
    const res = await server().get("/app/").expect(200);
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self';");
    expect(csp).not.toMatch(/plausible|wasm-unsafe-eval/);
  });

  it.each(["/", "/app/", "/app/s/token123", "/api/v1/health", "/missing-path"])(
    "keeps the HSTS policy on %s",
    async (url) => {
      const res = await server().get(url);
      expect(res.headers["strict-transport-security"]).toBe(
        "max-age=31536000; includeSubDomains",
      );
    },
  );

  it("keeps public share pages framable and unindexed", async () => {
    const res = await server().get("/app/s/token123?embed=1").expect(200);
    expect(res.text).toContain("Janosik app");
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toContain(
      "frame-ancestors *",
    );
    expect(res.headers["x-robots-tag"]).toBe("noindex, nofollow");
  });
});
