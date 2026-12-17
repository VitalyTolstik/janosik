import type { RuntimeHost } from "@janosik/runtime";
import {
  capabilities,
  type Decision,
  type SqlPort,
  type ValidatedIntent,
  type WritePolicy,
} from "@janosik/sdk";

/** Write before deciding so every rejection must roll back a real side effect. */
class Counter implements WritePolicy {
  readonly requires = capabilities;
  async admitExecution(): Promise<Decision> {
    return { kind: "allow" };
  }
  async admitBatch(): Promise<Decision> {
    return { kind: "allow" };
  }
  async direct(): Promise<Decision> {
    return { kind: "allow" };
  }
  async provision(): Promise<Decision> {
    return { kind: "allow" };
  }
  async createBoards(): Promise<Decision> {
    return { kind: "allow" };
  }
  readonly calls: {
    intent: ValidatedIntent;
    used: number;
    decision: Decision;
  }[] = [];

  async check(port: SqlPort, intent: ValidatedIntent): Promise<Decision> {
    const delta = intent.after.cards - intent.before.cards;
    const archive = intent.commands.some(
      (command) => command.operation === "ARCHIVE_CARD",
    );
    if (delta === 0 && !archive) return { kind: "allow" };
    const [row] = await port.query<{ used: number }>`
      INSERT INTO "TestUsage" ("boardId", used) VALUES (${intent.boardId}, ${delta})
      ON CONFLICT ("boardId") DO UPDATE SET used = "TestUsage".used + EXCLUDED.used
      RETURNING used`;
    const decision: Decision = archive
      ? { kind: "deny", code: "test_archive" }
      : row.used > 2
        ? {
            kind: "deny",
            code: "limit_exceeded",
            quota: {
              version: 1,
              metric: "cards",
              scope: "board",
              unit: "cards/board",
              used: intent.before.cards,
              limit: 2,
              requested: delta,
              remaining: Math.max(0, 2 - intent.before.cards),
            },
          }
        : { kind: "allow" };
    this.calls.push({ intent, used: row.used, decision });
    return decision;
  }
}

class CounterModule {}
export const counter = new Counter();
export const extended: RuntimeHost = {
  mode: "extended",
  extension: {
    module: CounterModule,
    providers: [{ provide: Counter, useValue: counter }],
    exports: [Counter],
  },
  policy: Counter,
};
