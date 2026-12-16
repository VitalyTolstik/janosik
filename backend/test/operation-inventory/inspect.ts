import { ModulesContainer } from "@nestjs/core";
import { getQueueToken } from "@nestjs/bullmq";
import { Test } from "@nestjs/testing";
import { AppModule } from "@/app.module";
import { MAINTENANCE_JOBS } from "@/ops/maintenance.service";
import { QUEUE_NAMES, queuesEnabled } from "@/ops/queue-core";
import { adminReviews } from "./admin";
import { operation, type Review } from "./decision";
import { discover, discrepancies } from "./discovery";
import { guardReviews } from "./guards";
import { httpReviews } from "./http";
import {
  comms,
  jobs,
  maintenance,
  redisStartup,
  sharedPaths,
  startupReviews,
} from "./jobs";

export async function inspect(redis: boolean) {
  expect(queuesEnabled).toBe(redis);
  // Preview compiles the actual dynamic imports without constructing clients,
  // running init hooks, starting workers or opening application listeners.
  const graph = await Test.createTestingModule({
    imports: [AppModule],
  }).compile({ preview: true });
  const modules = graph.get(ModulesContainer);
  const { entries, services } = discover(modules);
  const reviews = [
    ...httpReviews,
    ...adminReviews,
    ...guardReviews,
    ...startupReviews,
  ];
  if (redis) reviews.push(redisStartup);

  // The job catalog and maintenance scheduler are independent of this
  // inventory. Do not silently drop a new name, even in the in-memory mode.
  expect(Object.keys(jobs).sort()).toEqual(Object.values(QUEUE_NAMES).sort());
  expect(Object.keys(maintenance).sort()).toEqual(
    [...MAINTENANCE_JOBS, "all"].sort(),
  );
  const local: Review[] = [
    ...sharedPaths,
    ...Object.values(maintenance),
    ...Object.values(comms),
  ];
  for (const name of Object.values(QUEUE_NAMES)) {
    const { owner, targets } = jobs[name];
    local.push(...targets);
    const registered = [...modules.values()].some((module) =>
      module.providers.has(getQueueToken(name)),
    );
    expect({ name, registered }).toEqual({ name, registered: redis });
    if (redis) {
      reviews.push({
        owner,
        method: "process",
        source: "worker",
        variant: name,
        decision: operation(
          owner.name,
          "Dispatch to " +
            targets
              .map((entry) => entry.owner.name + "." + entry.method)
              .join(" or "),
          "Follow the target's retry rules on redelivery.",
        ),
      });
    }
  }

  // Local entry points have no Nest decorator. Verify that every named
  // coordinator is actually available, including both payloads of each
  // mail processor, recovery loops, and the no-Redis fallback.
  const missing = local
    .filter(
      ({ owner, method }) =>
        !services.has(owner) || typeof owner.prototype[method] !== "function",
    )
    .map(({ owner, method }) => owner.name + "." + method);
  expect(missing).toEqual([]);
  expect(discrepancies(entries, reviews)).toEqual([]);
}
