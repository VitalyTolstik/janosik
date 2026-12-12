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
  links.add("user", row.actorId, "actor", scope);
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
    if (!created) return;
    const rows = [...links.refs.values()].map((item) => ({
      ...item,
      seq: created.seq,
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
