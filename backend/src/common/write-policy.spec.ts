import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { Prisma } from "@prisma/client";
import type {
  Decision,
  SqlPort,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import {
  PolicyGate,
  WritePolicyDenied,
  WritePolicyModule,
  WritePolicyUnavailable,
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
    directOperations: 9,
    policyErrors: 1,
    policyAudits: 1,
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

  it("supports hosts that don't provide registration admission", async () => {
    const gate = new PolicyGate(new Probe());
    expect(gate.hasRegistrationAdmission).toBe(false);
    await expect(
      gate.admitRegistration(tx, { userId: null }),
    ).resolves.toBeUndefined();
    expect(sql).not.toHaveBeenCalled();
  });

  it("passes only the registration scope and keeps decisions private", async () => {
    const admitRegistration = jest
      .fn<
        Promise<Decision>,
        Parameters<NonNullable<WritePolicy["admitRegistration"]>>
      >()
      .mockResolvedValueOnce({ kind: "allow" })
      .mockResolvedValueOnce({
        kind: "deny",
        code: "private_host_reason",
        status: 429,
        retryAfter: 12,
      });
    const gate = new PolicyGate(
      Object.assign(new Probe(), { admitRegistration }),
    );

    expect(gate.hasRegistrationAdmission).toBe(true);
    await gate.admitRegistration(tx, { userId: null });
    await expect(
      gate.admitRegistration(tx, { userId: "pending" }),
    ).rejects.toBeInstanceOf(WritePolicyUnavailable);
    expect(admitRegistration.mock.calls.map(([, scope]) => scope)).toEqual([
      { userId: null },
      { userId: "pending" },
    ]);
    expect(
      admitRegistration.mock.calls.every(([, scope]) => Object.isFrozen(scope)),
    ).toBe(true);
  });

  it("binds the exported provider and parameterizes values on the same transaction", async () => {
    const probe = new Probe();
    const context = await register(probe);
    const value = "a value with a semicolon; and a quote'";
    let retained: SqlPort | undefined;
    probe.check.mockImplementation(async (port, facts) => {
      retained = port;
      expect(facts).toEqual(intent);
      expect(Object.isFrozen(facts)).toBe(true);
      expect(Object.keys(port)).toEqual(["query", "recordQuotaAudit"]);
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
    { ...new Probe().requires, directOperations: 7 },
    { ...new Probe().requires, directOperations: 8 },
    { ...new Probe().requires, policyErrors: undefined },
    { ...new Probe().requires, policyErrors: 2 },
    { ...new Probe().requires, policyAudits: undefined },
    { ...new Probe().requires, policyAudits: 2 },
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
    await expect(gate.check(tx, intent)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    // @ts-expect-error An oversized request cannot be retried after a delay.
    probe.check.mockResolvedValueOnce({
      kind: "deny",
      code: "large",
      status: 413,
      retryAfter: 1,
    });
    await expect(gate.check(tx, intent)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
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
    await expect(gate.check(tx, intent)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it("keeps redacted account throttles definitive without publishing a delay", async () => {
    const probe = new Probe();
    const gate = new PolicyGate(probe);
    const quota = {
      version: 1,
      metric: "newBoards",
      scope: "account",
      unit: "boards/owner/24h",
      requested: 1,
    } as const;
    const refusal = {
      kind: "deny",
      code: "free_write_rate",
      status: 429,
      quota,
    } as const;
    probe.check.mockResolvedValueOnce(refusal);
    const error = await gate
      .check(tx, intent)
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(WritePolicyDenied);
    expect((error as WritePolicyDenied).getResponse()).toEqual({
      code: "free_write_rate",
      retryable: true,
      message: "The write policy declined this operation.",
      details: { quota },
    });
    probe.provision.mockResolvedValueOnce(refusal);
    await expect(
      gate.provision(tx, { userId: "new", source: "password" }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    for (const patch of [
      { limit: 2 },
      { used: 2 },
      { reserved: 0 },
      { remaining: 0 },
      { resetAt: 123 },
      { scope: "board" },
    ]) {
      probe.check.mockResolvedValueOnce({
        ...refusal,
        quota: { ...quota, ...patch },
      } as Decision);
      await expect(gate.check(tx, intent)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    }
  });

  const quota = {
    version: 1,
    metric: "cards",
    scope: "board",
    unit: "cards/board",
  } as const;
  it.each([
    { code: "unrelated" },
    { status: 501 },
    { retryAfter: 3 },
    { status: 429, retryAfter: 0 },
    { status: 429, retryAfter: 1.5 },
    { status: 429, retryAfter: Number.MAX_SAFE_INTEGER + 1 },
    { quota: { ...quota, version: 2 } },
    { quota: { ...quota, used: -1 } },
    { quota: { ...quota, metric: "bad token" } },
  ])("fails closed on a malformed quota refusal %j", async (changes) => {
    const probe = new Probe();
    const result = { kind: "deny", code: "limit_exceeded", quota, ...changes };
    probe.check.mockResolvedValueOnce(result as Decision);
    await expect(new PolicyGate(probe).check(tx, intent)).rejects.toMatchObject(
      {
        status: 503,
        response: { code: "service_unavailable" },
      },
    );
  });

  it("omits counters from unauthenticated provisioning", async () => {
    const probe = new Probe();
    probe.provision.mockResolvedValueOnce({
      kind: "deny",
      code: "limit_exceeded",
      quota,
    });
    await expect(
      new PolicyGate(probe).provision(tx, {
        userId: "new",
        source: "password",
      }),
    ).rejects.toMatchObject({
      status: 409,
      quota: undefined,
    });
  });

  it("keeps idempotency conflicts and database retries distinct from an outage", async () => {
    const probe = new Probe();
    const gate = new PolicyGate(probe);
    probe.check.mockRejectedValueOnce(
      new ConflictException({
        code: "idempotency_conflict",
        message: "private",
      }),
    );
    await expect(gate.check(tx, intent)).rejects.toMatchObject({
      status: 409,
      response: {
        code: "idempotency_conflict",
        retryable: false,
        message: expect.not.stringContaining("private"),
      },
    });
    const transient = Object.assign(new Error("retry"), { code: "P2034" });
    probe.check.mockRejectedValueOnce(transient);
    await expect(gate.check(tx, intent)).rejects.toBe(transient);
  });

  it("masks a policy failure and closes the port even on rejection", async () => {
    const probe = new Probe();
    let retained: SqlPort | undefined;
    probe.check.mockImplementation(async (port) => {
      retained = port;
      throw new Error("policy unavailable");
    });
    await expect(new PolicyGate(probe).check(tx, intent)).rejects.toMatchObject(
      {
        status: 503,
        response: {
          code: "service_unavailable",
          message: expect.not.stringContaining("policy unavailable"),
        },
      },
    );
    await expect(retained!.query`SELECT 1`).rejects.toThrow("ended");
  });
});
