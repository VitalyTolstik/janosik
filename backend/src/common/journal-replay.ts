import type { Prisma } from "@prisma/client";
import type { Board, BoardAction } from "@janosik/shared";
import { commandRef, entityRef } from "./journal-entities";
import type { CapturedJournalStep } from "./request-context";

export type RemovedLink = NonNullable<CapturedJournalStep["removedLink"]>;

/** REMOVE_CARD_LINK resolves the other end from the pre-image by link ID.
 * Neither targetCardId from the payload nor a later incarnation of the link
 * is evidence for the original destination. Keep this only in the same
 * transaction as the committed step. */
export function rememberRemoval(
  step: CapturedJournalStep | undefined,
  action: BoardAction,
  before: Board,
  touches: string[],
  seq: number,
) {
  if (
    !step ||
    step.outcome !== "changed" ||
    action.type !== "REMOVE_CARD_LINK" ||
    !Number.isSafeInteger(seq) ||
    !touches.includes("card:" + action.cardId) ||
    !Object.hasOwn(before.cards, action.cardId)
  )
    return;
  const link = before.cards[action.cardId].links?.find(
    (l) => l.id === action.linkId,
  );
  if (!link) return;
  const key = Object.hasOwn(before.cards, link.targetCardId)
    ? before.cards[link.targetCardId].issueKey
    : undefined;
  step.removedLink = {
    seq: String(seq),
    ref: entityRef("link", link.id),
    destination: entityRef("card", link.targetCardId),
    ...(key && /^[A-Z0-9]{1,12}-[0-9]{1,16}$/.test(key) ? { key } : {}),
  };
}

/** One indexed lookup for all replayed removals in a batch. A command ID
 * can be reused after retention. Match the original sequence as well and
 * never copy references belonging to neighbouring steps in the same batch. */
export async function replayRemovals(
  tx: Pick<Prisma.TransactionClient, "journalAttempt">,
  boardId: string,
  commands: {
    id: string;
    boardId: string;
    seq: bigint;
    payload: Prisma.JsonValue;
    touches: string[];
  }[],
) {
  const wanted = new Map<string, { id: string; seq: string; ref: string }>();
  for (const { id, boardId: scope, seq, payload, touches } of commands) {
    if (
      scope !== boardId ||
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      payload.type !== "REMOVE_CARD_LINK" ||
      typeof payload.linkId !== "string" ||
      typeof payload.cardId !== "string" ||
      !touches.includes("card:" + payload.cardId)
    )
      continue;
    wanted.set(commandRef(id), {
      id,
      seq: String(seq),
      ref: entityRef("link", payload.linkId),
    });
  }
  const found = new Map<string, RemovedLink>();
  if (!wanted.size) return found;
  const attempts = await tx.journalAttempt.findMany({
    where: {
      outcome: "changed",
      links: {
        some: {
          kind: "command",
          role: "target",
          boardId: entityRef("board", boardId),
          ref: { in: [...wanted.keys()] },
        },
      },
      steps: {
        array_contains: [{ type: "REMOVE_CARD_LINK", outcome: "changed" }],
      },
    },
    select: { steps: true },
  });
  for (const { steps } of attempts) {
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      if (
        !step ||
        typeof step !== "object" ||
        Array.isArray(step) ||
        step.type !== "REMOVE_CARD_LINK" ||
        step.outcome !== "changed" ||
        typeof step.command !== "string"
      )
        continue;
      const match = wanted.get(step.command);
      const link = step.removedLink;
      if (
        !match ||
        !link ||
        typeof link !== "object" ||
        Array.isArray(link) ||
        link.ref !== match.ref ||
        link.seq !== match.seq ||
        typeof link.destination !== "string"
      )
        continue;
      found.set(match.id, {
        ref: match.ref,
        seq: match.seq,
        destination: link.destination,
        ...(typeof link.key === "string" ? { key: link.key } : {}),
      });
    }
  }
  return found;
}
