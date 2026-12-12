/**
 * Zod building blocks shared by the tool input schemas. Enum values come
 * straight from `@janosik/shared`, so the server can never drift from what
 * the API actually accepts.
 */

import { z } from "zod";

import {
  CARD_LINK_TYPES,
  CARD_PRIORITIES,
  COMMENT_KINDS,
  COVER_COLORS,
  COVER_GRADIENTS,
  LABEL_COLORS,
} from "@janosik/shared";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "./constants.js";
import { RESPONSE_FORMATS } from "./format.js";

/** Label colours: the live palette plus the retired `amber` the API still accepts. */
const LABEL_COLOR_VALUES = [...LABEL_COLORS, "amber"] as const;

export const responseFormatSchema = z
  .enum(RESPONSE_FORMATS)
  .default("markdown")
  .describe(
    "Output format: 'markdown' (default, human-readable) or 'json' " +
      "(machine-readable, full fields).",
  );

export const documentOutputPathSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Save the full JSON document to a new local file instead of returning it inline. " +
      "Requires JANOSIK_MCP_ALLOW_FS=1 and write-enabled MCP mode. " +
      "Relative paths resolve against JANOSIK_MCP_FS_ROOT when set.",
  );

/**
 * Every id the app mints is a UUID, a cuid or a seed slug, so ids are
 * restricted to URL-safe characters. Besides catching hallucinated values
 * early, this keeps an id from ever being a path segment such as `..` that
 * would re-target the request to another route.
 */
export const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "must be an id as returned by Janosik");

export const boardIdSchema = idSchema.describe(
  "Board id (from janosik_list_boards).",
);

export const cardIdSchema = idSchema.describe(
  "Card id (from janosik_get_board).",
);

export const columnIdSchema = idSchema.describe(
  "Column id (from janosik_get_board).",
);

export const labelColorSchema = z
  .enum(LABEL_COLOR_VALUES)
  .describe(`Label colour, one of: ${LABEL_COLOR_VALUES.join(", ")}.`);

export const prioritySchema = z
  .enum(CARD_PRIORITIES)
  .describe(`Priority, one of: ${CARD_PRIORITIES.join(", ")}.`);

export const commentKindSchema = z
  .enum(COMMENT_KINDS)
  .describe(
    "Comment kind: 'note' (default), 'status', 'question', " +
      "'blocker', 'evidence' or 'handoff'.",
  );

export const linkTypeSchema = z
  .enum(CARD_LINK_TYPES)
  .describe(
    "Link type: 'blocks' (this card blocks the other), 'relates_to', or " +
      "'duplicates'.",
  );

export const roleSchema = z
  .enum(["ADMIN", "MEMBER", "VIEWER"])
  .describe(
    "Board role: ADMIN (manages board and members), MEMBER (edits " +
      "content), VIEWER (read-only).",
  );

/** A colour cover takes a colour name, a gradient cover a gradient name. */
export const coverSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("color"),
      value: z
        .enum(COVER_COLORS)
        .describe(`Colour name: ${COVER_COLORS.join(", ")}.`),
    }),
    z.object({
      type: z.literal("gradient"),
      value: z
        .enum(COVER_GRADIENTS)
        .describe(`Gradient name: ${COVER_GRADIENTS.join(", ")}.`),
    }),
  ])
  .describe("Card cover stripe.");

/**
 * Optimistic-concurrency precondition (TASK-157, D9). The board version
 * (`seq`, as returned by `janosik_get_board`) the caller last saw. When set,
 * a write is refused with a version conflict if the board has changed since
 * — so a retry never clobbers another agent's edit. Omit to write regardless.
 */
export const expectedVersionSchema = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    "Expected board version (seq from janosik_get_board). When set, the " +
      "write is pinned to that full-board state (explicit full-board mode) " +
      "and refused if the board changed since. Omit it for claim/move/update " +
      "so they pin only the tailored card versions and retry only that card.",
  );

export const commandIdSchema = z
  .string()
  .min(1)
  .max(64, "commandId must be at most 64 characters")
  .describe(
    "Idempotency key for this exact command (1–64 characters). " +
      "Reuse the value shown in the approval plan when repeating an approved action.",
  );

/**
 * TASK-166.5 approval id. A destructive write that answered
 * `409 approval_required` is repeated with the id of the approved request;
 * sent as `X-Approval-Id`.
 */
export const approvalIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .optional()
  .describe(
    "Approved request id from janosik_request_approval / " +
      "janosik_wait_for_decision. Required to apply a destructive plan.",
  );

/**
 * Read projection (TASK-157, E16). 'full' returns every card as stored;
 * 'summary' drops each card's description and checklists (keeping a size
 * hint), so scanning a board whose cards carry 64k documents stays small.
 * Each tool picks its own default.
 */
export const detailSchema = z
  .enum(["summary", "full"])
  .describe(
    "Read projection: 'full' includes each card's description and " +
      "checklists; 'summary' omits them (a size hint is kept).",
  );

/**
 * TASK-166.4 REST idempotency key (`Idempotency-Key`, 24 h). Send a stable
 * key when retrying the same create/share/comment/upload; a different body
 * with the same key is refused with `idempotency_conflict`.
 */
export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "must be a stable idempotency key")
  .optional()
  .describe(
    "Optional idempotency key for a safe retry. Reuse the same key with the " +
      "same body to get the first result; a different body is refused.",
  );

/** A cursor-paginated page request (comments, activity). */
export const pageSchema = z.object({
  cursor: z
    .string()
    .optional()
    .describe("Opaque cursor from a previous page's next_cursor."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .optional()
    .describe(
      `Items per page (1-${MAX_PAGE_SIZE}, default ${DEFAULT_PAGE_SIZE}).`,
    ),
});

export { z };
