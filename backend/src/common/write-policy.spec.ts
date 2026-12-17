import { Test } from "@nestjs/testing";
import type { Prisma } from "@prisma/client";
import type { SqlPort, ValidatedIntent, WritePolicy } from "@janosik/sdk";
import {
  PolicyGate,
  WritePolicyDenied,
  WritePolicyModule,
} from "./write-policy";

const before = {
  cards: 99,
  archivedCards: 2,
  columns: 3,
  epics: 1,
  checklists: 0,
  checklistItems: 0,
  attachments: 0,
};
const after = { ...before, cards: 100 };
const intent: ValidatedIntent = {
  checklistChanges: [],
  claimChanges: [],
  submittedCommands: 1,
  executionKind: null,
  adminId: null,
  initialBatch: false,
  actorType: "human",
  boardId: "board",
  actorId: "member",
  apiTokenId: null,
  commands: [
    {
      commandId: "command",
      operation: "ADD_CARD",
      requestHash: "digest",
      changed: true,
      releasesClaim: false,
      before,
      after,
    },
  ],
  freshCommands: 1,
  actorRole: "MEMBER",
  agentSessionId: null,
  before,
  after,
};

class Probe {
  readonly requires = {
    protocol: 4,
    boardCommands: 5,
    provisioning: 2,
    directOperations: 7,
  } as const;
  readonly admitExecution = jest.fn<
    ReturnType<WritePolicy["admitExecution"]>,
    Parameters<WritePolicy["admitExecution"]>
  >();
  readonly admitBatch = jest.fn<
    ReturnType<WritePolicy["admitBatch"]>,
    Parameters<WritePolicy["admitBatch"]>
  >();
  readonly direct = jest.fn<
    ReturnType<WritePolicy["direct"]>,
    Parameters<WritePolicy["direct"]>
  >();
  readonly provision = jest.fn<
    ReturnType<WritePolicy["provision"]>,
    Parameters<WritePolicy["provision"]>
  >();
  readonly createBoards = jest.fn<
    ReturnType<WritePolicy["createBoards"]>,
    Parameters<WritePolicy["createBoards"]>
  >();
  readonly check = jest.fn<
    ReturnType<WritePolicy["check"]>,
    Parameters<WritePolicy["check"]>
  >();
}

class Extension {}

const register = (provider: Probe) =>
  Test.createTestingModule({
    imports: [
      WritePolicyModule.register({
        mode: "extended",
        extension: {
          module: Extension,
          providers: [{ provide: Probe, useValue: provider }],
          exports: [Probe],
        },
        policy: Probe,
      }),
    ],
  }).compile();

