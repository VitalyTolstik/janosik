/**
 * Account tools for the authenticated user: who am I.
 *
 * API keys and profile writes are deliberately absent: the server refuses
 * account credentials and profile changes to an API key (`403 pat_forbidden`)
 * and MCP does not register the corresponding tools (TASK-166 D22). An agent
 * can read its identity/scope through `janosik_whoami`, but cannot widen it.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { JanosikClient } from "../client.js";
import { supportRequestId } from "@janosik/shared";
import { formatTimestamp, respond } from "../format.js";
import { boardIdSchema, responseFormatSchema } from "../schemas.js";
import { READ, defineTool } from "./helpers.js";

export function registerAccountTools(server: McpServer, client: JanosikClient) {
  defineTool(
    server,
    "janosik_whoami",
    {
      title: "Who am I",
      description:
        "Return the authenticated user (the account the API token belongs to).",
      inputSchema: { response_format: responseFormatSchema },
      annotations: READ,
    },
    async ({ response_format }) => {
      const me = await client.whoami();
      const { token, session, server: serverInfo, ...user } = me;
      const server = serverInfo ?? { version: "0.0.0", apiVersion: "1" };
      const lines = [
        `# ${user.displayName ?? user.email}`,
        "",
        `- email: ${user.email}`,
        `- id: \`${user.id}\``,
        `- member since: ${formatTimestamp(user.createdAt)}`,
      ];
      if (token) {
        lines.push(
          "",
          "## API token",
          `- id: \`${token.id}\``,
          `- name: ${token.name}`,
          `- scope: ${token.effectiveTokenScope} (preset ${token.scopePreset})`,
          `- trusted CI: ${token.trustedCi ? "yes" : "no"}`,
          `- paused: ${token.paused ? "yes" : "no"}`,
        );
      }
      lines.push("", `Server ${server.version} (API ${server.apiVersion})`);
      return respond(
        response_format,
        { user, token, session, server },
        lines.join("\n"),
      );
    },
  );
  defineTool(
    server,
    "janosik_find_own_logs",
    {
      title: "Find own diagnostic logs",
      description:
        "Find diagnostic events from this MCP connection by exact support code, up to 50 per page. Pass nextCursor as cursor with the same requestId and boardId to continue. The key owner must allow access in Account → API keys. Requires the account toolset.",
      inputSchema: {
        requestId: z
          .string()
          .refine((value) => supportRequestId(value) !== undefined)
          .describe("Exact support code from the current MCP connection."),
        cursor: z
          .string()
          .regex(/^(?:f\.)?[a-zA-Z0-9_-]{66}$/)
          .optional()
          .describe("Opaque nextCursor from the preceding page."),
        boardId: boardIdSchema
          .optional()
          .describe(
            "Optional board with an active session in this MCP connection.",
          ),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async ({ requestId, boardId, cursor, response_format }, signal) => {
      const page = await client.findOwnLogs(requestId, signal, boardId, cursor);
      const { records, nextCursor } = page;
      const message =
        records.length === 0
          ? nextCursor
            ? "No matching events on this page."
            : "No matching events are available to this MCP connection."
          : records
              .map((record) =>
                [
                  new Date(record.time).toISOString(),
                  record.source.toUpperCase(),
                  record.event,
                  record.code,
                  record.status && `HTTP ${record.status}`,
                  record.requestId,
                  record.upstreamRequestId,
                ]
                  .filter(Boolean)
                  .join(" · "),
              )
              .join("\n");
      return respond(
        response_format,
        { ...page },
        nextCursor ? message + "\n\nnextCursor: " + nextCursor : message,
      );
    },
  );
}
