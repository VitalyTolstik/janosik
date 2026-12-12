/**
 * Entry point: read config, build the server, speak MCP over stdio. All
 * diagnostics go to stderr — stdout is the protocol channel.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ConfigError, USAGE, loadConfig } from "./config.js";
import { recordMessage } from "./http-tool-lifecycle.js";
import { journalLogger } from "./journal-logger.js";
import { createServer } from "./server.js";

const { logger, journal } = journalLogger(process.env);

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error("configuration_invalid", {
        hint: "Check JANOSIK_URL, JANOSIK_TOKEN and enabled toolsets. Run with --help for options.",
      });
      await journal.flush();
      process.exit(1);
    }
    throw error;
  }

  const server = createServer(config, { logger });
  const transport = new StdioServerTransport();
  transport.onmessage = (message) =>
    recordMessage(logger, message, undefined, server);
  transport.onerror = () =>
    logger.warn("mcp_message", { code: "validation_failed" });
  await server.connect(transport);
  logger.info("stdio_started");

  // Close cleanly when the client (or a shell) stops us, so the transport
  // releases stdin/stdout instead of being killed mid-frame.
  let stopping = false;
  const shutdown = (signal: NodeJS.Signals | "eof"): void => {
    if (stopping) return;
    stopping = true;
    void server.close().finally(async () => {
      logger.info("stdio_stopped", { signal });
      await journal.flush();
      process.exit(0);
    });
  };
  process.stdin.once("end", () => shutdown("eof"));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

process.on("unhandledRejection", () => logger.error("unhandled_rejection"));

main().catch(async () => {
  logger.error("stdio_start_failed");
  await journal.flush();
  process.exit(1);
});