describe("write policy", () => {
  const sql = jest.fn();
  const tx = { $queryRaw: sql } as unknown as Prisma.TransactionClient;

  beforeEach(() => sql.mockReset());

  it("binds the exported provider and parameterizes values on the same transaction", async () => {
    const probe = new Probe();
    const context = await register(probe);
    const value = "a value with a semicolon; and a quote'";
    let retained: SqlPort | undefined;
    probe.check.mockImplementation(async (port, facts) => {
      retained = port;
      expect(facts).toEqual(intent);
      expect(Object.isFrozen(facts)).toBe(true);
      expect(Object.keys(port)).toEqual(["query"]);
      await port.query`SELECT ${value}::text`;
      return { kind: "allow" };
    });
    try {
      await context.get(PolicyGate).check(tx, intent);
      expect(sql).toHaveBeenCalledWith(["SELECT ", "::text"], value);
      await expect(retained!.query`SELECT 1`).rejects.toThrow("ended");
      expect(sql).toHaveBeenCalledTimes(1);
    } finally {
      await context.close();
    }
  });

  it.each([
    { protocol: 1, addCard: 1 },
    { protocol: 3, boardCommands: 1 },
    { protocol: 2, boardCommands: 1 },
    { protocol: 3, boardCommands: 1, provisioning: 1 },
    { protocol: 4, boardCommands: 1, provisioning: 1 },
    { ...new Probe().requires, boardCommands: 1 },
    { ...new Probe().requires, boardCommands: 2 },
    { ...new Probe().requires, boardCommands: 4 },
    { ...new Probe().requires, provisioning: 1 },
    { ...new Probe().requires, directOperations: 1 },
    { ...new Probe().requires, directOperations: 2 },
    { ...new Probe().requires, directOperations: 3 },
    { ...new Probe().requires, futureAction: 1 },
  ])("rejects unsupported requirements %j before use", async (requires) => {
    const probe = new Probe();
    Object.assign(probe, { requires });
    await expect(register(probe)).rejects.toThrow("Incompatible write policy");
    expect(probe.check).not.toHaveBeenCalled();
  });

  it.each([
    "admitExecution",
    "admitBatch",
    "provision",
    "createBoards",
    "direct",
    "check",
  ])("rejects a missing %s method at startup", async (method) => {
    const probe = new Probe();
    Object.assign(probe, { [method]: undefined });
    await expect(register(probe)).rejects.toThrow("Incompatible write policy");
  });

  it("rejects a policy that the extension did not export", async () => {
    const module = WritePolicyModule.register({
      mode: "extended",
      extension: { module: Extension },
      policy: Probe,
    });
    await expect(
      Test.createTestingModule({ imports: [module] }).compile(),
    ).rejects.toThrow(/Probe/);
  });

  it("cannot execute transaction control or multiple statements", async () => {
    const probe = new Probe();
    probe.check.mockImplementation(async (port) => {
      await expect(port.query`COMMIT`).rejects.toThrow("single");
      await expect(port.query`SELECT 1; ROLLBACK`).rejects.toThrow("single");
      return { kind: "deny", code: "probe_denied" };
    });
    await expect(new PolicyGate(probe).check(tx, intent)).rejects.toMatchObject(
      { status: 409, name: WritePolicyDenied.name },
    );
    expect(sql).not.toHaveBeenCalled();
  });

  it("preserves temporary and permanent policy responses", async () => {
    const probe = new Probe();
    const gate = new PolicyGate(probe);
    probe.check.mockResolvedValueOnce({
      kind: "deny",
      code: "busy",
      status: 429,
      retryAfter: 12,
    });
    await expect(gate.check(tx, intent)).rejects.toMatchObject({
      status: 429,
      name: WritePolicyDenied.name,
      response: { code: "busy", retryable: true, retryAfter: 12 },
    });
    probe.check.mockResolvedValueOnce({
      kind: "deny",
      code: "large",
      status: 413,
    });
    await expect(gate.check(tx, intent)).rejects.toMatchObject({
      status: 413,
      name: WritePolicyDenied.name,
      response: { code: "large", retryable: false },
    });
    // @ts-expect-error A JavaScript policy may omit a required delay.
    probe.check.mockResolvedValueOnce({
      kind: "deny",
      code: "busy",
      status: 429,
    });
    await expect(gate.check(tx, intent)).rejects.toThrow(
      "Invalid policy decision",
    );
    // @ts-expect-error An oversized request cannot be retried after a delay.
    probe.check.mockResolvedValueOnce({
      kind: "deny",
      code: "large",
      status: 413,
      retryAfter: 1,
    });
    await expect(gate.check(tx, intent)).rejects.toThrow(
      "Invalid policy decision",
    );
  });

  it("rejects a retry delay on a 403 decision", async () => {
    const probe = new Probe();
    const gate = new PolicyGate(probe);
    const refusal = {
      kind: "deny",
      code: "feature_disabled",
      status: 403,
    } as const;
    probe.check.mockResolvedValueOnce(refusal);
    await expect(gate.check(tx, intent)).rejects.toMatchObject({
      status: 403,
      name: WritePolicyDenied.name,
      response: { code: "feature_disabled", retryable: false },
    });
    // @ts-expect-error Waiting does not enable a forbidden feature.
    probe.check.mockResolvedValueOnce({ ...refusal, retryAfter: 1 });
    await expect(gate.check(tx, intent)).rejects.toThrow(
      "Invalid policy decision",
    );
  });

  it("propagates failure and closes the port even on rejection", async () => {
    const probe = new Probe();
    let retained: SqlPort | undefined;
    probe.check.mockImplementation(async (port) => {
      retained = port;
      throw new Error("policy unavailable");
    });
    await expect(new PolicyGate(probe).check(tx, intent)).rejects.toThrow(
      "policy unavailable",
    );
    await expect(retained!.query`SELECT 1`).rejects.toThrow("ended");
  });
});
