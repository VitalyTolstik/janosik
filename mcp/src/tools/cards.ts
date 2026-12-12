/**
 * Card tools: create (with optional fields applied in one call), read, update,
 * move, duplicate, archive/unarchive, delete, set priority / assignee / due
 * date / cover, and search. Every write is one or more command-log actions.
 */

import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  CARD_PRIORITIES,
  CLAIM_LEASE_DEFAULT_MS,
  CLAIM_LEASE_MAX_MS,
  CLAIM_LEASE_MIN_MS,
  DEFAULT_CARD_PRIORITY,
  LIMITS,
  newCardLabelError,
  privateCardPath,
  READY_WORK_CROSS_BOARD_MAX_MS,
  READY_WORK_CROSS_BOARD_MIN_MS,
  READY_WORK_HOLD_MAX_MS,
  READY_WORK_HOLD_MIN_MS,
  type Board,
  type BoardCardLookupQuery,
  type Card,
  type CardContextDto,
  type ReadyCardDto,
  workflowDoneColumnIds,
  workflowInitialColumnId,
} from "@janosik/shared";
import { linkTarget, parseBoardReference } from "../board-reference.js";
import type {
  BatchCommandItem,
  JanosikClient,
  ReadyWorkQuery,
} from "../client.js";
import {
  ApiError,
  RATE_LIMIT_MAX_ATTEMPTS,
  isMissingReadRoute,
  isRateLimited,
  isTransientNetworkError,
  isVersionConflict,
  NoChangeError,
  rateLimitDelayMs,
} from "../errors.js";
import {
  batchCommandFields,
  commandFields,
  errorResult,
  fitsResponse,
  respond,
  textOnly,
} from "../format.js";
import { newCommandId, newId, stableCommandId, stableId } from "../ids.js";
import { findCardLocation } from "../locate.js";
import { blockedIds } from "../project.js";
import { renderCard } from "../render.js";
import {
  approvalIdSchema,
  boardIdSchema,
  cardIdSchema,
  columnIdSchema,
  commandIdSchema,
  coverSchema,
  detailSchema,
  documentOutputPathSchema,
  expectedVersionSchema,
  idSchema,
  idempotencyKeySchema,
  prioritySchema,
  responseFormatSchema,
} from "../schemas.js";
import {
  DESTRUCTIVE,
  READ,
  WRITE,
  defineTool,
  documentAnnotations,
  respondDocument,
  type DocumentOutputOptions,
} from "./helpers.js";

const DATE_ONLY = z.string().date();
const ISO_CLOCK_WITH_ZONE =
  /^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/i;
const DUE_DATE_FORMAT =
  "Use YYYY-MM-DD (midnight UTC) or ISO-8601 date-time with a zone, e.g. 2026-11-01T09:00:00Z.";

function parseDueDate(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const date = value.slice(0, 10);
  const time = value.slice(10);
  if (
    !DATE_ONLY.safeParse(date).success ||
    (time !== "" && !ISO_CLOCK_WITH_ZONE.test(time))
  ) {
    throw new Error(`Invalid due date. ${DUE_DATE_FORMAT}`);
  }
  return Date.parse(time === "" ? `${date}T00:00:00Z` : value);
}

/** Characters of a card description shown by `search_cards` in full mode. */
const DESCRIPTION_SNIPPET = 280;

/** A short prefix of a description, or null when the card has none. */
function descriptionSnippet(description: string | undefined): string | null {
  if (!description) return null;
  return description.length > DESCRIPTION_SNIPPET
    ? `${description.slice(0, DESCRIPTION_SNIPPET)}…`
    : description;
}

/** The "not on this board" answer every card lookup shares. */
function cardNotFound(cardId: string, boardId: string) {
  return errorResult(
    `Error: card ${cardId} is not on board ${boardId}. The id may be ` +
      "deleted or belong to another board; check the id before retrying.",
    { ok: false, code: "not_found", retryable: false, resource: "card" },
  );
}

/**
 * The Definition-of-Done gate (TASK-157, D12): why a card may not enter the
 * Done column, or null when it may. A card without a task contract (no
 * `definitionOfDone` task spec and no `Definition of Done` checklist) is not
 * gated — the rule only binds cards that claim a contract.
 */
async function dodBlock(
  client: JanosikClient,
  card: Card,
): Promise<string | null> {
  const dodChecklist = card.checklists?.find((list) =>
    /^definition of done$/i.test(list.title.trim()),
  );
  const hasContract =
    (card.definitionOfDone?.length ?? 0) > 0 || dodChecklist !== undefined;
  if (!hasContract) return null;
  const unchecked = dodChecklist?.items.filter((item) => !item.done) ?? [];
  if (unchecked.length > 0) {
    return (
      `Error: card ${card.id}'s Definition of Done still has ` +
      `${unchecked.length} unchecked item(s). Tick them with ` +
      "janosik_set_checklist_item_done before moving the card to Done."
    );
  }
  const evidence = await client.listComments(
    card.id,
    undefined,
    100,
    "evidence",
  );
  if (evidence.items.length === 0) {
    return (
      `Error: card ${card.id} has no evidence comment. Post one with ` +
      'janosik_add_comment (kind="evidence") before moving the card to Done.'
    );
  }
  return null;
}

