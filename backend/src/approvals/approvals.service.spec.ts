import type { ApprovalRequest } from "@prisma/client";
import { recordHistoryEvent } from "@/common/journal-history.service";
import { withinWorker } from "@/common/request-context";
import { ApprovalsService } from "./approvals.service";

jest.mock("@/common/journal-history.service", () => ({
  recordHistoryEvent: jest.fn(),
}));

it("keeps a completed approval and records each lost activity and recovery in its own request", async () => {
  const write = jest
    .fn()
    .mockRejectedValueOnce(new Error("private"))
    .mockRejectedValueOnce(new Error("private"))
    .mockResolvedValue({ id: "activity" });
  const publish = jest.fn();
  const notifyApprovalConsumed = jest.fn();
  const approvals = new ApprovalsService(
    { activity: { create: write } } as never,
    { publish } as never,
    {} as never,
    { notifyApprovalConsumed } as never,
    {} as never,
  );
  for (const id of ["1", "2", "3", "4"]) {
    const row = {
      id,
      boardId: "board",
      cardId: null,
      status: "consumed",
    } as ApprovalRequest;
    await withinWorker("req-" + id, "attempt-" + id, () =>
      approvals.consumeOperation(row, "actor", undefined, { note: "private" }),
    );
  }
  expect(notifyApprovalConsumed).toHaveBeenCalledTimes(4);
  expect(publish.mock.calls.map(([, event]) => event.type)).toEqual([
    "approval",
    "approval",
    "activity",
    "approval",
    "activity",
    "approval",
  ]);
  const events = jest
    .mocked(recordHistoryEvent)
    .mock.calls.map(([entry]) => entry);
  expect(events).toMatchObject(
    ["audit_gap", "audit_gap", "audit_recovered"].map((code, index) => ({
      event: "audit.write",
      level: index === 2 ? "info" : "error",
      code,
      context: {
        stage: "audit",
        dependency: "activity",
        count: [1, 2, 2][index],
        parentRequestId: "req-" + (index + 1),
        parentAttemptId: "attempt-" + (index + 1),
      },
    })),
  );
  expect(JSON.stringify(events)).not.toContain("private");
});
