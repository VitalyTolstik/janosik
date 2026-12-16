import {
  Controller,
  Get,
  Post,
  RequestMethod,
  UseGuards,
} from "@nestjs/common";
import { Processor, WorkerHost } from "@nestjs/bullmq";
import { ModulesContainer } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { exempt, routes } from "./operation-inventory/decision";
import { discover, discrepancies } from "./operation-inventory/discovery";

describe("registered operation inventory", () => {
  it.each([false, true])(
    "covers the application with Redis enabled = %s",
    async (redis) => {
      // Module decorators evaluate queuesEnabled at import time. The ordinary
      // test environment deliberately disables Redis. Boot neither server.
      await jest.isolateModulesAsync(async () => {
        jest.doMock("@/config/env", () => {
          const actual =
            jest.requireActual<typeof import("@/config/env")>("@/config/env");
          return {
            ...actual,
            env: {
              ...actual.env,
              REDIS_URL: redis ? "redis://127.0.0.1:1" : "",
            },
          };
        });
        // AppModule calls this factory at import time, before Nest preview.
        jest.doMock("@/common/shared-throttler", () => ({
          ...jest.requireActual<typeof import("@/common/shared-throttler")>(
            "@/common/shared-throttler",
          ),
          createSharedThrottlerStorage: () => undefined,
        }));
        const { inspect } = await import("./operation-inventory/inspect");
        await inspect(redis);
      });
    },
  );

  it("reports unclassified HTTP, guard and worker paths and stale reviews", async () => {
    class ExampleGuard {
      canActivate() {
        return true;
      }
    }

    @Controller()
    @UseGuards(ExampleGuard)
    class ExampleController {
      @Get()
      list() {}
      @Post()
      submit() {}
      helper() {}
    }

    @Processor("example")
    class ExampleWorker extends WorkerHost {
      onModuleInit() {}
      async process() {}
    }

    const graph = await Test.createTestingModule({
      controllers: [ExampleController],
      providers: [ExampleWorker],
    }).compile({ preview: true });
    const { entries } = discover(graph.get(ModulesContainer));
    const review = exempt("Test fixture.");
    expect(
      discrepancies(
        entries,
        routes(ExampleController, [RequestMethod.GET, review, "helper"]),
      ),
    ).toEqual([
      "Unclassified GET ExampleController.list",
      "Unclassified POST ExampleController.submit",
      "Unclassified guard ExampleGuard.canActivate",
      "Unclassified startup ExampleWorker.onModuleInit",
      "Unclassified worker example ExampleWorker.process",
      "Unregistered GET ExampleController.helper",
    ]);
    const [row] = routes(ExampleController, [
      RequestMethod.GET,
      review,
      "list",
    ]);
    expect(discrepancies([row], [row, row])).toEqual([
      "Duplicate review for GET ExampleController.list",
    ]);
    expect(
      discrepancies([row], [{ ...row, source: RequestMethod.POST }]),
    ).toEqual([
      "Unclassified GET ExampleController.list",
      "Unregistered POST ExampleController.list",
    ]);
    expect(discrepancies([row], [{ ...row, decision: exempt(" ") }])).toEqual([
      "Incomplete review for GET ExampleController.list",
    ]);
  });
});