export function registerCardTools(
  server: McpServer,
  client: JanosikClient,
  output: DocumentOutputOptions & { appBase: string },
) {
  defineTool(
    server,
    "janosik_create_card",
    {
      title: "Create a card",
      description:
        "Create a card in a column. Optionally set its description, priority, " +
        "assignee, epic and due date in the same call. " +
        "Returns the new card id, its human issue key (e.g. JC-001), the highest board sequence in the batch and the batch run id.",
      inputSchema: {
        boardId: boardIdSchema,
        columnId: columnIdSchema,
        cardId: idSchema
          .optional()
          .describe(
            "Client id for the new card. Pass a stable id so " +
              "a retried call returns the first card instead of a duplicate.",
          ),
        title: z.string().min(1).max(LIMITS.cardTitle).describe("Card title."),
        description: z
          .string()
          .max(LIMITS.description)
          .optional()
          .describe("Card description (markdown)."),
        priority: prioritySchema.optional(),
        assigneeId: idSchema
          .optional()
          .describe("Assignee user id (see janosik_list_members)."),
        dueDate: z.string().optional().describe(DUE_DATE_FORMAT),
        epicId: idSchema
          .nullable()
          .optional()
          .describe("Active epic id. Null leaves the card unassigned."),
        labelIds: z
          .array(idSchema)
          .max(LIMITS.labelsPerCard)
          .superRefine((ids, context) => {
            const problem = newCardLabelError(ids);
            if (problem)
              context.addIssue({ code: "custom", message: problem.message });
          })
          .optional()
          .describe(
            "Unique label ids from this board, in display order. An unavailable label cancels creation.",
          ),
        position: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Zero-based insert position in the column (defaults to the end).",
          ),
        commandId: commandIdSchema.optional(),
        expectedVersion: expectedVersionSchema,
        approvalId: approvalIdSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      columnId,
      cardId,
      title,
      labelIds,
      epicId,
      position,
      description,
      priority,
      assigneeId,
      dueDate,
      commandId,
      expectedVersion,
      approvalId,
    }) => {
      // Validate everything the follow-up commands need first: once ADD_CARD
      // lands, a failure would leave a card the agent does not know about,
      // and a retry would create a duplicate.
      const due = dueDate !== undefined ? parseDueDate(dueDate) : undefined;
      if (assigneeId !== undefined) {
        const members = await client.listMembers(boardId);
        if (!members.some((member) => member.userId === assigneeId)) {
          return errorResult(
            `Error: ${assigneeId} is not a member of board ${boardId}. ` +
              "Pick an id from janosik_list_members.",
          );
        }
      }

      // A supplied command id is also a stable seed for the card id, so an
      // approved `ADD_CARD`-in-Done plan can be repeated byte-for-byte even
      // when the caller did not pass `cardId`.
      const newCardId =
        cardId ??
        (commandId !== undefined ? stableId(`create:${commandId}`) : newId());
      const anchor = commandId ?? cardId;
      // Create the card and set its fields in one batch (TASK-160): one
      // round-trip and one board lock instead of one per command, and
      // all-or-nothing — a bad field rolls the whole batch back, so a failure
      // never strands a half-made card and a retry is always safe.
      const items: BatchCommandItem[] = [
        {
          action: {
            type: "ADD_CARD",
            newCardId,
            columnId,
            title,
            ...(labelIds ? { labelIds } : {}),
            ...(epicId !== undefined ? { epicId } : {}),
            ...(position !== undefined ? { atIndex: position } : {}),
          },
          ...(expectedVersion !== undefined
            ? { ifMatch: expectedVersion }
            : {}),
          // A client id (or command id) determines every idempotency key, so
          // a retry replays and an approved plan hash stays applicable.
          ...(anchor !== undefined
            ? {
                commandId: commandId ?? stableCommandId(anchor, "create"),
              }
            : {}),
          ...(approvalId !== undefined ? { approvalId } : {}),
        },
      ];
      if (description !== undefined) {
        items.push({
          action: { type: "UPDATE_CARD", cardId: newCardId, description },
          ...(anchor !== undefined
            ? { commandId: stableCommandId(anchor, "description") }
            : {}),
        });
      }
      if (priority !== undefined) {
        items.push({
          action: { type: "SET_CARD_PRIORITY", cardId: newCardId, priority },
          ...(anchor !== undefined
            ? { commandId: stableCommandId(anchor, "priority") }
            : {}),
        });
      }
      if (assigneeId !== undefined) {
        items.push({
          action: { type: "SET_CARD_ASSIGN", cardId: newCardId, assigneeId },
          ...(anchor !== undefined
            ? { commandId: stableCommandId(anchor, "assignee") }
            : {}),
        });
      }
      if (due !== undefined) {
        items.push({
          action: {
            type: "SET_CARD_DUE_DATE",
            cardId: newCardId,
            dueDate: due,
          },
          ...(anchor !== undefined
            ? { commandId: stableCommandId(anchor, "dueDate") }
            : {}),
        });
      }
      const response = await client.commandBatch(boardId, items);
      const issueKey = response.results
        .map((result) => result.issueKeys?.[newCardId])
        .find((value): value is string => typeof value === "string");
      return textOnly(
        `Created card "${title}" — \`${newCardId}\`${
          issueKey !== undefined ? ` (${issueKey})` : ""
        }.`,
        {
          resourceId: newCardId,
          ...(issueKey !== undefined ? { issueKey } : {}),
          ...batchCommandFields(response),
        },
      );
    },
  );

  defineTool(
    server,
    "janosik_get_card",
    {
      title: "Get a card",
      description:
        "Read one card in full: fields, description, checklists and links, " +
        "plus the column it sits in. This tool reads the board aggregate to " +
        "assemble the card; targeted claim/move/update use the one-card " +
        "context instead. Includes the private app-relative cardPath. " +
        "Pass outputPath to save large documents.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        outputPath: documentOutputPathSchema,
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async (args) => {
      const { boardId, cardId } = args;
      const view = await client.getBoardCardView(boardId, cardId);
      let card: Card | undefined;
      let context: Parameters<typeof renderCard>[1];
      let column: { id: string; title: string } | undefined;
      if (view === undefined) {
        const board = await client.getBoard(boardId);
        card = Object.hasOwn(board.cards, cardId)
          ? board.cards[cardId]
          : undefined;
        context = board;
        column = findCardLocation(board, cardId)?.column;
      } else {
        card = view.detail?.card;
        context = view.summary;
        const currentColumnId = view.detail?.columnId;
        if (currentColumnId !== undefined && card?.archivedAt === undefined) {
          column = view.summary.columns.find(
            (entry) => entry.id === currentColumnId,
          );
        }
      }
      if (!card) return cardNotFound(cardId, boardId);
      const cardPath =
        output.appBase + privateCardPath(boardId, cardId, card.issueKey);
      return respondDocument(
        output,
        args,
        {
          card,
          cardPath,
          columnId: column?.id ?? null,
          columnTitle: column?.title ?? null,
        },
        () =>
          renderCard(card, context) +
          "\n\nApp path: " +
          JSON.stringify(cardPath),
      );
    },
  );

  defineTool(
    server,
    "janosik_update_card",
    {
      title: "Update a card",
      description:
        "Change a card's title, description or epic. Only the fields you pass " +
        "are written. Several agents may edit one card: pass " +
        "expectedDescription (the text you read) to write only if nobody " +
        "changed the description since, instead of overwriting their edit.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        title: z
          .string()
          .min(1)
          .max(LIMITS.cardTitle)
          .optional()
          .describe("New title."),
        description: z
          .string()
          .max(LIMITS.description)
          .optional()
          .describe("New description (markdown). An empty string clears it."),
        epicId: idSchema
          .nullable()
          .optional()
          .describe("Active epic id. Null removes the current membership."),
        expectedDescription: z
          .string()
          .max(LIMITS.description)
          .optional()
          .describe(
            "Compare-and-set: the description as you last read it. The write " +
              "is refused if the card's description differs now.",
          ),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      cardId,
      title,
      description,
      epicId,
      expectedDescription,
      expectedVersion,
    }) => {
      const patch = {
        type: "UPDATE_CARD" as const,
        cardId,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
      };
      if (epicId !== undefined) {
        // Keep a mixed text and membership edit atomic. Pin the board seq
        // when comparing a description, so a racing edit fails the batch.
        let ifMatch = expectedVersion;
        if (expectedDescription !== undefined) {
          const { board, seq } = await client.getBoardWithSeq(boardId);
          const card = Object.hasOwn(board.cards, cardId)
            ? board.cards[cardId]
            : undefined;
          if (!card) return cardNotFound(cardId, boardId);
          if ((card.description ?? "") !== expectedDescription) {
            return errorResult(
              `Error: card ${cardId}'s description changed since you read it. ` +
                "Re-read it with janosik_get_card, merge, and retry.",
            );
          }
          ifMatch ??= seq;
        }
        const items: BatchCommandItem[] = [];
        if (title !== undefined || description !== undefined)
          items.push({ action: patch });
        items.push({ action: { type: "SET_CARD_EPIC", cardId, epicId } });
        items[0].ifMatch = ifMatch;
        const result = await client.commandBatch(boardId, items);
        if (
          result.results.every(
            ({ versions }) => Object.keys(versions).length === 0,
          )
        ) {
          throw new NoChangeError("SET_CARD_EPIC");
        }
        return textOnly(`Updated card ${cardId}.`, batchCommandFields(result));
      }
      // Full-board update path: explicit `expectedVersion`, or the fallback
      // for a pre-200.7 server without the one-card context route.
      const updateWithBoard = async (boardVersion?: number) => {
        if (expectedDescription === undefined) {
          const response = await client.command(boardId, patch, {
            ifMatch: boardVersion,
          });
          return textOnly(`Updated card ${cardId}.`, commandFields(response));
        }
        const outcome = await client.commandOnFreshBoard(
          boardId,
          (board) => {
            const card = Object.hasOwn(board.cards, cardId)
              ? board.cards[cardId]
              : undefined;
            if (!card) return null;
            if ((card.description ?? "") !== expectedDescription) {
              return { result: "stale" };
            }
            return { action: patch, result: "ok" };
          },
          3,
          boardVersion,
        );
        if (outcome === null) return cardNotFound(cardId, boardId);
        if (outcome.result === "stale") {
          return errorResult(
            `Error: card ${cardId}'s description changed since you read it. ` +
              "Re-read it with janosik_get_card, merge, and retry.",
          );
        }
        return textOnly(
          `Updated card ${cardId}.`,
          commandFields(outcome.response),
        );
      };
      if (expectedVersion !== undefined)
        return updateWithBoard(expectedVersion);

      // TASK-200.7: read one card, not the board, and pin only that card's
      // version. A concurrent edit of another card cannot conflict; a
      // concurrent edit of this card is retried after re-reading this card.
      const effectiveCommandId = newCommandId();
      for (let attempt = 1; ; attempt += 1) {
        let context: CardContextDto;
        try {
          context = await client.getCardContext(boardId, cardId);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            // A card-intent server marks even a genuine missing card; only a
            // 404 without the capability header is an older server that needs
            // the command-API fallback.
            if (error.intentApi) return cardNotFound(cardId, boardId);
            return updateWithBoard(undefined);
          }
          throw error;
        }
        if (!context.card) return cardNotFound(cardId, boardId);
        if (
          expectedDescription !== undefined &&
          (context.card.description ?? "") !== expectedDescription
        ) {
          return errorResult(
            `Error: card ${cardId}'s description changed since you read it. ` +
              "Re-read it with janosik_get_card, merge, and retry.",
          );
        }
        const version = context.versions[`card:${cardId}`];
        try {
          const response = await client.patchCard(boardId, cardId, {
            commandId: effectiveCommandId,
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(expectedDescription !== undefined
              ? { expectedDescription }
              : {}),
            ...(version !== undefined
              ? { ifMatchVersions: { [`card:${cardId}`]: version } }
              : {}),
          });
          return textOnly(`Updated card ${cardId}.`, commandFields(response));
        } catch (error) {
          if (!isVersionConflict(error) || attempt >= 3) throw error;
        }
      }
    },
  );

  defineTool(
    server,
    "janosik_move_card",
    {
      title: "Move a card",
      description:
        "Move a card to another column and/or position. Omit the destination " +
        "column to reorder within the current one; omit the position to " +
        "append at the end.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        toColumnId: columnIdSchema
          .optional()
          .describe(
            "Destination column (defaults to the card's current column).",
          ),
        position: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Zero-based insert position in the destination column."),
        expectedVersion: expectedVersionSchema,
        // The targeted /move endpoint accepts a narrower id than a batch.
        commandId: commandIdSchema
          .regex(
            /^[A-Za-z0-9_-]+$/,
            "commandId must use only letters, digits, _ or -",
          )
          .describe(
            "Idempotency key for this move (1–64 characters, A-Z, a-z, 0-9, _ or -). Reuse it for retries.",
          )
          .optional(),
        approvalId: approvalIdSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      cardId,
      toColumnId,
      position,
      expectedVersion,
      commandId,
      approvalId,
    }) => {
      // Definition-of-Done gate (TASK-157, D12). This MCP tool uses the
      // board's configured done columns (`workflowDoneColumnIds`, which
      // falls back to the last column); a card that
      // carries a task contract may only enter one once its `Definition of
      // Done` checklist is fully ticked and it has an evidence comment. This
      // is checked here before this tool moves it. Other clients can still
      // move it because the command API does not enforce this convention.

      // Full-board move: explicit `expectedVersion`, or the fallback for a
      // pre-200.7 server without the one-card context route.
      const moveWithBoard = async (boardVersion?: number) => {
        const { board: before, seq } = await client.getBoardWithSeq(boardId);
        let missingColumn: string | null = null;
        const moved = await client.commandOnFreshBoard(
          boardId,
          async (board) => {
            const location = findCardLocation(board, cardId);
            if (!location) return null;
            const destinationId = toColumnId ?? location.column.id;
            const destination = board.columns.find(
              (column) => column.id === destinationId,
            );
            if (!destination) {
              missingColumn = destinationId;
              return null;
            }
            if (
              workflowDoneColumnIds(board).includes(destination.id) &&
              destination.id !== location.column.id
            ) {
              const block = await dodBlock(client, board.cards[cardId]!);
              if (block !== null) throw new Error(block);
            }
            // Within one column the card's own slot does not count.
            const slots =
              destination.id === location.column.id
                ? destination.cardIds.length - 1
                : destination.cardIds.length;
            const toIndex =
              position !== undefined ? Math.min(position, slots) : slots;
            return {
              action: {
                type: "MOVE_CARD",
                cardId,
                fromColumnId: location.column.id,
                fromIndex: location.index,
                toColumnId: destinationId,
                toIndex,
              },
              result: { title: destination.title, toIndex },
              ...(commandId !== undefined ? { commandId } : {}),
              ...(approvalId !== undefined ? { approvalId } : {}),
            };
          },
          3,
          boardVersion,
          { board: before, seq },
        );
        if (missingColumn !== null) {
          return errorResult(
            `Error: column ${missingColumn} is not on board ${boardId}. ` +
              "Re-read the board with janosik_get_board for current ids.",
          );
        }
        if (moved === null) return cardNotFound(cardId, boardId);
        return textOnly(
          `Moved card ${cardId} to ${moved.result.title} at position ${moved.result.toIndex}.`,
          commandFields(moved.response),
        );
      };
      if (expectedVersion !== undefined) {
        return moveWithBoard(expectedVersion);
      }

      // TASK-200.7: targeted mode reads only the card, its column and the
      // board's column/workflow shell. The server resolves the source index
      // again under the board lock; the card version pins this exact card, so
      // a concurrent move of another card is never a conflict.
      const effectiveCommandId = commandId ?? newCommandId();
      for (let attempt = 1; ; attempt += 1) {
        let context: CardContextDto;
        try {
          context = await client.getCardContext(boardId, cardId);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            if (error.intentApi) return cardNotFound(cardId, boardId);
            return moveWithBoard(undefined);
          }
          throw error;
        }
        const destinationId = toColumnId ?? context.columnId;
        if (destinationId === null) {
          return errorResult(
            context.card.archivedAt !== undefined
              ? `Error: card ${cardId} is archived and cannot be moved.`
              : `Error: card ${cardId} is not in a live column and cannot be moved.`,
          );
        }
        const destination = context.columns.find(
          (column) => column.id === destinationId,
        );
        if (!destination) {
          return errorResult(
            `Error: column ${destinationId} is not on board ${boardId}. ` +
              "Re-read the board with janosik_get_board for current ids.",
          );
        }
        if (
          context.doneColumnIds.includes(destinationId) &&
          destinationId !== context.columnId
        ) {
          const block = await dodBlock(client, context.card);
          if (block !== null) throw new Error(block);
        }
        const version = context.versions[`card:${cardId}`];
        try {
          const response = await client.moveCard(
            boardId,
            cardId,
            {
              commandId: effectiveCommandId,
              ...(toColumnId !== undefined ? { toColumnId } : {}),
              ...(position !== undefined ? { position } : {}),
              ...(version !== undefined
                ? { ifMatchVersions: { [`card:${cardId}`]: version } }
                : {}),
            },
            approvalId,
          );
          return textOnly(
            `Moved card ${cardId} to ${response.columnTitle} at position ${response.toIndex}.`,
            commandFields(response),
          );
        } catch (error) {
          if (!isVersionConflict(error) || attempt >= 3) throw error;
        }
      }
    },
  );

  defineTool(
    server,
    "janosik_duplicate_card",
    {
      title: "Duplicate a card",
      description:
        "Copy a card (description, checklists, due date, cover and labels) " +
        "into a new card placed right below the original.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        title: z
          .string()
          .trim()
          .min(1)
          .max(LIMITS.cardTitle)
          .optional()
          .describe("Title for the copy."),
        idempotencyKey: idempotencyKeySchema,
        newCardId: idSchema
          .optional()
          .describe(
            "Id for the copy. Reuse the id from the approval plan when " +
              "repeating an approved duplicate.",
          ),
        commandId: commandIdSchema.optional(),
        expectedVersion: expectedVersionSchema,
        approvalId: approvalIdSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      cardId,
      title,
      idempotencyKey,
      newCardId: requestedCardId,
      commandId,
      expectedVersion,
      approvalId,
    }) => {
      // A retry with the same key must send the identical action, including
      // the copy's id and commandId, or the server sees another request.
      const newCardId =
        requestedCardId ??
        (idempotencyKey !== undefined
          ? stableId(`duplicate:${idempotencyKey}`)
          : commandId !== undefined
            ? stableId(`duplicate:${commandId}`)
            : newId());
      const response = await client.command(
        boardId,
        {
          type: "DUPLICATE_CARD",
          cardId,
          newCardId,
          ...(title !== undefined ? { title } : {}),
        },
        {
          ifMatch: expectedVersion,
          ...(approvalId !== undefined ? { approvalId } : {}),
          idempotencyKey,
          ...(commandId !== undefined
            ? { commandId }
            : idempotencyKey !== undefined
              ? { commandId: stableCommandId(idempotencyKey, "duplicate") }
              : {}),
        },
      );
      return textOnly(`Duplicated card ${cardId} — \`${newCardId}\`.`, {
        ...commandFields(response),
        resourceId: newCardId,
      });
    },
  );

  defineTool(
    server,
    "janosik_set_card_priority",
    {
      title: "Set a card priority",
      description: "Set a card's Jira-style priority.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        priority: prioritySchema,
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, priority, expectedVersion }) => {
      const response = await client.command(
        boardId,
        {
          type: "SET_CARD_PRIORITY",
          cardId,
          priority,
        },
        { ifMatch: expectedVersion },
      );
      return textOnly(
        `Set priority ${priority} on card ${cardId}.`,
        commandFields(response),
      );
    },
  );

  defineTool(
    server,
    "janosik_set_card_assignee",
    {
      title: "Assign a card",
      description:
        "Assign a card to a board member, or unassign it. The assignee must " +
        "be an active member of the board (see janosik_list_members).",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        assigneeId: idSchema
          .nullable()
          .describe("Member user id, or null to unassign."),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, assigneeId, expectedVersion }) => {
      const response = await client.command(
        boardId,
        {
          type: "SET_CARD_ASSIGN",
          cardId,
          assigneeId,
        },
        { ifMatch: expectedVersion },
      );
      return textOnly(
        assigneeId
          ? `Assigned card ${cardId} to ${assigneeId}.`
          : `Unassigned card ${cardId}.`,
        commandFields(response),
      );
    },
  );

  defineTool(
    server,
    "janosik_claim_card",
    {
      title: "Claim a card",
      description:
        "Take a temporary work lease on a card — how a swarm " +
        "avoids two agents working the same card. The lease expires on its " +
        "own, so a dead agent never leaves the card stuck. Refused if another " +
        "member still holds a live lease: read the card, or pick another.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        leaseMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Lease length in ms (default 15 min, clamped to [1 min, 24 h]).",
          ),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, leaseMs, expectedVersion }) => {
      const duration = Math.min(
        Math.max(leaseMs ?? CLAIM_LEASE_DEFAULT_MS, CLAIM_LEASE_MIN_MS),
        CLAIM_LEASE_MAX_MS,
      );
      // Command-log claim: explicit `expectedVersion`, or the fallback for a
      // pre-200.7 server without the card context route.
      const claimWithCommand = async (boardVersion?: number) => {
        const user = await client.whoami();
        const leaseUntil = Date.now() + duration;
        const response = await client.command(
          boardId,
          {
            type: "CLAIM_CARD",
            cardId,
            claimedBy: user.id,
            leaseUntil,
          },
          { ifMatch: boardVersion },
        );
        return textOnly(
          `Claimed card ${cardId} until ${new Date(leaseUntil).toISOString()}.`,
          commandFields(response),
        );
      };
      if (expectedVersion !== undefined) {
        return claimWithCommand(expectedVersion);
      }

      // Targeted: the server sets the holder from the authenticated actor;
      // only this card's version is a precondition, so another agent's work
      // on another card cannot invalidate the claim.
      const effectiveCommandId = newCommandId();
      for (let attempt = 1; ; attempt += 1) {
        let context: CardContextDto;
        try {
          context = await client.getCardContext(boardId, cardId);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            if (error.intentApi) return cardNotFound(cardId, boardId);
            // Pre-200.7 fallback: the command API needs no card context.
            return claimWithCommand();
          }
          throw error;
        }
        const version = context.versions[`card:${cardId}`];
        try {
          const response = await client.claimCard(boardId, cardId, {
            commandId: effectiveCommandId,
            leaseMs: duration,
            ...(version !== undefined
              ? { ifMatchVersions: { [`card:${cardId}`]: version } }
              : {}),
          });
          const until = response.leaseUntil ?? Date.now() + duration;
          return textOnly(
            `Claimed card ${cardId} until ${new Date(until).toISOString()}.`,
            commandFields(response),
          );
        } catch (error) {
          if (!isVersionConflict(error) || attempt >= 3) throw error;
        }
      }
    },
  );

  defineTool(
    server,
    "janosik_release_card",
    {
      title: "Release a card",
      description:
        "Release your work lease on a card, or clear a lapsed one, so " +
        "another agent can pick it up. A live claim held by another user " +
        "cannot be released with this tool.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, expectedVersion }) => {
      // Full-board release: explicit `expectedVersion`, or the fallback for a
      // pre-200.7 server without the card context route.
      const user = await client.whoami();
      const releaseWithBoard = async (boardVersion?: number) => {
        const outcome = await client.commandOnFreshBoard(
          boardId,
          (board) => {
            const card = Object.hasOwn(board.cards, cardId)
              ? board.cards[cardId]
              : undefined;
            if (!card) return null;
            if (
              card.claimedBy &&
              card.claimedBy !== user.id &&
              (card.leaseUntil ?? 0) > Date.now()
            ) {
              return { result: "held" as const };
            }
            return {
              action: {
                type: "CLAIM_CARD",
                cardId,
                claimedBy: null,
                leaseUntil: null,
              },
              result: "released" as const,
            };
          },
          3,
          boardVersion,
        );
        if (outcome === null) return cardNotFound(cardId, boardId);
        if (outcome.result === "held") {
          return errorResult(
            `Error: card ${cardId} has a live claim held by another user. ` +
              "Read the card and wait for its lease to expire.",
          );
        }
        return textOnly(
          `Released card ${cardId}.`,
          commandFields(outcome.response),
        );
      };
      if (expectedVersion !== undefined) {
        return releaseWithBoard(expectedVersion);
      }

      // Targeted release: one card context, then the server's atomic claim
      // guard. Only this card's version is pinned.
      const effectiveCommandId = newCommandId();
      for (let attempt = 1; ; attempt += 1) {
        let context: CardContextDto;
        try {
          context = await client.getCardContext(boardId, cardId);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            if (error.intentApi) return cardNotFound(cardId, boardId);
            // Pre-200.7 fallback; a missing card is reported by the board read.
            return releaseWithBoard();
          }
          throw error;
        }
        const card = context.card;
        if (
          card.claimedBy !== undefined &&
          card.claimedBy !== user.id &&
          (card.leaseUntil ?? 0) > Date.now()
        ) {
          return errorResult(
            `Error: card ${cardId} has a live claim held by another user. ` +
              "Read the card and wait for its lease to expire.",
          );
        }
        const version = context.versions[`card:${cardId}`];
        try {
          const response = await client.claimCard(
            boardId,
            cardId,
            {
              commandId: effectiveCommandId,
              release: true,
              ...(version !== undefined
                ? { ifMatchVersions: { [`card:${cardId}`]: version } }
                : {}),
            },
            undefined,
          );
          return textOnly(`Released card ${cardId}.`, commandFields(response));
        } catch (error) {
          if (!isVersionConflict(error) || attempt >= 3) throw error;
        }
      }
    },
  );

  defineTool(
    server,
    "janosik_set_card_task_spec",
    {
      title: "Set a card's task spec",
      description:
        "Set the card's machine-readable task contract: the " +
        "acceptance criteria and/or the definition of done, as lists of " +
        "short strings an agent reads directly instead of parsing prose. " +
        "Omit a field to leave it unchanged; pass an empty list to clear it.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        acceptanceCriteria: z
          .array(z.string().max(LIMITS.taskSpecItem))
          .max(LIMITS.taskSpecItems)
          .optional()
          .describe("Acceptance criteria items. An empty list clears it."),
        definitionOfDone: z
          .array(z.string().max(LIMITS.taskSpecItem))
          .max(LIMITS.taskSpecItems)
          .optional()
          .describe("Definition-of-done items. An empty list clears it."),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      cardId,
      acceptanceCriteria,
      definitionOfDone,
      expectedVersion,
    }) => {
      if (acceptanceCriteria === undefined && definitionOfDone === undefined) {
        return errorResult(
          "Error: pass acceptanceCriteria and/or definitionOfDone.",
        );
      }
      const response = await client.command(
        boardId,
        {
          type: "SET_CARD_TASK_SPEC",
          cardId,
          ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
          ...(definitionOfDone !== undefined ? { definitionOfDone } : {}),
        },
        { ifMatch: expectedVersion },
      );
      const parts: string[] = [];
      if (acceptanceCriteria !== undefined) {
        parts.push(`${acceptanceCriteria.length} acceptance criteria`);
      }
      if (definitionOfDone !== undefined) {
        parts.push(`${definitionOfDone.length} definition-of-done items`);
      }
      return textOnly(
        `Set ${parts.join(" and ")} on card ${cardId}.`,
        commandFields(response),
      );
    },
  );

  defineTool(
    server,
    "janosik_set_card_due_date",
    {
      title: "Set a card due date",
      description: "Set or clear a card's due date.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        dueDate: z
          .string()
          .nullable()
          .describe(`${DUE_DATE_FORMAT} Pass null to clear the due date.`),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, dueDate, expectedVersion }) => {
      const ms = parseDueDate(dueDate);
      const response = await client.command(
        boardId,
        {
          type: "SET_CARD_DUE_DATE",
          cardId,
          ...(ms !== undefined ? { dueDate: ms } : {}),
        },
        { ifMatch: expectedVersion },
      );
      return textOnly(
        ms !== undefined
          ? `Set due date ${new Date(ms).toISOString()} on card ${cardId}.`
          : `Cleared the due date on card ${cardId}.`,
        commandFields(response),
      );
    },
  );

  defineTool(
    server,
    "janosik_set_card_cover",
    {
      title: "Set a card cover",
      description:
        "Set or clear a card's colour/gradient cover stripe. Use the cover " +
        "input's colour and gradient choices, or pass null to remove it.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        cover: coverSchema.nullable().describe("Cover, or null to remove it."),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, cover, expectedVersion }) => {
      const response = await client.command(
        boardId,
        {
          type: "SET_CARD_COVER",
          cardId,
          ...(cover ? { cover } : {}),
        },
        { ifMatch: expectedVersion },
      );
      return textOnly(
        cover
          ? `Set cover on card ${cardId}.`
          : `Removed the cover on card ${cardId}.`,
        commandFields(response),
      );
    },
  );

  defineTool(
    server,
    "janosik_archive_card",
    {
      title: "Archive a card",
      description:
        "Archive a card: it leaves its column but is kept and restorable. " +
        "Reverse it with janosik_unarchive_card.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, cardId, expectedVersion }) => {
      const response = await client.command(
        boardId,
        { type: "ARCHIVE_CARD", cardId },
        { ifMatch: expectedVersion },
      );
      return textOnly(`Archived card ${cardId}.`, commandFields(response));
    },
  );

  defineTool(
    server,
    "janosik_unarchive_card",
    {
      title: "Unarchive a card",
      description:
        "Restore an archived card into a column (defaults to the workflow's " +
        "initial column, or the first column).",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        columnId: columnIdSchema.optional().describe("Target column."),
        position: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Zero-based insert position."),
        commandId: commandIdSchema.optional(),
        expectedVersion: expectedVersionSchema,
        approvalId: approvalIdSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      cardId,
      columnId,
      position,
      commandId,
      expectedVersion,
      approvalId,
    }) => {
      let destination = columnId;
      if (destination === undefined) {
        const board = await client.getBoard(boardId);
        destination = workflowInitialColumnId(board);
      }
      const response = await client.command(
        boardId,
        {
          type: "UNARCHIVE_CARD",
          cardId,
          ...(destination !== undefined ? { columnId: destination } : {}),
          ...(position !== undefined ? { index: position } : {}),
        },
        {
          ifMatch: expectedVersion,
          ...(commandId !== undefined ? { commandId } : {}),
          ...(approvalId !== undefined ? { approvalId } : {}),
        },
      );
      return textOnly(`Unarchived card ${cardId}.`, commandFields(response));
    },
  );

  defineTool(
    server,
    "janosik_delete_card",
    {
      title: "Delete a card",
      description:
        "Remove a card and its content from the board. For routine cleanup, " +
        "use janosik_archive_card so the card and its history remain easy " +
        "to restore. Use this tool when removal is specifically intended. " +
        "Returns the command sequence and run id.",
      inputSchema: {
        boardId: boardIdSchema,
        cardId: cardIdSchema,
        expectedVersion: expectedVersionSchema,
        commandId: commandIdSchema.optional(),
        approvalId: approvalIdSchema,
      },
      annotations: DESTRUCTIVE,
    },
    async ({ boardId, cardId, expectedVersion, commandId, approvalId }) => {
      const response = await client.command(
        boardId,
        { type: "DELETE_CARD", cardId },
        {
          ifMatch: expectedVersion,
          ...(commandId !== undefined ? { commandId } : {}),
          ...(approvalId !== undefined ? { approvalId } : {}),
        },
      );
      return textOnly(`Deleted card ${cardId}.`, commandFields(response));
    },
  );

  defineTool(
    server,
    "janosik_search_cards",
    {
      title: "Search cards",
      description:
        "Find cards by text (title/description/issue key) and filters. " +
        "Searches one board, or every board the user can access when boardId " +
        "is omitted. Archived cards are excluded unless include_archived is set.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Case-insensitive text to match in title or description."),
        boardId: boardIdSchema
          .optional()
          .describe("Limit the search to one board."),
        labelId: idSchema.optional().describe("Only cards with this label."),
        priority: prioritySchema.optional(),
        assigneeId: idSchema
          .optional()
          .describe("Only cards assigned to this user."),
        include_archived: z
          .boolean()
          .default(false)
          .describe("Include archived cards."),
        detail: detailSchema
          .default("summary")
          .describe(
            "Read projection: 'summary' (default) returns each card's " +
              "identity and badges only; 'full' adds a description snippet " +
              "(a size hint) so a 64k document does not bloat the results.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(30)
          .describe("Max results."),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async (args) => {
      const reference = parseBoardReference(args.query);
      const target = reference
        ? linkTarget(reference.params, "card", "cardKey")
        : undefined;
      if (reference && !target)
        return errorResult("This link does not identify a card.");
      if (reference && args.boardId && args.boardId !== reference.boardId) {
        return errorResult(
          "The link names a different board from boardId. Use the same board for both.",
        );
      }
      const boardId = reference?.boardId ?? args.boardId;
      const boardIds = boardId
        ? [boardId]
        : (await client.listBoards()).map(({ id }) => id);
      const query =
        target === undefined ? args.query?.trim() || undefined : undefined;
      const options: BoardCardLookupQuery = {
        ...(query !== undefined ? { query } : {}),
        ...(target?.issueKey !== undefined
          ? { issueKey: target.issueKey }
          : {}),
        ...(target?.id !== undefined ? { cardId: target.id } : {}),
        ...(args.labelId !== undefined ? { labelId: args.labelId } : {}),
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.assigneeId !== undefined
          ? { assigneeId: args.assigneeId }
          : {}),
        includeArchived: args.include_archived || target !== undefined,
        includeDescription: args.detail === "full",
        limit: target !== undefined ? 1 : args.limit,
      };

      const hits: Awaited<ReturnType<typeof legacySearchBoard>> = [];
      const preferred: typeof hits = [];
      const needle = query?.toLowerCase();
      for (
        let index = 0;
        index < boardIds.length;
        index += SEARCH_CONCURRENCY
      ) {
        const batch = boardIds.slice(index, index + SEARCH_CONCURRENCY);
        const results = await Promise.all(
          batch.map(async (id) => {
            try {
              return (await client.searchCardFaces(id, options)).results;
            } catch (error) {
              if (!isMissingReadRoute(error)) throw error;
              return legacySearchBoard(client, id, options);
            }
          }),
        );
        for (const result of results.flat()) {
          if (
            needle !== undefined &&
            (result.issueKey?.toLowerCase() === needle || result.id === query)
          ) {
            if (preferred.length < options.limit) preferred.push(result);
          } else if (hits.length < options.limit) {
            hits.push(result);
          }
        }
        if (
          preferred.length >= options.limit ||
          (!needle && hits.length >= options.limit)
        )
          break;
      }
      const selected = [...preferred, ...hits].slice(0, options.limit);
      const results = selected.map((entry) => ({
        ...entry,
        cardPath:
          output.appBase +
          privateCardPath(entry.boardId, entry.id, entry.issueKey),
      }));
      let size = results.length;
      for (;;) {
        const page = results.slice(0, size);
        const truncated = size < results.length;
        const markdown =
          page.length === 0
            ? "No cards matched."
            : `# ${page.length} card(s)\n\n${page
                .map(
                  (card) =>
                    `- ${card.issueKey !== undefined ? `${card.issueKey} ` : ""}${card.title} — ${card.boardTitle} › ${card.column} — \`${card.id}\``,
                )
                .join("\n")}`;
        const payload = truncated
          ? { results: page, truncated: true }
          : { results: page };
        if (fitsResponse(payload, markdown) || size <= 1) {
          return respond(
            args.response_format,
            payload,
            markdown +
              (truncated
                ? "\n\nSome matches exceed the response limit. Narrow the query or filters."
                : ""),
          );
        }
        size = Math.floor(size / 2);
      }
    },
  );

  defineTool(
    server,
    "janosik_list_ready_cards",
    {
      title: "List cards ready to work",
      description:
        "Candidate cards in each active board's configured initial column. " +
        "If no valid initial column is configured, it uses the first column. " +
        "Cards are unassigned, not under a live claim and not " +
        "blocked by another card. Sorted by priority (most urgent first). " +
        "Reads one board, or every board the user can access when boardId is " +
        "omitted. Uses the server's summary ready endpoint; an older server " +
        "without it falls back to a full board read.",
      inputSchema: {
        boardId: boardIdSchema.optional().describe("Limit to one board."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(30)
          .describe("Max results."),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async (args) => {
      let results: ReadyToolResult[];
      try {
        if (args.boardId !== undefined) {
          const ready = await client.getBoardReady(args.boardId, {
            limit: args.limit,
          });
          results = (ready?.cards ?? []).map(readyToolResult);
        } else {
          const ready = await client.listReadyWork(args.limit);
          results = ready.cards.map(readyToolResult);
        }
      } catch (error) {
        if (!missingReadyEndpoint(error)) throw error;
        // Older server: keep the pre-TASK-200.2 behaviour rather than failing
        // the tool. This path is the only one that still reads full boards.
        const boards = args.boardId
          ? [await client.getBoard(args.boardId)]
          : await loadBoards(client);
        results = readyCards(boards, Date.now())
          .slice(0, args.limit)
          .map(({ board, card, column }) => ({
            id: card.id,
            title: card.title,
            boardId: board.id,
            boardTitle: board.title,
            column,
            priority: card.priority ?? DEFAULT_CARD_PRIORITY,
            descriptionChars: card.description?.length ?? 0,
          }));
      }
      const markdown =
        results.length === 0
          ? "No cards are ready to work."
          : `# ${results.length} card(s) ready\n\n${results
              .map(
                (card) =>
                  `- ${card.title} — ${card.boardTitle} › ${card.column} — ${card.priority} — \`${card.id}\``,
              )
              .join("\n")}`;
      return respond(args.response_format, { results }, markdown);
    },
  );

  defineTool(
    server,
    "janosik_wait_for_work",
    {
      title: "Wait for a ready card",
      description:
        "Wait until a candidate card appears (see janosik_list_ready_cards) or " +
        "the timeout passes. Returns the card or null on timeout. A single " +
        "board is held open by the server for 25–60 s per request and wakes " +
        "only on a readiness-relevant change; without boardId the ready " +
        "summary is re-read every 15–60 s with jitter. A current server never " +
        "reads a full board to find work; an older server without the ready " +
        "endpoint falls back to a full board read.",
      inputSchema: {
        boardId: boardIdSchema.optional().describe("Limit to one board."),
        timeoutMs: z
          .number()
          .int()
          .min(0)
          .max(300_000)
          .default(30_000)
          .describe("How long to wait, in ms (max 5 min)."),
        pollMs: z
          .number()
          .int()
          .min(250)
          .max(30_000)
          .default(5_000)
          .describe(
            "Cross-board re-check floor in ms (raised to 15–60 s with " +
              "jitter). A single-board wait ignores it and always uses a " +
              "25–60 s server long-poll.",
          ),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async ({ boardId, timeoutMs, pollMs, response_format }, callerSignal) => {
      const deadline = Date.now() + timeoutMs;
      // Zero means one snapshot, with a bounded HTTP budget even on an older server.
      const deadlineSignal = AbortSignal.timeout(
        timeoutMs || READY_SNAPSHOT_MIN_TIMEOUT_MS,
      );
      const signal = AbortSignal.any([callerSignal, deadlineSignal]);
      let since: number | undefined;
      try {
        try {
          if (boardId !== undefined) {
            let first = true;
            for (;;) {
              // `timeoutMs: 0` still performs one initial snapshot; after that
              // the deadline is re-checked before every request and sleep.
              if (!first && Date.now() >= deadline) break;
              const remaining = deadline - Date.now();
              const ready = await readyWithRetry(
                client,
                boardId,
                {
                  limit: 1,
                  waitMs: remaining > 0 ? readyHoldMs(remaining) : 0,
                  ...(since !== undefined ? { since } : {}),
                },
                deadline,
                signal,
              );
              first = false;
              if (ready !== undefined) {
                since = ready.seq;
                const result = ready.cards[0];
                if (result !== undefined) {
                  return respond(
                    response_format,
                    { card: waitResult(result) },
                    `# Work available\n\n- ${result.title} — ${result.boardTitle} › ${result.columnTitle} — \`${result.id}\``,
                  );
                }
                const left = deadline - Date.now();
                if (left <= 0) break;
                // An archived board still ends with `null` at the caller's
                // deadline, preserving the pre-TASK-200.2 contract.
                await sleep(
                  Math.min(
                    ready.archived
                      ? crossBoardPollMs(pollMs)
                      : readyChangePauseMs(),
                    left,
                  ),
                  undefined,
                  { signal },
                );
                if (Date.now() >= deadline) break;
                continue;
              }
              // `204`: the server consumed its hold. Loop only if the caller
              // still has time; never issue a request after the deadline.
              const left = deadline - Date.now();
              if (left <= 0) break;
              await sleep(Math.min(readyChangePauseMs(), left), undefined, {
                signal,
              });
              if (Date.now() >= deadline) break;
            }
          } else {
            let first = true;
            for (;;) {
              if (!first && Date.now() >= deadline) break;
              const ready = await crossBoardReadyWithRetry(
                client,
                deadline,
                signal,
              );
              first = false;
              const result = ready.cards[0];
              if (result !== undefined) {
                return respond(
                  response_format,
                  { card: waitResult(result) },
                  `# Work available\n\n- ${result.title} — ${result.boardTitle} › ${result.columnTitle} — \`${result.id}\``,
                );
              }
              const remaining = deadline - Date.now();
              if (remaining <= 0) break;
              await sleep(
                Math.min(crossBoardPollMs(pollMs), remaining),
                undefined,
                { signal },
              );
              if (Date.now() >= deadline) break;
            }
          }
        } catch (error) {
          if (!missingReadyEndpoint(error)) throw error;
          // Older server: preserve the original full-board loop. It is the
          // documented compatibility path, not the normal idle path.
          return await legacyWaitForWork(client, {
            deadline,
            pollMs,
            signal,
            response_format,
            ...(boardId !== undefined ? { boardId } : {}),
          });
        }
      } catch (error) {
        callerSignal.throwIfAborted();
        if (!deadlineSignal.aborted) throw error;
      }
      return respond(
        response_format,
        { card: null },
        "No card became ready before the timeout.",
      );
    },
  );
}

