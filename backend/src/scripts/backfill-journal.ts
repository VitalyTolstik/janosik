import { createHash } from "node:crypto";
import { PrismaClient, type Prisma } from "@prisma/client";
import { isBoardActionType } from "@janosik/shared";
import {
  JournalLinks,
  replayLinks,
  commandRef,
  useJournalNamespace,
} from "@/common/journal-entities";

const identity = {
  id: true,
  actorId: true,
  actorType: true,
  boardId: true,
  agentSessionId: true,
  apiTokenId: true,
  runId: true,
  createdAt: true,
} as const;
const command = { ...identity, seq: true, touches: true, type: true } as const;
const activity = { ...identity, commentId: true, cardId: true } as const;
type Evidence =
  | Prisma.CommandGetPayload<{ select: typeof command }>
  | Prisma.ActivityGetPayload<{ select: typeof activity }>;

async function record(db: PrismaClient, row: Evidence) {
  const links = new JournalLinks();
  const isCommand = "touches" in row;
  const event = isCommand ? "legacy.command" : "legacy.activity";
  const attempt = createHash("sha256")
    .update(JSON.stringify([event, row.id, row.createdAt]))
    .digest("hex")
    .slice(0, 32);
  const scope = row.boardId;
  links.add("board", scope, "scope", scope);
  // For moderation actorId is the account represented under the board
  // lock. A legacy row alone cannot establish the administrator's ID.
  const actor = ["admin", "human", "agent"].includes(row.actorType)
    ? row.actorType
    : null;
  if (actor === "human" || actor === "agent")
    links.add("user", row.actorId, "actor", scope);
  // Only a unique board, command and sequence match proves the actual master.
  // Read the relational ID, never the email or a user-supplied payload.
  const audits =
    actor === "admin" && isCommand && Number.isSafeInteger(Number(row.seq))
      ? await db.adminAuditLog.findMany({
          where: {
            action: "board.command",
            targetType: "board",
            targetId: scope,
            AND: [
              { details: { path: ["commandId"], equals: row.id } },
              { details: { path: ["seq"], equals: Number(row.seq) } },
            ],
          },
          select: { adminId: true },
          take: 2,
        })
      : [];
  const adminId = audits.length === 1 ? audits[0].adminId : null;
  if (adminId) links.add("admin", adminId, "actor", scope);
  links.add("session", row.agentSessionId, "actor", scope);
  links.add("token", row.apiTokenId, "actor", scope);
  links.add("run", row.runId, "parent", scope);
  if (isCommand) replayLinks(links, scope, row.id, row.touches, row.runId);
  else {
    links.add("activity", row.id, "target", scope);
    links.add("card", row.cardId, "target", scope);
    links.add("comment", row.commentId, "target", scope);
  }
  const changed = isCommand && row.touches.length > 0;
  const steps =
    isCommand && isBoardActionType(row.type)
      ? [
          {
            type: row.type,
            command: commandRef(row.id),
            outcome: changed ? "changed" : "unchanged",
          },
        ]
      : undefined;
  // Never synthesize a historical HTTP id, status, response or body.
  await db.$transaction(async (tx) => {
    const [created] = await tx.journalAttempt.createManyAndReturn({
      data: [
        {
          attempt,
          schemaVersion: 0,
          actor,
          requestId: "",
          event,
          startedAt: row.createdAt,
          outcome: changed ? "changed" : "accepted",
          steps,
        },
      ],
      select: { seq: true },
      skipDuplicates: true,
    });
    let sequence = created?.seq;
    if (!created) {
      // Repair records written by the previous indexer on the next --apply.
      // Never modify an HTTP attempt or infer an administrator from its owner.
      const legacy = await tx.journalAttempt.findFirst({
        where: { attempt, schemaVersion: 0, event },
        select: { seq: true, actor: true },
      });
      if (!legacy || (legacy.actor === actor && actor !== "admin")) return;
      sequence = legacy.seq;
      if (legacy.actor !== actor)
        await tx.journalAttempt.update({
          where: { seq: legacy.seq },
          data: { actor },
        });
      if (actor === "admin") {
        await tx.journalRelation.deleteMany({
          where: {
            seq: legacy.seq,
            kind: { in: audits.length ? ["user", "admin"] : ["user"] },
            role: "actor",
          },
        });
      }
    }
    const rows = [...links.refs.values()].map((item) => ({
      ...item,
      seq: sequence,
    }));
    for (let i = 0; i < rows.length; i += 1000)
      await tx.journalRelation.createMany({
        data: rows.slice(i, i + 1000),
        skipDuplicates: true,
      });
  });
}

/** Opt in after migration. Page by the original keys, skip previously inserted
 * evidence on restart, never load the payload, activity details or names. */
export async function backfillJournal(db: PrismaClient, apply = false) {
  const registry = await db.journalRegistry.findUniqueOrThrow({
    where: { id: 1 },
  });
  useJournalNamespace(registry.namespace);
  const createdAt = { lt: registry.startedAt };
  if (!apply)
    return {
      commands: await db.command.count({ where: { createdAt } }),
      activities: await db.activity.count({ where: { createdAt } }),
    };
  let commands = 0,
    activities = 0;
  let seq = 0n,
    id = "";
  for (;;) {
    const page = await db.command.findMany({
      select: command,
      where: { createdAt, seq: { gt: seq } },
      orderBy: { seq: "asc" },
      take: 100,
    });
    if (!page.length) break;
    for (const row of page) {
      await record(db, row);
      seq = row.seq;
      commands++;
    }
  }
  for (;;) {
    const page = await db.activity.findMany({
      select: activity,
      where: { createdAt, id: { gt: id } },
      orderBy: { id: "asc" },
      take: 100,
    });
    if (!page.length) break;
    for (const row of page) {
      await record(db, row);
      id = row.id;
      activities++;
    }
  }
  return { commands, activities };
}

if (require.main === module) {
  const db = new PrismaClient();
  const apply = process.argv.length === 3 && process.argv[2] === "--apply";
  backfillJournal(db, apply)
    .then((counts) => console.log(JSON.stringify({ apply, ...counts })))
    .catch(() => {
      console.error(
        "Journal backfill failed. Check migrations and database availability.",
      );
      process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
}
