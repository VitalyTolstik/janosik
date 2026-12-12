/**
 * CLI entry point for the shared MCP Streamable HTTP gateway.
 *
 * Run it as a separate container/process next to the API:
 *   JANOSIK_URL=https://boards.example.com node mcp/dist/http.js
 *
 * The stdio entry point (`dist/index.js`) is unchanged for desktop clients.
 */

import {
  journalEndpoint,
  JournalTransport,
  supportRequestId,
} from "@janosik/shared";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigError } from "./config.js";
import { HTTP_USAGE, loadGatewayConfig } from "./http-config.js";
import { createLogger, type Logger } from "./http-log.js";
import { createHttpGateway, type HttpGateway } from "./http-server.js";
import { readVersion } from "./version.js";

function startupError(message: string): void {
  process.stderr.write(`janosik-mcp-http: ${message}\n`);
}

/** Start the gateway and install signal handlers; exported for tests. */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<HttpGateway | null> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${HTTP_USAGE}\n`);
    return null;
  }

  let loaded;
  try {
    loaded = loadGatewayConfig(env, argv);
  } catch (error) {
    if (error instanceof ConfigError) {
      startupError(error.message);
      throw error;
    }
    throw error;
  }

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
    level: loaded.config.logLevel,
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
  if (loaded.ignoredSharedToken) {
    logger.warn("shared_token_env_ignored", {
      variable: "JANOSIK_TOKEN",
      hint: "Each MCP session must send Authorization: Bearer … instead.",
    });
  }

  const gateway = createHttpGateway({
    config: loaded.config,
    logger,
    version: readVersion(),
  });
  await gateway.listen();

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals, log: Logger): void => {
    if (shuttingDown) {
      log.warn("second_signal", { signal });
      process.exit(1);
    }
    shuttingDown = true;
    logger.info("shutdown_signal", { signal });
    void gateway
      .close(signal)
      .then(() => journal.flush())
      .then(() => process.exit(0))
      .catch(() => {
        logger.error("shutdown_failed", { code: "shutdown_failed" });
        process.exit(1);
      });
  };
  process.on("SIGINT", () => shutdown("SIGINT", logger));
  process.on("SIGTERM", () => shutdown("SIGTERM", logger));
  process.on("unhandledRejection", () => {
    logger.error("unhandled_rejection", { code: "internal_error" });
  });
  return gateway;
}

/**
 * True when this module is the process entry point. Symlinks (npm bin/npx)
 * are resolved on both sides, and importing the module stays side-effect free.
 */
export function isEntryPoint(entry: string | undefined): boolean {
  if (entry === undefined || entry === "") return false;
  try {
    return (
      realpathSync(path.resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1])) {
  main().catch((error: unknown) => {
    if (!(error instanceof ConfigError)) {
      startupError(error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  });
}
