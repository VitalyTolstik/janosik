import { runQueuedJob, persistedJobTrace } from "./queue-journal";
import type { JournalService } from "@/common/journal.service";

it("keeps attempts linked across retries, restarts, skips and partial failures without job data", async () => {
  const push = jest.fn();
  const journal = { push } as unknown as JournalService;
  const job = (attemptsMade: number) =>
    ({
      data: { payload: "private" },
      id: "sensitive",
      attemptsMade,
      opts: { attempts: 2 },
    }) as unknown as Parameters<typeof runQueuedJob>[2];
  await expect(
    runQueuedJob(journal, "mail", job(0), async () => {
      throw new Error("private");
    }),
  ).rejects.toThrow("private");
  await runQueuedJob(journal, "mail", job(1), async () => true);
  for (const code of ["job_skipped", "job_partial_failure"] as const) {
    await runQueuedJob(
      journal,
      "mail",
      job(0),
      async () => false,
      () => code,
    );
  }
  const rows = push.mock.calls.map(([row]) => row);
  expect(rows.map((r) => r.code)).toEqual([
    "job_started",
    "job_retry",
    "job_started",
    "job_completed",
    "job_started",
    "job_skipped",
    "job_started",
    "job_partial_failure",
  ]);
  expect(new Set(rows.map((r) => r.runId))).toEqual(
    new Set([persistedJobTrace("mail", "sensitive").runId]),
  );
  expect(rows[1].context).toEqual({ attempt: 1, maxAttempts: 2 });
  expect(rows[3].context).toEqual({ attempt: 2, maxAttempts: 2 });
  expect(JSON.stringify(rows)).not.toMatch(/private|sensitive/);
});
