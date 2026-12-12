import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { JournalEntry } from "@janosik/shared";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

import { isEntryPoint } from "./http.js";

const require = createRequire(import.meta.url);

describe("stdio entry point", () => {
  it("keeps the HTTP entry side-effect free when imported", () => {
    expect(isEntryPoint(undefined)).toBe(false);
    expect(
      isEntryPoint(fileURLToPath(new URL("./index.ts", import.meta.url))),
    ).toBe(false);
    expect(
      isEntryPoint(fileURLToPath(new URL("./http.ts", import.meta.url))),
    ).toBe(true);
  });

  it("keeps the protocol clean and forwards the stdio lifecycle to the journal", async () => {
    const rows: JournalEntry[] = [];
    const dir = mkdtempSync(path.join(tmpdir(), "journal-stdio-"));
    const token = path.join(dir, "token");
    writeFileSync(token, "d".repeat(64), { mode: 0o600 });
    const statuses = [404, 500, 429, 200];
    const api = createServer(async (req, res) => {
      if (req.url === "/records" && req.method === "POST") {
        let data = "";
        for await (const chunk of req) data += chunk;
        const records = JSON.parse(data);
        rows.push(...records);
        res.end(JSON.stringify({ accepted: records.length }));
        return;
      }
      const status = statuses.shift() ?? 500;
      res.setHeader("x-request-id", "api-" + status);
      res.writeHead(status);
      res.end(JSON.stringify(status === 200 ? [] : { message: "private" }));
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (api.address() as AddressInfo).port;
    const tsxCli = path.join(
      path.dirname(require.resolve("tsx/package.json")),
      "dist",
      "cli.mjs",
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, fileURLToPath(new URL("./index.ts", import.meta.url))],
      env: {
        JANOSIK_URL: url,
        JANOSIK_JOURNAL_URL: url,
        JANOSIK_JOURNAL_MCP_TOKEN_FILE: token,
        JANOSIK_TOKEN: "jnk_stdio_regression",
        JANOSIK_MCP_TOOLSETS: "default",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-regression", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toContain("janosik_list_boards");
      expect(names).toContain("janosik_create_card");
      expect(names.length).toBeGreaterThan(50);
      expect(client.getInstructions()).toContain("JANOSIK_TOKEN");
      expect(client.getInstructions()).not.toContain("Authorization: Bearer");
      for (const status of [404, 500, 200]) {
        const result = await client.callTool({ name: "janosik_list_boards" });
        expect(result._meta?.["janosik/requestId"]).toBe("api-" + status);
      }
    } finally {
      await client.close();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
    expect(rows.map((row) => row.event)).toEqual(
      expect.arrayContaining([
        "stdio_started",
        "mcp_initialize",
        "mcp_initialized",
        "mcp_list_tools",
        "stdio_stopped",
      ]),
    );
    expect(
      rows.filter((row) => row.event === "upstream_response"),
    ).toMatchObject([
      {
        status: 404,
        level: "warn",
        context: { stage: "api", transport: "stdio" },
      },
      { status: 500, level: "error" },
      { status: 429, level: "warn", context: { attempt: 1 } },
      { status: 200, level: "info", context: { attempt: 2 } },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/private|jnk_stdio_regression/);
  }, 30_000);
});