/** One row of `janosik_list_ready_cards`. */
interface ReadyToolResult {
  id: string;
  title: string;
  boardId: string;
  boardTitle: string;
  column: string;
  priority: Card["priority"];
  descriptionChars: number;
}

/** Map the server summary onto the tool's existing result shape. */
function readyToolResult(card: ReadyCardDto): ReadyToolResult {
  return {
    id: card.id,
    title: card.title,
    boardId: card.boardId,
    boardTitle: card.boardTitle,
    column: card.columnTitle,
    priority: card.priority,
    descriptionChars: card.descriptionChars,
  };
}

/** Map the server summary onto `janosik_wait_for_work`'s card shape. */
function waitResult(card: ReadyCardDto) {
  return {
    id: card.id,
    title: card.title,
    boardId: card.boardId,
    boardTitle: card.boardTitle,
    column: card.columnTitle,
    priority: card.priority,
  };
}

/** A 404 means an older server; the caller then uses the legacy read path. */
function missingReadyEndpoint(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** Extra attempts for a transient failure inside the caller's deadline. */
const READY_NETWORK_RETRIES = 2;
/** A zero-deadline request still needs one bounded initial snapshot. */
const READY_SNAPSHOT_MIN_TIMEOUT_MS = 5_000;
/** Cap one cross-board/snapshot HTTP call even when the caller waits longer. */
const READY_SNAPSHOT_MAX_TIMEOUT_MS = 30_000;
/** Leave room for the server to answer before the caller deadline. */
const READY_HOLD_WAIT_MARGIN_MS = 250;

/**
 * A long-poll whose HTTP budget expired is not a transient socket failure:
 * retrying it would exceed the tool's deadline. `isTransientNetworkError`
 * otherwise covers fetch/ECONNRESET-style failures.
 */
function retryableReadyError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return false;
    }
  }
  if (error instanceof ApiError) {
    return error.status === 502 || error.status === 504;
  }
  return isTransientNetworkError(error);
}

