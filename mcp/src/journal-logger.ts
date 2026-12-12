import {
  journalEndpoint,
  JournalTransport,
  supportRequestId,
} from "@janosik/shared";
import { readFile } from "node:fs/promises";
import { createLogger, type LogLevel } from "./http-log.js";

/** Only configured collectors receive bounded metadata. Stdio stays on stderr by default. */
export function journalLogger(env: NodeJS.ProcessEnv, level?: LogLevel) {
  const endpoint = journalEndpoint(env.JANOSIK_JOURNAL_URL);
  let token: string | undefined;
  const journal = new JournalTransport(
    endpoint,
    "mcp",
    async (): Promise<Record<string, string>> => {
      const file = env.JANOSIK_JOURNAL_MCP_TOKEN_FILE;
      if (!file) return {};
      if (!token) {
        const current = (await readFile(file, "utf8")).trim();
        if (!/^[a-f0-9]{64}$/.test(current))
          throw new Error("Missing journal credential");
        token = current;
      }
      return { Authorization: `Bearer ${token}` };
    },
  );
  const logger = createLogger({
    level,
    onEntry: endpoint
      ? (level, event, fields) => {
          if (
            event === "http_request" &&
            fields.route === "health" &&
            typeof fields.status === "number" &&
            fields.status < 400
          )
            return;
          journal.push({
            level,
            event,
            requestId: supportRequestId(fields.requestId),
            owner:
              typeof fields.journalOwner === "string"
                ? fields.journalOwner
                : undefined,
            upstreamRequestId: supportRequestId(fields.upstreamRequestId),
            runId: supportRequestId(fields.runId),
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
