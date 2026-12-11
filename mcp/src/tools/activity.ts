/**
 * Activity tools: the merged command + activity feed of a board or a single
 * card, newest first, with "from → to" diffs where a command recorded them.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { JanosikClient } from "../client.js";
import { renderActivity } from "../render.js";
import {
  boardIdSchema,
  cardIdSchema,
  documentOutputPathSchema,
  pageSchema,
  responseFormatSchema,
} from "../schemas.js";
import { readFeedPage } from "./feed.js";
import {
  defineTool,
  documentAnnotations,
  type DocumentOutputOptions,
} from "./helpers.js";

export function registerActivityTools(
  server: McpServer,
  client: JanosikClient,
  output: DocumentOutputOptions,
) {
  defineTool(
    server,
    "janosik_board_activity",
    {
      title: "Board activity",
      description:
        "Read a board's activity feed — who changed what, when — newest " +
        "first. Page with the returned next_cursor.",
      inputSchema: {
        boardId: boardIdSchema,
        ...pageSchema.shape,
        outputPath: documentOutputPathSchema,
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async ({ boardId, cursor, limit, outputPath, response_format }) => {
      return readFeedPage({
        field: "activity",
        fetchPage: (pageLimit) =>
          client.boardActivity(boardId, cursor, pageLimit),
        render: renderActivity,
        output,
        format: response_format,
        ...(limit !== undefined ? { limit } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
      });
    },
  );

  defineTool(
    server,
    "janosik_card_activity",
    {
      title: "Card activity",
      description:
        "Read one card's history — field changes, moves, comments — newest " +
        "first. Page with the returned next_cursor.",
      inputSchema: {
        cardId: cardIdSchema,
        ...pageSchema.shape,
        outputPath: documentOutputPathSchema,
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async ({ cardId, cursor, limit, outputPath, response_format }) => {
      return readFeedPage({
        field: "activity",
        fetchPage: (pageLimit) =>
          client.cardActivity(cardId, cursor, pageLimit),
        render: renderActivity,
        output,
        format: response_format,
        ...(limit !== undefined ? { limit } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
      });
    },
  );
}