/**
 * Bounded retries for one ready snapshot. Network failures and backpressure
 * both spend from the caller's deadline; a pause that cannot leave time for
 * another request fails immediately instead of sleeping past it.
 */
async function readyCallWithRetry<T>(
  call: () => Promise<T>,
  deadline: number,
  signal: AbortSignal,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      let delay: number;
      if (isRateLimited(error)) {
        if (attempt >= RATE_LIMIT_MAX_ATTEMPTS - 1) throw error;
        delay = rateLimitDelayMs(error, attempt + 1);
      } else if (retryableReadyError(error)) {
        if (attempt >= READY_NETWORK_RETRIES) throw error;
        delay = 250 * (attempt + 1) + Math.floor(Math.random() * 150);
      } else {
        throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || delay >= remaining) throw error;
      attempt += 1;
      await sleep(delay, undefined, { signal });
      if (Date.now() >= deadline) throw error;
    }
  }
}

/** One board snapshot with deadline-aware network/backpressure retries. */
function readyWithRetry(
  client: JanosikClient,
  boardId: string,
  initial: ReadyWorkQuery,
  deadline: number,
  signal: AbortSignal,
) {
  return readyCallWithRetry(
    () => {
      const left = Math.max(0, deadline - Date.now());
      const waitCap =
        left > READY_HOLD_WAIT_MARGIN_MS ? left - READY_HOLD_WAIT_MARGIN_MS : 0;
      const waitMs =
        initial.waitMs !== undefined && initial.waitMs > 0
          ? Math.min(initial.waitMs, waitCap)
          : 0;
      return client.getBoardReady(boardId, {
        ...initial,
        waitMs,
        signal,
        // The signal owns the tool deadline. Keep the independent HTTP
        // budget fixed for snapshots or use the client's hold plus grace.
        ...(waitMs === 0 ? { timeoutMs: READY_SNAPSHOT_MAX_TIMEOUT_MS } : {}),
      });
    },
    deadline,
    signal,
  );
}

