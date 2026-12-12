import {
  journalEndpoint,
  JournalTransport,
  type JournalContext,
  supportRequestId,
} from "@janosik/shared";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createLogger, type LogLevel } from "./http-log.js";

/** Only configured collectors receive bounded metadata. Stdio stays on stderr by default. */
export function journalLogger(
  env: NodeJS.ProcessEnv,
  level?: LogLevel,
  transport: "stdio" | "http" = "stdio",
) {
  const endpoint = journalEndpoint(env.JANOSIK_JOURNAL_URL);
  // Report refusals locally, outside the transport that just rejected them.
  const diagnostic = createLogger({ level });
  const journal = new JournalTransport(
    endpoint,
    "mcp",
    async (): Promise<Record<string, string>> => {
      const file = env.JANOSIK_JOURNAL_MCP_TOKEN_FILE;
      const token = file && (await readFile(file, "utf8")).trim();
      if (!token || !/^[a-f0-9]{64}$/.test(token))
        throw new Error("Missing journal credential");
      return { Authorization: `Bearer ${token}` };
    },
    (count) => diagnostic.warn("journal_rejected", { count }),
  );
  const logger = createLogger({
    level,
    onEntry: endpoint
      ? (level, event, fields) => {
          const context = fields.context as JournalContext | undefined;
          journal.push({
            level,
            event,
            requestId: supportRequestId(fields.requestId) ?? randomUUID(),
            context: {
              transport,
              stage:
                context?.stage ??
                (transport === "http" ? "gateway" : "message"),
              mode: context?.mode,
              tool: context?.tool,
              commandConfirmed: context?.commandConfirmed,
              boardId: context?.boardId,
              cardId: context?.cardId,
              current: context?.current,
              attempt: context?.attempt,
              attemptId: context?.attemptId,
              operationId: context?.operationId,
              parentAttemptId: context?.parentAttemptId,
              maxAttempts: context?.maxAttempts,
              timeoutMs: context?.timeoutMs,
              protocol: context?.protocol,
              dependency: context?.dependency,
              result: context?.result,
              response: context?.response,
            },
            owner:
              typeof fields.journalOwner === "string"
                ? fields.journalOwner
                : undefined,
            upstreamRequestId: supportRequestId(fields.upstreamRequestId),
            runId: supportRequestId(fields.runId),
            commandId: supportRequestId(fields.commandId),
            code: typeof fields.code === "string" ? fields.code : undefined,
            status:
              typeof fields.status === "number" ? fields.status : undefined,
            durationMs:
              typeof fields.durationMs === "number"
                ? fields.durationMs
                : undefined,
          });
        }
      : undefined,
  });
  return { logger, journal };
}
