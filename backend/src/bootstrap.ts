import type { RuntimeHost, RunningServer } from "./runtime";
import { ConsoleLogger, Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { demoResetBoot, env } from "@/config/env";
import { assertBootSecurity } from "@/config/security";
import { AppModule } from "@/app.module";
import { assertAllBoardPrefixesReserved } from "@/cards/board-prefix-reservation";
import { setupApp } from "@/common/app-setup";
import { bootId, release } from "@/common/journal-runtime";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { serveFrontends } from "@/common/serve-frontends";
import { appBasePrefix } from "@/common/ui-base";
import { PolicyGate } from "@/common/write-policy";

export async function bootstrap(
  host: RuntimeHost,
  started: number,
): Promise<RunningServer> {
  const logger = new ConsoleLogger({ json: env.NODE_ENV === "production" });
  Logger.overrideLogger(logger);
  // TASK-38a: refuse a production boot that would silently break cookies.
  assertBootSecurity((message) => Logger.warn(message, "Bootstrap"));
  // TASK-200.12: one Node process is a complete install. Replicas need the
  // shared Redis contour; say so at boot instead of surprising an operator
  // with N× rate limits and per-node SSE fan-out later.
  if (env.NODE_ENV === "production" && env.REDIS_URL.trim() === "") {
    Logger.warn(
      "REDIS_URL is not set — running as a single API process. Multiple " +
        "replicas require Redis for shared rate limits, cross-replica SSE " +
        "fan-out and prompt cache invalidation.",
      "Bootstrap",
    );
  }
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(host),
    {
      logger,
      abortOnError: false,
    },
  );
  try {
    if (
      host.mode === "extended" &&
      !(app.get(PolicyGate) instanceof PolicyGate)
    ) {
      throw new Error("Extended mode requires an application-scoped policy.");
    }
    await assertAllBoardPrefixesReserved(app.get(PrismaService));
    setupApp(app);
    serveFrontends(app, {
      appDir: env.STATIC_DIR,
      appBase: appBasePrefix(),
    });
    app.enableShutdownHooks();
    if (demoResetBoot) await app.listen(env.PORT, "127.0.0.1");
    else await app.listen(env.PORT);
    Logger.log(`Janosik API listening on port ${env.PORT}`, "Bootstrap");
    app.get(JournalService).push({
      event: "runtime.api",
      level: "info",
      code: "api_started",
      release,
      runId: bootId,
      context: { stage: "service", dependency: "runtime", bootId },
      durationMs: Date.now() - started,
    });
    return { close: () => app.close(), url: await app.getUrl() };
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}
