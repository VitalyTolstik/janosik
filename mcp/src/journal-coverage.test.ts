import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { it } from "vitest";
import {
  collector,
  JournalAudit,
  manifest,
} from "../../scripts/ci/journal-contract";
import { TOOLSETS } from "./config.js";
import { journalLogger } from "./journal-logger.js";
import { createServer } from "./server.js";

it("reconciles SDK registrations and actual tool requests with persisted terminal events", async () => {
  const audit = new JournalAudit();
  const sink = await collector();
  const upstreamId = randomUUID();
  const api = createHttpServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Request-Id", upstreamId);
    if (!req.url?.endsWith("/auth/me")) res.statusCode = 404;
    res.end(
      JSON.stringify({
        id: randomUUID(),
        email: "private-probe@example.test",
        displayName: "private-probe",
        createdAt: Date.now(),
        session: null,
        token: null,
        impersonatedBy: null,
      }),
    );
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const { logger, journal } = journalLogger(
    {
      JANOSIK_JOURNAL_URL: sink.url,
      JANOSIK_JOURNAL_MCP_TOKEN_FILE: sink.files.mcp,
    },
    "error",
  );
  const server = createServer(
    {
      url: "http://127.0.0.1:" + (api.address() as AddressInfo).port,
      token: "jnk_test",
      appBase: "",
      allowFs: false,
      fsRoot: null,
      toolsets: new Set(TOOLSETS),
      readOnly: false,
    },
    { logger },
  );
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "coverage", version: "0.0.0" });
  const ids = new Set<string>();
  try {
    await server.connect(right);
    await client.connect(left);
    const { tools } = await client.listTools();
    audit.registry(
      "MCP",
      manifest.tools,
      tools.map((tool) => tool.name),
    );
    const cases = manifest.tools.map((name) => ({ name, success: false }));
    cases.push({ name: "janosik_whoami", success: true });
    const probes = [];
    for (const { name, success } of cases) {
      const key = name + (success ? " success" : " rejection");
      const result = await client.callTool({
        name,
        arguments: success ? {} : { response_format: "private-probe" },
      });
      const requestId = (result._meta as Record<string, unknown>)?.[
        "janosik/localRequestId"
      ];
      audit.check(
        key,
        result.isError === true ? !success : success,
        "wrong outcome",
      );
      audit.check(
        key,
        typeof requestId === "string" && !ids.has(requestId),
        "invalid or reused SDK ID",
      );
      if (typeof requestId !== "string") continue;
      ids.add(requestId);
      probes.push({ requestId, name, success, key });
    }
    await journal.flush();
    for (const { requestId, name, success, key } of probes) {
      const records = await sink.records(requestId);
      const start = records.find((r) => r.event === "mcp_call");
      const end = records.find((r) => r.event === "tool." + name);
      const operationId = start?.context?.operationId,
        attemptId = start?.context?.attemptId;
      audit.check(
        key,
        operationId &&
          attemptId &&
          operationId === end?.context?.operationId &&
          attemptId === end?.context?.attemptId,
        "broken SDK attempt",
      );
      audit.check(
        key,
        records.length === (success ? 3 : 2),
        "unexpected event count",
      );
      const mode =
        name === "janosik_plan_changes" || name === "janosik_preview_run_revert"
          ? "preview"
          : /^janosik_(get_|list_|search_|preview_|wait_|find_own_logs$|whoami$)/.test(
                name,
              ) || name.endsWith("_activity")
            ? "read"
            : "write";
      const context = { tool: name, mode, transport: "stdio" } as const;
      audit.record(
        key + " start",
        records.filter((r) => r.event === "mcp_call"),
        {
          source: "mcp",
          requestId,
          event: "mcp_call",
          level: "info",
          context: { ...context, stage: "message" },
        },
      );
      audit.record(
        key,
        records.filter((r) => r.event.startsWith("tool.")),
        {
          source: "mcp",
          requestId,
          event: "tool." + name,
          level: success ? "info" : "warn",
          code: success ? "tool_completed" : "validation_failed",
          upstreamRequestId: undefined,
          context: { ...context, stage: "sdk" },
        },
      );
      if (success) {
        audit.record(
          key + " upstream",
          records.filter((r) => r.event === "upstream_response"),
          {
            source: "mcp",
            requestId,
            event: "upstream_response",
            level: "info",
            upstreamRequestId: upstreamId,
            status: 200,
            context: {
              operationId,
              parentAttemptId: attemptId,
              dependency: "api",
              stage: "api",
              attempt: 1,
            },
          },
        );
      }
    }
  } finally {
    await client.close();
    await server.close();
    api.close();
    api.closeAllConnections();
    await sink.stop();
  }
  audit.finish("mcp");
}, 60000);
