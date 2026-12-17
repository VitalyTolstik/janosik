import { ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { AuthPrincipal } from "@/auth/auth-principal";
import { PrismaService } from "@/common/prisma/prisma.service";
import {
  BOARD_WRITE_MAX_ATTEMPTS,
  BOARD_WRITE_MAX_WAIT_MS,
  BOARD_WRITE_TIMEOUT_MS,
  BoardWriteService,
  isTransientConflict,
} from "./board-write.service";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A deferred Prisma double whose `$transaction` runs the callback at once. */
function fakePrisma() {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]),
  } as unknown as Prisma.TransactionClient;
  const prisma = {
    $transaction: jest.fn(
      async <T>(fn: (client: Prisma.TransactionClient) => Promise<T>) => fn(tx),
    ),
  };
  return { prisma, tx };
}

function service(prisma: unknown) {
  return new BoardWriteService(prisma as PrismaService);
}

function patPrincipal(): AuthPrincipal {
  return { via: "pat", apiTokenId: "token-1" };
}

describe("isTransientConflict", () => {
  it("treats Prisma's write-conflict code P2034 as retryable", () => {
    expect(isTransientConflict({ code: "P2034" })).toBe(true);
  });

  it("reads the SQLSTATE out of a raw-query failure (P2010)", () => {
    expect(
      isTransientConflict({ code: "P2010", meta: { code: "40P01" } }),
    ).toBe(true);
    expect(
      isTransientConflict({ code: "P2010", meta: { code: "40001" } }),
    ).toBe(true);
    expect(
      isTransientConflict({ code: "P2010", meta: { code: "23505" } }),
    ).toBe(false);
  });

  it("accepts a bare SQLSTATE and a deadlock message", () => {
    expect(isTransientConflict({ code: "40P01" })).toBe(true);
    expect(isTransientConflict(new Error("ERROR: deadlock detected"))).toBe(
      true,
    );
    expect(
      isTransientConflict(new Error("could not serialize access due to ...")),
    ).toBe(true);
  });

  it("ignores everything else", () => {
    expect(isTransientConflict({ code: "P2002" })).toBe(false);
    expect(isTransientConflict(new Error("boom"))).toBe(false);
    expect(isTransientConflict(null)).toBe(false);
  });
});

