/**
 * Entry point: read config, build the server, speak MCP over stdio. All
 * diagnostics go to stderr — stdout is the protocol channel.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ConfigError, USAGE, loadConfig } from "./config.js";
import { createLogger } from "./http-log.js";
import { createServer } from "./server.js";

const logger = createLogger();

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
      process.exit(1);
    }
    throw error;
  }

  const server = createServer(config, { logger });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("stdio_started");

  // Close cleanly when the client (or a shell) stops us, so the transport
  // releases stdin/stdout instead of being killed mid-frame.
  const shutdown = (signal: NodeJS.Signals): void => {
    void server.close().finally(() => {
      logger.info("stdio_stopped", { signal });
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

process.on("unhandledRejection", () => logger.error("unhandled_rejection"));

main().catch(() => {
  logger.error("stdio_start_failed");
  process.exit(1);
});