/** One cross-board snapshot with the same deadline-aware retry policy. */
function crossBoardReadyWithRetry(
  client: JanosikClient,
  deadline: number,
  signal: AbortSignal,
) {
  return readyCallWithRetry(
    () =>
      client.listReadyWork(1, {
        signal,
        retry: false,
        rateLimitRetry: false,
        timeoutMs: READY_SNAPSHOT_MAX_TIMEOUT_MS,
      }),
    deadline,
    signal,
  );
}

/** Jitter after an empty change frame, so a busy board never hot-loops. */
function readyChangePauseMs(): number {
  return 250 + Math.floor(Math.random() * 500);
}

/**
 * One server hold that never exceeds the caller's remaining deadline. It is
 * deliberately independent of `pollMs`: a single-board wait always asks for
 * 25–60 s and lets the server wake it.
 */
function readyHoldMs(remaining: number): number {
  const span = READY_WORK_HOLD_MAX_MS - READY_WORK_HOLD_MIN_MS + 1;
  const hold = READY_WORK_HOLD_MIN_MS + Math.floor(Math.random() * span);
  return Math.max(1, Math.min(remaining, hold));
}

/**
 * Jittered cross-board cadence spanning the full 15–60 s range. `pollMs`
 * raises the floor (up to its 30 s schema cap), it does not cap the wait.
 */
