import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/**
 * Wiring checks for the container/CI side of the gateway. They are plain file
 * assertions (no Docker daemon in unit tests) and fail if the separate service
 * loses its profile, port, healthcheck or token-free environment.
 */

const read = (relative: string) =>
  readFileSync(new URL(`../../${relative}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

describe("MCP gateway container wiring", () => {
  it("ships a separate Dockerfile and entry point", () => {
    const dockerfile = read("mcp/Dockerfile");
    expect(dockerfile).toContain("npm run build:http-bundle -w mcp");
    expect(dockerfile).toContain(
      "COPY --from=build /app/mcp/dist-http/http.js ./mcp/dist-http/http.js",
    );
    expect(dockerfile).toContain("EXPOSE 8080");
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain('CMD ["node", "/app/mcp/dist-http/http.js"]');
    expect(dockerfile).not.toMatch(/dist\/index\.js/);
  });

  it("ships the confined file helper without enabling filesystem access", () => {
    const runtime = read("mcp/Dockerfile").split(" AS runtime\n")[1]!;
    expect(runtime).toMatch(/apt-get install .*\bpython3\b/);
    expect(runtime).toContain(
      'python3 -I -B -c "import ctypes, errno, os, stat, sys"',
    );
    expect(runtime).toContain("USER node");
    expect(runtime).not.toContain("JANOSIK_MCP_ALLOW_FS=");
  });

  it("runs the gateway as an optional compose service without a shared token", () => {
    const compose = read("docker-compose.yml");
    const start = compose.indexOf("\n  mcp:\n");
    const end = compose.indexOf("\n  postgres:\n");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = compose.slice(start, end);
    expect(block).toContain('profiles: ["mcp"]');
    expect(block).toContain("JANOSIK_URL: http://app:3000");
    expect(block).toContain(
      "JANOSIK_PUBLIC_ORIGIN: ${PUBLIC_ORIGIN:-http://localhost:3000}",
    );
    expect(block).toContain("JANOSIK_APP_BASE: /app");
    expect(block).toContain("JANOSIK_MCP_HTTP_HOST: 0.0.0.0");
    expect(block).toContain('JANOSIK_MCP_HTTP_PORT: "8080"');
    expect(block).toContain("JANOSIK_MCP_HTTP_MAX_SESSIONS");
    expect(block).toContain("JANOSIK_MCP_HTTP_MAX_SESSIONS_PER_TOKEN:");
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_MAX_BODY_BYTES: ${JANOSIK_MCP_HTTP_MAX_BODY_BYTES:-16777216}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_INIT_MAX_BODY_BYTES: ${JANOSIK_MCP_HTTP_INIT_MAX_BODY_BYTES:-}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_MAX_CONCURRENT_BODY_READS: ${JANOSIK_MCP_HTTP_MAX_CONCURRENT_BODY_READS:-16}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_MAX_CONCURRENT_BODY_READS_PER_TOKEN: ${JANOSIK_MCP_HTTP_MAX_CONCURRENT_BODY_READS_PER_TOKEN:-}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_MAX_CONCURRENT_INIT_BODY_READS: ${JANOSIK_MCP_HTTP_MAX_CONCURRENT_INIT_BODY_READS:-32}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_MAX_CONCURRENT_INIT_BODY_READS_PER_IP: ${JANOSIK_MCP_HTTP_MAX_CONCURRENT_INIT_BODY_READS_PER_IP:-}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_BODY_READ_TIMEOUT_MS: ${JANOSIK_MCP_HTTP_BODY_READ_TIMEOUT_MS:-8000}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_REQUEST_TIMEOUT_MS: ${JANOSIK_MCP_HTTP_REQUEST_TIMEOUT_MS:-60000}",
    );
    expect(block).toContain(
      "JANOSIK_MCP_HTTP_HEADERS_TIMEOUT_MS: ${JANOSIK_MCP_HTTP_HEADERS_TIMEOUT_MS:-60000}",
    );
    expect(block).toContain("JANOSIK_MCP_HTTP_INIT_RATE_LIMIT:");
    expect(block).toContain("JANOSIK_MCP_HTTP_NEGATIVE_CACHE_TTL_MS:");
    expect(block).toContain("JANOSIK_MCP_HTTP_SESSION_IDLE_MS");
    expect(block).toContain("JANOSIK_MCP_HTTP_AUTH_URL");
    expect(block).toContain("JANOSIK_MCP_HTTP_SSE_KEEPALIVE_MS");
    expect(block).toContain("stop_grace_period: 20s");
    expect(block).toContain("mem_limit:");
    expect(block).toContain("cpus:");
    expect(block).toContain("/ready");
    expect(block).not.toMatch(/JANOSIK_TOKEN\s*:/);
  });

  it("builds the gateway image in CI and publishes a manifest on release", () => {
    const workflow = read(".github/workflows/ci.yml");
    expect(workflow).toContain("file: mcp/Dockerfile");
    expect(workflow).toContain("janosik-mcp");
    expect(workflow).toContain("Build MCP gateway image (no push)");
    expect(workflow).toContain("Smoke test MCP gateway container");
    expect(workflow).toContain("--network host");
    expect(workflow).toContain("mcp/scripts/http-smoke.mjs");
    expect(workflow).toContain("gateway image size");
    const smoke = read("mcp/scripts/http-smoke.mjs");
    expect(smoke).not.toContain("@modelcontextprotocol");
    expect(smoke).toContain("fetch(");
    expect(smoke).toContain("tools/list");
    expect(workflow).toContain("Build and push MCP gateway image");
    expect(workflow).toContain("Publish MCP gateway manifest");
  });

  it("exposes the HTTP bin next to the stdio one", () => {
    const pkg = JSON.parse(read("mcp/package.json")) as {
      bin: Record<string, string>;
      scripts: Record<string, string>;
    };
    expect(pkg.bin).toMatchObject({
      "janosik-mcp": "dist/index.js",
      "janosik-mcp-http": "dist/http.js",
    });
    expect(pkg.scripts["start:http"]).toBe("node dist/http.js");
    expect(pkg.scripts["build:http-bundle"]).toBe(
      "tsup --config tsup.http.config.ts",
    );
  });
});
