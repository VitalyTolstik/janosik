import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { JournalEntry } from "@janosik/shared";
import {
  collector,
  JournalAudit,
  manifest,
} from "../../scripts/ci/journal-contract";
import { journalLogger } from "./journal-logger.js";

type Attempt = {
  attemptId?: string;
  operationId?: string;
  status?: number;
  responseId?: string;
};
type Probe = {
  attempts: Attempt[];
  name: string;
  requestId?: string;
  rejected: boolean;
  cancelled?: boolean;
};
const failureCodes = new Set([
  "internal_error",
  "filesystem_error",
  "network_error",
  "tool_timeout",
  "unknown_write_outcome",
]);

// A test can install a different API stub at any point, or forward to the
// default stub. Observe only the outer call and never retain its URL or body.
function observeApi() {
  const calls = new AsyncLocalStorage<Attempt[] | undefined>();
  let observed: typeof fetch | undefined;
  return <T>(attempts: Attempt[], work: () => Promise<T>) => {
    const invoke = globalThis.fetch;
    if (invoke !== observed) {
      observed = async (input, init) => {
        const active = calls.getStore();
        if (!active) return invoke(input, init);
        const headers = new Headers(init?.headers);
        const attempt: Attempt = {
          operationId: headers.get("X-Operation-Id") ?? undefined,
          attemptId: headers.get("X-Attempt-Id") ?? undefined,
        };
        active.push(attempt);
        const response = await calls.run(undefined, () => invoke(input, init));
        attempt.status = response.status;
        attempt.responseId = response.headers.get("X-Request-Id") ?? undefined;
        return response;
      };
      vi.stubGlobal("fetch", observed);
    }
    return calls.run(attempts, work);
  };
}

/** Capture SDK outcomes independently of the publisher. Server tests stub
 * global fetch for the API, so buffer only the projected metadata and flush
 * through the production HTTP transport after restoring the native fetch. */
export async function sdkFixture() {
  const sink = await collector();
  const audit = new JournalAudit();
  const observe = observeApi();
  const seen = new Set<string>();
  const probes: Probe[] = [];
  const pending: Omit<JournalEntry, "source">[] = [];
  const { logger, journal } = journalLogger(
    {
      JANOSIK_JOURNAL_URL: sink.url,
      JANOSIK_JOURNAL_MCP_TOKEN_FILE: sink.files.mcp,
    },
    "error",
  );
  journal.push = (entry) => pending.push(entry);
  return {
    logger,
    watch(client: Client) {
      const send = client.callTool.bind(client);
      client.callTool = async (...args) => {
        const name = manifest.tools.includes(args[0].name)
          ? args[0].name
          : "unknown";
        const attempts: Attempt[] = [];
        try {
          const result = await observe(attempts, () => send(...args));
          const id = (result._meta as Record<string, unknown> | undefined)?.[
            "janosik/localRequestId"
          ];
          probes.push({
            name,
            attempts,
            rejected: result.isError === true,
            requestId: typeof id === "string" ? id : undefined,
          });
          return result;
        } catch (error) {
          if (args[2]?.signal?.aborted)
            probes.push({ name, attempts, rejected: true, cancelled: true });
          throw error;
        }
      };
      return client;
    },
    async verify() {
      const entries = pending.splice(0);
      const expected = probes.splice(0);
      if (!expected.length && !entries.length) return;
      // Keep each batch below the transport queue limit even for scan tests.
      while (entries.length) {
        const { journal: transport } = journalLogger(
          {
            JANOSIK_JOURNAL_URL: sink.url,
            JANOSIK_JOURNAL_MCP_TOKEN_FILE: sink.files.mcp,
          },
          "error",
        );
        for (const entry of entries.splice(0, 128)) {
          if (entry.code === "tool_cancelled") {
            const probe = expected.find(
              (p) =>
                p.cancelled && !p.requestId && "tool." + p.name === entry.event,
            );
            if (probe) probe.requestId = entry.requestId;
          }
          transport.push(entry);
        }
        await transport.flush();
      }
      for (const {
        name,
        requestId,
        rejected,
        cancelled,
        attempts,
      } of expected) {
        const key = name + (rejected ? " rejected" : " accepted");
        audit.check(
          key,
          requestId && !seen.has(requestId),
          "missing or duplicate SDK response ID",
        );
        if (!requestId) continue;
        seen.add(requestId);
        const rows = await sink.records(requestId);
        const starts = rows.filter((r) => r.event === "mcp_call");
        const terminal = rows.filter((r) => r.event.startsWith("tool."));
        const upstream = rows.filter((r) => r.event === "upstream_response");
        const code = terminal[0]?.code;
        const { operationId, attemptId } = starts[0]?.context ?? {};
        audit.check(
          key,
          operationId && attemptId,
          "missing SDK operation or attempt",
        );
        audit.check(
          key,
          rows.length === 2 + upstream.length,
          "wrong event count",
        );
        audit.check(
          key,
          !rejected || (code && code !== "tool_completed"),
          "rejected SDK call recorded as success",
        );
        const context = {
          tool: name,
          transport: "stdio",
          attemptId,
          operationId,
        } as const;
        audit.record(key, starts, {
          requestId,
          event: "mcp_call",
          source: "mcp",
          level: "info",
          context: { ...context, stage: "message" },
        });
        audit.record(key, terminal, {
          requestId,
          event: "tool." + name,
          source: "mcp",
          level:
            cancelled || !rejected
              ? "info"
              : failureCodes.has(code ?? "")
                ? "error"
                : "warn",
          code: cancelled
            ? "tool_cancelled"
            : rejected
              ? code
              : "tool_completed",
          context: { ...context, current: upstream.length, stage: "sdk" },
        });
        audit.check(
          key,
          upstream.length === attempts.length,
          "missing or extra upstream call",
        );
        const sent = new Set<string>();
        for (const {
          attemptId: id,
          operationId: operation,
          status,
          responseId,
        } of attempts) {
          audit.check(
            key,
            id && !sent.has(id) && operation === operationId,
            "missing or duplicate upstream attempt",
          );
          if (id) sent.add(id);
          audit.record(
            key,
            upstream.filter((r) => r.context?.attemptId === id),
            {
              status,
              upstreamRequestId: responseId,
              requestId,
              source: "mcp",
              event: "upstream_response",
              context: {
                tool: name,
                stage: "api",
                operationId,
                parentAttemptId: attemptId,
                dependency: "api",
              },
            },
          );
        }
      }
    },
    async finish() {
      await sink.stop();
      audit.finish("sdk");
    },
  };
}
