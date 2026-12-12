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

/**
 * Single-container delivery (TASK-38b, TASK-123): the API serves the
 * marketing site at `/` and the app under `/app`. The routing contract
 * mirrors `deploy/nginx.conf` — the site owns the root, the app owns its
 * base with a shell fallback for deep links, hashed assets are immutable,
 * the API is never swallowed, and public share pages stay framable.
 */
describe("Static frontends serving (e2e)", () => {
  let app: NestExpressApplication;
  let siteDir: string;
  let appDir: string;

  beforeAll(async () => {
    siteDir = mkdtempSync(path.join(tmpdir(), "janosik-site-"));
    writeFileSync(
      path.join(siteDir, "index.html"),
      "<!doctype html><title>Janosik site</title>",
    );
    writeFileSync(
      path.join(siteDir, "404.html"),
      "<!doctype html><title>Not found</title>",
    );
    mkdirSync(path.join(siteDir, "docs"));
    writeFileSync(path.join(siteDir, "docs", "index.html"), "Docs");
    mkdirSync(path.join(siteDir, "_astro"));
    writeFileSync(path.join(siteDir, "_astro", "index-abc.css"), "body{}");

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

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    serveFrontends(app, { appDir, appBase: "/app/", siteDir });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    rmSync(siteDir, { recursive: true, force: true });
    rmSync(appDir, { recursive: true, force: true });
  });

  const server = () => request(app.getHttpServer());

  it("records every static response by support code without a raw path", async () => {
    const logs = app.get(RequestLogService);
    const requests = [
      [() => server().get("/?private"), 200, "site"],
      [() => server().head("/docs/"), 200, "docs"],
      [() => server().get("/docs"), 301, "docs"],
      [() => server().get("/app/s/private?lng=en"), 200, "app"],
      [
        () =>
          server().get("/app/assets/index-abc.js").set("Range", "bytes=0-2"),
        206,
        "asset",
      ],
      [
        () => server().get("/_astro/index-abc.css").set("If-None-Match", "*"),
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

  it("serves the marketing site at the root", async () => {
    const res = await server().get("/").expect(200);
    expect(res.text).toContain("Janosik site");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("serves the site's hashed assets as immutable", async () => {
    const res = await server().get("/_astro/index-abc.css").expect(200);
    expect(res.headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("returns the site 404 for unknown site paths", async () => {
    const res = await server().get("/nope").expect(404);
    expect(res.text).toContain("Not found");
  });

  it("serves the app shell under its base", async () => {
    const res = await server().get("/app/").expect(200);
    expect(res.text).toContain("Janosik app");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("falls back to the app shell for client-side deep links", async () => {
    const res = await server().get("/app/board/abc?card=xyz").expect(200);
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

  it("revalidates the service worker", async () => {
    const res = await server().get("/app/sw.js").expect(200);
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("never swallows the API", async () => {
    const res = await server().get("/api/v1/health").expect(200);
    expect(res.body.status).toBe("ok");
    expect(res.text).not.toContain("Janosik");
  });

  it("allows the docs search WebAssembly under the CSP", async () => {
    const res = await server().get("/").expect(200);
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
  });

  it("allows the optional Plausible analytics script under the CSP", async () => {
    const res = await server().get("/").expect(200);
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("https://plausible.io");
    expect(csp).toMatch(/connect-src 'self' https:\/\/plausible\.io/);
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
    const res = await server().get("/app/s/token123").expect(200);
    expect(res.text).toContain("Janosik app");
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toContain(
      "frame-ancestors *",
    );
    expect(res.headers["x-robots-tag"]).toBe("noindex, nofollow");
  });
});