describe("BoardWriteService", () => {
  it("takes the user-membership lock before the board lock", async () => {
    const { prisma, tx } = fakePrisma();
    const locked: string[] = [];
    tx.$executeRaw = jest.fn(async (...args: unknown[]) => {
      locked.push(String(args[1]));
      return 1;
    }) as unknown as typeof tx.$executeRaw;

    await service(prisma).run("board-1", async () => undefined, undefined, {
      lockUserId: "user-1",
    });

    expect(locked).toEqual(["user-memberships:user-1", "board-1"]);
  });

  it("sorts every lockUserIds key before the board lock", async () => {
    const { prisma, tx } = fakePrisma();
    const locked: string[] = [];
    tx.$executeRaw = jest.fn(async (...args: unknown[]) => {
      locked.push(String(args[1]));
      return 1;
    }) as unknown as typeof tx.$executeRaw;

    await service(prisma).run("board-1", async () => undefined, undefined, {
      lockUserIds: ["demo-b", "demo-a", "demo-b"],
    });

    expect(locked).toEqual([
      "user-memberships:demo-a",
      "user-memberships:demo-b",
      "board-1",
    ]);
  });

  it("takes the per-board advisory lock before running the body", async () => {
    const { prisma, tx } = fakePrisma();
    const order: string[] = [];
    tx.$executeRaw = jest.fn(async () => {
      order.push("lock");
      return 1;
    }) as unknown as typeof tx.$executeRaw;

    await service(prisma).run("board-1", async () => {
      order.push("body");
      return "ok";
    });

    expect(order).toEqual(["lock", "body"]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("reads the agent pause after the lock and refuses a paused token", async () => {
    const { prisma, tx } = fakePrisma();
    const order: string[] = [];
    tx.$executeRaw = jest.fn(async () => {
      order.push("lock");
      return 1;
    }) as unknown as typeof tx.$executeRaw;
    (tx as unknown as Record<string, unknown>).apiToken = {
      findUnique: jest.fn(async () => {
        order.push("pause");
        return {
          individualPausedAt: new Date("2026-11-10T00:00:00Z"),
          stopAllPausedAt: null,
        };
      }),
    };
    (tx as unknown as Record<string, unknown>).board = {
      findUnique: jest.fn(async () => ({ agentsPausedAt: null })),
    };
    const body = jest.fn(async () => "committed");

    await expect(
      service(prisma).run("board-1", body, {
        principal: patPrincipal(),
      }),
    ).rejects.toMatchObject({
      response: { code: "agent_paused", pauseScope: "token" },
    });
    expect(order).toEqual(["lock", "pause"]);
    expect(body).not.toHaveBeenCalled();
  });

  it("lets an in-flight body finish when the pause lands after the second read", async () => {
    const { prisma, tx } = fakePrisma();
    (tx as unknown as Record<string, unknown>).apiToken = {
      findUnique: jest.fn(async () => ({
        individualPausedAt: null,
        stopAllPausedAt: null,
      })),
    };
    (tx as unknown as Record<string, unknown>).board = {
      findUnique: jest.fn(async () => ({ agentsPausedAt: null })),
    };

    const result = await service(prisma).run(
      "board-1",
      async () => {
        // The pause commits while this writer already holds the lock. The
        // service must not re-read or roll the transaction back.
        (
          tx as unknown as { apiToken: { findUnique: jest.Mock } }
        ).apiToken.findUnique = jest.fn(async () => ({
          individualPausedAt: new Date(),
          stopAllPausedAt: null,
        }));
        return "committed";
      },
      { principal: patPrincipal() },
    );
    expect(result).toBe("committed");
  });

  it("repeats execution admission before membership and board locks on every attempt", async () => {
    const { prisma, tx } = fakePrisma();
    const order: string[] = [];
    (tx.$executeRaw as jest.Mock).mockImplementation(async () =>
      order.push("lock"),
    );
    let attempts = 0;
    await service(prisma).run(
      "board",
      async () => {
        order.push("apply");
        if (++attempts === 1)
          throw Object.assign(new Error("conflict"), { code: "P2034" });
      },
      undefined,
      {
        lockUserId: "user",
        admitExecution: async (client) => {
          expect(client).toBe(tx);
          order.push("admit");
        },
      },
    );
    expect(order).toEqual([
      "admit",
      "lock",
      "lock",
      "apply",
      "admit",
      "lock",
      "lock",
      "apply",
    ]);
  });

  it("allows competing executions to reach admission while a same-board write is queued", async () => {
    const { prisma, tx } = fakePrisma();
    const writer = service(prisma);
    let unblock!: () => void;
    const wait = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const prior = writer.run("board", () => wait);
    const apply = jest.fn();
    const admitExecution = jest.fn().mockRejectedValue(new Error("busy"));
    try {
      await expect(
        writer.run("board", apply, undefined, { admitExecution }),
      ).rejects.toThrow("busy");
      expect(admitExecution).toHaveBeenCalledWith(tx);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      unblock();
      await prior;
    }
  });

  it("replays a transaction that lost a race, then succeeds", async () => {
    const { prisma } = fakePrisma();
    let calls = 0;
    prisma.$transaction = jest.fn(
      async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        calls += 1;
        if (calls < 3) {
          throw Object.assign(new Error("deadlock"), {
            code: "P2010",
            meta: { code: "40P01" },
          });
        }
        return fn({
          $executeRaw: jest.fn(),
        } as unknown as Prisma.TransactionClient);
      },
    );

    const result = await service(prisma).run("board-1", async () => "done");
    expect(result).toBe("done");
    expect(calls).toBe(3);
  });

  it("gives up after the attempt budget", async () => {
    const { prisma } = fakePrisma();
    let calls = 0;
    prisma.$transaction = jest.fn(async () => {
      calls += 1;
      throw Object.assign(new Error("deadlock"), { code: "P2034" });
    }) as unknown as typeof prisma.$transaction;

    await expect(
      service(prisma).run("board-1", async () => "x"),
    ).rejects.toThrow("deadlock");
    expect(calls).toBe(BOARD_WRITE_MAX_ATTEMPTS);
  });

  it("does not retry a non-transient failure", async () => {
    const { prisma } = fakePrisma();
    let calls = 0;
    prisma.$transaction = jest.fn(async () => {
      calls += 1;
      throw Object.assign(new Error("bad input"), { code: "P2002" });
    }) as unknown as typeof prisma.$transaction;

    await expect(
      service(prisma).run("board-1", async () => "x"),
    ).rejects.toThrow("bad input");
    expect(calls).toBe(1);
  });

  it("serializes writers of the same board", async () => {
    const order: string[] = [];
    const svc = service(fakePrisma().prisma);

    await Promise.all([
      svc.run("board-1", async () => {
        order.push("a-start");
        await delay(25);
        order.push("a-end");
      }),
      svc.run("board-1", async () => {
        order.push("b");
      }),
    ]);

    expect(order).toEqual(["a-start", "a-end", "b"]);
  });

  it("lets different boards run concurrently", async () => {
    const svc = service(fakePrisma().prisma);
    let live = 0;
    let peak = 0;
    const body = async () => {
      live += 1;
      peak = Math.max(peak, live);
      await delay(25);
      live -= 1;
    };

    await Promise.all([svc.run("board-1", body), svc.run("board-2", body)]);
    expect(peak).toBe(2);
  });

  it("keeps the queue going after a failing writer", async () => {
    const svc = service(fakePrisma().prisma);
    const first = svc.run("board-1", async () => {
      throw new Error("first failed");
    });
    const second = svc.run("board-1", async () => "second ok");

    await expect(first).rejects.toThrow("first failed");
    await expect(second).resolves.toBe("second ok");
  });
});

describe("BoardWriteService transaction bounds (B-7)", () => {
  it("runs with explicit maxWait/timeout", async () => {
    const { prisma } = fakePrisma();
    await service(prisma).run("b1", async () => "ok");
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: BOARD_WRITE_MAX_WAIT_MS,
      timeout: BOARD_WRITE_TIMEOUT_MS,
    });
  });

  it("answers a Prisma transaction timeout (P2028) with 503, without retrying", async () => {
    const prisma = {
      $transaction: jest.fn().mockRejectedValue(
        Object.assign(new Error("Transaction already closed"), {
          code: "P2028",
        }),
      ),
    };
    await expect(
      service(prisma).run("b1", async () => "never"),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
