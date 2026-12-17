import type {
  BatchAdmission,
  Decision,
  ExecutionIntent,
  SqlPort,
  WritePolicy,
} from "@janosik/sdk";

/** Most integration probes test independent operations. Allow command admission unless a test overrides it. */
export class CommandAdmissions implements Pick<
  WritePolicy,
  "requires" | "admitExecution" | "admitBatch"
> {
  readonly requires = {
    protocol: 4,
    boardCommands: 5,
    provisioning: 2,
    directOperations: 9,
    policyErrors: 1,
    policyAudits: 1,
  } as const;

  async admitExecution(
    _port: SqlPort,
    _intent: ExecutionIntent,
  ): Promise<Decision> {
    return { kind: "allow" };
  }

  async admitBatch(_port: SqlPort, _intent: BatchAdmission): Promise<Decision> {
    return { kind: "allow" };
  }
}
