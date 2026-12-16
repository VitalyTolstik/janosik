import {
  JOURNAL_CHECK_KINDS,
  JOURNAL_STEP_CHECKS_LIMIT,
} from "@janosik/shared";
import type {
  Board,
  BoardAction,
  JournalContext,
  JournalStep,
  JournalVersionCheck,
} from "@janosik/shared";
import {
  currentJournalCapture,
  type CapturedJournalStep,
  type JournalCapture,
  withinJournalCapture,
} from "./request-context";
import type { BoardWriteService } from "./board-write.service";
import type { Prisma } from "@prisma/client";
import { commandRef, noteEntity, entityRef } from "./journal-entities";

// Per-step facts stay local until the batch settles. In particular, a later
// rejection must not inherit the previous command's predicted result.
type StepFacts = {
  original: Board | null;
  input: JournalContext;
  result?: JournalContext;
  committed?: boolean;
  rolledBack?: boolean;
};
const stepFacts = new WeakMap<JournalStep, StepFacts>();

/** A known replay bypasses the reducer and preconditions. Never infer
 * relations or new results from the caller's current board snapshot. */
export function replayCommand(type: BoardAction["type"], id: string) {
  const capture = currentJournalCapture();
  if (!capture) return;
  const step: CapturedJournalStep = {
    type,
    command: commandRef(id),
    outcome: "replayed",
  };
  stepFacts.set(step, { input: {}, original: null });
  capture.steps.push(step);
}

function settleStep(step: CapturedJournalStep, committed: boolean) {
  const facts = stepFacts.get(step);
  if (!facts || facts.committed || facts.rolledBack) return;
  // Large demos may visit thousands of snapshots in one request.
  facts.original = null;
  facts.committed = committed;
  facts.rolledBack = !committed;
  if (!committed) {
    delete step.removedLink;
    if (step.outcome === "changed" || step.outcome === "unchanged")
      delete step.version;
    if (step.outcome === "changed") step.outcome = "rolled_back";
  }
}

export function commitCommandBatch() {
  for (const step of currentJournalCapture()?.steps ?? [])
    settleStep(step, true);
}

/** A bulk request can run several transactions and catch individual refusals.
 * Only the final attempt of each transaction contributes to the request.
 * Carry any intervening refusals into the next committed snapshot in order. */
export async function runCommandTransaction<T>(
  writer: BoardWriteService,
  boardId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  pause?: Parameters<BoardWriteService["run"]>[2],
  locks?: Parameters<BoardWriteService["run"]>[3],
) {
  return captureCommandTransaction(
    (execute) => writer.run(boardId, execute, pause, locks),
    work,
  );
}

