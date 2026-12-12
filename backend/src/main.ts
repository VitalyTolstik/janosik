import "reflect-metadata";
import { ConsoleLogger, Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { demoResetBoot, env } from "@/config/env";
import { assertBootSecurity } from "@/config/security";
import { AppModule } from "@/app.module";
import { assertAllBoardPrefixesReserved } from "@/cards/board-prefix-reservation";
import { setupApp } from "@/common/app-setup";
import { JournalService } from "@/common/journal.service";
import { PrismaService } from "@/common/prisma/prisma.service";
import { serveFrontends } from "@/common/serve-frontends";
import { prepareRuntimeSite } from "@/common/runtime-site";
import { appBasePrefix } from "@/common/ui-base";

async function bootstrap(): Promise<void> {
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
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger,
    abortOnError: false,
  });
  await assertAllBoardPrefixesReserved(app.get(PrismaService));
  const siteDir = prepareRuntimeSite(env.SITE_DIR, env.PUBLIC_ORIGIN);
  setupApp(app, { siteDir });
  // TASK-38b/123: one container serves the built frontends too — the
  // marketing site at `/` and the app under `UI_BASE` (no-ops when unset).
  serveFrontends(app, {
    appDir: env.STATIC_DIR,
    appBase: appBasePrefix(),
    siteDir,
  });
  app.enableShutdownHooks();
  if (demoResetBoot) await app.listen(env.PORT, "127.0.0.1");
  else await app.listen(env.PORT);
  Logger.log(`Janosik API listening on port ${env.PORT}`, "Bootstrap");
  app.get(JournalService).push({
    event: "runtime.api",
    level: "info",
    code: "api_started",
    release: process.env.GIT_COMMIT,
    runId: process.env.JANOSIK_BOOT_ID,
  });
}

void bootstrap().catch(async (error: unknown) => {
  if (env.NODE_ENV !== "production") console.error(error);
  else
    console.error(
      JSON.stringify({
        event: "runtime.api",
        code: "api_start_failed",
        release: process.env.GIT_COMMIT,
        runId: process.env.JANOSIK_BOOT_ID,
      }),
    );
  // Bootstrap can fail before the DI container exists. Keep stderr as the
  // fallback and send only fixed metadata using the bounded transport.
  const journal = new JournalService();
  journal.push({
    event: "runtime.api",
    code: "api_start_failed",
    level: "error",
    release: process.env.GIT_COMMIT,
    runId: process.env.JANOSIK_BOOT_ID,
  });
  await journal.flush().catch(() => undefined);
  process.exit(1);
});
