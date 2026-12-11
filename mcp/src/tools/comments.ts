/**
 * Comment tools: list (cursor-paginated), add and delete. Comments are plain
 * markdown text and live outside the command log, so they are not undoable —
 * deleting removes the comment for good.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LIMITS, type CommentRevisionDto } from "@janosik/shared";
import { z } from "zod";

import type { JanosikClient } from "../client.js";
import { code, formatTimestamp, textOnly } from "../format.js";
import { renderComments } from "../render.js";
import {
  cardIdSchema,
  commentKindSchema,
  documentOutputPathSchema,
  idempotencyKeySchema,
  pageSchema,
  responseFormatSchema,
  idSchema,
} from "../schemas.js";
import { readFeedPage } from "./feed.js";
import {
  DESTRUCTIVE,
  WRITE,
  defineTool,
  documentAnnotations,
  type DocumentOutputOptions,
} from "./helpers.js";

function renderRevisions(
  revisions: CommentRevisionDto[],
  nextCursor: string | null,
  metadata?: Record<string, unknown>,
) {
  return [
    `# Comment revisions (${revisions.length})`,
    ...(metadata?.historyIncomplete === true
      ? [
          `History is incomplete (${String(metadata.historyIncompleteReason ?? "unknown")}).`,
        ]
      : []),
    ...revisions.map(
      (revision) =>
        `## Revision ${revision.revisionNumber} · ${code(revision.id)}\n` +
        `${formatTimestamp(revision.createdAt)} · ${revision.editorName ?? "Unknown editor"} · ${revision.cause} (${revision.actorType})\n\n` +
        `**Before**\n\n${revision.beforeText}\n\n**After**\n\n${revision.afterText}`,
    ),
    ...(nextCursor ? [`_more: next_cursor = ${code(nextCursor)}_`] : []),
  ].join("\n\n");
}

export function registerCommentTools(
  server: McpServer,
  client: JanosikClient,
  output: DocumentOutputOptions,
) {
  defineTool(
    server,
    "janosik_list_comments",
    {
      title: "List card comments",
      description:
        "List a card's comments, newest first. Page with the returned " +
        "next_cursor. Pass kind to read only one kind (e.g. blockers or " +
        "questions).",
      inputSchema: {
        cardId: cardIdSchema,
        ...pageSchema.shape,
        kind: commentKindSchema
          .optional()
          .describe("Only comments of this kind (default: every kind)."),
        outputPath: documentOutputPathSchema,
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async ({ cardId, cursor, limit, kind, outputPath, response_format }) => {
      return readFeedPage({
        field: "comments",
        fetchPage: (pageLimit) =>
          client.listComments(cardId, cursor, pageLimit, kind),
        render: renderComments,
        output,
        format: response_format,
        ...(limit !== undefined ? { limit } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
      });
    },
  );

  defineTool(
    server,
    "janosik_list_comment_revisions",
    {
      title: "Read a comment's edit history",
      description:
        "Read authorized comment revisions, newest first. For a known card, pass cardId to verify the comment belongs to it. Follow the returned next_cursor.",
      inputSchema: {
        commentId: idSchema.describe(
          "Comment id returned by the card comment list.",
        ),
        cardId: cardIdSchema
          .optional()
          .describe("Expected card id for the comment."),
        ...pageSchema.shape,
        outputPath: documentOutputPathSchema,
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async ({
      commentId,
      cardId,
      cursor,
      limit,
      outputPath,
      response_format,
    }) => {
      return readFeedPage({
        field: "revisions",
        fetchPage: async (pageLimit) => {
          const {
            items,
            nextCursor,
            historyIncomplete,
            historyIncompleteReason,
          } = await client.listCommentRevisions(commentId, {
            ...(cardId !== undefined ? { cardId } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(pageLimit !== undefined ? { limit: pageLimit } : {}),
          });
          return {
            items,
            nextCursor,
            metadata: { historyIncomplete, historyIncompleteReason },
          };
        },
        render: renderRevisions,
        output,
        format: response_format,
        ...(limit !== undefined ? { limit } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
      });
    },
  );

  defineTool(
    server,
    "janosik_add_comment",
    {
      title: "Add a comment",
      description:
        "Post a comment on a card. Set kind to label it for the swarm " +
        "(status, question, blocker, evidence, handoff); omit it for a plain " +
        "note.",
      inputSchema: {
        cardId: cardIdSchema,
        text: z
          .string()
          .min(1)
          .max(LIMITS.comment)
          .describe("Comment text (markdown)."),
        kind: commentKindSchema
          .optional()
          .describe("Comment kind (default: note)."),
        idempotencyKey: idempotencyKeySchema,
      },
      annotations: WRITE,
    },
    async ({ cardId, text, kind, idempotencyKey }) => {
      const comment = await client.addComment(
        cardId,
        text,
        kind,
        idempotencyKey,
      );
      return textOnly(
        `Added ${kind ?? "note"} comment \`${comment.id}\` on card ${cardId}.`,
        { resourceId: comment.id },
      );
    },
  );

  defineTool(
    server,
    "janosik_delete_comment",
    {
      title: "Delete a comment",
      description:
        "Delete a comment (only the author may delete their own comment).",
      inputSchema: {
        commentId: idSchema.describe("Comment id."),
      },
      annotations: DESTRUCTIVE,
    },
    async ({ commentId }) => {
      await client.deleteComment(commentId);
      return textOnly(`Deleted comment ${commentId}.`);
    },
  );
}