/** Settle steps only when the transaction that owns them has settled. */
export async function captureCommandTransaction<T>(
  run: (execute: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const parent = currentJournalCapture();
  if (!parent) return run(work);
  let active: JournalCapture | undefined;
  let previous = 0;
  function settle(committed: boolean) {
    if (!active || !parent) return;
    for (const step of active.steps.slice(previous)) {
      settleStep(step, committed);
      parent.steps.push(step);
    }
    for (const [k, v] of active.entities) parent.entities.set(k, v);
    Object.assign(parent.facts, active.facts);
    if (committed) parent.persistedSteps = parent.steps.length;
  }
  try {
    const result = await run((tx) => {
      const steps = parent.steps.slice(parent.persistedSteps ?? 0);
      previous = steps.length;
      active = { ...parent, facts: {}, steps, entities: new Map() };
      return withinJournalCapture(active, () => work(tx));
    });
    settle(true);
    return result;
  } catch (error) {
    settle(false);
    throw error;
  }
}

function alreadyPresent(
  board: Board | null,
  kind: JournalVersionCheck["kind"],
  id: string,
  action: BoardAction,
) {
  if (!board) return false;
  switch (kind) {
    case "board":
      return board.id === id;
    case "card":
      return Object.hasOwn(board.cards, id);
    case "column":
      return board.columns.some((column) => column.id === id);
    case "label":
      return board.labels.some((label) => label.id === id);
    case "epic":
      return board.epics?.some((epic) => epic.id === id);
    case "checklist":
    case "item": {
      if (!("cardId" in action) || !Object.hasOwn(board.cards, action.cardId))
        return false;
      const lists = board.cards[action.cardId].checklists;
      return lists?.some((list) =>
        kind === "checklist"
          ? list.id === id
          : list.items.some((item) => item.id === id),
      );
    }
  }
}

/** Capture the board-scoped database read before the service raises a conflict.
 * Missing, foreign or tentatively created targets get no durable reference. */
export function noteCommandChecks(
  action: BoardAction,
  wanted: Map<string, Map<string, number>>,
  actual: Map<string, Map<string, number>>,
) {
  const step = currentJournalCapture()?.steps.at(-1);
  if (!step || step.type !== action.type || step.outcome !== "rejected") return;
  const facts = stepFacts.get(step);
  if (!facts) return;
  const checks: JournalVersionCheck[] = [];
  let failed = false;
  for (const [entity, expectations] of wanted) {
    const kind = JOURNAL_CHECK_KINDS.find(
      (kind) => kind === (entity === "checklistItem" ? "item" : entity),
    );
    if (!kind) continue;
    for (const [id, expected] of expectations) {
      if (!Number.isSafeInteger(expected) || expected < 0) continue;
      const current = actual.get(entity)?.get(id);
      const conflict: boolean = !failed && current !== expected;
      const full = checks.length === JOURNAL_STEP_CHECKS_LIMIT;
      if (full) {
        step.checksTruncated = true;
        if (!conflict) continue;
        // Always retain the first failing check, even on a large request.
        checks.pop();
      }
      const check: JournalVersionCheck = { kind, expected };
      if (
        current !== undefined &&
        Number.isSafeInteger(current) &&
        current >= 0
      ) {
        check.current = current;
        const board = facts.original;
        if (board && alreadyPresent(board, kind, id, action)) {
          check.ref = entityRef(kind, id);
          // A separate pinned object can be the reason this command failed.
          // It was checked, not changed, so label it as scope, not target.
          if (conflict) {
            const number =
              kind === "epic"
                ? board.epics?.find((epic) => epic.id === id)?.issueNumber
                : undefined;
            const key =
              kind === "card"
                ? board.cards[id].issueKey
                : number
                  ? "EP-" + number
                  : undefined;
            noteEntity(kind, id, "scope", board.id, key);
          }
        }
        if (
          conflict &&
          kind === "card" &&
          "cardId" in action &&
          action.cardId === id &&
          step.expected === expected
        ) {
          step.version = current;
          facts.input.expectedVersion = expected;
          facts.input.currentVersion = current;
        }
      }
      checks.push(check);
      failed ||= conflict;
    }
  }
  if (checks.length) step.checks = checks;
}

export function noteCommandSequence(
  expected: number | undefined,
  current: number,
) {
  const step = currentJournalCapture()?.steps.at(-1);
  if (
    step &&
    expected !== undefined &&
    step.expectedSeq === expected &&
    Number.isSafeInteger(current) &&
    current >= 0
  )
    step.currentSeq = current;
}

export function commandSummary(steps: CapturedJournalStep[], failed: boolean) {
  const last = steps.at(-1);
  if (!last) return;
  const details = stepFacts.get(last);
  // A failure publishing after commit does not undo a successful transaction.
  // A socket may close while the transaction is still in flight. Its own
  // commit will attach the authoritative steps to the history record.
  if (!failed && !details?.committed && !details?.rolledBack) return;
  const rollback = !details?.committed;
  const facts: JournalContext = {
    ...details?.input,
    ...(!rollback && details?.committed ? details.result : {}),
    index: steps.length - 1,
  };
  if (rollback) {
    facts.change = steps.some(
      (s) => s.outcome === "changed" && stepFacts.get(s)?.committed,
    )
      ? "updated"
      : steps.some(
            (s) => s.outcome === "changed" || s.outcome === "rolled_back",
          )
        ? "rolled_back"
        : "rejected";
  } else if (
    details?.committed &&
    (last.outcome === "replayed" || last.outcome === "unchanged")
  ) {
    facts.change = steps.some((s) => s.outcome === "changed")
      ? "updated"
      : steps.every((s) => s.outcome === "replayed")
        ? "replayed"
        : "unchanged";
  }
  return {
    facts,
    steps: steps.map((step): JournalStep => {
      const copy = { ...step };
      delete copy.removedLink;
      if (
        rollback &&
        !stepFacts.get(step)?.committed &&
        (copy.outcome === "changed" || copy.outcome === "unchanged")
      ) {
        delete copy.version;
        if (copy.outcome === "changed") copy.outcome = "rolled_back";
      }
      return copy;
    }),
  };
}

function change(type: BoardAction["type"]): JournalContext["change"] {
  if (type.startsWith("ADD_")) return "created";
  if (type.startsWith("DUPLICATE_")) return "copied";
  if (type.startsWith("DELETE_") || type.startsWith("REMOVE_"))
    return "deleted";
  if (type.startsWith("RESTORE_") || type.startsWith("UNARCHIVE_"))
    return "restored";
  if (type.startsWith("ARCHIVE_")) return "archived";
  return "updated";
}
/** Only the server snapshot can establish a target on refusal. A predicted
 * insert in a batch must never survive rollback as an existing object. */
export function beginCommand(
  board: Board | null,
  action: BoardAction,
  id: string,
  versions?: Record<string, number> | null,
  running: Board | null = board,
  ifMatch?: number,
) {
  const context = currentJournalCapture();
  if (!context) return;
  const step: CapturedJournalStep = {
    type: action.type,
    command: commandRef(id),
    outcome: "rejected",
  };
  const input: JournalContext = {};
  stepFacts.set(step, { input, original: board });
  if (ifMatch !== undefined && Number.isSafeInteger(ifMatch) && ifMatch >= 0)
    step.expectedSeq = ifMatch;
  const cardId = "cardId" in action ? action.cardId : undefined;
  if (cardId) {
    const expected = versions?.["card:" + cardId];
    if (
      expected !== undefined &&
      Number.isSafeInteger(expected) &&
      expected >= 0
    )
      step.expected = expected;
    if (board && Object.hasOwn(board.cards, cardId))
      noteEntity(
        "card",
        cardId,
        action.type === "DUPLICATE_CARD" ? "source" : "target",
        board.id,
        board.cards[cardId].issueKey,
      );
  }
  if (board) {
    // The global command-key/board check has already succeeded. Keep the
    // attempted command addressable even when the transaction rolls back.
    noteEntity("command", id, "target", board.id);
    if (
      "columnId" in action &&
      board.columns.some((c) => c.id === action.columnId)
    )
      noteEntity(
        "column",
        action.columnId,
        action.type === "DUPLICATE_COLUMN" ? "source" : "target",
        board.id,
      );
    if (
      "labelId" in action &&
      board.labels.some((label) => label.id === action.labelId)
    )
      noteEntity("label", action.labelId, "target", board.id);
    if ("epicId" in action && action.epicId) {
      const epic = board.epics?.find((e) => e.id === action.epicId);
      if (epic)
        noteEntity(
          "epic",
          epic.id,
          "target",
          board.id,
          epic.issueNumber ? "EP-" + epic.issueNumber : undefined,
        );
    }
    if (action.type === "MOVE_CARD") {
      const source = board.columns.find((c) => c.id === action.fromColumnId);
      const target = board.columns.find((c) => c.id === action.toColumnId);
      if (source) noteEntity("column", source.id, "source", board.id);
      if (target) noteEntity("column", target.id, "destination", board.id);
      const destination = running?.columns.find(
        (c) => c.id === action.toColumnId,
      );
      input.limit = destination?.wipLimit;
      input.current = destination?.cardIds.length;
      input.position = action.toIndex;
      input.previousPosition = action.fromIndex;
    }
    const card =
      cardId && Object.hasOwn(board.cards, cardId)
        ? board.cards[cardId]
        : undefined;
    if (action.type === "ADD_CARD_LINK" || action.type === "REMOVE_CARD_LINK") {
      let target: string | undefined;
      if (action.type === "ADD_CARD_LINK") {
        target = action.targetCardId;
        input.linkType = action.linkType;
      } else {
        // The reducer removes by link ID. The payload's target can be stale.
        // Leave links created or retargeted in this batch to commandLinks,
        // whose edges only survive if the transaction actually commits.
        const existing = card?.links?.find((link) => link.id === action.linkId);
        const live =
          running && Object.hasOwn(running.cards, action.cardId)
            ? running.cards[action.cardId].links?.find(
                (link) => link.id === action.linkId,
              )
            : undefined;
        if (
          existing &&
          live &&
          existing.targetCardId === live.targetCardId &&
          existing.type === live.type
        ) {
          noteEntity("link", existing.id, "target", board.id);
          target = existing.targetCardId;
          input.linkType = existing.type;
        }
      }
      if (target && Object.hasOwn(board.cards, target))
        noteEntity(
          "card",
          target,
          "destination",
          board.id,
          board.cards[target].issueKey,
        );
    }
    if ("checklistId" in action) {
      const list = card?.checklists?.find((l) => l.id === action.checklistId);
      const isItem =
        "itemId" in action ||
        "newItemId" in action ||
        action.type === "RESTORE_CHECKLIST_ITEM";
      if (list)
        noteEntity(
          "checklist",
          list.id,
          isItem ? "parent" : "target",
          board.id,
        );
      if (
        "itemId" in action &&
        list?.items.some((item) => item.id === action.itemId)
      )
        noteEntity("item", action.itemId, "target", board.id);
    }
    if (action.type === "SET_CHECKLIST_ITEM_DONE") {
      input.desired = action.done;
      input.wasDone =
        running && Object.hasOwn(running.cards, action.cardId)
          ? running.cards[action.cardId].checklists
              ?.find((l) => l.id === action.checklistId)
              ?.items.find((i) => i.id === action.itemId)?.done
          : undefined;
    }
  }
  context.steps.push(step);
  return step;
}

export function finishCommand(
  step: JournalStep | undefined,
  action: BoardAction,
  before: Board,
  after: Board,
  touches: string[],
  versions: Record<string, number>,
) {
  if (!step) return;
  step.outcome = touches.length ? "changed" : "unchanged";
  // A duplicate pins its source. Its new card has an independent revision
  // and must never be compared with the source's expected version.
  const id =
    "cardId" in action
      ? action.cardId
      : "newCardId" in action
        ? action.newCardId
        : undefined;
  const facts: JournalContext = {
    change: touches.length ? change(action.type) : "unchanged",
    affected: touches.length,
  };
  const keys = Object.keys(action);
  facts.changedFields = keys.filter(
    (k) => k !== "type",
  ) as JournalContext["changedFields"];
  if (id) {
    const current = versions["card:" + id];
    if (Number.isSafeInteger(current)) step.version = current;
    const card = Object.hasOwn(after.cards, id) ? after.cards[id] : undefined;
    if (card && "checklistId" in action) {
      const list = card.checklists?.find((l) => l.id === action.checklistId);
      if (list) {
        facts.total = list.items.length;
        facts.completed = list.items.filter((i) => i.done).length;
        if ("itemId" in action)
          facts.done = list.items.find((i) => i.id === action.itemId)?.done;
      }
    }
    if (action.type === "SET_CARD_LABEL")
      facts.assigned = card?.labelIds.includes(action.labelId);
    if (action.type === "MOVE_CARD")
      facts.position = after.columns
        .find((c) => c.id === action.toColumnId)
        ?.cardIds.indexOf(id);
  }
  if (action.type === "MOVE_COLUMN") {
    facts.position = action.toIndex;
    facts.previousPosition = action.fromIndex;
  }
  if ("columnId" in action) {
    const column = after.columns.find((c) => c.id === action.columnId);
    facts.current = column?.cardIds.length;
    facts.limit = column?.wipLimit;
  }
  if ("epicId" in action && action.epicId) {
    facts.total = Object.values(after.cards).filter(
      (card) => card.epicId === action.epicId,
    ).length;
  }
  if (action.type === "SET_BOARD_WORKFLOW")
    noteEntity("workflow", before.id, "target", before.id);
  const observation = stepFacts.get(step);
  if (observation) observation.result = facts;
}
