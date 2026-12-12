import type { PrismaService } from "@/common/prisma/prisma.service";
import { wipeAll } from "./wipe";

describe("wipeAll", () => {
  const $executeRawUnsafe = jest.fn<
    ReturnType<PrismaService["$executeRawUnsafe"]>,
    [string]
  >();
  const update = jest.fn();
  const prisma = {
    $executeRawUnsafe,
    journalRegistry: { update } as unknown as PrismaService["journalRegistry"],
  };

  beforeEach(() => {
    $executeRawUnsafe.mockReset();
    update.mockReset();
  });

  it("retries the same truncate after a deadlock and a serialization failure", async () => {
    $executeRawUnsafe
      .mockRejectedValueOnce({ code: "P2010", meta: { code: "40P01" } })
      .mockRejectedValueOnce({ code: "40001" })
      .mockResolvedValueOnce(0);

    await wipeAll(prisma);

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { checkpoint: "0:0:0", gap: false, queued: 0, rejected: 0n },
    });
    const [[statement]] = $executeRawUnsafe.mock.calls;
    expect(statement).toMatch(/^TRUNCATE TABLE .* RESTART IDENTITY CASCADE$/);
    expect($executeRawUnsafe.mock.calls).toEqual([
      [statement],
      [statement],
      [statement],
    ]);
  });

  it("rethrows the last error after three failed attempts", async () => {
    const lastError = { code: "P2010", meta: { code: "40001" } };
    $executeRawUnsafe
      .mockRejectedValueOnce({ code: "40P01" })
      .mockRejectedValueOnce({ code: "40P01" })
      .mockRejectedValueOnce(lastError);

    await expect(wipeAll(prisma)).rejects.toBe(lastError);
    expect($executeRawUnsafe).toHaveBeenCalledTimes(3);
    expect(update).not.toHaveBeenCalled();
  });

  it("rethrows other errors without retrying", async () => {
    const error = { code: "P2010", meta: { code: "42P01" } };
    $executeRawUnsafe.mockRejectedValueOnce(error);

    await expect(wipeAll(prisma)).rejects.toBe(error);
    expect($executeRawUnsafe).toHaveBeenCalledTimes(1);
  });
});