function crossBoardPollMs(pollMs: number): number {
  const floor = Math.min(
    Math.max(pollMs, READY_WORK_CROSS_BOARD_MIN_MS),
    READY_WORK_CROSS_BOARD_MAX_MS,
  );
  const span = READY_WORK_CROSS_BOARD_MAX_MS - floor + 1;
  return floor + Math.floor(Math.random() * span);
}

/** Pre-TASK-200.2 compatibility path for a server without the endpoint. */
async function legacyWaitForWork(
  client: JanosikClient,
  options: {
    boardId?: string;
    deadline: number;
    pollMs: number;
    signal: AbortSignal;
    response_format: "markdown" | "json";
  },
) {
  const { signal } = options;
  const request =
    options.deadline <= Date.now()
      ? { signal, retry: false, rateLimitRetry: false }
      : { signal };
  do {
    const boards = options.boardId
      ? [await client.getBoard(options.boardId, request)]
      : await loadBoards(client, request);
    const [first] = readyCards(boards, Date.now());
    if (first) {
      const result = {
        id: first.card.id,
        title: first.card.title,
        boardId: first.board.id,
        boardTitle: first.board.title,
        column: first.column,
        priority: first.card.priority ?? DEFAULT_CARD_PRIORITY,
      };
      return respond(
        options.response_format,
        { card: result },
        `# Work available\n\n- ${result.title} — ${result.boardTitle} › ${result.column} — \`${result.id}\``,
      );
    }
    const remaining = options.deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(options.pollMs, remaining), undefined, { signal });
  } while (Date.now() < options.deadline);
  return respond(
    options.response_format,
    { card: null },
    "No card became ready before the timeout.",
  );
}

