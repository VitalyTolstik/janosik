/**
 * Board-level tools: list, read, create, rename, archive/unarchive, delete and
 * the JSON export/import envelope. Content changes go through the command log;
 * creating a board and import are REST endpoints.
 */

import {
  boardEpicProgress,
  BOARD_STARTER_LOCALES,
  BOARD_TEMPLATE_IDS,
  isValidTemplateDate,
  LIMITS,
} from "@janosik/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { readBoardPage } from "../board-page.js";
import type { JanosikClient } from "../client.js";
import {
  CHARACTER_LIMIT,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "../constants.js";
import {
  commandFields,
  errorResult,
  fitsResponse,
  formatTimestamp,
  respond,
  textOnly,
} from "../format.js";
import { writeSandboxedFile, type FsOptions } from "../fs-policy.js";
import { blockedIds, sliceBoard, summarizeBoard } from "../project.js";
import { renderBoard, renderBoardSummaries } from "../render.js";
import {
  approvalIdSchema,
  boardIdSchema,
  columnIdSchema,
  detailSchema,
  expectedVersionSchema,
  idempotencyKeySchema,
  idSchema,
  responseFormatSchema,
} from "../schemas.js";
import { DESTRUCTIVE, READ, WRITE, defineTool } from "./helpers.js";

export function registerBoardTools(
  server: McpServer,
  client: JanosikClient,
  fsOptions: FsOptions & { readOnly: boolean; appBase: string },
) {
  const { readOnly } = fsOptions;
  defineTool(
    server,
    "janosik_list_boards",
    {
      title: "List Janosik boards",
      description:
        "List every board the authenticated user can access, including " +
        "archived boards, with the caller's role and active card/column " +
        "counters. Use it first to find a " +
        "board id for the other tools.",
      inputSchema: { response_format: responseFormatSchema },
      annotations: READ,
    },
    async ({ response_format }) => {
      const boards = await client.listBoards();
      return respond(response_format, { boards }, renderBoardSummaries(boards));
    },
  );

  defineTool(
    server,
    "janosik_get_board",
    {
      title: "Get a Janosik board",
      description:
        "Read a board: columns with their cards, every card's badges, the " +
        "epics, label set and the board version (`seq`). Card and column ids returned " +
        "here are what the other tools expect; pass `seq` as a write's " +
        "expectedVersion to refuse a write that would clobber a concurrent " +
        "change. Pass epicId to read that epic and its subtasks across columns, " +
        "or columnId to read a single column. Archived cards have no active " +
        "column and are included only with include_archived. The columnWip field " +
        "reports current occupancy and limit for each returned column with a WIP " +
        "limit, including cards outside the epic filter. Pass detail='summary' to " +
        "skip each card's description and checklists. For a large board, pass " +
        "`limit` (1-100) or `cursor` to read one page instead of the whole " +
        "board: the response becomes { board: the whole-board column overview, " +
        "cards: this page, page: { next_cursor, count, total, has_more, " +
        "detail, scope, reduced_card_ids, omitted_metadata? } }. Pages follow " +
        "column order, then card order, then the archive when include_archived " +
        "is set. Walk the board by passing " +
        "page.next_cursor back as `cursor` until it is null, keeping the same " +
        "boardId/columnId/epicId/include_archived for the whole walk " +
        "(changing detail or limit is fine). A full card too big for one page " +
        "is returned as a summary and listed in page.reduced_card_ids — read " +
        "it with janosik_get_card. If that response also exceeds the budget, " +
        "use outputPath on a server with file output enabled. " +
        "On oversized pages, omitted_metadata " +
        "reports unreferenced labels/epics and any workflow left out to fit. " +
        "Omit limit and cursor for the original " +
        "full-board response.",
      inputSchema: {
        boardId: boardIdSchema,
        columnId: columnIdSchema
          .optional()
          .describe("Read only this column (and its cards)."),
        epicId: idSchema
          .optional()
          .describe(
            "Read only this epic and its cards. Combine with columnId to narrow the result.",
          ),
        include_archived: z
          .boolean()
          .default(false)
          .describe(
            "Also list the board's archived cards, even with columnId set.",
          ),
        detail: detailSchema
          .default("full")
          .describe(
            "Read projection: 'full' (default) includes each card's " +
              "description and checklists; 'summary' omits them (a size hint " +
              "is kept) — use it to scan a board whose cards carry long " +
              "documents. Read a single card with janosik_get_card for the " +
              "full text.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGE_SIZE)
          .optional()
          .describe(
            `Page size for a paginated read (1-${MAX_PAGE_SIZE}, default ` +
              `${DEFAULT_PAGE_SIZE}). Passing limit or cursor switches to the ` +
              "page contract: a `cards` array plus `page.next_cursor`. Omit " +
              "both for the full-board response.",
          ),
        cursor: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe(
            "Opaque cursor from a previous page's `page.next_cursor`. Reuse it " +
              "with the same boardId, columnId, epicId and include_archived; " +
              "changing detail or limit is allowed. Restart without a cursor if the board changes.",
          ),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async ({
      boardId,
      columnId,
      epicId,
      include_archived,
      detail,
      limit,
      cursor,
      response_format,
    }) => {
      if (limit !== undefined || cursor !== undefined) {
        return readBoardPage(
          client,
          {
            boardId,
            columnId,
            epicId,
            includeArchived: include_archived,
            detail,
            limit: limit ?? DEFAULT_PAGE_SIZE,
            cursor,
          },
          response_format,
        );
      }
      const { board: full, seq } = await client.getBoardWithSeq(boardId);
      if (
        epicId !== undefined &&
        !full.epics?.some((epic) => epic.id === epicId)
      ) {
        return errorResult(
          `Error: epic ${epicId} is not on board ${boardId}. ` +
            "Call janosik_get_board for current epic ids.",
        );
      }
      const board = sliceBoard(full, columnId, include_archived, epicId);
      if (board === null) {
        return errorResult(
          `Error: column ${columnId} is not on board ${boardId}. Call ` +
            "janosik_get_board without columnId for current ids.",
        );
      }
      const progress = boardEpicProgress(full);
      const columnWip = Object.fromEntries(
        full.columns.flatMap(({ id, cardIds, wipLimit }) =>
          wipLimit !== undefined && (columnId === undefined || id === columnId)
            ? [[id, { current: cardIds.length, limit: wipLimit }] as const]
            : [],
        ),
      );
      const wipFields = Object.keys(columnWip).length > 0 ? { columnWip } : {};
      const markdown = renderBoard(board, progress, columnWip);
      const hint = "Pass columnId, epicId or limit to narrow the board read.";
      if (detail === "summary") {
        return respond(
          response_format,
          {
            board: summarizeBoard(board, progress, blockedIds(full)),
            seq,
            ...wipFields,
          },
          `${markdown}\n\n_(summary: descriptions and checklists ` +
            "omitted — read a card with janosik_get_card for the full text.)_",
          hint,
        );
      }
      return respond(
        response_format,
        { board, seq, ...wipFields },
        markdown,
        hint,
      );
    },
  );

  defineTool(
    server,
    "janosik_list_deleted_board_items",
    {
      title: "Read a board's recently deleted items",
      description:
        "Read retained deleted cards, columns, comments and attachments under the board's current permissions. Includes retention dates and whether more rows exist.",
      inputSchema: {
        boardId: boardIdSchema,
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum items to display."),
        response_format: responseFormatSchema,
      },
      annotations: READ,
    },
    async ({ boardId, limit, response_format }) => {
      const result = await client.listDeletedBoardItems(boardId);
      const boardPath = `${fsOptions.appBase}/board/${encodeURIComponent(boardId)}`;
      let size = Math.min(limit, result.items.length);
      for (;;) {
        const items = result.items.slice(0, size);
        const truncated = result.truncated || size < result.items.length;
        const payload = {
          items,
          count: size,
          limit,
          retentionDays: result.retentionDays,
          truncated,
          boardPath,
        };
        const markdown = [
          `# Recently deleted (${size} shown)`,
          `Retention: ${result.retentionDays} days.`,
          ...items.map(
            (item) =>
              `- ${item.type} · ${item.title} · \`${item.id}\` · deleted ${formatTimestamp(item.deletedAt)} · purge eligible ${formatTimestamp(item.purgeAt)}`,
          ),
          ...(truncated
            ? [
                "",
                "More deleted items exist. Open Recently deleted on the board to inspect the available list.",
              ]
            : []),
        ].join("\n");
        if (fitsResponse(payload, markdown) || size <= 1)
          return respond(response_format, payload, markdown);
        size = Math.floor(size / 2);
      }
    },
  );

  defineTool(
    server,
    "janosik_create_board",
    {
      title: "Create a Janosik board",
      description:
        "Create an empty board or a board from a shipped Janosik example. Returns the new board ID. Use the same idempotency key and arguments when retrying.",
      inputSchema: {
        title: z
          .string()
          .min(1)
          .max(LIMITS.boardTitle)
          .describe("Board title."),
        template: z
          .enum([...BOARD_TEMPLATE_IDS, "starter"])
          .optional()
          .describe("Shipped board template. Omit for an empty board."),
        templateLocale: z
          .enum(BOARD_STARTER_LOCALES)
          .optional()
          .describe("Template content language, default en."),
        templateDate: z
          .string()
          .refine(isValidTemplateDate, "Use a real date in YYYY-MM-DD format.")
          .optional()
          .describe("Local creation date in YYYY-MM-DD."),
        templateUtcOffsetMinutes: z
          .number()
          .int()
          .min(-840)
          .max(840)
          .optional()
          .describe("Minutes east of UTC at creation, default 0."),
        idempotencyKey: idempotencyKeySchema,
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({ title, idempotencyKey, response_format, ...example }) => {
      if (
        example.template === undefined &&
        (example.templateLocale !== undefined ||
          example.templateDate !== undefined ||
          example.templateUtcOffsetMinutes !== undefined)
      ) {
        return errorResult(
          "Provide template when setting templateLocale, templateDate or templateUtcOffsetMinutes.",
        );
      }
      const board = await client.createBoard(title, idempotencyKey, example);
      const receipt = { ok: true, resourceId: board.id, approvalId: null };
      const full = { ...receipt, board };
      const markdown = renderBoard(board);
      if (fitsResponse(full, markdown))
        return respond(response_format, full, markdown);
      return respond(
        response_format,
        { ...receipt, truncated: true, readTool: "janosik_get_board" },
        `Created board "${board.title}" (\`${board.id}\`). Use janosik_get_board to read the content.`,
      );
    },
  );

  defineTool(
    server,
    "janosik_rename_board",
    {
      title: "Rename a Janosik board",
      description: "Change a board's title.",
      inputSchema: {
        boardId: boardIdSchema,
        title: z
          .string()
          .min(1)
          .max(LIMITS.boardTitle)
          .describe("New board title."),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, title, expectedVersion }) => {
      const response = await client.command(
        boardId,
        { type: "RENAME_BOARD", title },
        { ifMatch: expectedVersion },
      );
      return textOnly(
        `Renamed board ${boardId} to "${title}".`,
        commandFields(response),
      );
    },
  );

  defineTool(
    server,
    "janosik_archive_board",
    {
      title: "Archive a Janosik board",
      description:
        "Archive a board: its data is kept and it is marked archived in " +
        "board listings. Requires ADMIN. Reverse it with " +
        "janosik_unarchive_board.",
      inputSchema: {
        boardId: boardIdSchema,
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, expectedVersion }) => {
      const response = await client.command(
        boardId,
        { type: "ARCHIVE_BOARD" },
        { ifMatch: expectedVersion },
      );
      return textOnly(`Archived board ${boardId}.`, commandFields(response));
    },
  );

  defineTool(
    server,
    "janosik_unarchive_board",
    {
      title: "Unarchive a Janosik board",
      description: "Restore an archived board to active status (ADMIN only).",
      inputSchema: {
        boardId: boardIdSchema,
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({ boardId, expectedVersion }) => {
      const response = await client.command(
        boardId,
        { type: "UNARCHIVE_BOARD" },
        { ifMatch: expectedVersion },
      );
      return textOnly(`Unarchived board ${boardId}.`, commandFields(response));
    },
  );

  defineTool(
    server,
    "janosik_delete_board",
    {
      title: "Delete a Janosik board",
      description:
        "Remove a board and its cards from normal access (ADMIN only). " +
        "For routine cleanup, use janosik_archive_board so the board can " +
        "be restored through normal board tools. Use deletion only when " +
        "removal is specifically intended.",
      inputSchema: { boardId: boardIdSchema, approvalId: approvalIdSchema },
      annotations: DESTRUCTIVE,
    },
    async ({ boardId, approvalId }) => {
      await client.deleteBoard(boardId, approvalId);
      return textOnly(`Deleted board ${boardId}.`);
    },
  );

  defineTool(
    server,
    "janosik_export_board",
    {
      title: "Export a Janosik board",
      description:
        "Return a board as a portable JSON envelope (the same format the app " +
        "imports/exports), for backups or janosik_import_board on another " +
        "instance. A large board does not fit in a response: pass outputPath " +
        "to save it to a file instead (needs JANOSIK_MCP_ALLOW_FS=1).",
      inputSchema: {
        boardId: boardIdSchema,
        outputPath: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Save the envelope to this NEW file instead of returning it " +
              "(relative paths resolve against JANOSIK_MCP_FS_ROOT).",
          ),
        response_format: responseFormatSchema,
      },
      // Exporting JSON is a read; outputPath also writes a local file. In
      // read-only mode expose the read path and reject the file-writing path.
      annotations: readOnly ? READ : WRITE,
    },
    async ({ boardId, outputPath, response_format }) => {
      if (readOnly && outputPath !== undefined) {
        return errorResult(
          "Error: outputPath writes a local file and is unavailable in read-only mode.",
          { ok: false, code: "forbidden", retryable: false },
        );
      }
      const envelope = await client.exportBoard(boardId);
      const text = JSON.stringify(envelope, null, 2);
      if (outputPath !== undefined) {
        const saved = await writeSandboxedFile(outputPath, fsOptions, text);
        return textOnly(`Exported board ${boardId} to ${saved}.`);
      }
      // Never return a truncated envelope: it would not import.
      if (text.length > CHARACTER_LIMIT) {
        return errorResult(
          `Error: the export is ${text.length} characters, too large to ` +
            "return. Pass outputPath to save it to a file.",
        );
      }
      return respond(
        response_format,
        { envelope: envelope as unknown as Record<string, unknown> },
        `# Export of board ${boardId}\n\n\`\`\`json\n${text}\n\`\`\``,
      );
    },
  );

  defineTool(
    server,
    "janosik_import_board",
    {
      title: "Import a Janosik board",
      description:
        "Create boards from a JSON envelope produced by janosik_export_board " +
        "(or the app's export). Returns the imported boards.",
      inputSchema: {
        envelope: z
          .record(z.string(), z.unknown())
          .describe("The board envelope object to import."),
        idempotencyKey: idempotencyKeySchema,
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({ envelope, idempotencyKey, response_format }) => {
      const boards = await client.importBoards(
        envelope as unknown as Parameters<JanosikClient["importBoards"]>[0],
        idempotencyKey,
      );
      const receipt = {
        ok: true,
        resourceId: boards[0]?.id ?? null,
        approvalId: null,
      };
      const count = boards.length;
      const full = { ...receipt, boards };
      const markdown = `Imported ${count} board(s).\n\n${boards
        .map((board) => `- ${board.title} — \`${board.id}\``)
        .join("\n")}`;
      if (fitsResponse(full, markdown)) {
        return respond(response_format, full, markdown);
      }

      const boardIds: string[] = [];
      const compact = {
        ...receipt,
        count,
        boardIds,
        truncated: true,
        readTool: "janosik_get_board",
        listTool: "janosik_list_boards",
      };
      // The server can allow unlimited boards. Bound even the ID-only receipt.
      let length = JSON.stringify(compact, null, 2).length + 4;
      for (const { id } of boards) {
        length += JSON.stringify(id).length + 6;
        if (length > CHARACTER_LIMIT) break;
        boardIds.push(id);
      }
      const omitted =
        boardIds.length < count
          ? ` Showing the first ${boardIds.length} board IDs.`
          : "";
      return respond(
        response_format,
        compact,
        `Imported ${count} board(s).${omitted} Use janosik_list_boards to find the imported boards and janosik_get_board to read them.\n\n` +
          boardIds.map((id) => `- \`${id}\``).join("\n"),
      );
    },
  );
}
