/**
 * Agent-session tools (TASK-166.1): start/heartbeat/end.
 *
 * Starting a session attaches its id to every later request from this client
 * (`X-Agent-Session`), so a PAT's commands, comments and attachments are
 * attributed to the exact token + session without the agent repeating it.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { privateCardPath, type AgentSessionDto } from "@janosik/shared";
import type { JanosikClient } from "../client.js";
import { fitsResponse, formatTimestamp, respond } from "../format.js";
import {
  boardIdSchema,
  idSchema,
  idempotencyKeySchema,
  responseFormatSchema,
} from "../schemas.js";
import { READ, WRITE, defineTool } from "./helpers.js";

function renderSession(session: AgentSessionDto): string {
  return [
    `# Agent session \`${session.id}\``,
    `- board: \`${session.boardId}\``,
    `- status: ${session.status}${session.stale ? " (stale)" : ""}${
      session.paused ? ` (paused: ${session.pauseScope ?? "unknown"})` : ""
    }`,
    `- started: ${formatTimestamp(session.startedAt)}`,
    `- last heartbeat: ${formatTimestamp(session.lastHeartbeatAt)}`,
    ...(session.name ? [`- name: ${session.name}`] : []),
    ...(session.clientName ? [`- client: ${session.clientName}`] : []),
    ...(session.model ? [`- model: ${session.model}`] : []),
    ...(session.endedAt
      ? [
          `- ended: ${formatTimestamp(session.endedAt)} (${session.endReason ?? "ended"})`,
        ]
      : []),
    ...(session.cardTitle != null && session.currentCardId !== null
      ? [
          `- card: ${session.cardIssueKey ?? session.currentCardId} · ${session.cardTitle}`,
        ]
      : []),
  ].join("\n");
}

export function registerSessionTools(
  server: McpServer,
  client: JanosikClient,
  appBase: string,
) {
  defineTool(
    server,
    "janosik_list_agent_sessions",
    {
      title: "List board agent sessions",
      description:
        "Read a bounded list of sessions visible to the board member, newest first. Includes session status, heartbeat freshness and pause state.",
      inputSchema: {
        boardId: boardIdSchema,
        activeOnly: z
          .boolean()
          .default(false)
          .describe("Show open sessions, including stale or paused ones."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum sessions to display."),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async ({ boardId, activeOnly, limit, response_format }) => {
      const rows = await client.listAgentSessions(
        boardId,
        activeOnly,
        limit + 1,
      );
      const summaries = rows.slice(0, limit).map((session) => ({
        id: session.id,
        userId: session.userId,
        boardId: session.boardId,
        name: session.name,
        status: session.status,
        stale: session.stale,
        paused: session.paused,
        pauseScope: session.pauseScope,
        startedAt: session.startedAt,
        lastHeartbeatAt: session.lastHeartbeatAt,
        currentCardId: session.currentCardId,
        cardIssueKey: session.cardIssueKey,
        ...(session.cardTitle != null && session.currentCardId !== null
          ? {
              cardTitle: session.cardTitle,
              cardPath:
                appBase +
                privateCardPath(
                  boardId,
                  session.currentCardId,
                  session.cardIssueKey,
                ),
            }
          : {}),
      }));
      let size = summaries.length;
      for (;;) {
        const sessions = summaries.slice(0, size);
        const has_more = rows.length > size;
        const payload = { sessions, count: size, limit, has_more };
        const markdown = [
          `# Agent sessions (${size} shown)`,
          ...sessions.map(
            (session) =>
              `- ${session.name ?? session.id} · \`${session.id}\` · ${session.status}` +
              (session.stale ? " · stale" : "") +
              (session.paused
                ? ` · paused (${session.pauseScope ?? "unknown"})`
                : "") +
              ` · heartbeat ${formatTimestamp(session.lastHeartbeatAt)}` +
              (session.cardTitle
                ? ` · ${session.cardIssueKey ?? session.currentCardId} ${session.cardTitle}`
                : ""),
          ),
          ...(has_more
            ? [
                "",
                "More sessions exist. Use activeOnly to narrow the list, or read a known session by ID.",
              ]
            : []),
        ].join("\n");
        if (fitsResponse(payload, markdown) || size <= 1) {
          return respond(response_format, payload, markdown);
        }
        size = Math.floor(size / 2);
      }
    },
  );

  defineTool(
    server,
    "janosik_get_agent_session",
    {
      title: "Read an agent session",
      description:
        "Read one visible session on a board. This does not attach it or renew its heartbeat.",
      inputSchema: {
        boardId: boardIdSchema,
        sessionId: idSchema.describe(
          "Session id from janosik_list_agent_sessions.",
        ),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async ({ boardId, sessionId, response_format }) => {
      const session = await client.getAgentSession(boardId, sessionId);
      const cardPath =
        session.cardTitle != null && session.currentCardId !== null
          ? appBase +
            privateCardPath(
              boardId,
              session.currentCardId,
              session.cardIssueKey,
            )
          : null;
      return respond(
        response_format,
        { session, cardPath },
        renderSession(session),
      );
    },
  );

  defineTool(
    server,
    "janosik_start_session",
    {
      title: "Start an agent session",
      description:
        "Open a board-scoped session for this API token. The session id is sent as X-Agent-Session on later writes, attributing them to this agent run.",
      inputSchema: {
        boardId: z.string().describe("Board id."),
        name: z
          .string()
          .max(100)
          .optional()
          .describe("Human-readable session name."),
        clientName: z
          .string()
          .max(100)
          .optional()
          .describe("Client/agent product name."),
        model: z.string().max(100).optional().describe("Model identifier."),
        idempotencyKey: idempotencyKeySchema,
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      name,
      clientName,
      model,
      idempotencyKey,
      response_format,
    }) => {
      const session = await client.startSession(
        boardId,
        {
          ...(name !== undefined ? { name } : {}),
          ...(clientName !== undefined ? { clientName } : {}),
          ...(model !== undefined ? { model } : {}),
        },
        idempotencyKey,
      );
      return respond(
        response_format,
        { session, ok: true, resourceId: session.id },
        renderSession(session),
      );
    },
  );

  defineTool(
    server,
    "janosik_heartbeat",
    {
      title: "Heartbeat an agent session",
      description:
        "Refresh the session heartbeat (and optionally status/current card/summary). Allowed while the session is paused.",
      inputSchema: {
        boardId: z.string().describe("Board id."),
        sessionId: z.string().describe("Session id returned by start_session."),
        status: z
          .enum(["active", "idle", "waiting_approval"])
          .optional()
          .describe("New non-terminal session status."),
        currentCardId: z
          .string()
          .nullable()
          .optional()
          .describe("Card the agent is working on, or null to clear."),
        summary: z
          .string()
          .max(2000)
          .optional()
          .describe("Short progress summary."),
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      sessionId,
      status,
      currentCardId,
      summary,
      response_format,
    }) => {
      const session = await client.heartbeat(boardId, sessionId, {
        ...(status !== undefined ? { status } : {}),
        ...(currentCardId !== undefined ? { currentCardId } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
      return respond(
        response_format,
        { session, ok: true, resourceId: session.id },
        renderSession(session),
      );
    },
  );

  defineTool(
    server,
    "janosik_reattach_session",
    {
      title: "Reattach your open agent session",
      description:
        "After reconnecting, verify ownership of one known open session with the same API key, then attach it to this MCP connection. A pause still requires an authorized human. Read the current card, claim and approvals before resuming writes.",
      inputSchema: {
        boardId: boardIdSchema,
        sessionId: idSchema.describe("The original session ID."),
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, sessionId, response_format }) => {
      const session = await client.reattachSession(boardId, sessionId);
      return respond(
        response_format,
        { session, ok: true, resourceId: session.id },
        renderSession(session),
      );
    },
  );

  defineTool(
    server,
    "janosik_end_session",
    {
      title: "End an agent session",
      description:
        "Close the session (completed, failed or cancelled). Claims held by this session are released; the token keeps working.",
      inputSchema: {
        boardId: z.string().describe("Board id."),
        sessionId: z.string().describe("Session id returned by start_session."),
        status: z
          .enum(["completed", "failed", "cancelled"])
          .optional()
          .describe("Terminal status (default completed)."),
        summary: z.string().max(2000).optional().describe("Final summary."),
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, sessionId, status, summary, response_format }) => {
      const session = await client.endSession(boardId, sessionId, {
        ...(status !== undefined ? { status } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
      return respond(
        response_format,
        { session, ok: true, resourceId: session.id },
        renderSession(session),
      );
    },
  );
}