/** Cards ready to pick up, in priority order (TASK-157, E15). */
function readyCards(
  boards: Board[],
  now: number,
): Array<{ board: Board; card: Card; column: string }> {
  const out: Array<{ board: Board; card: Card; column: string }> = [];
  for (const board of boards) {
    if (board.archivedAt !== undefined) continue;
    const initialId = workflowInitialColumnId(board);
    const backlog = board.columns.find((column) => column.id === initialId);
    if (!backlog) continue;
    const blocked = blockedIds(board);
    for (const cardId of backlog.cardIds) {
      const card = board.cards[cardId];
      if (!card) continue;
      if (card.assigneeId !== undefined) continue;
      if (card.claimedBy !== undefined && (card.leaseUntil ?? 0) > now)
        continue;
      if (blocked.has(card.id)) continue;
      out.push({ board, card, column: backlog.title });
    }
  }
  // Stable sort keeps board/column order within a priority band.
  out.sort(
    (a, b) => priorityRank(a.card.priority) - priorityRank(b.card.priority),
  );
  return out;
}

/** Most-urgent-first rank of a card's priority. */
function priorityRank(priority: Card["priority"]): number {
  const index = CARD_PRIORITIES.indexOf(priority ?? DEFAULT_CARD_PRIORITY);
  return index === -1 ? CARD_PRIORITIES.length : index;
}

