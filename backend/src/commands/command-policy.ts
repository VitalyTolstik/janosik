import { createHash } from "node:crypto";
import type {
  BoardUsage,
  ValidatedCommand,
  ValidatedIntent,
} from "@janosik/sdk";
import { type Board, cardOf } from "@janosik/shared";
import type { Prisma } from "@prisma/client";
import type { PolicyGate } from "@/common/write-policy";
import type { PreparedCommand } from "./command-validation";
import { affectsClaims, claimChanges, readBoardClaims } from "./claim-usage";
import {
  affectsChecklists,
  checklistChanges,
  checklistUsage,
} from "./checklist-usage";

type ActorContext = Pick<
  ValidatedIntent,
  | "actorId"
  | "actorType"
  | "actorRole"
  | "adminId"
  | "initialBatch"
  | "executionKind"
  | "submittedCommands"
  | "apiTokenId"
  | "agentSessionId"
  | "boardId"
>;

type Transition = { changed: boolean; before: Board; after: Board };

/** Match the normalized card state used by the writer, including run reverts. */
function releasesClaim(action: PreparedCommand["action"], step: Transition) {
  if (!step.changed || action.type !== "CLAIM_CARD") return false;
  const previous = cardOf(step.before, action.cardId);
  const current = cardOf(step.after, action.cardId);
  return (
    previous?.claimedBy !== undefined &&
    current !== undefined &&
    current.claimedBy === undefined &&
    current.leaseUntil === undefined
  );
}

/**
 * Read persisted counts under the board lock. Targeted intents load only
 * some cards and restores can use retained rows instead of the payload.
 * Include the hidden column for archived cards, but not in the column count.
 * Count all live uploads, including inline and detached files hidden by the badge.
 */
export async function readUsage(
  tx: Prisma.TransactionClient,
  boardId: string,
): Promise<BoardUsage> {
  const [usage] = await tx.$queryRaw<BoardUsage[]>`
    WITH cards AS (
      SELECT c.id, c."archivedAt"
      FROM "Card" c JOIN "Column" col ON col.id = c."columnId"
      WHERE col."boardId" = ${boardId} AND c."deletedAt" IS NULL
    ), lists AS (
      SELECT l.id FROM "Checklist" l JOIN cards ON cards.id = l."cardId"
      WHERE l."deletedAt" IS NULL
    )
    SELECT
      count(*)::int AS cards,
      count("archivedAt")::int AS "archivedCards",
      (SELECT count(*)::int FROM "Column" WHERE "boardId" = ${boardId} AND "deletedAt" IS NULL) AS columns,
      (SELECT count(*)::int FROM "Epic" WHERE "boardId" = ${boardId} AND "deletedAt" IS NULL) AS epics,
      (SELECT count(*)::int FROM lists) AS checklists,
      (SELECT count(*)::int FROM "ChecklistItem" i JOIN lists ON lists.id = i."checklistId"
       WHERE i."deletedAt" IS NULL) AS "checklistItems",
      (SELECT count(*)::int FROM "Attachment" a JOIN cards ON cards.id = a."cardId"
       WHERE a."deletedAt" IS NULL) AS attachments
    FROM cards
  `;
  if (!usage) throw new Error("Missing board usage");
  return Object.freeze(usage);
}

/** One instance per transaction attempt. Never carry counts across retries. */
export class CommandPolicy {
  private readonly commands: ValidatedCommand[] = [];

  private constructor(
    private readonly gate: PolicyGate,
    private readonly actor: ActorContext,
    private readonly before: BoardUsage,
    private readonly lists:
      Awaited<ReturnType<typeof checklistUsage>> | undefined,
    private readonly claims:
      Awaited<ReturnType<typeof readBoardClaims>> | undefined,
  ) {}

  static async start(
    tx: Prisma.TransactionClient,
    gate: PolicyGate,
    actor: ActorContext,
    fresh: readonly PreparedCommand[],
  ) {
    const before = await readUsage(tx, actor.boardId);
    const lists = fresh.some(affectsChecklists)
      ? await checklistUsage(tx, actor.boardId, before.checklists)
      : undefined;
    const claims = fresh.some(affectsClaims)
      ? await readBoardClaims(tx, actor.boardId)
      : undefined;
    return new CommandPolicy(gate, actor, before, lists, claims);
  }

  async record(
    tx: Prisma.TransactionClient,
    entry: PreparedCommand,
    step: Transition,
    intentFingerprint?: string,
  ) {
    const before = this.commands.at(-1)?.after ?? this.before;
    const { changed } = step;
    const after = changed ? await readUsage(tx, this.actor.boardId) : before;
    this.commands.push(
      Object.freeze({
        operation: entry.action.type,
        commandId: entry.dto.commandId,
        requestHash: createHash("sha256")
          .update(intentFingerprint ?? entry.fingerprint)
          .digest("hex"),
        changed,
        releasesClaim: releasesClaim(entry.action, step),
        before,
        after,
      }),
    );
  }

  /** The extension sees the net result only after every core check has succeeded. */
  async check(tx: Prisma.TransactionClient, freshCommands: number) {
    const last = this.commands.at(-1);
    if (!last || this.commands.length !== freshCommands)
      throw new Error("Incomplete command batch");
    await this.gate.check(tx, {
      ...this.actor,
      freshCommands,
      commands: Object.freeze(this.commands),
      claimChanges: this.claims
        ? claimChanges(
            this.claims,
            await readBoardClaims(tx, this.actor.boardId),
          )
        : Object.freeze([]),
      checklistChanges: this.lists
        ? checklistChanges(
            this.lists,
            await checklistUsage(tx, this.actor.boardId, last.after.checklists),
          )
        : Object.freeze([]),
      before: this.before,
      after: last.after,
    });
  }
}