/**
 * Fetch every board the caller can access, a few at a time so a cross-board
 * search does not burst the instance's rate limit.
 */
async function loadBoards(
  client: JanosikClient,
  request?: Parameters<JanosikClient["listBoards"]>[0],
): Promise<Board[]> {
  const summaries = await client.listBoards(request);
  const boards: Board[] = [];
  for (let i = 0; i < summaries.length; i += SEARCH_CONCURRENCY) {
    const batch = summaries.slice(i, i + SEARCH_CONCURRENCY);
    boards.push(
      ...(await Promise.all(
        batch.map((summary) => client.getBoard(summary.id, request)),
      )),
    );
  }
  return boards;
}

/** Boards read in parallel by a cross-board search. */
const SEARCH_CONCURRENCY = 4;

/** Older servers can still return their board and optionally a list of matching IDs. */
async function legacySearchBoard(
  client: JanosikClient,
  boardId: string,
  options: BoardCardLookupQuery,
) {
  const board = await client.getBoard(boardId);
  const {
    query,
    issueKey,
    cardId,
    labelId,
    priority,
    assigneeId,
    includeArchived,
    includeDescription,
    limit,
  } = options;
  const needle = query?.toLowerCase();
  let serverText = new Set<string>();
  if (query !== undefined) {
    try {
      serverText = new Set(
        (await client.searchBoardCards(boardId, query)).cardIds,
      );
    } catch (error) {
      if (!isMissingReadRoute(error)) throw error;
    }
  }

  const cards = [
    ...board.columns.flatMap((column) =>
      column.cardIds.flatMap((id) => {
        const card = board.cards[id];
        return card?.archivedAt === undefined && card
          ? [{ card, column: column.title }]
          : [];
      }),
    ),
    ...(includeArchived
      ? Object.values(board.cards)
          .filter((card) => card.archivedAt !== undefined)
          .map((card) => ({ card, column: "(archived)" }))
      : []),
  ];
  const exact = (card: Card) =>
    (cardId !== undefined && card.id === cardId) ||
    (issueKey !== undefined &&
      card.issueKey?.toLowerCase() === issueKey.toLowerCase()) ||
    (query !== undefined &&
      (card.id === query || card.issueKey?.toLowerCase() === needle));
  const filtered = cards.filter(
    ({ card }) =>
      (labelId === undefined || card.labelIds.includes(labelId)) &&
      (priority === undefined ||
        (card.priority ?? DEFAULT_CARD_PRIORITY) === priority) &&
      (assigneeId === undefined || card.assigneeId === assigneeId) &&
      (cardId !== undefined || issueKey !== undefined
        ? exact(card)
        : needle === undefined ||
          exact(card) ||
          serverText.has(card.id) ||
          card.title.toLowerCase().includes(needle) ||
          card.description?.toLowerCase().includes(needle) ||
          card.checklists?.some((checklist) =>
            checklist.items.some((item) =>
              item.text.toLowerCase().includes(needle),
            ),
          )),
  );
  filtered.sort(
    ({ card: left }, { card: right }) =>
      Number(exact(right)) - Number(exact(left)),
  );
  return filtered.slice(0, limit).map(({ card, column }) => ({
    id: card.id,
    ...(card.issueKey !== undefined ? { issueKey: card.issueKey } : {}),
    title: card.title,
    boardId,
    boardTitle: board.title,
    column,
    priority: card.priority ?? DEFAULT_CARD_PRIORITY,
    assigneeId: card.assigneeId ?? null,
    dueDate: card.dueDate ?? null,
    archived: card.archivedAt !== undefined,
    ...(includeDescription
      ? {
          description: descriptionSnippet(card.description),
          descriptionChars: card.description?.length ?? 0,
        }
      : {}),
  }));
}
